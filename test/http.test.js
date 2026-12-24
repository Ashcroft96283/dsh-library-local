import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore } from '../lib/store.js';
import { createLibraryHandler } from '../lib/http.js';

async function startHttp(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  await store.init();
  const handler = createLibraryHandler(store, { storageLabel: '测试资料目录' });
  const ownerPeer = { principal: { kind: 'owner' } };
  const server = createServer((req, res) => handler(req, res, ownerPeer));
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const json = async (method, path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* invalid json stays null */ }
    return { response, data, text };
  };
  return { store, base, json };
}

test('GET list and item; missing id returns JSON 404', async (t) => {
  const { json, store } = await startHttp(t);
  let res = await json('GET', '/library/api');
  assert.equal(res.response.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.items.length, 0);
  assert.equal(res.data.storageLabel, '测试资料目录');
  assert.equal(res.response.headers.get('cache-control'), 'no-store');
  assert.equal(res.response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.response.headers.get('access-control-allow-origin'), null);
  const item = await store.add({ title: '测试资料', content: '正文关键词：青苹果' });
  res = await json('GET', '/library/api?id=' + encodeURIComponent(item.id));
  assert.equal(res.response.status, 200);
  assert.match(res.data.item.content, /青苹果/);
  assert.equal(JSON.stringify(res.data).includes(store.root), false);
  res = await json('GET', '/library/api?id=missing');
  assert.equal(res.response.status, 404);
  assert.equal(res.data.error.code, 'not_found');
});

test('POST add/search/favorite/delete and validation errors', async (t) => {
  const { json, base } = await startHttp(t);
  let res = await json('POST', '/library/api', { action: 'add', title: '测试文档', content: '检索关键词：蓝鲸计划。', tags: ['测试'] }, { origin: base });
  assert.equal(res.response.status, 201);
  assert.equal(res.data.ok, true);
  const item = res.data.item;
  res = await json('POST', '/library/api', { action: 'search', query: '蓝鲸计划' });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.items[0].id, item.id);
  const rev = res.data.revision;
  res = await json('POST', '/library/api', { action: 'favorite', id: item.id, favorite: true, expectedRevision: rev }, { origin: base });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.item.favorite, true);
  res = await json('POST', '/library/api', { action: 'favorite', id: item.id, favorite: false, expectedRevision: rev + 9 });
  assert.equal(res.response.status, 409);
  res = await json('POST', '/library/api', { action: 'ask', query: '蓝鲸计划是什么' });
  assert.equal(res.response.status, 200);
  assert.equal(res.data.matched, true);
  res = await json('POST', '/library/api', { action: 'delete', id: item.id, expectedRevision: rev + 1 }, { origin: base });
  assert.equal(res.response.status, 200);
  res = await json('POST', '/library/api', { action: 'delete', id: item.id });
  assert.equal(res.response.status, 404);
  res = await json('POST', '/library/api', { action: 'nope' });
  assert.equal(res.response.status, 400);
  assert.equal(res.data.error.code, 'invalid_request');
});

test('HTTP bridge enforces JSON, method, origin and size guards', async (t) => {
  const { json, base } = await startHttp(t);
  let res = await json('POST', '/library/api', { action: 'add', content: 'x' }, { 'content-type': 'text/plain' });
  assert.equal(res.response.status, 415);
  res = await json('POST', '/library/api', '{broken', { origin: base });
  assert.equal(res.response.status, 400);
  assert.equal(res.data.error.code, 'invalid_json');
  res = await json('POST', '/library/api', { action: 'search', query: 'x' }, { 'sec-fetch-site': 'cross-site' });
  assert.equal(res.response.status, 403);
  // DSH's connection layer owns Host/Origin/trustedHosts admission. A
  // legitimate reverse-proxied request can carry a public Origin even when
  // Host was rewritten upstream; the handler must not reject it on its own.
  res = await json('POST', '/library/api', { action: 'search', query: 'x' }, { origin: 'https://public.example' });
  assert.equal(res.response.status, 200);
  res = await fetch(base + '/library/api', { method: 'PUT' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET, POST');
  res = await json('POST', '/library/api', '[]', { origin: base });
  assert.equal(res.response.status, 400);
  res = await json('POST', '/library/api', { action: 'add', content: 'a'.repeat(2 * 1024 * 1024 + 10) }, { origin: base });
  assert.equal(res.response.status, 413);
  const after = await json('GET', '/library/api');
  assert.equal(after.data.items.length, 0);
});

test('only owner peers are admitted, for reads and writes alike', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-library-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LibraryStore({ root });
  const handler = createLibraryHandler(store);
  let peer = { principal: { kind: 'guest' } };
  const server = createServer((req, res) => handler(req, res, peer));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let response = await fetch(base + '/library/api');
  assert.equal(response.status, 403);
  response = await fetch(base + '/library/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'rescan' }),
  });
  assert.equal(response.status, 403);
  peer = { principal: { kind: 'owner' } };
  response = await fetch(base + '/library/api');
  assert.equal(response.status, 200);
});
