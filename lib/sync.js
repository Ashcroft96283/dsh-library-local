/**
 * Opt-in end-to-end encrypted snapshot sync.
 *
 * The plugin never talks to a sync service here. It writes a passphrase-
 * encrypted snapshot into a directory the user already syncs with a client of
 * their choice (OneDrive, Google Drive, Syncthing, a NAS share, …), and can
 * restore the latest snapshot. Only ciphertext, KDF parameters and an IV are
 * stored remotely; the passphrase is never persisted or returned.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as gzipCallback, gunzip as gunzipCallback } from 'node:zlib';
import { lstat, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { writeAtomic } from './atomic.js';
import { LibraryError } from './store.js';

const scrypt = promisify(scryptCallback);
const gzip = promisify(gzipCallback);
const gunzip = promisify(gunzipCallback);

export const SNAPSHOT_MAGIC = Buffer.from('DSHLIB01', 'ascii');
export const ENVELOPE_FORMAT = 'dsh-library-encrypted-snapshot';
export const SNAPSHOT_FORMAT = 'dsh-library-snapshot';
export const SNAPSHOT_VERSION = 1;
export const SCRYPT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1, keyLen: 32, saltBytes: 16, maxmem: 128 * 1024 * 1024 });
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_PLAINTEXT_BYTES = 128 * 1024 * 1024;
export const MAX_SNAPSHOT_FILE_BYTES = 180 * 1024 * 1024;
export const SNAPSHOT_NAME_RE = /^dsh-library-snapshot-(\d{8}T\d{9}Z)-[a-f0-9]{6}\.dshlsnap$/;

export function snapshotNameMatchesCreatedAt(name, createdAt) {
  const match = SNAPSHOT_NAME_RE.exec(String(name ?? ''));
  if (!match || typeof createdAt !== 'string') return false;
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return false;
  return date.toISOString().replace(/[-:.]/g, '') === match[1];
}

export function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string') throw new LibraryError('invalid_request', 400, '同步口令必须是字符串');
  if (passphrase.length < 8) throw new LibraryError('invalid_request', 400, '同步口令至少需要 8 个字符');
  if (passphrase.length > 1024) throw new LibraryError('invalid_request', 400, '同步口令过长');
  if (!passphrase.trim()) throw new LibraryError('invalid_request', 400, '同步口令不能全部是空白');
  return passphrase;
}

function decodeBase64Strict(value, expectedBytes) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new LibraryError('invalid_snapshot', 400, '加密快照头部无效');
  }
  const decoded = Buffer.from(value, 'base64');
  if (expectedBytes !== undefined && decoded.length !== expectedBytes) {
    throw new LibraryError('invalid_snapshot', 400, '加密快照头部参数长度无效');
  }
  return decoded;
}

function snapshotPayload(snapshot, createdAt) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.manifest || !Array.isArray(snapshot.blobs)) {
    throw new LibraryError('invalid_snapshot', 500, '无法序列化资料库快照');
  }
  return JSON.stringify({
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    createdAt,
    manifest: snapshot.manifest,
    blobs: snapshot.blobs.map(blob => ({ sha256: blob.sha256, data: Buffer.from(blob.data).toString('base64') })),
  });
}

export async function encryptSnapshot(snapshot, passphrase, { createdAt = new Date().toISOString() } = {}) {
  validatePassphrase(passphrase);
  const salt = randomBytes(SCRYPT_PARAMS.saltBytes);
  const iv = randomBytes(IV_BYTES);
  const header = {
    format: ENVELOPE_FORMAT,
    version: SNAPSHOT_VERSION,
    kdf: { name: 'scrypt', N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64') },
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  if (headerBytes.length > MAX_HEADER_BYTES) throw new LibraryError('invalid_snapshot', 500, '加密快照头部过大');
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(headerBytes.length, 0);
  const aad = Buffer.concat([SNAPSHOT_MAGIC, lengthBytes, headerBytes]);
  const plain = Buffer.from(snapshotPayload(snapshot, createdAt), 'utf8');
  if (plain.length > MAX_PLAINTEXT_BYTES) throw new LibraryError('too_large', 413, '资料库快照超过加密上限');
  const compressed = await gzip(plain, { level: 6 });
  const key = await scrypt(passphrase, salt, SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, maxmem: SCRYPT_PARAMS.maxmem,
  });
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([aad, ciphertext, tag]);
  } finally {
    key.fill(0);
  }
}

function parseEnvelope(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < SNAPSHOT_MAGIC.length + 4 + 2 + TAG_BYTES) {
    throw new LibraryError('invalid_snapshot', 400, '加密快照文件过短或格式无效');
  }
  if (!buffer.subarray(0, SNAPSHOT_MAGIC.length).equals(SNAPSHOT_MAGIC)) {
    throw new LibraryError('invalid_snapshot', 400, '不是资料库加密快照文件');
  }
  const offset = SNAPSHOT_MAGIC.length;
  const headerLength = buffer.readUInt32BE(offset);
  if (headerLength < 2 || headerLength > MAX_HEADER_BYTES) throw new LibraryError('invalid_snapshot', 400, '加密快照头部长度无效');
  const aadEnd = offset + 4 + headerLength;
  if (aadEnd + TAG_BYTES > buffer.length) throw new LibraryError('invalid_snapshot', 400, '加密快照数据不完整');
  let header;
  try {
    header = JSON.parse(buffer.subarray(offset + 4, aadEnd).toString('utf8'));
  } catch {
    throw new LibraryError('invalid_snapshot', 400, '加密快照头部无法解析');
  }
  if (!header || typeof header !== 'object' || header.format !== ENVELOPE_FORMAT || header.version !== SNAPSHOT_VERSION) {
    throw new LibraryError('invalid_snapshot', 400, '不支持的加密快照版本');
  }
  const kdf = header.kdf || {};
  const cipher = header.cipher || {};
  if (kdf.name !== 'scrypt' || kdf.N !== SCRYPT_PARAMS.N || kdf.r !== SCRYPT_PARAMS.r || kdf.p !== SCRYPT_PARAMS.p) {
    throw new LibraryError('invalid_snapshot', 400, '不支持的密钥派生参数');
  }
  if (cipher.name !== 'aes-256-gcm') throw new LibraryError('invalid_snapshot', 400, '不支持的加密算法');
  const salt = decodeBase64Strict(kdf.salt, SCRYPT_PARAMS.saltBytes);
  const iv = decodeBase64Strict(cipher.iv, IV_BYTES);
  return {
    aad: buffer.subarray(0, aadEnd),
    salt,
    iv,
    ciphertext: buffer.subarray(aadEnd, buffer.length - TAG_BYTES),
    tag: buffer.subarray(buffer.length - TAG_BYTES),
  };
}

function decodeSnapshotPayload(raw) {
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch {
    throw new LibraryError('invalid_snapshot', 400, '解密后的资料库快照格式无效');
  }
  if (!parsed || parsed.format !== SNAPSHOT_FORMAT || parsed.version !== SNAPSHOT_VERSION
    || !parsed.manifest || typeof parsed.manifest !== 'object' || !Array.isArray(parsed.blobs)) {
    throw new LibraryError('invalid_snapshot', 400, '解密后的资料库快照内容不完整');
  }
  const blobs = parsed.blobs.map(blob => {
    if (!blob || typeof blob !== 'object' || typeof blob.sha256 !== 'string' || typeof blob.data !== 'string') {
      throw new LibraryError('invalid_snapshot', 400, '加密快照中的正文数据格式无效');
    }
    if (blob.data.length === 0 || blob.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob.data)) {
      throw new LibraryError('invalid_snapshot', 400, '加密快照中的正文编码无效');
    }
    return { sha256: blob.sha256, data: Buffer.from(blob.data, 'base64') };
  });
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt.slice(0, 40) : null,
    manifest: parsed.manifest,
    blobs,
  };
}

export async function decryptSnapshot(buffer, passphrase) {
  validatePassphrase(passphrase);
  const envelope = parseEnvelope(buffer);
  const key = await scrypt(passphrase, envelope.salt, SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, maxmem: SCRYPT_PARAMS.maxmem,
  });
  let compressed;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(envelope.aad);
    decipher.setAuthTag(envelope.tag);
    compressed = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
  } catch {
    throw new LibraryError('decrypt_failed', 400, '同步口令不正确，或快照已损坏/被篡改');
  } finally {
    key.fill(0);
  }
  let raw;
  try {
    raw = await gunzip(compressed, { maxOutputLength: MAX_PLAINTEXT_BYTES });
  } catch {
    throw new LibraryError('invalid_snapshot', 400, '解密后的快照压缩数据无效或过大');
  }
  return decodeSnapshotPayload(raw);
}

function comparable(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function isWithin(child, parent) {
  const rel = relative(comparable(parent), comparable(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export async function validateSyncDirectory(directory, { storeRoot, stateRoot } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new LibraryError('invalid_request', 400, '同步目录不能为空');
  const input = directory.trim();
  if (input.includes('\u0000')) throw new LibraryError('invalid_request', 400, '同步目录包含无效字符');
  if (!isAbsolute(input)) throw new LibraryError('invalid_request', 400, '同步目录必须是绝对路径');
  let real;
  try {
    real = await realpath(input);
    if (!(await stat(real)).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new LibraryError('sync_directory_missing', 400, '同步目录不存在或不是文件夹，请先创建它');
  }
  for (const root of [storeRoot, stateRoot].filter(Boolean)) {
    let canonical;
    try { canonical = await realpath(root); } catch { canonical = resolve(root); }
    if (isWithin(real, canonical) || isWithin(canonical, real)) {
      throw new LibraryError('invalid_request', 400, '同步目录不能与资料数据目录或插件状态目录重叠');
    }
  }
  return real;
}

function pathExistsOverlap(candidate, roots) {
  return roots.some(root => isWithin(candidate, root) || isWithin(root, candidate));
}

export class SyncService {
  constructor({ store, settingsStore, stateRoot, now } = {}) {
    if (!store || !settingsStore || !stateRoot) throw new Error('SyncService requires store, settingsStore and stateRoot');
    this.store = store;
    this.settingsStore = settingsStore;
    this.stateRoot = stateRoot;
    this.now = now ?? (() => new Date());
  }

  async validateDirectory(directory) {
    const real = await validateSyncDirectory(directory, { storeRoot: this.store.root, stateRoot: this.stateRoot });
    // Also reject a directory nested inside a symlinked data/state path. The
    // canonical paths above cover normal local folders; this catches an
    // overlap before settings are saved.
    if (pathExistsOverlap(real, [this.store.root, this.stateRoot])) {
      throw new LibraryError('invalid_request', 400, '同步目录不能与资料数据目录或插件状态目录重叠');
    }
    return real;
  }

  async _requireReady() {
    const settings = await this.settingsStore.get();
    if (!settings.sync.enabled || !settings.sync.directory) {
      throw new LibraryError('sync_disabled', 403, '尚未启用加密同步，请先在「隐私与同步」中配置目录');
    }
    const directory = await this.validateDirectory(settings.sync.directory);
    return { settings, directory };
  }

  _name(now = this.now()) {
    const date = now instanceof Date ? now : new Date(now);
    const stamp = date.toISOString().replace(/[-:.]/g, '');
    return `dsh-library-snapshot-${stamp}-${randomBytes(3).toString('hex')}.dshlsnap`;
  }

  async _entries(directory) {
    let names;
    try { names = await readdir(directory, { withFileTypes: true }); } catch (error) {
      if (error && error.code === 'ENOENT') return [];
      throw error;
    }
    const entries = [];
    for (const dirent of names) {
      if (!dirent.isFile() || !SNAPSHOT_NAME_RE.test(dirent.name)) continue;
      const info = await lstat(join(directory, dirent.name)).catch(() => null);
      if (!info || !info.isFile()) continue;
      entries.push({ name: dirent.name, bytes: info.size, modifiedAt: info.mtime.toISOString() });
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    return entries;
  }

  async status() {
    const settings = await this.settingsStore.get();
    if (!settings.sync.enabled || !settings.sync.directory) {
      return { enabled: false, directory: '', retention: settings.sync.retention, snapshotCount: 0, snapshots: [] };
    }
    try {
      const directory = await this.validateDirectory(settings.sync.directory);
      const entries = await this._entries(directory);
      return {
        enabled: true, directory, retention: settings.sync.retention,
        snapshotCount: entries.length, snapshots: entries.slice(0, 8),
      };
    } catch (error) {
      return {
        enabled: true, directory: settings.sync.directory, retention: settings.sync.retention,
        snapshotCount: 0, snapshots: [],
        error: error instanceof LibraryError ? error.message : '同步目录当前不可用',
      };
    }
  }

  async push({ passphrase } = {}) {
    validatePassphrase(passphrase);
    const { settings, directory } = await this._requireReady();
    const snapshot = await this.store.exportSnapshot();
    const now = this.now();
    const date = now instanceof Date ? now : new Date(now);
    const createdAt = date.toISOString();
    const encrypted = await encryptSnapshot(snapshot, passphrase, { createdAt });
    const name = this._name(date);
    const target = join(directory, name);
    await writeAtomic(target, encrypted);
    const entries = await this._entries(directory);
    // Retention must never trust a filename alone: a sync folder peer can
    // rename or inject files without the passphrase. Only snapshots that
    // authenticate with this passphrase AND whose authenticated createdAt
    // matches their filename participate in retention ordering/deletion.
    const verified = [{ name, bytes: encrypted.length, createdAt }];
    for (const entry of entries) {
      if (entry.name === name) continue;
      try {
        const older = await this._decryptEntry(directory, entry, passphrase);
        if (snapshotNameMatchesCreatedAt(entry.name, older.createdAt)) {
          verified.push({ name: entry.name, bytes: entry.bytes, createdAt: older.createdAt });
        }
      } catch (error) {
        if (error instanceof LibraryError && ['decrypt_failed', 'invalid_snapshot', 'too_large'].includes(error.code)) continue;
        throw error;
      }
    }
    verified.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.name.localeCompare(a.name));
    for (const stale of verified.slice(settings.sync.retention)) {
      await rm(join(directory, stale.name), { force: true }).catch(() => {});
    }
    return {
      snapshot: { name, bytes: encrypted.length, createdAt },
      directory, snapshotCount: Math.min(verified.length, settings.sync.retention),
      itemCount: snapshot.manifest.items.length, revision: snapshot.manifest.revision ?? 0,
    };
  }

  async _decryptEntry(directory, entry, passphrase) {
    const file = join(directory, entry.name);
    const info = await lstat(file);
    if (!info.isFile()) throw new LibraryError('invalid_snapshot', 400, '加密快照不是普通文件');
    if (info.size > MAX_SNAPSHOT_FILE_BYTES) throw new LibraryError('too_large', 413, '加密快照文件超过安全上限');
    const encrypted = await readFile(file);
    if (encrypted.length > MAX_SNAPSHOT_FILE_BYTES) throw new LibraryError('too_large', 413, '加密快照文件超过安全上限');
    return decryptSnapshot(encrypted, passphrase);
  }

  async pull({ passphrase, snapshotName } = {}) {
    validatePassphrase(passphrase);
    const { directory } = await this._requireReady();
    const entries = await this._entries(directory);
    if (!entries.length) throw new LibraryError('not_found', 404, '同步目录里还没有加密快照');
    let chosen;
    if (snapshotName !== undefined && snapshotName !== null) {
      if (typeof snapshotName !== 'string' || !SNAPSHOT_NAME_RE.test(snapshotName)) {
        throw new LibraryError('invalid_request', 400, '快照文件名无效');
      }
      chosen = entries.find(entry => entry.name === snapshotName);
      if (!chosen) throw new LibraryError('not_found', 404, '指定的加密快照不存在');
    } else {
      chosen = entries[0];
    }
    const snapshot = await this._decryptEntry(directory, chosen, passphrase);
    if (!snapshotNameMatchesCreatedAt(chosen.name, snapshot.createdAt)) {
      throw new LibraryError('invalid_snapshot', 400, '快照文件名与其认证时间不一致，拒绝用于恢复');
    }
    // Validate before touching local data or creating a rollback record.
    this.store.validateSnapshot(snapshot);

    const rollbackDir = join(this.stateRoot, 'rollbacks');
    await mkdir(rollbackDir, { recursive: true });
    let rollback = null;
    // The rollback is produced from the live manifest while the same
    // cross-process write lock is held, then the restore writes blobs and
    // atomically replaces the manifest. No concurrent local write can slip
    // between the rollback copy and the replacement.
    const restored = await this.store.restoreSnapshot(snapshot, {
      beforeReplace: async current => {
        const rollbackName = `pre-pull-${this._name().replace(/^dsh-library-snapshot-/, '')}`;
        const rollbackBytes = await encryptSnapshot(current, passphrase);
        await writeAtomic(join(rollbackDir, rollbackName), rollbackBytes);
        rollback = { name: rollbackName, bytes: rollbackBytes.length };
      },
    });
    return {
      restored: true,
      snapshot: { name: chosen.name, bytes: chosen.bytes, createdAt: snapshot.createdAt },
      revision: restored.revision, itemCount: restored.count,
      rollback,
    };
  }
}
