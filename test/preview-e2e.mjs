/**
 * Self-contained end-to-end browser verification of the real client bundle.
 * It creates a temporary DSH_HOME + synthetic memory fixture, seeds a temp
 * library, starts its own preview server on an ephemeral port, and cleans
 * everything up. It never touches the user's real library.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchChrome } from '../scripts/cdp.mjs';
import { LibraryStore } from '../lib/store.js';
import { importMemorySeeds } from '../lib/seeds.js';

const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
let browser;
let preview;
let tempRoot;
const sleep = (ms) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));
const evalJs = (expression) => browser.evaluate(expression);
const setInput = (selector, value) => evalJs(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) throw new Error('missing input ' + ${JSON.stringify(selector)});
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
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
const waitFor = async (expression, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await evalJs(expression);
    if (last) return last;
    await sleep(100);
  }
  throw new Error('waitFor timed out: ' + expression + ' last=' + JSON.stringify(last));
};

try {
  tempRoot = await mkdtemp(join(tmpdir(), 'dsh-library-e2e-'));
  const home = join(tempRoot, 'home');
  const library = join(tempRoot, 'library');
  const skills = join(tempRoot, 'skills');
  const palaceDoc = join(tempRoot, 'palace.md');
  await mkdir(home, { recursive: true });
  await mkdir(join(skills, 'Windows'), { recursive: true });
  await mkdir(join(skills, '网络'), { recursive: true });
  await writeFile(join(home, 'USER.md'), [
    '# USER — 合成示例档案', '',
    '## 交流偏好', '- 喜欢简洁说明，先给结论，再给依据。', '- 偏好本地优先的工具和可核对的证据。', '',
    '## 项目', '- 当前在做太阳能追踪云台示例项目。', '',
  ].join('\n'));
  await writeFile(join(home, 'STATE.md'), [
    '# STATE — 合成示例工作状态', '', '## 在做的线', '- 太阳能追踪云台示例项目。', '',
    '## 待办', '- 整理传感器采购清单。', '',
    '## 变更记录', '- 2026-11-01 · 历史记录示例。', '',
  ].join('\n'));
  await writeFile(join(skills, 'README.md'), '# 技能记忆\n\n- 排障先做单变量实验。\n- 改配置前先备份。\n');
  await writeFile(join(skills, 'Windows', '桌面图标与开机自启.md'), '# 桌面图标排查\n\n桌面图标变白时检查快捷方式的 IconLocation 和 TargetPath。\n');
  await writeFile(join(skills, '网络', 'GitHub可达性绕行.md'), '# GitHub 可达性\n\n示例笔记：先确认 DNS 与 TLS，再检查代理和镜像配置。\n');
  await writeFile(palaceDoc, '# 记忆宫殿契约\n\n示例契约：先保存备份，再修改数据，保持原始资料可追溯。\n');

  const fixtureEnv = {
    DSH_HOME: home,
    DSH_LIBRARY_HOME: library,
    DSH_LIBRARY_SKILLS_ROOT: skills,
    DSH_LIBRARY_PALACE_DOC: palaceDoc,
    DSH_PREVIEW_PORT: '0',
  };
  const savedEnv = {};
  for (const key of Object.keys(fixtureEnv)) {
    savedEnv[key] = process.env[key];
    process.env[key] = fixtureEnv[key];
  }
  try {
    const store = new LibraryStore({ root: library });
    await store.init();
    const seeded = await importMemorySeeds(store);
    assert.equal(seeded.imported.length, 8);
    assert.equal(seeded.failed.length, 0);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  preview = spawn(process.execPath, [resolve('scripts/preview-server.mjs')], {
    cwd: resolve('.'), env: { ...process.env, ...fixtureEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let previewOut = '', previewErr = '';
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

  // 1. Initial recommended state at phone width.
  await browser.goto(base + '/?initial=recommended', 900);
  const initial = await evalJs(`({
    title: document.querySelector('.dshlib-title')?.textContent,
    tabs: [...document.querySelectorAll('.dshlib-tab')].map(el => el.textContent),
    cards: document.querySelectorAll('.dshlib-card').length,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
    stylePresent: Boolean(document.getElementById('dsh-library-style')),
    sidebarLabel: window.__harness.registrations.sidebar.options.label(),
    mainKey: window.__harness.registrations.main.options.key,
  })`);
  assert.equal(initial.title, '资料库');
  assert.deepEqual(initial.tabs, ['推荐', '收藏', '全部']);
  assert.equal(initial.cards, 5);
  assert.equal(initial.overflow, false);
  assert.equal(initial.stylePresent, true);
  assert.equal(initial.sidebarLabel, '资料库');
  assert.equal(initial.mainKey, 'library');
  await browser.screenshot(join(artifacts, 'preview-mobile-recommended.png'));

  // 2. Favorites empty state.
  await click('#dshlib-tab-favorites');
  await waitFor(`document.querySelector('.dshlib-empty-title')?.textContent === '保存你的收藏'`);
  const emptyFav = await evalJs(`({title:document.querySelector('.dshlib-empty-title').textContent, sub:document.querySelector('.dshlib-empty-sub').textContent})`);
  assert.equal(emptyFav.sub, '添加到收藏夹的项目会显示在此处。');
  await browser.screenshot(join(artifacts, 'preview-mobile-favorites.png'));

  // 3. Favorite first recommended card, verify in favorites, then unfavorite.
  await click('#dshlib-tab-recommended');
  await waitFor(`document.querySelectorAll('.dshlib-card').length === 5`);
  const favoriteTitle = await evalJs(`document.querySelector('.dshlib-card-title').textContent`);
  await click('.dshlib-card-star');
  await waitFor(`document.querySelector('.dshlib-toast')?.textContent === '已加入收藏'`);
  await click('#dshlib-tab-favorites');
  await waitFor(`document.querySelectorAll('.dshlib-card').length === 1`);
  assert.equal(await evalJs(`document.querySelector('.dshlib-card-title').textContent`), favoriteTitle);
  await browser.screenshot(join(artifacts, 'preview-mobile-favorites-populated.png'));
  await click('.dshlib-card-star');
  await waitFor(`document.querySelector('.dshlib-empty-title')?.textContent === '保存你的收藏'`);
  await waitFor(`!document.querySelector('.dshlib-toast')`, 5000);

  // 4. All tab has bottom add FAB.
  await click('#dshlib-tab-all');
  await waitFor(`document.querySelectorAll('.dshlib-card').length >= 8`);
  assert.equal(await evalJs(`Boolean(document.querySelector('.dshlib-fab'))`), true);
  await browser.screenshot(join(artifacts, 'preview-mobile-all.png'));

  // 5. Search across title/tags/summary/body.
  await click('#dshlib-tab-recommended');
  await setInput('.dshlib-search-input', '交流偏好');
  await waitFor(`document.querySelector('.dshlib-list-head')?.textContent.includes('找到')`);
  const search = await evalJs(`({head:document.querySelector('.dshlib-list-head').textContent, first:document.querySelector('.dshlib-card-title')?.textContent, snippet:document.querySelector('.dshlib-card-summary')?.textContent})`);
  assert.match(search.head, /找到/);
  assert.equal(search.first, '用户档案 · 稳定事实');
  assert.match(search.snippet, /简洁说明|偏好/);
  await browser.screenshot(join(artifacts, 'preview-mobile-search.png'));
  await click('.dshlib-search-clear');
  await waitFor(`document.querySelectorAll('.dshlib-card').length === 5`);

  // 6. Local extractive ask and passage navigation.
  await click('.dshlib-mode-chip');
  await waitFor(`document.querySelector('.dshlib-ask-title')?.textContent === '向资料库提问'`);
  await clickText('.dshlib-sample', '交流偏好');
  await waitFor(`document.querySelectorAll('.dshlib-passage').length >= 1`);
  const ask = await evalJs(`({title:document.querySelector('.dshlib-results-title').textContent, firstTitle:document.querySelector('.dshlib-link').textContent, text:document.querySelector('.dshlib-passage-text').textContent, note:document.querySelector('.dshlib-results-sub').textContent})`);
  assert.match(ask.title, /找到 \d+ 段相关原文/);
  assert.match(ask.firstTitle, /用户档案/);
  assert.match(ask.text, /简洁说明|偏好/);
  assert.match(ask.note, /不生成答案/);
  await browser.screenshot(join(artifacts, 'preview-mobile-ask.png'));
  await click('.dshlib-passage-open');
  await waitFor(`document.querySelector('.dshlib-detail-title')?.textContent === '用户档案 · 稳定事实'`);
  assert.equal(await evalJs(`Boolean(document.querySelector('.dshlib-passage-inline'))`), true);
  assert.match(await evalJs(`document.querySelector('.dshlib-doc').textContent`), /交流偏好/);
  await browser.screenshot(join(artifacts, 'preview-mobile-detail.png'));
  await click('.dshlib-circle-btn[aria-label="返回资料列表"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-tabs'))`);

  // 7. Add via paste dialog, open detail, delete with confirmation.
  await click('.dshlib-mode-chip'); // back to search
  await waitFor(`document.querySelector('.dshlib-search-input')?.placeholder === '资料空间内搜索'`);
  await click('#dshlib-tab-recommended');
  if (await evalJs(`Boolean(document.querySelector('.dshlib-search-clear'))`)) {
    await click('.dshlib-search-clear');
    await waitFor(`document.querySelectorAll('.dshlib-card').length === 5`);
  }
  await click('.dshlib-top-icon[aria-label="添加文件"]');
  await waitFor(`document.querySelector('.dshlib-modal-title')?.textContent === '添加文件'`);
  assert.equal(await evalJs(`document.activeElement?.closest('.dshlib-modal') !== null`), true);
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`!document.querySelector('.dshlib-modal')`);
  await click('.dshlib-top-icon[aria-label="添加文件"]');
  await waitFor(`document.querySelector('.dshlib-modal-title')?.textContent === '添加文件'`);
  await clickText('.dshlib-seg-btn', '粘贴文本');
  await setInput('.dshlib-text-input', '测试笔记 · 预览');
  await setInput('.dshlib-textarea', '这是一段用于端到端测试的本地资料。关键词：蓝色风车。');
  await setInput('.dshlib-tags-field .dshlib-text-input', '测试, 预览');
  await browser.screenshot(join(artifacts, 'preview-mobile-add.png'));
  await click('.dshlib-modal-foot .dshlib-btn-primary');
  await waitFor(`!document.querySelector('.dshlib-modal')`);
  await waitFor(`document.querySelector('.dshlib-toast')?.textContent === '已添加资料'`);
  await click('#dshlib-tab-all');
  await waitFor(`[...document.querySelectorAll('.dshlib-card-title')].some(el => el.textContent === '测试笔记 · 预览')`);
  await clickText('.dshlib-card-main', '测试笔记 · 预览');
  await waitFor(`document.querySelector('.dshlib-detail-title')?.textContent === '测试笔记 · 预览'`);
  assert.match(await evalJs(`document.querySelector('.dshlib-doc').textContent`), /蓝色风车/);
  await clickText('.dshlib-detail-actions .dshlib-btn', '删除');
  await waitFor(`document.querySelector('.dshlib-modal-title')?.textContent === '删除这篇资料？'`);
  await click('.dshlib-modal-foot .dshlib-btn-danger');
  await waitFor(`Boolean(document.querySelector('.dshlib-tabs'))`);
  await waitFor(`document.querySelector('.dshlib-toast')?.textContent === '已删除资料'`);
  assert.equal(await evalJs(`[...document.querySelectorAll('.dshlib-card-title')].some(el => el.textContent === '测试笔记 · 预览')`), false);

  // 8. Rescan fixed memories is idempotent.
  await click('[aria-label="更多操作"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-menu'))`);
  await waitFor(`document.activeElement?.getAttribute('role') === 'menuitem'`);
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`!document.querySelector('.dshlib-menu')`);
  await click('[aria-label="更多操作"]');
  await waitFor(`Boolean(document.querySelector('.dshlib-menu'))`);
  await clickText('.dshlib-menu-item', '刷新记忆');
  await waitFor(`document.querySelector('.dshlib-toast')?.textContent.includes('记忆已同步')`, 8000);
  const notice = await evalJs(`document.querySelector('.dshlib-toast').textContent`);
  assert.match(notice, /新增 0 · 更新 0 · 未变 8/);

  // 9. Desktop viewport.
  await browser.setViewport(1200, 900);
  await browser.goto(base + '/?initial=recommended', 900);
  const desktop = await evalJs(`({overflow:document.documentElement.scrollWidth>window.innerWidth,cards:document.querySelectorAll('.dshlib-card').length})`);
  assert.equal(desktop.overflow, false);
  assert.equal(desktop.cards, 5);
  await browser.screenshot(join(artifacts, 'preview-desktop.png'));

  await writeFile(join(artifacts, 'preview-e2e-result.json'), JSON.stringify({
    ok: true, checks: 9, cards: desktop.cards, notice, at: new Date().toISOString(),
  }, null, 2));
  process.stdout.write('preview e2e: PASS (9 groups)\n');
} finally {
  if (browser) await browser.close().catch(() => {});
  if (preview && preview.exitCode === null) {
    preview.kill();
    await new Promise(resolveWait => setTimeout(resolveWait, 250));
  }
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
