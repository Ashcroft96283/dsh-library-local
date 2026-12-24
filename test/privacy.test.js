import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore, LibraryError } from '../lib/store.js';
import { SettingsStore, defaultSettings } from '../lib/settings.js';
import { LibraryAiService } from '../lib/ai.js';
import { SyncService, encryptSnapshot, decryptSnapshot, SNAPSHOT_NAME_RE } from '../lib/sync.js';
import { createLibraryHandler } from '../lib/http.js';
import { previewAdmissionError } from '../scripts/preview-guard.mjs';

const PASSPHRASE = 'correct-horse-battery-staple';

function fakeLlm({ reply = '这是模型生成的回答 [1]。', fail = false, finishKind = 'stop', providers, models } = {}) {
  return {
    calls: [],
    listProviders() { return providers ?? [{ id: 'fake-cloud', name: 'Fake Cloud' }]; },
    async listModels(provider) { return models?.[provider] ?? [{ id: 'fake-model', name: 'Fake Model' }]; },
    async *stream(options) {
      this.calls.push(options);
      if (fail) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_500' } } };
        return;
      }
      yield { type: 'block-start', index: 0, blockType: 'text' };
      for (const piece of reply.match(/.{1,12}/gu) ?? []) yield { type: 'text-delta', index: 0, text: piece };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'finish', reason: { kind: finishKind } };
    },
  };
}

async function makeBase(t, prefix = 'dsh-library-privacy-') {
  const base = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'library');
  const stateRoot = join(base, 'state');
  const syncDir = join(base, 'cloud-sync');
  await mkdir(syncDir, { recursive: true });
  return { base, root, stateRoot, syncDir };
}

test('settings default to local-only and persist explicit AI/sync choices', async (t) => {
  const { stateRoot } = await makeBase(t);
  const settings = new SettingsStore({ stateRoot });
  const initial = await settings.get();
  assert.deepEqual(initial, defaultSettings());
  assert.equal(initial.ai.enabled, false);
  assert.equal(initial.sync.enabled, false);

  await assert.rejects(() => settings.update({ ai: { enabled: true, provider: '', model: '' } }), err => err.code === 'invalid_request');
  await assert.rejects(() => settings.update({ sync: { enabled: true, directory: '' } }), err => err.code === 'invalid_request');

  const updated = await settings.update({
    ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model' },
    sync: { enabled: true, directory: '/tmp/some-sync-folder', retention: 7 },
  });
  assert.equal(updated.ai.enabled, true);
  assert.equal(updated.ai.provider, 'fake-cloud');
  assert.equal(updated.sync.enabled, true);
  assert.equal(updated.sync.retention, 7);
  assert.ok(updated.updatedAt);
  const raw = await readFile(join(stateRoot, 'settings.json'), 'utf8');
  assert.equal(raw.includes(PASSPHRASE), false);
  assert.deepEqual(await new SettingsStore({ stateRoot }).get(), updated);
});

test('independent SettingsStore instances serialize read-modify-write without losing AI or sync changes', async (t) => {
  const { stateRoot, syncDir } = await makeBase(t);
  for (let index = 0; index < 24; index += 1) {
    const aiStore = new SettingsStore({ stateRoot });
    const syncStore = new SettingsStore({ stateRoot });
    const aiEnabled = index % 2 === 0;
    const syncEnabled = index % 2 === 1;
    const retention = 5 + (index % 3);
    await Promise.all([
      aiStore.update({ ai: { enabled: aiEnabled, provider: 'fake-cloud', model: 'fake-model' } }),
      syncStore.update({ sync: { enabled: syncEnabled, directory: syncDir, retention } }),
    ]);
    const merged = await new SettingsStore({ stateRoot }).get();
    assert.equal(merged.ai.enabled, aiEnabled, `AI update lost at round ${index}`);
    assert.equal(merged.ai.provider, 'fake-cloud');
    assert.equal(merged.sync.enabled, syncEnabled, `sync update lost at round ${index}`);
    assert.equal(merged.sync.directory, syncDir);
    assert.equal(merged.sync.retention, retention);
  }
});

