#!/usr/bin/env node
/**
 * Import/update the fixed memory sources into $DSH_HOME/library
 * (override with DSH_LIBRARY_HOME). Idempotent: safe to run repeatedly.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { LibraryStore } from '../lib/store.js';
import { importMemorySeeds } from '../lib/seeds.js';

function rootFromEnv() {
  const direct = process.env.DSH_LIBRARY_HOME?.trim();
  if (direct) return resolve(direct);
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(dshHome, 'library');
}

const root = rootFromEnv();
const store = new LibraryStore({ root });
await store.init();
const result = await importMemorySeeds(store);
const snapshot = await store.list();

process.stdout.write(`资料库：${root}\n`);
process.stdout.write(`共 ${snapshot.counts.all} 篇（推荐 ${snapshot.counts.recommended}），revision=${snapshot.revision}\n`);
process.stdout.write(`本次：新增 ${result.imported.length}，更新 ${result.updated.length}，未变 ${result.unchanged.length}，缺失 ${result.missing.length}，失败 ${result.failed.length}\n`);
for (const item of [...result.imported, ...result.updated]) {
  process.stdout.write(`- ${item.title}  [${item.id}]\n`);
}
for (const item of result.missing) {
  process.stdout.write(`- 跳过缺失：${item.label}\n`);
}
for (const item of result.failed) {
  process.stdout.write(`- 失败：${item.label} — ${item.error}\n`);
}
if (result.failed.length) process.exitCode = 1;
