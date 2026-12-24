/**
 * Same-origin JSON bridge for the library panel.
 *
 * The route is registered by the host half with `auth: 'required'`. This
 * module adds JSON/method/size/origin checks and never accepts filesystem
 * paths from HTTP callers.
 */
import { LIMITS, LibraryError } from './store.js';
import { importMemorySeeds } from './seeds.js';
import { defaultSettings } from './settings.js';

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function isCrossSiteRequest(req) {
  const fetchSite = req.headers?.['sec-fetch-site'];
  return typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site';
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > LIMITS.maxRequestBytes) {
      rejectBody(new LibraryError('too_large', 413, '请求体过大'));
      return;
    }
    let size = 0;
    let settled = false;
    const chunks = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      req.off?.('data', onData);
      req.off?.('end', onEnd);
      req.off?.('error', onError);
      fn(value);
    };
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > LIMITS.maxRequestBytes) {
        finish(rejectBody, new LibraryError('too_large', 413, '请求体过大'));
        try { req.resume?.(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      let body;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        finish(rejectBody, new LibraryError('invalid_json', 400, '请求内容不是有效的 JSON'));
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        finish(rejectBody, new LibraryError('invalid_request', 400, '请求必须是 JSON 对象'));
        return;
      }
      finish(resolveBody, body);
    };
    const onError = () => finish(rejectBody, new LibraryError('invalid_request', 400, '读取请求失败'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function optionalRevision(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new LibraryError('invalid_request', 400, 'expectedRevision 必须是非负整数');
  return value;
}

function optionalScope(value) {
  if (value === undefined || value === null) return 'all';
  if (value === 'all' || value === 'recommended' || value === 'favorites') return value;
  throw new LibraryError('invalid_request', 400, 'scope 必须是 all、recommended 或 favorites');
}

function optionalLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new LibraryError('invalid_request', 400, `limit 必须是 1–${max} 的整数`);
  }
  return value;
}

async function handleAction(store, body, services = {}) {
  const { settingsStore, aiService, syncService, memoryDefinitions } = services;
  const action = body.action;
  if (typeof action !== 'string') throw new LibraryError('invalid_request', 400, '缺少 action');
  const optionalString = (key) => {
    const value = body[key];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new LibraryError('invalid_request', 400, `${key} 必须是字符串`);
    }
    return value;
  };
  switch (action) {
    case 'add': {
      if (typeof body.content !== 'string') throw new LibraryError('invalid_request', 400, '缺少文件内容');
      return {
        status: 201,
        payload: {
          item: await store.add({
            title: optionalString('title'),
            filename: optionalString('filename'),
            content: body.content,
            format: optionalString('format'),
            tags: body.tags,
            source: {
              kind: optionalString('sourceKind') === 'note' ? 'note' : 'upload',
              label: optionalString('sourceLabel') ?? '上传文件',
            },
            clientRequestId: optionalString('clientRequestId'),
          }),
        },
      };
    }
    case 'favorite': {
      if (typeof body.favorite !== 'boolean') throw new LibraryError('invalid_request', 400, 'favorite 必须是布尔值');
      return {
        status: 200,
        payload: { item: await store.setFavorite(body.id, body.favorite, optionalRevision(body.expectedRevision)) },
      };
    }
    case 'delete': {
      return {
        status: 200,
        payload: { removed: await store.remove(body.id, optionalRevision(body.expectedRevision)) },
      };
    }
    case 'search': {
      if (body.query !== undefined && body.query !== null && typeof body.query !== 'string') {
        throw new LibraryError('invalid_request', 400, 'query 必须是字符串');
      }
      return {
        status: 200,
        payload: await store.search(body.query ?? '', {
          limit: optionalLimit(body.limit, 60, LIMITS.maxListLimit),
          scope: optionalScope(body.scope),
        }),
      };
    }
    case 'ask': {
      if (typeof body.query !== 'string') throw new LibraryError('invalid_request', 400, '缺少要检索的问题');
      return {
        status: 200,
        payload: await store.ask(body.query, {
          limit: optionalLimit(body.limit, 5, 8),
          scope: optionalScope(body.scope),
        }),
      };
    }
    case 'rescan': {
      return { status: 200, payload: await importMemorySeeds(store, memoryDefinitions) };
    }
    case 'settingsGet': {
      if (!settingsStore) throw new LibraryError('internal_error', 500, '设置服务未初始化');
      const settings = await settingsStore.get();
      const providers = aiService
        ? await aiService.availableProviders({ discoverModels: settings.ai.enabled })
        : { providers: [], errors: [] };
      return {
        status: 200,
        payload: { settings, aiProviders: providers.providers, aiProviderErrors: providers.errors },
      };
    }
    case 'aiProviders': {
      if (!aiService) throw new LibraryError('ai_not_configured', 503, 'AI 服务未初始化');
      const providers = await aiService.availableProviders({ discoverModels: true });
      return { status: 200, payload: { aiProviders: providers.providers, aiProviderErrors: providers.errors } };
    }
    case 'settingsUpdate': {
      if (!settingsStore) throw new LibraryError('internal_error', 500, '设置服务未初始化');
      const raw = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings) ? body.settings : body;
      const patch = { ...raw };
      delete patch.action;
      if (patch.ai !== undefined) {
        if (!patch.ai || typeof patch.ai !== 'object' || Array.isArray(patch.ai)) {
          throw new LibraryError('invalid_request', 400, 'ai 设置必须是对象');
        }
        patch.ai = { ...patch.ai };
      }
      if (patch.sync !== undefined) {
        if (!patch.sync || typeof patch.sync !== 'object' || Array.isArray(patch.sync)) {
          throw new LibraryError('invalid_request', 400, 'sync 设置必须是对象');
        }
        patch.sync = { ...patch.sync };
        if (typeof patch.sync.directory === 'string' && patch.sync.directory.trim()) {
          if (!syncService) throw new LibraryError('internal_error', 500, '同步服务未初始化');
          patch.sync.directory = await syncService.validateDirectory(patch.sync.directory);
        }
      }
      return { status: 200, payload: { settings: await settingsStore.update(patch) } };
    }
    case 'aiAsk': {
      if (!aiService) throw new LibraryError('ai_not_configured', 503, 'AI 服务未初始化');
      if (typeof body.query !== 'string') throw new LibraryError('invalid_request', 400, '缺少要检索的问题');
      return {
        status: 200,
        payload: await aiService.ask(body.query, {
          limit: optionalLimit(body.limit, 5, 5),
          scope: optionalScope(body.scope),
        }),
      };
    }
    case 'aiSummarize': {
      if (!aiService) throw new LibraryError('ai_not_configured', 503, 'AI 服务未初始化');
      if (typeof body.id !== 'string' || !body.id.trim()) throw new LibraryError('invalid_request', 400, '缺少资料 id');
      return { status: 200, payload: await aiService.summarize(body.id) };
    }
    case 'syncStatus': {
      if (!syncService) return { status: 200, payload: { sync: { enabled: false, directory: '', snapshotCount: 0, snapshots: [] } } };
      return { status: 200, payload: { sync: await syncService.status() } };
    }
    case 'syncPush': {
      if (!syncService) throw new LibraryError('sync_disabled', 403, '同步服务未初始化');
      return { status: 200, payload: await syncService.push({ passphrase: body.passphrase }) };
    }
    case 'syncPull': {
      if (!syncService) throw new LibraryError('sync_disabled', 403, '同步服务未初始化');
      if (body.confirmReplace !== true) {
        throw new LibraryError('invalid_request', 400, '恢复会替换本机资料库，请显式确认后再执行');
      }
      return {
        status: 200,
        payload: await syncService.pull({ passphrase: body.passphrase, snapshotName: body.snapshotName }),
      };
    }
    default:
      throw new LibraryError('invalid_request', 400, '未知的 action');
  }
}

