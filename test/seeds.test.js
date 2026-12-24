import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore } from '../lib/store.js';
import { importMemorySeeds, deriveStateSummary, memorySeedDefinitions } from '../lib/seeds.js';

test('memory seed definitions honor explicit public source overrides', () => {
  const sources = join(tmpdir(), 'synthetic-memory-sources');
  const definitions = memorySeedDefinitions({
    skillsRoot: join(sources, 'skills'),
    palaceDoc: join(sources, 'palace.md'),
    userFile: join(sources, 'profile.md'),
    stateFile: join(sources, 'status.md'),
  });
  const byKey = Object.fromEntries(definitions.map(definition => [definition.key, definition]));
  assert.equal(byKey['memory:user-profile'].path, join(sources, 'profile.md'));
  assert.equal(byKey['memory:state-current'].path, join(sources, 'status.md'));
  assert.equal(byKey['memory:state'].path, join(sources, 'status.md'));
  assert.equal(byKey['memory:skill-index'].path, join(sources, 'skills', 'README.md'));
  assert.equal(byKey['memory:skill-windows-icons'].path, join(sources, 'skills', 'Windows', '桌面图标与开机自启.md'));
  assert.equal(byKey['memory:skill-github'].path, join(sources, 'skills', '网络', 'GitHub可达性绕行.md'));
  assert.equal(byKey['memory:palace-contract'].path, join(sources, 'palace.md'));
});

test('seed import reports imported, unchanged, missing and failed separately', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-seeds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  await store.init();
  const definitions = [
    {
      key: 'test:ok', title: '正常记忆', summary: '摘要', tags: ['测试'], recommended: true, order: 1,
      content: '这是一条可以成功导入的记忆。', label: '测试',
    },
    {
      key: 'test:bad', title: '失败记忆', summary: '摘要', tags: ['测试'], recommended: true, order: 2,
      content: '坏内容\u0000', label: '测试',
    },
    {
      key: 'test:missing', title: '缺失记忆', summary: '摘要', tags: ['测试'], recommended: true, order: 3,
      path: join(root, 'does-not-exist.md'), label: '测试',
    },
  ];
  const first = await importMemorySeeds(store, definitions);
  assert.equal(first.imported.length, 1);
  assert.equal(first.updated.length, 0);
  assert.equal(first.unchanged.length, 0);
  assert.equal(first.missing.length, 1);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].key, 'test:bad');
  assert.equal((await store.list()).counts.all, 1);

  const second = await importMemorySeeds(store, definitions);
  assert.equal(second.imported.length, 0);
  assert.equal(second.unchanged.length, 1);
  assert.equal(second.missing.length, 1);
  assert.equal(second.failed.length, 1);
  assert.equal((await store.list()).counts.all, 1);
});

test('seed import updates changed inline content in place and preserves favorite', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-seeds-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  await store.init();
  const base = {
    key: 'test:update', title: '可更新记忆', summary: '摘要', tags: ['测试'],
    recommended: true, order: 1, label: '测试',
  };
  const first = await importMemorySeeds(store, [{ ...base, content: '第一版' }]);
  assert.equal(first.imported.length, 1);
  const item = (await store.list()).items[0];
  await store.setFavorite(item.id, true);
  const second = await importMemorySeeds(store, [{ ...base, content: '第二版' }]);
  assert.equal(second.updated.length, 1);
  assert.equal(second.updated[0].id, item.id);
  const full = await store.get(item.id);
  assert.equal(full.item.content, '第二版');
  assert.equal(full.item.favorite, true);
});

test('STATE.md is split into a current summary and a non-recommended history entry', async () => {
  const full = [
    '# STATE —— 开工先读',
    '',
    '## 在做的线',
    '- 温室环境监测项目',
    '',
    '## 待办',
    '- 整理设备借用清单',
    '',
    '## 变更记录',
    '',
    '- 2026-11-01 · 一条很长的旧记录。'.repeat(50),
  ].join('\n');
  const summary = deriveStateSummary(full);
  assert.match(summary, /自动提取自 STATE\.md/);
  assert.match(summary, /在做的线/);
  assert.match(summary, /待办/);
  assert.equal(summary.includes('一条很长的旧记录'), false);
  const definitions = memorySeedDefinitions();
  const current = definitions.find(definition => definition.key === 'memory:state-current');
  const history = definitions.find(definition => definition.key === 'memory:state');
  assert.equal(definitions.length, 8);
  assert.equal(current.recommended, true);
  assert.equal(current.always, true);
  assert.equal(current.transform, 'state-current');
  assert.equal(history.recommended, false);
  assert.equal(history.transform, undefined);
  const recommended = definitions.filter(definition => definition.recommended).map(definition => definition.key);
  assert.deepEqual(recommended, [
    'memory:user-profile', 'memory:state-current', 'memory:skill-index',
    'memory:skill-windows-icons', 'memory:skill-github',
  ]);
  assert.equal(definitions.find(definition => definition.key === 'memory:palace-contract').recommended, false);
  assert.equal(definitions.find(definition => definition.key === 'memory:library-launch').recommended, false);
});

test('onlyExisting startup sync adds always-migrate summary but does not resurrect deleted optional sources', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-seeds-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  await store.init();
  const optional = {
    key: 'test:optional', title: '可选记忆', summary: '摘要', tags: ['测试'],
    recommended: false, order: 1, content: '可选内容', label: '测试',
  };
  const migration = {
    key: 'test:always', title: '新增摘要', summary: '摘要', tags: ['测试'],
    recommended: true, order: 2, content: '新增摘要内容', always: true, label: '测试',
  };
  const result = await importMemorySeeds(store, [optional, migration], { onlyExisting: true });
  assert.equal(result.imported.length, 1);
  assert.equal(result.imported[0].key, 'test:always');
  assert.equal((await store.list()).counts.all, 1);
});