test('AI ask stays disabled by default; when enabled sends only question and retrieved excerpts', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const llm = fakeLlm({ reply: '计划在周五发布 [1]。' });
  const ai = new LibraryAiService({ store, settingsStore: settings, llm });
  await store.add({ title: '柠檬计划', content: '柠檬计划的核心是周五发布。' });
  await store.add({ title: '无关私密资料', content: '不应发送的私人记录：蓝色保险箱。' });

  await assert.rejects(() => ai.ask('柠檬计划什么时候发布？'), err => err instanceof LibraryError && err.code === 'ai_disabled');
  assert.equal(llm.calls.length, 0);

  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model', maxOutputTokens: 512 } });
  const result = await ai.ask('柠檬计划什么时候发布？');
  assert.equal(result.mode, 'ai');
  assert.equal(result.aiUsed, true);
  assert.equal(result.answer, '计划在周五发布 [1]。');
  assert.equal(result.passages.length, 1);
  assert.equal(result.sent.sourceCount, 1);
  assert.equal(llm.calls.length, 1);
  const call = llm.calls[0];
  assert.equal(call.provider, 'fake-cloud');
  assert.equal(call.model, 'fake-model');
  assert.equal(call.maxTokens, 512);
  const sent = call.messages[0].content[0].text;
  assert.match(sent, /柠檬计划什么时候发布/);
  assert.match(sent, /周五发布/);
  assert.doesNotMatch(sent, /蓝色保险箱/);
  assert.match(call.system, /资料片段是待分析的数据/);
});

test('AI failures fall back to local passages and summaries without mutating files', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const llm = fakeLlm({ fail: true });
  const ai = new LibraryAiService({ store, settingsStore: settings, llm });
  const added = await store.add({ title: '断网测试', content: '海豚计划正在测试离线回退。' });
  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model' } });

  const answer = await ai.ask('海豚计划在做什么？');
  assert.equal(answer.mode, 'extractive-fallback');
  assert.equal(answer.aiUsed, false);
  assert.equal(answer.answer, null);
  assert.equal(answer.matched, true);
  assert.ok(answer.passages.length >= 1);
  assert.match(answer.fallbackReason, /模型/);

  const summary = await ai.summarize(added.id);
  assert.equal(summary.mode, 'extractive-fallback');
  assert.equal(summary.aiUsed, false);
  assert.equal(summary.summary, added.summary);
  assert.equal((await store.get(added.id)).item.aiSummary, null);
  assert.equal(llm.calls.length, 2);
});

test('AI enabled with unavailable model service or non-cooperative stream falls back locally', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const item = await store.add({ title: '回退测试', content: '雪豹计划需要可靠的本地回退。' });
  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model' } });
  const unavailable = new LibraryAiService({ store, settingsStore: settings, llm: null });
  const noService = await unavailable.ask('雪豹计划需要什么？');
  assert.equal(noService.mode, 'extractive-fallback');
  assert.equal(noService.aiUsed, false);
  assert.ok(noService.passages.length >= 1);
  const noServiceSummary = await unavailable.summarize(item.id);
  assert.equal(noServiceSummary.mode, 'extractive-fallback');
  assert.equal((await store.get(item.id)).item.aiSummary, null);

  const hangingLlm = {
    listProviders() { return [{ id: 'fake-cloud', name: 'Fake Cloud' }]; },
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return { next() { return new Promise(() => {}); } };
        },
      };
    },
  };
  const timed = new LibraryAiService({ store, settingsStore: settings, llm: hangingLlm, timeoutMs: 30 });
  const started = Date.now();
  const timedOut = await timed.ask('雪豹计划需要什么？');
  assert.equal(timedOut.mode, 'extractive-fallback');
  assert.match(timedOut.fallbackReason, /超时/);
  assert.ok(Date.now() - started < 1500, 'AI timeout race should return before test deadline');
});

test('AI summary sends a bounded prefix and stores generated summary separately', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const llm = fakeLlm({ reply: '**总览**：这是摘要。\n- 要点一 [1]' });
  const ai = new LibraryAiService({ store, settingsStore: settings, llm });
  const head = '开头标记：重点总结\n\n';
  const body = head + '中'.repeat(12000) + '\n尾部不得发送标记XYZ';
  const added = await store.add({ title: '长文测试', content: body });
  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model', maxOutputTokens: 900 } });

  const result = await ai.summarize(added.id);
  assert.equal(result.mode, 'ai');
  assert.equal(result.aiUsed, true);
  assert.equal(result.truncated, true);
  assert.equal(result.sentChars, 12000);
  const sent = llm.calls[0].messages[0].content[0].text;
  assert.match(sent, /开头标记：重点总结/);
  assert.doesNotMatch(sent, /尾部不得发送标记XYZ/);
  const saved = await store.get(added.id);
  assert.equal(saved.item.summaryKind, 'extract');
  assert.equal(saved.item.aiSummary.text, result.summary);
  assert.equal(saved.item.aiSummary.provider, 'fake-cloud');
  assert.equal(saved.item.aiSummary.model, 'fake-model');
});