/**
 * Host/origin admission belongs to DSH's connection layer (including its
 * trustedHosts and reverse-proxy policy). This handler adds an owner-only gate
 * plus a browser cross-site header check and never tries to re-implement the
 * host's origin policy.
 * @param {import('./store.js').LibraryStore} store
 * @param {{storageLabel?: string, settingsStore?: object, aiService?: object, syncService?: object, memoryDefinitions?: object[]}} options
 * @returns {(req: any, res: any, peer?: unknown) => Promise<void>}
 */
export function createLibraryHandler(store, { storageLabel, settingsStore, aiService, syncService, memoryDefinitions } = {}) {
  const services = { settingsStore, aiService, syncService, memoryDefinitions };
  return async (req, res, peer) => {
    try {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: '仅资料库所有者可以访问' } });
        return;
      }
      const method = String(req.method ?? '').toUpperCase();
      if (method !== 'GET' && method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'method_not_allowed', message: '仅支持 GET 和 POST' } }, { allow: 'GET, POST' });
        return;
      }
      let url;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch {
        throw new LibraryError('invalid_request', 400, '无效的请求地址');
      }
      if (url.pathname !== '/library/api') {
        sendJson(res, 404, { ok: false, error: { code: 'not_found', message: '接口不存在' } });
        return;
      }
      if (isCrossSiteRequest(req)) {
        throw new LibraryError('forbidden', 403, '拒绝跨站请求');
      }
      if (method === 'GET') {
        const id = url.searchParams.get('id');
        if (id) {
          const result = await store.get(id);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        let settings = defaultSettings();
        if (settingsStore) {
          try { settings = await settingsStore.get(); } catch { settings = defaultSettings(); }
        }
        sendJson(res, 200, {
          ok: true, ...(await store.list()), ...(storageLabel ? { storageLabel } : {}), settings,
        });
        return;
      }
      const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase();
      if (!contentType.includes('application/json')) {
        throw new LibraryError('unsupported_media_type', 415, '请求必须使用 application/json');
      }
      const body = await readJsonBody(req);
      const result = await handleAction(store, body, services);
      sendJson(res, result.status, { ok: true, ...result.payload });
    } catch (error) {
      if (error instanceof LibraryError) {
        sendJson(res, error.status, {
          ok: false,
          error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) },
        });
        return;
      }
      console.error('[dsh-library] request failed:', error instanceof Error ? error.message : String(error));
      sendJson(res, 500, { ok: false, error: { code: 'internal_error', message: '资料库内部错误，请稍后重试' } });
    }
  };
}
