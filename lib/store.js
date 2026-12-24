/**
 * Persistent local library store.
 *
 * Source of truth: <root>/library.json (metadata) + content-addressed blobs in
 * <root>/blobs/<sha256>. Writes are serialized in-process and guarded by a
 * cross-process lock file. Every manifest replacement is atomic. An interrupted
 * write can leave an orphan blob; orphan cleanup runs only while holding the
 * same write lock as manifest commits, so a blob staged by another process can
 * never be deleted before its manifest references it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, readFile, readdir, rename, rm, stat, unlink, utimes } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { summarizeText, rankDocuments, answerFromDocuments } from './text.js';

export const SCHEMA_VERSION = 1;
export const LIMITS = Object.freeze({
  maxContentBytes: 2 * 1024 * 1024,
  maxItems: 2000,
  maxTotalBytes: 64 * 1024 * 1024,
  maxTitleChars: 200,
  maxTags: 20,
  maxTagChars: 32,
  maxQueryChars: 500,
  // JSON escaping can expand a legal 2 MiB document by up to ~6x.
  maxRequestBytes: 13 * 1024 * 1024,
  maxListLimit: 100,
  lockWaitMs: 6000,
});

export class LibraryError extends Error {
  constructor(code, status, message, details = undefined) {
    super(message);
    this.name = 'LibraryError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

const delay = (ms) => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

function nowIso(clock) {
  const value = clock ? clock() : new Date().toISOString();
  return typeof value === 'string' ? value : new Date(value).toISOString();
}

function truncateCodePoints(value, max) {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function cleanTitle(value, fallback = '未命名资料') {
  let title = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) title = fallback;
  title = truncateCodePoints(title, LIMITS.maxTitleChars).trimEnd();
  return title;
}

function cleanTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new LibraryError('invalid_request', 400, 'tags 必须是字符串数组');
  const seen = new Set();
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    let tag = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!tag) continue;
    tag = truncateCodePoints(tag, LIMITS.maxTagChars);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= LIMITS.maxTags) break;
  }
  return tags;
}

/** Normalize text without changing its actual words or leading structure. */
export function normalizeContent(value) {
  if (typeof value !== 'string') throw new LibraryError('invalid_request', 400, 'content 必须是文本');
  const content = value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (content.includes('\u0000')) throw new LibraryError('unsupported_media_type', 415, '暂不支持二进制文件，请添加文本、Markdown 或代码文件');
  if (!content.trim()) throw new LibraryError('invalid_request', 400, '文件内容不能为空');
  if (Buffer.byteLength(content, 'utf8') > LIMITS.maxContentBytes) {
    throw new LibraryError('too_large', 413, `单个文件不能超过 ${Math.floor(LIMITS.maxContentBytes / 1024 / 1024)} MiB`);
  }
  return content;
}

export function detectFormat(filename, fallback = 'md') {
  const match = /\.([a-z0-9]{1,10})$/i.exec(String(filename ?? '').trim());
  if (!match) return fallback;
  const ext = match[1].toLowerCase();
  const map = { markdown: 'md', mdx: 'md', text: 'txt', yaml: 'yml', htm: 'html' };
  return map[ext] ?? ext;
}

export function titleFromFilename(filename) {
  const base = String(filename ?? '').split(/[\\/]/).pop() ?? '';
  const withoutExt = base.replace(/\.[a-z0-9]{1,10}$/i, '').trim();
  return cleanTitle(withoutExt || base || '未命名资料');
}

function textQuality(value) {
  let score = 0;
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === 0 || code === 0xfffd || code === 0xfffe || code === 0xffff) score -= 6;
    else if (code < 32 && code !== 9 && code !== 10 && code !== 13) score -= 4;
    else score += 1;
  }
  return score;
}

function decodeUtf16(buffer, encoding) {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
    return textQuality(text) > 0 ? text : null;
  } catch {
    return null;
  }
}