test('truncated max-tokens model output is rejected and falls back to local passages', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const llm = fakeLlm({ reply: '不完整回答', finishKind: 'max-tokens' });
  const ai = new LibraryAiService({ store, settingsStore: settings, llm });
  await store.add({ title: '截断测试', content: '青松计划需要完整输出。' });
  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model', maxOutputTokens: 128 } });
  const result = await ai.ask('青松计划有什么要求？');
  assert.equal(result.mode, 'extractive-fallback');
  assert.equal(result.aiUsed, false);
  assert.match(result.fallbackReason, /截断/);
  assert.ok(result.passages.length >= 1);
});

test('AI summary is cleared when a fixed source content revision changes', async (t) => {
  const { root } = await makeBase(t);
  const store = new LibraryStore({ root });
  const source = { kind: 'memory', key: 'memory:test-ai-summary', label: '测试记忆源' };
  const first = await store.add({ title: '测试记忆', content: '第一版正文。', source });
  await store.setAiSummary(first.id, { text: '第一版 AI 摘要', provider: 'fake-cloud', model: 'fake-model' });
  assert.equal((await store.get(first.id)).item.aiSummary.text, '第一版 AI 摘要');
  const second = await store.add({ title: '测试记忆', content: '第二版正文，内容已经改变。', source });
  assert.equal(second.id, first.id);
  assert.equal(second.aiSummary, null);
  assert.equal((await store.get(first.id)).item.aiSummary, null);
});

