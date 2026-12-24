#!/usr/bin/env node
/**
 * Local preview for the real client bundle. Serves the harness, the genuine
 * /library/api handler and the seeded library (DSH_LIBRARY_HOME or default
 * ~/.dsh/library). Preview-only; not part of the DSH host entry.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLibraryHandler } from '../lib/http.js';
import { LibraryStore } from '../lib/store.js';
import { SettingsStore } from '../lib/settings.js';
import { LibraryAiService } from '../lib/ai.js';
import { SyncService } from '../lib/sync.js';
import { previewAdmissionError } from './preview-guard.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const projectRoot = resolve(here, '..');

function libraryRoot() {
  const direct = process.env.DSH_LIBRARY_HOME?.trim();
  if (direct) return resolve(direct);
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(dshHome, 'library');
}

async function buildHarness() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    throw new Error('预览需要 devDependencies：请先在项目目录运行 pnpm install');
  }
  const outfile = join(projectRoot, 'test', 'harness.bundle.js');
  await esbuild.build({
    entryPoints: [join(projectRoot, 'test', 'harness.js')],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome120'],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'error',
  });
  return outfile;
}

const bundlePath = await buildHarness();
const store = new LibraryStore({ root: libraryRoot() });
await store.init();
const stateRoot = process.env.DSH_LIBRARY_STATE_HOME?.trim()
  || join(dirname(store.root), `${basename(store.root)}-state`);
const settingsStore = new SettingsStore({ stateRoot });
const previewLlm = process.env.DSH_PREVIEW_FAKE_AI === '1' ? {
  listProviders() { return [{ id: 'preview-local', name: '预览本地模型' }]; },
  async listModels() { return [{ id: 'preview-model', name: 'Preview Model' }]; },
  async *stream(options) {
    const prompt = options.messages?.[0]?.content?.[0]?.text || '';
    const reply = prompt.includes('请生成摘要')
      ? '**总览**：这是预览环境的确定性 AI 摘要。\n- 要点来自当前资料的可验证原文。'
      : '这是预览环境的确定性 AI 回答 [1]。';
    for (const piece of reply.match(/.{1,8}/gu) || []) yield { type: 'text-delta', index: 0, text: piece };
    yield { type: 'finish', reason: { kind: 'stop' } };
  },
} : null;
const apiHandler = createLibraryHandler(store, {
  storageLabel: process.env.DSH_LIBRARY_HOME ? '自定义本地目录（预览）' : '~/.dsh/library（本机默认目录）',
  settingsStore,
  aiService: new LibraryAiService({ store, settingsStore, llm: previewLlm }),
  syncService: new SyncService({ store, settingsStore, stateRoot }),
});
const port = Number(process.env.DSH_PREVIEW_PORT || 0);
const host = '127.0.0.1';
let actualPort = port;

const server = createServer(async (req, res) => {
  try {
    const denied = previewAdmissionError(req.headers, actualPort);
    if (denied) {
      res.writeHead(denied.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(denied.message);
      return;
    }
    const url = new URL(req.url || '/', `http://${host}`);
    if (url.pathname === '/library/api') {
      await apiHandler(req, res, { preview: true, principal: { kind: 'owner' } });
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<title>资料库 · 预览</title>',
        '<style>',
        'html,body{margin:0;height:100%;background:#eef1f5;overflow:hidden}',
        '#root{width:100%;height:100%;display:flex}',
        '#root > section{flex:1 1 auto;height:100%;min-height:0}',
        '</style></head><body><div id="root"></div><script src="/harness.js"></script></body></html>',
      ].join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (url.pathname === '/harness.js') {
      const source = await readFile(bundlePath);
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(source);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (error) {
    console.error('[preview]', error instanceof Error ? error.stack : error);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('preview server error');
  }
});

await new Promise(resolveListen => server.listen(port, host, resolveListen));
const address = server.address();
actualPort = typeof address === 'object' && address ? address.port : port;
process.stdout.write(`资料库预览：http://${host}:${actualPort}/\n`);
process.stdout.write(`数据目录：${store.root}\n`);