/** Decode text files: BOM-aware; strict UTF-8, then UTF-16 when bytes indicate it. */
export function decodeTextBuffer(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(3)); } catch { throw new LibraryError('unsupported_media_type', 415, '文件不是有效的 UTF-8 文本，未导入'); }
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    const decoded = decodeUtf16(buffer.subarray(2), 'utf-16le');
    if (decoded !== null) return decoded;
    throw new LibraryError('unsupported_media_type', 415, '文件不是有效的 UTF-16LE 文本，未导入');
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const decoded = decodeUtf16(buffer.subarray(2), 'utf-16be');
    if (decoded !== null) return decoded;
    throw new LibraryError('unsupported_media_type', 415, '文件不是有效的 UTF-16BE 文本，未导入');
  }
  if (buffer.length >= 4 && buffer.length % 2 === 0) {
    let evenZeros = 0;
    let oddZeros = 0;
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] === 0) { if (index % 2 === 0) evenZeros += 1; else oddZeros += 1; }
    }
    const zeros = evenZeros + oddZeros;
    if (zeros > buffer.length * 0.08) {
      const preferred = evenZeros >= oddZeros ? 'utf-16le' : 'utf-16be';
      const decoded = decodeUtf16(buffer, preferred);
      if (decoded !== null) return decoded.replace(/\u0000/g, '\uFFFD');
      throw new LibraryError('unsupported_media_type', 415, '文件包含二进制内容，未导入');
    }
  }
  if (buffer.includes(0)) {
    let zeros = 0;
    for (const byte of buffer) if (byte === 0) zeros += 1;
    if (zeros > buffer.length * 0.08) {
      throw new LibraryError('unsupported_media_type', 415, '文件包含二进制内容，未导入');
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\u0000/g, '\uFFFD');
  } catch { /* try BOM-less UTF-16 below */ }
  if (buffer.length >= 4 && buffer.length % 2 === 0) {
    const le = decodeUtf16(buffer, 'utf-16le');
    const be = decodeUtf16(buffer, 'utf-16be');
    if (le !== null || be !== null) {
      const chosen = le !== null && (be === null || textQuality(le) >= textQuality(be)) ? le : be;
      return chosen.replace(/\u0000/g, '\uFFFD');
    }
  }
  throw new LibraryError('unsupported_media_type', 415, '文件不是可识别的文本编码，未导入');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isWindowsTransient(error) {
  return process.platform === 'win32' && error && ['EACCES', 'EBUSY', 'EPERM'].includes(error.code);
}

async function renameWithRetry(from, to) {
  let wait = 20;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!isWindowsTransient(error) || attempt >= 8) throw error;
      await delay(wait);
      wait = Math.min(wait * 2, 200);
    }
  }
}

