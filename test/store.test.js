import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore, LibraryError, LIMITS, normalizeContent, decodeTextBuffer } from '../lib/store.js';

async function makeStore(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let tick = 0;
  const store = new LibraryStore({
    root,
    now: () => new Date(Date.UTC(2026, 11, 24, 0, 0, tick++)).toISOString(),
    ...options,
  });
  await store.init();
  return { store, root };
}

test('empty library list has stable shape', async (t) => {
  const { store } = await makeStore(t);
  const state = await store.list();
  assert.equal(state.revision, 0);
  assert.deepEqual(state.counts, { all: 0, recommended: 0, favorites: 0 });
  assert.deepEqual(state.items, []);
});

test('add, get, search, ask, favorite and delete round trip', async (t) => {
  const { store } = await makeStore(t);
  const added = await store.add({
    title: '测试档案',
    filename: 'profile.md',
    content: '# 测试档案\n\n## 交流偏好\n\n偏好是简洁说明，先给结论。\n\n示例项目：太阳能追踪云台使用 STM32F4。',
    tags: ['测试', '档案'],
    source: { kind: 'upload', label: '上传文件' },
    clientRequestId: 'req-1',
  });
  assert.match(added.id, /^doc-[a-f0-9]{16}$/);
  assert.equal(added.favorite, false);
  assert.equal(added.recommended, false);
  const duplicate = await store.add({
    title: '测试档案', content: '不同正文也不会重复', clientRequestId: 'req-1',
  });
  assert.equal(duplicate.id, added.id);
  const state = await store.list();
  assert.equal(state.revision, 1);
  assert.equal(state.counts.all, 1);
  const full = await store.get(added.id);
  assert.match(full.item.content, /STM32F4/);
  assert.equal(full.item.source.label, '上传文件');
  assert.equal('blob' in full.item, false);
  const search = await store.search('交流偏好', { limit: 5 });
  assert.equal(search.items[0].id, added.id);
  assert.match(search.items[0].snippet, /简洁说明|交流偏好/);
  const emptySearch = await store.search('', { limit: 5, scope: 'recommended' });
  assert.equal(emptySearch.items.length, 0);
  const fav = await store.setFavorite(added.id, true, state.revision);
  assert.equal(fav.favorite, true);
  const afterFav = await store.list();
  assert.equal(afterFav.counts.favorites, 1);
  const ask = await store.ask('云台用的是什么控制器', { limit: 3 });
  assert.equal(ask.matched, true);
  assert.match(ask.passages[0].excerpt, /STM32F4/);
  const removed = await store.remove(added.id, afterFav.revision);
  assert.equal(removed.id, added.id);
  const empty = await store.list();
  assert.equal(empty.counts.all, 0);
  assert.deepEqual(await readdir(join(store.blobsDir)), []);
});

test('upsert by source key is idempotent and preserves favorite', async (t) => {
  const { store } = await makeStore(t);
  const base = {
    title: '固定记忆', content: '第一版内容', tags: ['记忆'], summary: '固定摘要',
    recommended: true, order: 10, source: { kind: 'memory', key: 'memory:x', label: '测试记忆' },
  };
  const first = await store.add(base);
  const rev = (await store.list()).revision;
  const again = await store.add(base);
  assert.equal(again.id, first.id);
  assert.equal((await store.list()).revision, rev);
  await store.setFavorite(first.id, true);
  const changed = await store.add({ ...base, content: '第二版内容' });
  assert.equal(changed.id, first.id);
  assert.equal(changed.favorite, true);
  assert.equal(changed.summary, '固定摘要');
  const full = await store.get(first.id);
  assert.equal(full.item.content, '第二版内容');
  assert.equal((await readdir(store.blobsDir)).length, 1);
  assert.equal((await store.list()).counts.all, 1);
});

