/**
 * Non-secret plugin preferences. Passphrases and model credentials are never
 * accepted or persisted here.
 */
import { mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { writeAtomic } from './atomic.js';
import { LibraryError } from './store.js';

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  ai: Object.freeze({
    enabled: false,
    provider: '',
    model: '',
    maxOutputTokens: 1024,
  }),
  sync: Object.freeze({
    enabled: false,
    directory: '',
    retention: 10,
  }),
  updatedAt: null,
});

export function defaultSettings() {
  return {
    version: 1,
    ai: { ...DEFAULT_SETTINGS.ai },
    sync: { ...DEFAULT_SETTINGS.sync },
    updatedAt: null,
  };
}

function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function integerInRange(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function sanitizeSettings(raw) {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const ai = raw.ai && typeof raw.ai === 'object' && !Array.isArray(raw.ai) ? raw.ai : {};
  const sync = raw.sync && typeof raw.sync === 'object' && !Array.isArray(raw.sync) ? raw.sync : {};
  return {
    version: 1,
    ai: {
      enabled: ai.enabled === true,
      provider: cleanString(ai.provider, 160),
      model: cleanString(ai.model, 240),
      maxOutputTokens: integerInRange(ai.maxOutputTokens, base.ai.maxOutputTokens, 128, 4096),
    },
    sync: {
      enabled: sync.enabled === true,
      directory: cleanString(sync.directory, 1024),
      retention: integerInRange(sync.retention, base.sync.retention, 3, 30),
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 40) : null,
  };
}

/**
 * @param {{stateRoot: string, file?: string, now?: () => string}} options
 */
export class SettingsStore {
  constructor({ stateRoot, file, now, lockWaitMs = 4000 } = {}) {
    if (!stateRoot && !file) throw new Error('SettingsStore requires stateRoot');
    this.stateRoot = stateRoot;
    this.file = file || join(stateRoot, 'settings.json');
    this.now = now ?? (() => new Date().toISOString());
    this.lockPath = `${this.file}.lock`;
    this.lockWaitMs = lockWaitMs;
    this._queue = Promise.resolve();
  }

  async _lockIsStale() {
    try {
      const info = await stat(this.lockPath);
      if (Date.now() - info.mtimeMs > 30000) return true;
      const raw = await readFile(this.lockPath, 'utf8').catch(() => '');
      let holder = null;
      try { holder = JSON.parse(raw); } catch { /* lock may be mid-write */ }
      if (holder && Number.isInteger(holder.pid) && holder.pid !== process.pid) {
        try { process.kill(holder.pid, 0); return false; } catch (error) {
          return Boolean(error && error.code === 'ESRCH');
        }
      }
      return false;
    } catch { return false; }
  }

  async _acquireLock() {
    const deadline = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        const handle = await open(this.lockPath, 'wx', 0o600);
        const payload = JSON.stringify({ pid: process.pid, at: Date.now(), token: randomBytes(6).toString('hex') });
        try { await handle.writeFile(payload); } finally { await handle.close(); }
        const current = await readFile(this.lockPath, 'utf8').catch(() => null);
        if (current !== payload) continue;
        return async () => {
          try {
            const latest = await readFile(this.lockPath, 'utf8');
            if (latest === payload) await unlink(this.lockPath);
          } catch { /* already gone */ }
        };
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        const observed = await readFile(this.lockPath, 'utf8').catch(() => null);
        if (await this._lockIsStale()) {
          const current = await readFile(this.lockPath, 'utf8').catch(() => null);
          if (current !== null && current === observed) await rm(this.lockPath, { force: true }).catch(() => {});
          continue;
        }
        if (Date.now() >= deadline) throw new LibraryError('busy', 423, '设置正在被另一个进程更新，请稍后重试');
        await new Promise(resolveDelay => setTimeout(resolveDelay, 20 + Math.floor(Math.random() * 30)));
      }
    }
  }

  async get() {
    let raw;
    try {
      const info = await stat(this.file);
      if (info.size > 1024 * 1024) throw new LibraryError('corrupt_settings', 500, '插件设置文件异常过大，请检查或移走 settings.json');
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return defaultSettings();
      if (error instanceof LibraryError) throw error;
      throw error;
    }
    try {
      return sanitizeSettings(JSON.parse(raw));
    } catch {
      throw new LibraryError('corrupt_settings', 500, '插件设置文件无法解析，请检查或移走 settings.json');
    }
  }

  async update(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new LibraryError('invalid_request', 400, '设置更新必须是对象');
    }
    const run = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const release = await this._acquireLock();
      try {
        let current;
        try { current = await this.get(); } catch (error) {
          if (error instanceof LibraryError && error.code === 'corrupt_settings') throw error;
          throw error;
        }
        const next = { ...current, ai: { ...current.ai }, sync: { ...current.sync } };
        if (patch.ai !== undefined) {
          if (!patch.ai || typeof patch.ai !== 'object' || Array.isArray(patch.ai)) {
            throw new LibraryError('invalid_request', 400, 'ai 设置必须是对象');
          }
          if (patch.ai.enabled !== undefined) {
            if (typeof patch.ai.enabled !== 'boolean') throw new LibraryError('invalid_request', 400, 'ai.enabled 必须是布尔值');
            next.ai.enabled = patch.ai.enabled;
          }
          for (const key of ['provider', 'model']) {
            if (patch.ai[key] !== undefined) {
              if (typeof patch.ai[key] !== 'string') throw new LibraryError('invalid_request', 400, `ai.${key} 必须是字符串`);
              next.ai[key] = cleanString(patch.ai[key], key === 'provider' ? 160 : 240);
            }
          }
          if (patch.ai.maxOutputTokens !== undefined) {
            if (!Number.isInteger(patch.ai.maxOutputTokens) || patch.ai.maxOutputTokens < 128 || patch.ai.maxOutputTokens > 4096) {
              throw new LibraryError('invalid_request', 400, 'ai.maxOutputTokens 必须是 128–4096 的整数');
            }
            next.ai.maxOutputTokens = patch.ai.maxOutputTokens;
          }
          if (next.ai.enabled && (!next.ai.provider || !next.ai.model)) {
            throw new LibraryError('invalid_request', 400, '启用 AI 前必须选择模型提供方和模型');
          }
        }
        if (patch.sync !== undefined) {
          if (!patch.sync || typeof patch.sync !== 'object' || Array.isArray(patch.sync)) {
            throw new LibraryError('invalid_request', 400, 'sync 设置必须是对象');
          }
          if (patch.sync.enabled !== undefined) {
            if (typeof patch.sync.enabled !== 'boolean') throw new LibraryError('invalid_request', 400, 'sync.enabled 必须是布尔值');
            next.sync.enabled = patch.sync.enabled;
          }
          if (patch.sync.directory !== undefined) {
            if (typeof patch.sync.directory !== 'string') throw new LibraryError('invalid_request', 400, 'sync.directory 必须是字符串');
            next.sync.directory = cleanString(patch.sync.directory, 1024);
          }
          if (patch.sync.retention !== undefined) {
            if (!Number.isInteger(patch.sync.retention) || patch.sync.retention < 3 || patch.sync.retention > 30) {
              throw new LibraryError('invalid_request', 400, 'sync.retention 必须是 3–30 的整数');
            }
            next.sync.retention = patch.sync.retention;
          }
          if (next.sync.enabled && !next.sync.directory) {
            throw new LibraryError('invalid_request', 400, '启用加密同步前必须设置同步目录');
          }
        }
        next.version = 1;
        next.updatedAt = this.now();
        await writeAtomic(this.file, JSON.stringify(next, null, 2) + '\n');
        return sanitizeSettings(next);
      } finally {
        await release();
      }
    };
    const pending = this._queue.then(run, run);
    this._queue = pending.then(() => undefined, () => undefined);
    return pending;
  }
}
