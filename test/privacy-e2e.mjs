/**
 * Self-contained browser verification for the opt-in privacy features.
 * Temp library/state/sync folders only; the preview server uses a deterministic
 * fake DSH LLM route so no real model or user memory is touched.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchChrome } from '../scripts/cdp.mjs';
import { LibraryStore } from '../lib/store.js';

const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
const PASS = 'e2e-sync-passphrase-2026';
const sleep = (ms) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));
let browser;
let preview;
let tempRoot;

try {
  tempRoot = await mkdtemp(join(tmpdir(), 'dsh-library-privacy-e2e-'));
  const home = join(tempRoot, 'home');
  const library = join(tempRoot, 'library');
  const stateRoot = join(tempRoot, 'state');
  const syncDir = join(tempRoot, 'sync-folder');
  await mkdir(home, { recursive: true });
  await mkdir(syncDir, { recursive: true });
  const store = new LibraryStore({ root: library });
  await store.init();
  const target = await store.add({ title: '白鹭项目记录', content: '白鹭计划在周末进行方案评审。负责人需要准备三页摘要。', tags: ['项目'] });
  await store.add({ title: '无关私人记录', content: '这段内容不应被发送给模型：蓝色保险柜。', tags: ['私人'] });

  preview = spawn(process.execPath, [resolve('scripts/preview-server.mjs')], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_LIBRARY_HOME: library,
      DSH_LIBRARY_STATE_HOME: stateRoot,
      DSH_PREVIEW_PORT: '0',
      DSH_PREVIEW_FAKE_AI: '1',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let previewOut = '';
  let previewErr = '';
  const base = await new Promise((resolveBase, rejectBase) => {
    const timer = setTimeout(() => rejectBase(new Error('preview server did not start: ' + previewOut + previewErr)), 20000);
    const inspect = () => {
      const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(previewOut);
      if (!match) return;
      clearTimeout(timer);
      resolveBase(match[0].replace(/\/$/, ''));
    };
    preview.stdout.on('data', chunk => { previewOut += chunk; inspect(); });
    preview.stderr.on('data', chunk => { previewErr += chunk; });
    preview.on('exit', code => {
      if (!/http:\/\/127\.0\.0\.1:\d+\//.test(previewOut)) {
        clearTimeout(timer);
        rejectBase(new Error('preview server exited ' + code + ': ' + previewErr));
      }
    });
  });

  browser = await launchChrome({ width: 420, height: 890 });
  const evalJs = (expression) => browser.evaluate(expression);
  const setInput = (selector, value) => evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing input ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    return true;
  })()`);
  const click = (selector) => evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing element ' + ${JSON.stringify(selector)});
    el.click();
    return true;
  })()`);
  const clickText = (selector, text) => evalJs(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.includes(${JSON.stringify(text)}));
    if (!el) throw new Error('missing text ' + ${JSON.stringify(text)});
    el.click();
    return true;
  })()`);
  const waitFor = async (expression, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await evalJs(expression);
      if (last) return last;
      await sleep(100);
    }
    throw new Error('waitFor timed out: ' + expression + ' last=' + JSON.stringify(last));
  };

  await browser.goto(base + '/?initial=all', 900);
  await waitFor(`document.querySelectorAll('.dshlib-card').length === 2`);

  // 1. Default local-private settings are visible in the menu and dialog.
  await click('[aria-label="更多操作"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-menu'))`);
  assert.match(await evalJs(`document.querySelector('.dshlib-menu').textContent`), /隐私与同步 · 本地私密/);
  await clickText('.dshlib-menu-item', '隐私与同步');
  await waitFor(`document.querySelector('.dshlib-modal-title')?.textContent === '隐私与同步'`);
  await waitFor(`Boolean(document.querySelector('[data-setting="ai-enabled"]'))`);
  const defaults = await evalJs(`({
    ai: document.querySelector('[data-setting="ai-enabled"]').checked,
    sync: document.querySelector('[data-setting="sync-enabled"]').checked,
    note: document.querySelector('.dshlib-settings-note')?.textContent,
    overflow: document.documentElement.scrollWidth > window.innerWidth
  })`);
  assert.equal(defaults.ai, false);
  assert.equal(defaults.sync, false);
  assert.match(defaults.note, /默认本地私密/);
  assert.equal(defaults.overflow, false);

  // 2. Explicitly enable AI, pick the configured route, save.
  await click('[data-setting="ai-enabled"]');
  await waitFor(`Boolean(document.querySelector('[data-setting="ai-route"]'))`);
  await setInput('[data-setting="ai-route"]', 'preview-local::preview-model');
  await click('[data-setting-action="save"]');
  await waitFor(`document.querySelector('.dshlib-setting-ok')?.textContent.includes('设置已保存')`);
  const savedSettings = JSON.parse(await readFile(join(stateRoot, 'settings.json'), 'utf8'));
  assert.equal(savedSettings.ai.enabled, true);
  assert.equal(savedSettings.ai.provider, 'preview-local');
  assert.equal(savedSettings.ai.model, 'preview-model');
  await clickText('.dshlib-modal-foot .dshlib-btn', '关闭');
  await waitFor(`!document.querySelector('.dshlib-modal')`);

  // 3. AI ask produces a generated answer card with numbered original passages.
  await waitFor(`document.querySelector('.dshlib-mode-chip')?.textContent === 'AI 问答'`);
  await click('.dshlib-mode-chip');
  await waitFor(`document.querySelector('.dshlib-ask-sub')?.textContent.includes('AI 辅助已开启')`);
  assert.match(await evalJs(`document.querySelector('.dshlib-ask-sub').textContent`), /只把问题与命中片段发给模型/);
  await setInput('.dshlib-search-input', '白鹭计划何时评审？');
  await click('.dshlib-ask-send');
  await waitFor(`document.querySelector('.dshlib-ai-answer-text')?.textContent.includes('预览环境的确定性 AI 回答')`);
  const answerState = await evalJs(`({
    title: document.querySelector('.dshlib-results-title')?.textContent,
    answer: document.querySelector('.dshlib-ai-answer-text')?.textContent,
    disclaimer: document.querySelector('.dshlib-ai-disclaimer')?.textContent,
    passage: document.querySelector('.dshlib-passage-text')?.textContent,
    passageTitle: document.querySelector('.dshlib-link')?.textContent
  })`);
  assert.match(answerState.title, /AI 基于 \d+ 段原文生成回答/);
  assert.match(answerState.answer, /确定性 AI 回答 \[1\]/);
  assert.match(answerState.disclaimer, /模型生成内容，可能有误/);
  assert.match(answerState.passage, /白鹭计划/);
  assert.equal(answerState.passageTitle, '白鹭项目记录');
  await browser.screenshot(join(artifacts, 'privacy-mobile-ai-answer.png'));

  // 4. AI summary is stored separately and keeps original text intact.
  await click('.dshlib-passage-open');
  await waitFor(`document.querySelector('.dshlib-detail-title')?.textContent === '白鹭项目记录'`);
  await clickText('.dshlib-detail-actions .dshlib-btn', 'AI 摘要');
  await waitFor(`document.querySelector('.dshlib-ai-summary-text')?.textContent.includes('预览环境的确定性 AI 摘要')`);
  const detailState = await evalJs(`({
    aiSummary: document.querySelector('.dshlib-ai-summary-text')?.textContent,
    original: document.querySelector('.dshlib-doc')?.textContent,
    generated: document.querySelector('.dshlib-ai-summary-card .dshlib-caption')?.textContent
  })`);
  assert.match(detailState.aiSummary, /预览环境的确定性 AI 摘要/);
  assert.match(detailState.original, /白鹭计划在周末/);
  assert.match(detailState.generated, /AI 摘要 · preview-local · preview-model/);
  const storedAi = await store.get(target.id);
  assert.match(storedAi.item.aiSummary.text, /预览环境的确定性 AI 摘要/);
  await browser.screenshot(join(artifacts, 'privacy-mobile-ai-summary.png'));
  await click('.dshlib-circle-btn[aria-label="返回资料列表"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-tabs'))`);

  // 5. Enable encrypted sync directory and save.
  await click('[aria-label="更多操作"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-menu'))`);
  await clickText('.dshlib-menu-item', '隐私与同步');
  await waitFor(`Boolean(document.querySelector('[data-setting="sync-enabled"]'))`);
  assert.equal(await evalJs(`document.querySelector('[data-setting="ai-enabled"]').checked`), true);
  assert.equal(await evalJs(`document.querySelector('[data-setting="sync-enabled"]').checked`), false);
  await click('[data-setting="sync-enabled"]');
  await waitFor(`Boolean(document.querySelector('[data-setting="sync-directory"]'))`);
  await setInput('[data-setting="sync-directory"]', syncDir);
  await click('[data-setting-action="save"]');
  await waitFor(`document.querySelector('.dshlib-setting-ok')?.textContent.includes('设置已保存')`);
  await waitFor(`!document.querySelector('[data-setting-action="push"]').disabled`);
  const withSync = JSON.parse(await readFile(join(stateRoot, 'settings.json'), 'utf8'));
  assert.equal(withSync.sync.enabled, true);
  assert.equal(withSync.sync.directory, await realpath(syncDir));

  // 6. Manual encrypted push: remote folder gets only ciphertext, no passphrase.
  await setInput('[data-setting="passphrase"]', PASS);
  await setInput('[data-setting="passphrase2"]', PASS);
  await click('[data-setting-action="push"]');
  await waitFor(`document.querySelector('.dshlib-setting-ok')?.textContent.includes('已备份到同步文件夹')`, 15000);
  const pushedNames = await readdir(syncDir);
  assert.equal(pushedNames.length, 1);
  assert.match(pushedNames[0], /^dsh-library-snapshot-\d{8}T\d{9}Z-[a-f0-9]{6}\.dshlsnap$/);
  const ciphertext = await readFile(join(syncDir, pushedNames[0]));
  assert.equal(ciphertext.includes(Buffer.from('白鹭计划')), false);
  assert.equal(ciphertext.includes(Buffer.from('白鹭项目记录')), false);
  assert.equal((await readFile(join(stateRoot, 'settings.json'), 'utf8')).includes(PASS), false);
  await browser.screenshot(join(artifacts, 'privacy-mobile-sync-settings.png'));

  // 7. Pull requires confirmation; rollback is written before replacing local data.
  const temporary = await store.add({ title: '拉取前本地修改', content: '仅在拉取前存在：红宝石。' });
  await setInput('[data-setting="passphrase"]', PASS);
  await click('[data-setting-action="pull"]');
  await waitFor(`Boolean(document.querySelector('[data-setting-action="confirm-pull"]'))`);
  assert.match(await evalJs(`document.querySelector('.dshlib-settings-confirm').textContent`), /替换本机资料库/);
  await click('[data-setting-action="confirm-pull"]');
  await waitFor(`document.querySelector('.dshlib-setting-ok')?.textContent.includes('已从最新备份恢复')`, 15000);
  const afterPull = await store.list();
  assert.deepEqual(afterPull.items.map(item => item.title).sort(), ['无关私人记录', '白鹭项目记录'].sort());
  await assert.rejects(() => store.get(temporary.id), err => err.code === 'not_found');
  const rollbacks = await readdir(join(stateRoot, 'rollbacks'));
  assert.equal(rollbacks.length, 1);
  assert.match(rollbacks[0], /^pre-pull-.*\.dshlsnap$/);

  await writeFile(join(artifacts, 'privacy-e2e-result.json'), JSON.stringify({
    ok: true, groups: ['default-local', 'ai-settings', 'ai-answer', 'ai-summary', 'sync-settings', 'encrypted-push', 'confirmed-pull'],
    snapshot: pushedNames[0], rollback: rollbacks[0], at: new Date().toISOString(),
  }, null, 2));
  process.stdout.write('privacy e2e: PASS (7 groups)\n');
} finally {
  if (browser) await browser.close().catch(() => {});
  if (preview && preview.exitCode === null) {
    preview.kill();
    await new Promise(resolveWait => setTimeout(resolveWait, 250));
  }
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
