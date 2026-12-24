import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore } from '../lib/store.js';
import { createLibraryTools } from '../lib/tools.js';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  await store.init();
  const tools = createLibraryTools(store);
  return { store, tools, byName: Object.fromEntries(tools.map(tool => [tool.name, tool])) };
}

test('tool definitions have the raw DSH ToolDefinition shape', async (t) => {
  const { tools } = await setup(t);
  assert.deepEqual(tools.map(tool => tool.name), ['library_search', 'library_read', 'library_add', 'library_ask']);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.output.schema.type, 'string');
    const rendered = tool.output.render({}, '{"ok":true}');
    assert.deepEqual(rendered, [{ type: 'text', text: '{"ok":true}' }]);
    assert.equal(typeof tool.execute, 'function');
  }
});

test('tools search, read, ask and add work through the store', async (t) => {
  const { store, byName } = await setup(t);
  await store.add({
    title: '偏好资料', content: '# 偏好\n\n交流偏好是简洁说明，先给结论。\n\n业余时间喜欢拼装模型。',
    tags: ['偏好'], recommended: true, source: { kind: 'memory', label: '记忆' },
  });
  let result = JSON.parse(await byName.library_search.execute({ query: '我的交流偏好是什么' }, {}));
  assert.equal(result.items[0].title, '偏好资料');
  assert.equal(result.items[0].id.startsWith('doc-'), true);
  const id = result.items[0].id;
  const listed = JSON.parse(await byName.library_search.execute({ query: '*' }, {}));
  assert.equal(listed.total, 1);
  const listedEmpty = JSON.parse(await byName.library_search.execute({ query: '' }, {}));
  assert.equal(listedEmpty.items.length, 1);
  const listedSpaces = JSON.parse(await byName.library_search.execute({ query: '   ' }, {}));
  assert.equal(listedSpaces.items.length, 1);
  const read = JSON.parse(await byName.library_read.execute({ id, offset: 0, length: 5 }, {}));
  assert.equal(read.total > 5, true);
  assert.equal(read.nextOffset, 5);
  assert.equal(read.content.length, 5);
  const tail = JSON.parse(await byName.library_read.execute({ id, offset: read.total }, {}));
  assert.equal(tail.content, '');
  assert.equal(tail.nextOffset, null);
  const ask = JSON.parse(await byName.library_ask.execute({ query: '交流偏好', limit: 3 }, {}));
  assert.equal(ask.matched, true);
  assert.match(ask.passages[0].excerpt, /简洁说明/);
  const added = JSON.parse(await byName.library_add.execute({ title: '新记忆', content: '示例笔记：周末整理书架。', tags: ['记忆'] }, {}));
  assert.equal(added.saved, true);
  assert.equal(added.item.recommended, false);
  assert.equal((await store.list()).counts.all, 2);
  const derived = JSON.parse(await byName.library_add.execute({ content: '# 自动标题\n\n正文内容' }, {}));
  assert.equal(derived.item.title, '自动标题');
  assert.equal((await store.list()).counts.all, 3);
  await assert.rejects(() => byName.library_read.execute({ id: 'missing' }, {}), /不存在/);
  await assert.rejects(() => byName.library_search.execute({}, {}), /缺少参数/);
  await assert.rejects(() => byName.library_search.execute({ query: 'x', limit: 999 }, {}), /limit/);
  await assert.rejects(() => byName.library_add.execute({ content: '' }, {}), /不能为空/);
  const aborted = AbortSignal.abort();
  await assert.rejects(() => byName.library_search.execute({ query: '' }, { signal: aborted }), /abort/i);
  await assert.rejects(() => byName.library_ask.execute({ query: '偏好' }, { signal: aborted }), /abort/i);
  await assert.rejects(() => byName.library_read.execute({ id }, { signal: aborted }), /abort/i);
  await assert.rejects(() => byName.library_add.execute({ content: '不应保存' }, { signal: aborted }), /abort/i);
  assert.equal((await store.list()).counts.all, 3);
});

test('plugin apply registers route, tools and prompt and disposes cleanly', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-plugin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.DSH_LIBRARY_HOME;
  process.env.DSH_LIBRARY_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_LIBRARY_HOME;
    else process.env.DSH_LIBRARY_HOME = previous;
  });
  const { apply } = await import('../lib/index.js');
  const routes = [];
  const registeredTools = [];
  const sections = [];
  const cleanups = [];
  const fakeCtx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:51375',
      register(route) { routes.push(route); return () => { routes.pop(); }; },
    },
    tools: {
      register(tool) { registeredTools.push(tool); return () => { const index = registeredTools.indexOf(tool); if (index >= 0) registeredTools.splice(index, 1); }; },
    },
    systemPrompt: {
      section(options) { sections.push(options); return () => { const index = sections.indexOf(options); if (index >= 0) sections.splice(index, 1); }; },
    },
  };
  apply(fakeCtx, { seedMemory: false });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, '/library/api');
  assert.equal(routes[0].kind, 'exact');
  assert.equal(routes[0].auth, 'required');
  assert.equal(registeredTools.length, 4);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'library:usage');
  assert.equal(sections[0].interpolate, false);
  assert.match(sections[0].text, /library_search/);
  const handler = routes[0].handler;
  assert.equal(typeof handler, 'function');
  for (const dispose of cleanups.reverse()) dispose();
  assert.equal(routes.length, 0);
  assert.equal(registeredTools.length, 0);
  assert.equal(sections.length, 0);
});
