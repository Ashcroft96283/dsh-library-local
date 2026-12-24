/**
 * Tiny Chrome DevTools Protocol helper for local screenshot and browser
 * verification. Uses only Node built-ins (global WebSocket in Node 24).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitJson(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) { lastError = error; }
    await sleep(120);
  }
  throw new Error('Chrome DevTools did not start: ' + (lastError ? lastError.message : 'timeout'));
}

export async function launchChrome({ chromePath, width = 1200, height = 900, extraArgs = [] } = {}) {
  const candidates = [
    chromePath,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  const executable = candidates.find(candidate => existsSync(candidate));
  if (!executable) throw new Error('Chrome/Chromium not found; set CHROME_PATH to run browser tests');
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-library-chrome-'));
  const port = await freePort();
  const child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--disable-extensions', '--disable-background-networking',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, ...extraArgs, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  try {
    await waitJson(`http://127.0.0.1:${port}/json/version`);
  } catch (error) {
    child.kill();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  const pages = await waitJson(`http://127.0.0.1:${port}/json/list`);
  const pageInfo = pages.find(page => page.type === 'page') || pages[0];
  if (!pageInfo || !pageInfo.webSocketDebuggerUrl) {
    child.kill();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw new Error('No Chrome page target found');
  }
  const ws = new WebSocket(pageInfo.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP websocket failed')), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || 'CDP error'));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) {
      const set = listeners.get(message.method);
      if (set) for (const fn of Array.from(set)) fn(message.params);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
    return () => listeners.get(method)?.delete(fn);
  };
  const evaluate = async (expression, { awaitPromise = true, returnByValue = true } = {}) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue, userGesture: true });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
      throw new Error(description);
    }
    return result.result?.value;
  };
  const goto = async (url, waitMs = 700) => {
    const loaded = new Promise(resolve => {
      const off = on('Page.loadEventFired', () => { off(); resolve(); });
      setTimeout(() => { off(); resolve(); }, 8000);
    });
    await send('Page.navigate', { url });
    await loaded;
    await sleep(waitMs);
  };
  const setViewport = async (w, h, { mobile = false, deviceScaleFactor = 1 } = {}) => {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor, mobile });
  };
  const screenshot = async (file) => {
    const result = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    await writeFile(file, Buffer.from(result.data, 'base64'));
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await setViewport(width, height);
  const close = async () => {
    try { ws.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    await sleep(150);
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  };
  return { send, on, evaluate, goto, setViewport, screenshot, close };
}