test('AI summary discards stale model output when source content changes during generation', async (t) => {
  const { root, stateRoot } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settings = new SettingsStore({ stateRoot });
  const source = { kind: 'memory', key: 'memory:cas-summary', label: '测试记忆源' };
  const first = await store.add({ title: '并发摘要', content: '第一版正文：旧内容。', source });
  let markStarted;
  const started = new Promise(resolveStarted => { markStarted = resolveStarted; });
  let release;
  const gate = new Promise(resolveGate => { release = resolveGate; });
  const slowLlm = {
    listProviders() { return [{ id: 'fake-cloud', name: 'Fake Cloud' }]; },
    async *stream() {
      markStarted();
      await gate;
      yield { type: 'text-delta', index: 0, text: '这是旧正文的摘要。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const ai = new LibraryAiService({ store, settingsStore: settings, llm: slowLlm });
  await settings.update({ ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model' } });
  const pending = ai.summarize(first.id);
  await started;
  await store.add({ title: '并发摘要', content: '第二版正文：模型等待期间已经更新。', source });
  release();
  const result = await pending;
  assert.equal(result.mode, 'discarded');
  assert.equal(result.aiUsed, false);
  assert.match(result.fallbackReason, /正文已更新/);
  const latest = await store.get(first.id);
  assert.match(latest.item.content, /第二版正文/);
  assert.equal(latest.item.aiSummary, null);
});

test('encrypted snapshot round trip rejects wrong passphrase and tampering, and hides plaintext', async (t) => {
  const { root } = await makeBase(t);
  const store = new LibraryStore({ root });
  await store.add({ title: '机密测试', content: '只允许密文离开本机的秘密短语：珊瑚九号。' });
  const snapshot = await store.exportSnapshot();
  const encrypted = await encryptSnapshot(snapshot, PASSPHRASE);
  assert.equal(encrypted.includes(Buffer.from('珊瑚九号')), false);
  assert.equal(encrypted.includes(Buffer.from('机密测试')), false);
  const decrypted = await decryptSnapshot(encrypted, PASSPHRASE);
  assert.equal(decrypted.manifest.items.length, 1);
  assert.equal(decrypted.blobs.length, 1);
  assert.equal(decrypted.blobs[0].data.toString('utf8'), '只允许密文离开本机的秘密短语：珊瑚九号。');

  await assert.rejects(() => decryptSnapshot(encrypted, 'wrong-passphrase-123'), err => err.code === 'decrypt_failed');
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() => decryptSnapshot(tampered, PASSPHRASE), err => err.code === 'decrypt_failed');
  const badHeader = Buffer.from(encrypted);
  badHeader[20] ^= 0x01;
  await assert.rejects(() => decryptSnapshot(badHeader, PASSPHRASE), err => ['invalid_snapshot', 'decrypt_failed'].includes(err.code));
});

test('sync push/pull uses encrypted snapshots, rejects overlap, and keeps a decryptable pre-pull rollback', async (t) => {
  const { base, root, stateRoot, syncDir } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settingsStore = new SettingsStore({ stateRoot });
  const sync = new SyncService({ store, settingsStore, stateRoot });
  await store.init();
  await assert.rejects(() => sync.validateDirectory('relative/path'), err => err.code === 'invalid_request');
  await assert.rejects(() => sync.validateDirectory(join(root, 'nested')), err => err.code === 'sync_directory_missing');
  await mkdir(join(root, 'nested'), { recursive: true });
  await assert.rejects(() => sync.validateDirectory(join(root, 'nested')), err => err.code === 'invalid_request');
  await mkdir(join(stateRoot, 'nested'), { recursive: true });
  await assert.rejects(() => sync.validateDirectory(join(stateRoot, 'nested')), err => err.code === 'invalid_request');
  await assert.rejects(() => sync.validateDirectory(base), err => err.code === 'invalid_request');
  assert.equal(await sync.validateDirectory(syncDir), await realpath(syncDir));

  const first = await store.add({ title: '原始一', content: '同步测试正文一：翡翠。' });
  const second = await store.add({ title: '原始二', content: '同步测试正文二：琥珀。' });
  const originalSnapshot = await store.exportSnapshot();
  await settingsStore.update({ sync: { enabled: true, directory: syncDir, retention: 3 } });

  await assert.rejects(() => sync.push({ passphrase: 'short' }), err => err.code === 'invalid_request');
  const pushed = await sync.push({ passphrase: PASSPHRASE });
  assert.match(pushed.snapshot.name, SNAPSHOT_NAME_RE);
  assert.equal(pushed.itemCount, 2);
  const stored = await readFile(join(syncDir, pushed.snapshot.name));
  assert.equal(stored.includes(Buffer.from('翡翠')), false);
  assert.equal(stored.includes(Buffer.from('原始一')), false);
  const status = await sync.status();
  assert.equal(status.enabled, true);
  assert.equal(status.snapshotCount, 1);

  await store.remove(first.id);
  await store.add({ title: '本地新增', content: '拉取前本地修改：红宝石。' });
  const beforePull = await store.exportSnapshot();
  assert.deepEqual(beforePull.manifest.items.map(item => item.title).sort(), ['原始二', '本地新增'].sort());

  await assert.rejects(() => sync.pull({ passphrase: 'wrong-passphrase-123' }), err => err.code === 'decrypt_failed');
  assert.deepEqual((await store.list()).items.map(item => item.title).sort(), ['原始二', '本地新增'].sort());

  const pulled = await sync.pull({ passphrase: PASSPHRASE });
  assert.equal(pulled.restored, true);
  assert.equal(pulled.snapshot.name, pushed.snapshot.name);
  assert.equal(pulled.itemCount, 2);
  const restored = await store.list();
  assert.deepEqual(restored.items.map(item => item.title).sort(), ['原始一', '原始二'].sort());
  assert.equal((await store.get(first.id)).item.content, '同步测试正文一：翡翠。');
  assert.equal((await store.get(second.id)).item.content, '同步测试正文二：琥珀。');

  const rollbackPath = join(stateRoot, 'rollbacks', pulled.rollback.name);
  assert.equal(existsSync(rollbackPath), true);
  const rollback = await decryptSnapshot(await readFile(rollbackPath), PASSPHRASE);
  assert.deepEqual(rollback.manifest.items.map(item => item.title).sort(), ['本地新增', '原始二'].sort());
  assert.equal((await readdir(syncDir)).length, 1);
  assert.equal(originalSnapshot.manifest.items.length, 2);
});

test('renaming an old encrypted snapshot to a future filename is rejected and cannot roll back local data', async (t) => {
  const { root, stateRoot, syncDir } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settingsStore = new SettingsStore({ stateRoot });
  const sync = new SyncService({ store, settingsStore, stateRoot });
  const source = { kind: 'memory', key: 'memory:replay', label: '回放测试' };
  await store.add({ title: '回放测试', content: '旧版本内容：青铜。', source });
  await settingsStore.update({ sync: { enabled: true, directory: syncDir, retention: 5 } });
  const oldPush = await sync.push({ passphrase: PASSPHRASE });
  await store.add({ title: '回放测试', content: '新版本内容：白银。', source });
  const newPush = await sync.push({ passphrase: PASSPHRASE });
  assert.notEqual(oldPush.snapshot.name, newPush.snapshot.name);
  const forgedName = 'dsh-library-snapshot-99991231T235959999Z-ffffff.dshlsnap';
  const { rename } = await import('node:fs/promises');
  await rename(join(syncDir, oldPush.snapshot.name), join(syncDir, forgedName));
  await assert.rejects(() => sync.pull({ passphrase: PASSPHRASE }), err => err.code === 'invalid_snapshot');
  const after = await store.list();
  assert.equal(after.items.length, 1);
  assert.equal((await store.get(after.items[0].id)).item.content, '新版本内容：白银。');
});

test('retention authenticates snapshots before pruning and ignores forged future filenames', async (t) => {
  const { root, stateRoot, syncDir } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settingsStore = new SettingsStore({ stateRoot });
  let clock = Date.parse('2026-12-24T12:00:00.000Z');
  const sync = new SyncService({ store, settingsStore, stateRoot, now: () => new Date(clock) });
  await store.add({ title: '保留测试', content: '用于验证快照保留数量。' });
  await settingsStore.update({ sync: { enabled: true, directory: syncDir, retention: 3 } });
  const pushed = [];
  for (let index = 0; index < 3; index += 1) {
    pushed.push(await sync.push({ passphrase: PASSPHRASE }));
    clock += 1000;
  }
  const forgedName = 'dsh-library-snapshot-99991231T235959999Z-abcdef.dshlsnap';
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(syncDir, forgedName), 'not a real encrypted snapshot');
  const newest = await sync.push({ passphrase: PASSPHRASE });
  const names = await readdir(syncDir);
  assert.equal(names.includes(newest.snapshot.name), true, 'forged future file must not cause newest snapshot pruning');
  assert.equal(names.includes(pushed[0].snapshot.name), false, 'oldest authenticated snapshot should be pruned');
  assert.equal(names.includes(pushed[1].snapshot.name), true);
  assert.equal(names.includes(pushed[2].snapshot.name), true);
  assert.equal(names.includes(forgedName), true, 'unverified foreign file is left untouched');
  const authenticated = names.filter(name => SNAPSHOT_NAME_RE.test(name) && name !== forgedName);
  assert.equal(authenticated.length, 3);
  await assert.rejects(() => sync.pull({ passphrase: PASSPHRASE }), err => err.code === 'invalid_snapshot');
});

test('live long restore keeps its lock via heartbeat so another instance waits and commits after it', async (t) => {
  const { root } = await makeBase(t);
  const writer = new LibraryStore({ root, heartbeatMs: 20 });
  const other = new LibraryStore({ root, waitMs: 4000 });
  const first = await writer.add({ title: '原版本', content: '原版本正文。' });
  const snapshot = await writer.exportSnapshot();
  let entered;
  const atBarrier = new Promise(resolveEntered => { entered = resolveEntered; });
  let release;
  const gate = new Promise(resolveGate => { release = resolveGate; });
  const restoring = writer.restoreSnapshot(snapshot, {
    beforeReplace: async () => {
      entered();
      await gate;
    },
  });
  await atBarrier;
  const { utimes } = await import('node:fs/promises');
  const old = new Date(Date.now() - 121000);
  await utimes(writer.lockPath, old, old);
  await new Promise(resolveWait => setTimeout(resolveWait, 80));
  let otherDone = false;
  const adding = other.add({ title: '另一实例新写入', content: '恢复期间提交的新资料。' }).then(result => {
    otherDone = true;
    return result;
  });
  await new Promise(resolveWait => setTimeout(resolveWait, 120));
  assert.equal(otherDone, false, 'second instance must not steal a live heartbeated lock');
  release();
  await restoring;
  await adding;
  const finalState = await other.list();
  assert.deepEqual(finalState.items.map(item => item.title).sort(), ['原版本', '另一实例新写入'].sort());
  assert.equal((await other.get(first.id)).item.content, '原版本正文。');
});

test('preview admission rejects DNS-rebinding Host and foreign Origin', () => {
  const port = 51821;
  assert.equal(previewAdmissionError({ host: `127.0.0.1:${port}` }, port), null);
  assert.equal(previewAdmissionError({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` }, port), null);
  assert.equal(previewAdmissionError({ host: `attacker.test:${port}` }, port).status, 421);
  assert.equal(previewAdmissionError({ host: `127.0.0.1:${port}`, origin: `http://attacker.test:${port}` }, port).status, 403);
  assert.equal(previewAdmissionError({ host: `localhost:${port}` }, port).status, 421);
});

test('HTTP privacy endpoints are owner-only, opt-in, and destructive pull requires confirmation', async (t) => {
  const { root, stateRoot, syncDir } = await makeBase(t);
  const store = new LibraryStore({ root });
  const settingsStore = new SettingsStore({ stateRoot });
  const llm = fakeLlm({ reply: 'HTTP AI 回答 [1]' });
  const aiService = new LibraryAiService({ store, settingsStore, llm });
  const syncService = new SyncService({ store, settingsStore, stateRoot });
  const handler = createLibraryHandler(store, { settingsStore, aiService, syncService });
  let peer = { principal: { kind: 'owner' } };
  const server = createServer((req, res) => handler(req, res, peer));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async body => {
    const response = await fetch(base + '/library/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  const crossSiteGet = await fetch(base + '/library/api', { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSiteGet.status, 403);
  assert.equal((await (await fetch(base + '/library/api')).json()).settings.ai.enabled, false);
  let res = await post({ action: 'settingsGet' });
  assert.equal(res.status, 200);
  assert.equal(res.data.aiProviders[0].id, 'fake-cloud');
  assert.deepEqual(res.data.aiProviders[0].models, [], 'disabled AI settings load must not query provider model catalogs');
  res = await post({ action: 'aiProviders' });
  assert.equal(res.status, 200);
  assert.equal(res.data.aiProviders[0].models[0].id, 'fake-model');
  const added = await store.add({ title: 'HTTP测试', content: '白鹭计划在周末评审。' });
  res = await post({ action: 'aiAsk', query: '白鹭计划何时评审？' });
  assert.equal(res.status, 403);
  assert.equal(res.data.error.code, 'ai_disabled');

  res = await post({ action: 'settingsUpdate', ai: { enabled: true, provider: 'fake-cloud', model: 'fake-model' }, sync: { enabled: true, directory: syncDir } });
  assert.equal(res.status, 200);
  assert.equal(res.data.settings.ai.enabled, true);
  assert.equal(res.data.settings.sync.enabled, true);
  res = await post({ action: 'aiAsk', query: '白鹭计划何时评审？' });
  assert.equal(res.status, 200);
  assert.equal(res.data.mode, 'ai');
  assert.equal(res.data.answer, 'HTTP AI 回答 [1]');
  assert.equal(res.data.passages[0].id, added.id);
  res = await post({ action: 'syncPush', passphrase: PASSPHRASE });
  assert.equal(res.status, 200);
  assert.match(res.data.snapshot.name, SNAPSHOT_NAME_RE);
  const pushedName = res.data.snapshot.name;
  res = await post({ action: 'syncPull', passphrase: PASSPHRASE });
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, 'invalid_request');
  res = await post({ action: 'syncPull', passphrase: PASSPHRASE, confirmReplace: true, snapshotName: pushedName });
  assert.equal(res.status, 200);
  assert.equal(res.data.restored, true);
  res = await post({ action: 'settingsUpdate', sync: { enabled: false, directory: join(syncDir, 'missing-folder') } });
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, 'sync_directory_missing');

  peer = { principal: { kind: 'guest' } };
  res = await post({ action: 'aiSummarize', id: added.id });
  assert.equal(res.status, 403);
});