test('revision conflicts protect concurrent mutations', async (t) => {
  const { store } = await makeStore(t);
  const item = await store.add({ title: 'a', content: 'alpha' });
  const state = await store.list();
  await assert.rejects(
    () => store.setFavorite(item.id, true, state.revision + 5),
    error => error instanceof LibraryError && error.status === 409 && error.code === 'revision_conflict',
  );
  await assert.rejects(
    () => store.remove('doc-doesnotexist'),
    error => error instanceof LibraryError && error.status === 404,
  );
  await assert.rejects(() => store.get('../library.json'), error => error.status === 404);
});

test('input validation rejects empty, binary and oversized content', async (t) => {
  const { store } = await makeStore(t);
  assert.throws(() => normalizeContent('   '), error => error.status === 400);
  assert.throws(() => normalizeContent('a\u0000b'), error => error.status === 415);
  assert.throws(() => normalizeContent('a'.repeat(LIMITS.maxContentBytes + 1)), error => error.status === 413);
  await assert.rejects(() => store.add({ title: 'x', content: 'bad\u0000' }), error => error.code === 'unsupported_media_type');
  const state = await store.list();
  assert.equal(state.items.length, 0);
});

test('BOM/CRLF normalization and UTF-16 decoding', () => {
  assert.equal(normalizeContent('\uFEFFa\r\nb\rc'), 'a\nb\nc');
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')]);
  assert.equal(decodeTextBuffer(utf16), '你好');
  const utf8bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('档案', 'utf8')]);
  assert.equal(decodeTextBuffer(utf8bom), '档案');
  assert.throws(() => decodeTextBuffer(Buffer.from([0x61, 0x00, 0x62])), error => error.status === 415);
});

test('concurrent writes serialize and leave valid JSON', async (t) => {
  const { store, root } = await makeStore(t);
  await Promise.all(Array.from({ length: 12 }, (_, index) =>
    store.add({ title: `并发 ${index}`, content: `并发正文 ${index}` })));
  const state = await store.list();
  assert.equal(state.counts.all, 12);
  assert.equal(state.revision, 12);
  const manifest = JSON.parse(await readFile(join(root, 'library.json'), 'utf8'));
  assert.equal(manifest.items.length, 12);
  assert.equal(manifest.revision, 12);
});

test('a staged blob survives another instance init; stale locks and old orphans are cleaned under the write lock', async (t) => {
  const { store, root } = await makeStore(t);
  const orphan = 'a'.repeat(64);
  await writeFile(join(store.blobsDir, orphan), 'orphan');
  const staged = await store._storeBlob('staged but not yet committed');
  assert.equal(staged.length, 64);
  await writeFile(store.lockPath, JSON.stringify({ pid: process.pid, at: 0 }));
  const old = new Date(Date.now() - 120000);
  await utimes(store.lockPath, old, old);
  const fresh = new LibraryStore({ root, waitMs: 800 });
  await fresh.init();
  // init() is read-only: it must not garbage-collect a blob another writer is
  // about to commit.
  assert.ok((await readdir(store.blobsDir)).includes(staged));
  assert.ok((await readdir(store.blobsDir)).includes(orphan));
  const item = await fresh.add({ title: 'after stale lock', content: 'ok' });
  assert.equal(item.title, 'after stale lock');
  assert.equal((await fresh.list()).counts.all, 1);
  const after = await readdir(store.blobsDir);
  assert.equal(after.includes(orphan), false, 'old orphan cleaned by successful write');
  assert.equal(after.includes(staged), false, 'previously staged orphan cleaned by successful write');
});

test('store is reloadable and supports scoped empty search', async (t) => {
  const { store, root } = await makeStore(t);
  await store.add({ title: '推荐记忆', content: 'remember this', recommended: true, source: { kind: 'memory', label: '记忆' } });
  await store.add({ title: '普通上传', content: 'plain upload', source: { kind: 'upload', label: '上传文件' } });
  const second = new LibraryStore({ root });
  const state = await second.list();
  assert.equal(state.counts.all, 2);
  assert.equal(state.counts.recommended, 1);
  const rec = await second.search('', { scope: 'recommended' });
  assert.equal(rec.items.length, 1);
  assert.equal(rec.items[0].title, '推荐记忆');
});