async function writeAtomic(target, data) {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(data);
    try { await handle.sync(); } catch { /* fsync is best-effort on Windows */ }
    await handle.close();
    handle = undefined;
    await renameWithRetry(temp, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

function publicItem(item) {
  return {
    id: item.id,
    title: item.title,
    format: item.format,
    bytes: item.bytes,
    sha256: item.sha256,
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    summary: item.summary ?? '',
    summaryKind: item.summaryKind ?? 'extract',
    favorite: Boolean(item.favorite),
    recommended: Boolean(item.recommended),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    source: {
      kind: item.source?.kind ?? 'upload',
      label: item.source?.label ?? '本地资料',
    },
    aiSummary: item.aiSummary && typeof item.aiSummary.text === 'string'
      ? {
          text: item.aiSummary.text,
          provider: item.aiSummary.provider ?? '',
          model: item.aiSummary.model ?? '',
          generatedAt: item.aiSummary.generatedAt ?? null,
        }
      : null,
  };
}

function defaultSort(a, b) {
  if (Boolean(b.recommended) !== Boolean(a.recommended)) return Number(Boolean(b.recommended)) - Number(Boolean(a.recommended));
  const ao = Number.isFinite(a.order) ? a.order : 1000;
  const bo = Number.isFinite(b.order) ? b.order : 1000;
  if (ao !== bo) return ao - bo;
  return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) || String(a.id).localeCompare(String(b.id));
}

export class LibraryStore {
  constructor({ root, now, waitMs = LIMITS.lockWaitMs, heartbeatMs = 10000 } = {}) {
    if (!root) throw new Error('LibraryStore requires a root directory');
    this.root = resolve(root);
    this.manifestPath = join(this.root, 'library.json');
    this.blobsDir = join(this.root, 'blobs');
    this.locksDir = join(this.root, 'locks');
    this.lockPath = join(this.locksDir, 'library.lock');
    this.now = now ?? (() => new Date().toISOString());
    this.waitMs = waitMs;
    this.heartbeatMs = Number.isFinite(heartbeatMs) && heartbeatMs >= 0 ? heartbeatMs : 10000;
    this._queue = Promise.resolve();
    this._initPromise = null;
    this._cache = null;
  }

  async init() {
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await mkdir(this.blobsDir, { recursive: true });
        await mkdir(this.locksDir, { recursive: true });
        return this;
      })().catch(error => {
        this._initPromise = null;
        throw error;
      });
    }
    return this._initPromise;
  }

  async _readManifest() {
    let raw;
    try {
      raw = await readFile(this.manifestPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { schemaVersion: SCHEMA_VERSION, revision: 0, updatedAt: null, items: [] };
      }
      throw error;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new LibraryError('corrupt_manifest', 500, '资料库清单无法解析，请从备份恢复 library.json');
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new LibraryError('corrupt_manifest', 500, '资料库清单结构无效');
    }
    if (!Number.isFinite(data.revision)) data.revision = 0;
    data.schemaVersion = data.schemaVersion ?? SCHEMA_VERSION;
    return data;
  }

  async _writeManifest(manifest) {
    const body = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeAtomic(this.manifestPath, body);
  }

  _blobPath(sha256) {
    if (!/^[a-f0-9]{64}$/.test(String(sha256 ?? ''))) {
      throw new LibraryError('corrupt_blob', 500, '资料内容索引无效');
    }
    const target = resolve(this.blobsDir, sha256);
    if (!target.startsWith(this.blobsDir + sep)) throw new LibraryError('corrupt_blob', 500, '资料内容路径无效');
    return target;
  }

  async _storeBlob(content, expectedSha = undefined) {
    const sha = expectedSha ?? sha256Hex(content);
    const target = this._blobPath(sha);
    try {
      const info = await stat(target);
      if (info.isFile() && info.size === Buffer.byteLength(content, 'utf8')) return sha;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    await writeAtomic(target, content);
    return sha;
  }

  async _readBlob(sha256) {
    const target = this._blobPath(sha256);
    try {
      return await readFile(target, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw new LibraryError('corrupt_blob', 500, '资料正文文件缺失，请重新导入该资料');
      }
      throw error;
    }
  }

  async _gcBlobs(manifest) {
    const referenced = new Set(manifest.items.map(item => item.sha256).filter(Boolean));
    let names = [];
    try { names = await readdir(this.blobsDir); } catch { return; }
    for (const name of names) {
      if (!/^[a-f0-9]{64}$/.test(name) || referenced.has(name)) continue;
      await rm(join(this.blobsDir, name), { force: true }).catch(() => {});
    }
  }

  async _lockIsStale() {
    try {
      const info = await stat(this.lockPath);
      const raw = await readFile(this.lockPath, 'utf8').catch(() => '');
      const age = Date.now() - info.mtimeMs;
      // A live-looking pid may have been reused by an unrelated process.
      // Writes are short and local; a lock older than two minutes is treated
      // as abandoned even when that pid currently exists.
      if (age > 120000) return true;
      let holder = null;
      try { holder = JSON.parse(raw); } catch { /* lock may be mid-write */ }
      if (holder && Number.isInteger(holder.pid) && holder.pid !== process.pid) {
        try {
          process.kill(holder.pid, 0);
          return false;
        } catch (error) {
          if (error && error.code === 'ESRCH') return true;
          return false;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  async _acquireLock() {
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      try {
        const handle = await open(this.lockPath, 'wx', 0o600);
        const payload = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomBytes(6).toString('hex') });
        try {
          await handle.writeFile(payload);
          try { await handle.sync(); } catch { /* best effort */ }
        } finally {
          await handle.close();
        }
        const current = await readFile(this.lockPath, 'utf8').catch(() => null);
        // If another process reclaimed/replaced the path between our close and
        // readback, we do NOT own that lock. Retry without deleting it.
        if (current !== payload) continue;
        let released = false;
        let lost = false;
        let heartbeatTimer = null;
        const verify = async () => {
          if (lost) throw new LibraryError('lock_lost', 409, '资料库写锁已失效，本次操作未提交，请重试');
          const latest = await readFile(this.lockPath, 'utf8').catch(() => null);
          if (latest !== payload) {
            lost = true;
            throw new LibraryError('lock_lost', 409, '资料库写锁已失效，本次操作未提交，请重试');
          }
        };
        if (this.heartbeatMs > 0) {
          heartbeatTimer = setInterval(async () => {
            if (released || lost || heartbeatTimer === null) return;
            try {
              const latest = await readFile(this.lockPath, 'utf8');
              if (latest !== payload) { lost = true; return; }
              const touch = new Date();
              await utimes(this.lockPath, touch, touch);
            } catch { lost = true; }
          }, this.heartbeatMs);
          heartbeatTimer.unref?.();
        }
        return {
          assertOwned: verify,
          release: async () => {
            if (released) return;
            released = true;
            if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
            try {
              const latest = await readFile(this.lockPath, 'utf8');
              if (latest === payload) await unlink(this.lockPath);
            } catch { /* already gone */ }
          },
        };
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        const observed = await readFile(this.lockPath, 'utf8').catch(() => null);
        if (await this._lockIsStale()) {
          const current = await readFile(this.lockPath, 'utf8').catch(() => null);
          // Only remove the exact lock we judged stale; another process may
          // have replaced it with a fresh lock in the meantime.
          if (current !== null && current === observed) await rm(this.lockPath, { force: true }).catch(() => {});
          continue;
        }
        if (Date.now() >= deadline) {
          throw new LibraryError('busy', 423, '资料库正忙，请稍后重试');
        }
        await delay(30 + Math.floor(Math.random() * 50));
      }
    }
  }

  async _change(work) {
    const run = async () => {
      await this.init();
      const lease = await this._acquireLock();
      try {
        const manifest = await this._readManifest();
        const outcome = await work(manifest);
        if (outcome && outcome.changed) {
          // Heartbeat keeps a live long operation fresh. Before committing,
          // verify we still own the lock so a stolen/stale lease cannot
          // overwrite a newer manifest from another process.
          await lease.assertOwned();
          manifest.schemaVersion = SCHEMA_VERSION;
          manifest.revision = (manifest.revision ?? 0) + 1;
          manifest.updatedAt = nowIso(this.now);
          await this._writeManifest(manifest);
          this._cache = null;
          await this._gcBlobs(manifest).catch(() => {});
        }
        return outcome ? outcome.value : undefined;
      } finally {
        await lease.release();
      }
    };
    const pending = this._queue.then(run, run);
    this._queue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  _checkExpectedRevision(manifest, expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null) return;
    if (!Number.isInteger(expectedRevision)) throw new LibraryError('invalid_request', 400, 'expectedRevision 必须是整数');
    if (manifest.revision !== expectedRevision) {
      throw new LibraryError('revision_conflict', 409, '资料库已在别处更新，请刷新后重试');
    }
  }

  /** List metadata only (no document bodies). */
  async list() {
    await this.init();
    const manifest = await this._readManifest();
    // Sort internal items first: `order` is intentionally not part of the
    // public metadata shape, but it controls recommendation ordering.
    const items = [...manifest.items].sort(defaultSort).map(publicItem);
    return {
      revision: manifest.revision ?? 0,
      updatedAt: manifest.updatedAt ?? null,
      counts: {
        all: items.length,
        recommended: items.filter(item => item.recommended).length,
        favorites: items.filter(item => item.favorite).length,
      },
      limits: {
        maxContentBytes: LIMITS.maxContentBytes,
        maxTitleChars: LIMITS.maxTitleChars,
        maxTags: LIMITS.maxTags,
      },
      items,
    };
  }

  async _findItem(manifest, id) {
    if (typeof id !== 'string' || !id.trim()) throw new LibraryError('invalid_request', 400, '缺少资料 id');
    const item = manifest.items.find(entry => entry.id === id);
    if (!item) throw new LibraryError('not_found', 404, '资料不存在或已被删除');
    return item;
  }

  /** Read one full document and its metadata. */
  async get(id) {
    await this.init();
    const manifest = await this._readManifest();
    const item = await this._findItem(manifest, id);
    let content;
    try {
      content = await this._readBlob(item.sha256);
    } catch (error) {
      // A concurrent remove can unlink an unreferenced blob between our
      // manifest read and blob read. Re-check the manifest before diagnosing
      // corruption, so callers see 404 rather than a bogus "re-import" error.
      if (error instanceof LibraryError && error.code === 'corrupt_blob') {
        const latest = await this._readManifest();
        if (!latest.items.some(entry => entry.id === id)) throw new LibraryError('not_found', 404, '资料不存在或已被删除');
      }
      throw error;
    }
    return { revision: manifest.revision ?? 0, item: { ...publicItem(item), content } };
  }

  /** Whether a fixed import source has already been added (used by rescan status). */
  async hasSource(key) {
    if (!key) return false;
    await this.init();
    const manifest = await this._readManifest();
    return manifest.items.some(item => item.source?.key === key);
  }

  /**
   * Add an uploaded/pasted document or upsert a fixed memory source.
   * `source.key` makes repeated imports idempotent and preserves favorite state.
   */
  async add(input = {}) {
    const content = normalizeContent(input.content);
    const sha256 = sha256Hex(content);
    const bytes = Buffer.byteLength(content, 'utf8');
    const fallbackTitle = input.filename ? titleFromFilename(input.filename) : '未命名资料';
    const title = cleanTitle(input.title ?? fallbackTitle, fallbackTitle);
    const tags = cleanTags(input.tags);
    const explicitFormat = typeof input.format === 'string' ? input.format.trim().toLowerCase() : '';
    const format = /^[a-z0-9]{1,10}$/.test(explicitFormat)
      ? explicitFormat : detectFormat(input.filename ?? input.title ?? '', 'md');
    const sourceKind = ['memory', 'upload', 'paste', 'note'].includes(input.source?.kind) ? input.source.kind : 'paste';
    const sourceKey = typeof input.source?.key === 'string' && input.source.key.trim() ? input.source.key.trim().slice(0, 300) : undefined;
    const sourceLabel = cleanTitle(input.source?.label ?? (sourceKind === 'memory' ? '记忆文件' : sourceKind === 'upload' ? '上传文件' : '资料笔记'), '本地资料');
    const requestId = typeof input.clientRequestId === 'string' && input.clientRequestId.trim()
      ? input.clientRequestId.trim().slice(0, 120) : undefined;
    const order = Number.isFinite(input.order) ? input.order : undefined;
    const curatedSummary = typeof input.summary === 'string' && input.summary.trim()
      ? cleanTitle(input.summary, '') : '';
    const summaryKind = curatedSummary ? 'curated' : 'extract';

    return this._change(async (manifest) => {
      if (requestId) {
        const duplicate = manifest.items.find(item => item.requestId === requestId);
        if (duplicate) return { changed: false, value: publicItem(duplicate) };
      }
      let existing = null;
      if (sourceKey) existing = manifest.items.find(item => item.source?.key === sourceKey) ?? null;
      if (!existing) {
        const totalBytes = manifest.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
        if (manifest.items.length >= LIMITS.maxItems) {
          throw new LibraryError('limit_exceeded', 413, `资料库最多保存 ${LIMITS.maxItems} 篇资料`);
        }
        if (totalBytes + bytes > LIMITS.maxTotalBytes) {
          throw new LibraryError('limit_exceeded', 413, '资料库总容量已达上限');
        }
      }

      if (existing) {
        const nextSummary = curatedSummary || (existing.sha256 === sha256 && existing.title === title
          ? existing.summary : summarizeText(content, { title, maxLength: 240 }));
        const nextRecommended = typeof input.recommended === 'boolean' ? input.recommended : Boolean(existing.recommended);
        const nextOrder = order ?? existing.order;
        const nextSourceLabel = sourceLabel;
        const nextFormat = format;
        const unchanged = existing.sha256 === sha256 && existing.title === title
          && existing.summary === nextSummary && existing.summaryKind === summaryKind
          && JSON.stringify(existing.tags) === JSON.stringify(tags)
          && Boolean(existing.recommended) === Boolean(nextRecommended)
          && existing.order === nextOrder && existing.source?.label === nextSourceLabel
          && existing.format === nextFormat;
        if (unchanged) return { changed: false, value: publicItem(existing) };
        if (existing.sha256 !== sha256) {
          const oldBytes = existing.bytes ?? 0;
          const totalBytes = manifest.items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
          if (totalBytes - oldBytes + bytes > LIMITS.maxTotalBytes) {
            throw new LibraryError('limit_exceeded', 413, '资料库总容量已达上限');
          }
          await this._storeBlob(content, sha256);
        }
        // A generated summary describes one exact content revision. When a
        // fixed memory source changes, keep the original summary logic but do
        // not leave an AI summary attached to different text.
        if (existing.sha256 !== sha256) delete existing.aiSummary;
        Object.assign(existing, {
          title, format: nextFormat, sha256, bytes, tags, summary: nextSummary, summaryKind,
          recommended: nextRecommended, order: nextOrder,
          source: { kind: sourceKind, key: sourceKey, label: nextSourceLabel },
          requestId: requestId ?? existing.requestId,
          updatedAt: nowIso(this.now),
        });
        return { changed: true, value: publicItem(existing) };
      }

      await this._storeBlob(content, sha256);
      let id;
      do {
        id = `doc-${randomBytes(8).toString('hex')}`;
      } while (manifest.items.some(item => item.id === id));
      const timestamp = nowIso(this.now);
      const summary = curatedSummary || summarizeText(content, { title, maxLength: 240 });
      const item = {
        id,
        title,
        format,
        sha256,
        bytes,
        tags,
        summary,
        summaryKind,
        favorite: Boolean(input.favorite),
        recommended: Boolean(input.recommended),
        order,
        createdAt: timestamp,
        updatedAt: timestamp,
        source: { kind: sourceKind, label: sourceLabel, ...(sourceKey ? { key: sourceKey } : {}) },
        ...(requestId ? { requestId } : {}),
      };
      manifest.items.push(item);
      return { changed: true, value: publicItem(item) };
    });
  }

  async setFavorite(id, favorite, expectedRevision = undefined) {
    if (typeof favorite !== 'boolean') throw new LibraryError('invalid_request', 400, 'favorite 必须是布尔值');
    return this._change(async (manifest) => {
      const item = await this._findItem(manifest, id);
      if (Boolean(item.favorite) === favorite) {
        return { changed: false, value: { ...publicItem(item), revision: manifest.revision ?? 0 } };
      }
      this._checkExpectedRevision(manifest, expectedRevision);
      item.favorite = favorite;
      item.updatedAt = nowIso(this.now);
      return { changed: true, value: { ...publicItem(item), revision: (manifest.revision ?? 0) + 1 } };
    });
  }

  async remove(id, expectedRevision = undefined) {
    return this._change(async (manifest) => {
      this._checkExpectedRevision(manifest, expectedRevision);
      const index = manifest.items.findIndex(item => item.id === id);
      if (index < 0) throw new LibraryError('not_found', 404, '资料不存在或已被删除');
      const [removed] = manifest.items.splice(index, 1);
      return { changed: true, value: { id: removed.id, title: removed.title, revision: (manifest.revision ?? 0) + 1 } };
    });
  }

  async setAiSummary(id, input = {}) {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new LibraryError('invalid_request', 400, 'AI 摘要不能为空');
    if (Array.from(text).length > 8000) throw new LibraryError('too_large', 413, 'AI 摘要过长');
    const provider = typeof input.provider === 'string' ? input.provider.slice(0, 160) : '';
    const model = typeof input.model === 'string' ? input.model.slice(0, 240) : '';
    const expectedSha256 = typeof input.expectedSha256 === 'string' ? input.expectedSha256 : null;
    return this._change(async (manifest) => {
      const item = await this._findItem(manifest, id);
      if (expectedSha256 && item.sha256 !== expectedSha256) {
        throw new LibraryError('content_changed', 409, '资料正文已更新，本次 AI 摘要已丢弃');
      }
      if (item.aiSummary && item.aiSummary.text === text && item.aiSummary.provider === provider && item.aiSummary.model === model) {
        return { changed: false, value: publicItem(item) };
      }
      item.aiSummary = { text, provider, model, generatedAt: nowIso(this.now) };
      item.updatedAt = nowIso(this.now);
      return { changed: true, value: publicItem(item) };
    });
  }

  /** Validate a decrypted snapshot without touching the live library. */
  validateSnapshot(snapshot) {
    const manifest = snapshot && snapshot.manifest;
    const blobs = snapshot && snapshot.blobs;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.items) || !Array.isArray(blobs)) {
      throw new LibraryError('invalid_snapshot', 400, '快照清单结构无效');
    }
    if (manifest.items.length > LIMITS.maxItems) throw new LibraryError('invalid_snapshot', 400, '快照资料数量超过上限');
    const blobMap = new Map();
    for (const blob of blobs) {
      if (!blob || typeof blob !== 'object' || !/^[a-f0-9]{64}$/.test(String(blob.sha256 ?? '')) || !Buffer.isBuffer(blob.data)) {
        throw new LibraryError('invalid_snapshot', 400, '快照正文条目无效');
      }
      if (blobMap.has(blob.sha256)) throw new LibraryError('invalid_snapshot', 400, '快照包含重复正文索引');
      if (blob.data.length > LIMITS.maxContentBytes) throw new LibraryError('invalid_snapshot', 400, '快照单个正文超过限制');
      const actual = createHash('sha256').update(blob.data).digest('hex');
      if (actual !== blob.sha256) throw new LibraryError('invalid_snapshot', 400, '快照正文字节校验失败');
      blobMap.set(blob.sha256, blob.data);
    }
    const ids = new Set();
    const referenced = new Set();
    let totalBytes = 0;
    const items = manifest.items.map(raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LibraryError('invalid_snapshot', 400, '快照资料条目无效');
      if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 160 || ids.has(raw.id)) {
        throw new LibraryError('invalid_snapshot', 400, '快照资料 ID 无效或重复');
      }
      ids.add(raw.id);
      if (!/^[a-f0-9]{64}$/.test(String(raw.sha256 ?? '')) || !Number.isInteger(raw.bytes) || raw.bytes < 0 || raw.bytes > LIMITS.maxContentBytes) {
        throw new LibraryError('invalid_snapshot', 400, '快照资料正文索引无效');
      }
      const data = blobMap.get(raw.sha256);
      if (!data || data.length !== raw.bytes) throw new LibraryError('invalid_snapshot', 400, '快照缺少正文或字节数不一致');
      totalBytes += raw.bytes;
      if (totalBytes > LIMITS.maxTotalBytes) throw new LibraryError('invalid_snapshot', 400, '快照总正文超过资料库容量上限');
      referenced.add(raw.sha256);
      return JSON.parse(JSON.stringify(raw));
    });
    const revision = Number.isInteger(manifest.revision) && manifest.revision >= 0 ? manifest.revision : 0;
    const updatedAt = typeof manifest.updatedAt === 'string' ? manifest.updatedAt.slice(0, 50) : null;
    return {
      manifest: { schemaVersion: SCHEMA_VERSION, revision, updatedAt, items },
      blobs: [...referenced].map(sha256 => ({ sha256, data: blobMap.get(sha256) })),
    };
  }

  async _snapshotFromManifest(manifest) {
    const blobs = [];
    const seen = new Set();
    for (const item of manifest.items) {
      if (!seen.has(item.sha256)) {
        const data = await readFile(this._blobPath(item.sha256));
        const actual = createHash('sha256').update(data).digest('hex');
        if (actual !== item.sha256 || data.length !== item.bytes) {
          throw new LibraryError('corrupt_blob', 500, '资料正文校验失败，请先修复后再同步');
        }
        blobs.push({ sha256: item.sha256, data });
        seen.add(item.sha256);
      }
    }
    return {
      manifest: {
        schemaVersion: SCHEMA_VERSION,
        revision: manifest.revision ?? 0,
        updatedAt: manifest.updatedAt ?? null,
        items: JSON.parse(JSON.stringify(manifest.items)),
      },
      blobs,
    };
  }

  /** Consistent, verified snapshot for encrypted backup/sync. */
  async exportSnapshot() {
    return this._change(async manifest => ({ changed: false, value: await this._snapshotFromManifest(manifest) }));
  }

  /**
   * Replace the local library with a validated snapshot. All new blobs are
   * written while holding the cross-process write lock, then the manifest is
   * atomically replaced; a failure before that leaves the old manifest intact.
   */
  async restoreSnapshot(snapshot, { beforeReplace } = {}) {
    const normalized = this.validateSnapshot(snapshot);
    return this._change(async (manifest) => {
      if (typeof beforeReplace === 'function') {
        await beforeReplace(await this._snapshotFromManifest(manifest));
      }
      for (const blob of normalized.blobs) {
        await writeAtomic(this._blobPath(blob.sha256), blob.data);
      }
      manifest.schemaVersion = normalized.manifest.schemaVersion;
      manifest.revision = normalized.manifest.revision;
      manifest.updatedAt = normalized.manifest.updatedAt;
      manifest.items = normalized.manifest.items;
      return {
        changed: true,
        value: { revision: (manifest.revision ?? 0) + 1, count: normalized.manifest.items.length },
      };
    });
  }

  async _loadIndex() {
    await this.init();
    const manifest = await this._readManifest();
    if (this._cache && this._cache.revision === manifest.revision && this._cache.manifest === manifest) return this._cache;
    if (this._cache && this._cache.revision === manifest.revision && this._cache.manifest.updatedAt === manifest.updatedAt
      && this._cache.manifest.items.length === manifest.items.length) {
      return this._cache;
    }
    const items = [];
    for (const meta of manifest.items) {
      let content = '';
      try { content = await this._readBlob(meta.sha256); } catch { /* missing blob is skipped by search */ }
      items.push({ meta, content });
    }
    const cache = { revision: manifest.revision ?? 0, manifest, items };
    this._cache = cache;
    return cache;
  }

  _filterPool(pool, scope = 'all', favoriteOnly = false) {
    if (scope === 'recommended') return pool.filter(item => item.meta.recommended);
    if (scope === 'favorites' || favoriteOnly) return pool.filter(item => item.meta.favorite);
    return pool;
  }

  /** Search title/tags/summary/body. Empty query lists the chosen scope. */
  async search(query = '', { limit = 20, scope = 'all', favoriteOnly = false } = {}) {
    const q = String(query ?? '').trim();
    if (q.length > LIMITS.maxQueryChars) throw new LibraryError('invalid_request', 400, `查询不能超过 ${LIMITS.maxQueryChars} 字`);
    if (!['all', 'recommended', 'favorites'].includes(scope)) throw new LibraryError('invalid_request', 400, 'scope 无效');
    const safeLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 20, LIMITS.maxListLimit));
    const { manifest, items } = await this._loadIndex();
    const pool = this._filterPool(items, scope, favoriteOnly);
    if (!q) {
      const sorted = pool.map(item => item.meta).sort(defaultSort).slice(0, safeLimit);
      return {
        query: q,
        scope,
        total: pool.length,
        matchedCount: pool.length,
        revision: manifest.revision ?? 0,
        items: sorted.map(meta => ({ ...publicItem(meta), score: 0, snippet: meta.summary ?? '' })),
      };
    }
    const allMatches = rankDocuments(pool, q);
    const ranked = allMatches.slice(0, safeLimit);
    return {
      query: q,
      scope,
      total: pool.length,
      matchedCount: allMatches.length,
      revision: manifest.revision ?? 0,
      items: ranked.map(match => ({
        ...publicItem(match.item.meta),
        score: match.score,
        snippet: match.snippet,
      })),
    };
  }

  /** Return cited original passages; never generates synthetic answer prose. */
  async ask(query, { limit = 5, scope = 'all', favoriteOnly = false } = {}) {
    const q = String(query ?? '').trim();
    if (!q) throw new LibraryError('invalid_request', 400, '请输入要检索的问题');
    if (q.length > LIMITS.maxQueryChars) throw new LibraryError('invalid_request', 400, `问题不能超过 ${LIMITS.maxQueryChars} 字`);
    if (!['all', 'recommended', 'favorites'].includes(scope)) throw new LibraryError('invalid_request', 400, 'scope 无效');
    const safeLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 5, 8));
    const { manifest, items } = await this._loadIndex();
    const pool = this._filterPool(items, scope, favoriteOnly);
    const result = answerFromDocuments(pool, q, { limit: safeLimit });
    return { ...result, scope, revision: manifest.revision ?? 0 };
  }
}