test('recommended list keeps explicit order and favorites stay on top of counts', async (t) => {
  const { store } = await makeStore(t);
  await store.add({ title: '第三', content: 'c', recommended: true, order: 30 });
  await store.add({ title: '第一', content: 'a', recommended: true, order: 10 });
  await store.add({ title: '第二', content: 'b', recommended: true, order: 20 });
  await store.add({ title: '普通', content: 'd', order: 5 });
  const state = await store.list();
  assert.deepEqual(state.items.map(item => item.title), ['第一', '第二', '第三', '普通']);
  assert.equal(state.counts.recommended, 3);
  assert.equal('order' in state.items[0], false);
});

test('stale revision is idempotent when the desired favorite state is already present', async (t) => {
  const { store } = await makeStore(t);
  const item = await store.add({ title: '收藏测试', content: 'alpha' });
  const rev = (await store.list()).revision;
  const first = await store.setFavorite(item.id, true, rev);
  assert.equal(first.favorite, true);
  const repeat = await store.setFavorite(item.id, true, rev); // stale revision, same state
  assert.equal(repeat.favorite, true);
  assert.equal(repeat.revision, rev + 1);
  await assert.rejects(
    () => store.setFavorite(item.id, false, rev),
    error => error.code === 'revision_conflict',
  );
});

test('metadata truncation does not split surrogate pairs and explicit format wins', async (t) => {
  const { store } = await makeStore(t);
  const title = 'A'.repeat(199) + '😀' + 'B';
  const longTag = 'T'.repeat(31) + '😀' + 'X';
  const item = await store.add({ title, content: 'emoji test', filename: 'ignored.txt', format: 'json', tags: [longTag] });
  assert.equal(Array.from(item.title).length, 200);
  assert.equal(item.title.includes('\uFFFD'), false);
  assert.equal(Array.from(item.title).at(-1), '😀');
  assert.equal(Array.from(item.tags[0]).length, 32);
  assert.equal(Array.from(item.tags[0]).at(-1), '😀');
  assert.equal(item.format, 'json');
  const full = await store.get(item.id);
  assert.equal(full.item.format, 'json');
});

test('query scope validation and CJK single-character / Extension B search', async (t) => {
  const { store } = await makeStore(t);
  await store.add({ title: '动物', content: '家里有一只猫和一只狗。' });
  await store.add({ title: '扩展字', content: '古文字 𠮷 用于测试。' });
  const single = await store.ask('猫', { limit: 3 });
  assert.equal(single.matched, true);
  assert.match(single.passages[0].excerpt, /猫/);
  const ext = await store.search('𠮷', { limit: 5 });
  assert.equal(ext.items.length, 1);
  assert.equal(ext.items[0].title, '扩展字');
  await assert.rejects(() => store.search('猫', { scope: 'bogus' }), error => error.status === 400);
  await assert.rejects(() => store.ask('猫', { scope: 'bogus' }), error => error.status === 400);
});

test('an old lock whose pid appears alive is reclaimed after the age ceiling', async (t) => {
  const { store, root } = await makeStore(t);
  await writeFile(store.lockPath, JSON.stringify({ pid: 4, at: 0 }));
  const old = new Date(Date.now() - 3600000);
  await utimes(store.lockPath, old, old);
  const waiter = new LibraryStore({ root, waitMs: 900 });
  const item = await waiter.add({ title: 'pid reuse', content: 'reclaimed' });
  assert.equal(item.title, 'pid reuse');
  const manifest = JSON.parse(await readFile(join(root, 'library.json'), 'utf8'));
  assert.equal(manifest.items.length, 1);
});
