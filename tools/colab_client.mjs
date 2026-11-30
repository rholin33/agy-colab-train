// colab_client.mjs -- Zero-dependency Colab MCP JSON-RPC + streaming connectionInfo client.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_ENDPOINT = process.env.COLAB_MCP_URL || 'https://colaboratory.googleapis.com/mcp';

export const SPECS = {
  gpu_t4: { accelerator: 'T4', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_t4_highmem: { accelerator: 'T4', shape: 'SHAPE_HIGHMEM', variant: 'VARIANT_GPU' },
  gpu_l4: { accelerator: 'L4', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_g4: { accelerator: 'G4', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_a100: { accelerator: 'A100', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_a100_highmem: { accelerator: 'A100', shape: 'SHAPE_HIGHMEM', variant: 'VARIANT_GPU' },
  gpu_h100: { accelerator: 'H100', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  cpu: { accelerator: 'NONE', shape: 'SHAPE_STANDARD', variant: 'VARIANT_CPU' },
  cpu_highmem: { accelerator: 'NONE', shape: 'SHAPE_HIGHMEM', variant: 'VARIANT_CPU' },
  tpu_v5e1: { accelerator: 'V5E1', shape: 'SHAPE_STANDARD', variant: 'VARIANT_TPU' },
  tpu_v6e1: { accelerator: 'V6E1', shape: 'SHAPE_STANDARD', variant: 'VARIANT_TPU' },
};

/** Compute canonical lowercase spec alias (e.g. gpu_a100_highmem, cpu_highmem, tpu_v5e1). */
export function formatSpecKey(key) {
  const { variant, accelerator, shape } = key || {};
  const shapeSuffix =
    !shape || shape === 'SHAPE_STANDARD' || shape === 'SHAPE_UNSPECIFIED'
      ? ''
      : shape === 'SHAPE_HIGHMEM'
        ? '_highmem'
        : `_${String(shape).replace(/^SHAPE_/i, '').toLowerCase()}`;
  if (variant === 'VARIANT_CPU') return `cpu${shapeSuffix}`;
  if (variant === 'VARIANT_GPU') return `gpu_${String(accelerator || 'none').toLowerCase()}${shapeSuffix}`;
  if (variant === 'VARIANT_TPU') return `tpu_${String(accelerator || 'none').toLowerCase()}${shapeSuffix}`;
  return `${String(variant || 'custom').replace(/^VARIANT_/i, '').toLowerCase()}_${String(accelerator || 'none').toLowerCase()}${shapeSuffix}`;
}

export function isTransientOrTimeoutError(msg) {
  return /timeout|timed out|deadline|502|503|504|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|socket|terminated|closed|Request timeout|SSLEOFError|UNEXPECTED_EOF|Max retries exceeded|ConnectionResetError/i.test(
    String(msg || '')
  );
}

export function findGcloud(preferred) {
  const home = os.homedir();
  const candidates = [
    preferred,
    process.env.GCLOUD_CMD,
    'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd')
      : null,
    '/opt/homebrew/bin/gcloud',
    '/usr/local/bin/gcloud',
    home ? path.join(home, 'google-cloud-sdk', 'bin', 'gcloud') : null,
    '/usr/bin/gcloud',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'gcloud';
}

const WIN_PROXY_TTL_MS = 15_000;
let winProxyCache = null;

async function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  if (winProxyCache && Date.now() - winProxyCache.at < WIN_PROXY_TTL_MS) {
    return winProxyCache.map;
  }
  let map = null;
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout);
    const m = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (enabled && m?.[1]) {
      const raw = m[1].trim();
      if (raw) {
        map = {};
        if (raw.includes('=')) {
          for (const part of raw.split(';')) {
            const idx = part.indexOf('=');
            if (idx > 0) map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
          }
        } else {
          map.all = raw;
        }
      }
    }
  } catch {
    map = null;
  }
  winProxyCache = { map, at: Date.now() };
  return map;
}

function normalizeProxyHref(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

function isBypassedByNoProxy(hostname) {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]') {
    return true;
  }
  const raw = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!raw) return false;
  for (const entry of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (entry === '*') return true;
    const hostOnly = entry.replace(/:\d+$/, '');
    if (hostOnly.startsWith('.')) {
      if (lower.endsWith(hostOnly) || lower === hostOnly.slice(1)) return true;
    } else if (lower === hostOnly || lower.endsWith(`.${hostOnly}`)) {
      return true;
    }
  }
  return false;
}

/** Resolve proxy URL for targetUrl while bypassing loopback and NO_PROXY entries. */
async function resolveProxyUrl(targetUrl) {
  const u = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  if (isBypassedByNoProxy(u.hostname)) return null;

  const isHttps = u.protocol === 'https:';
  const envProxy = isHttps
    ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy || process.env.HTTPS_PROXY || process.env.https_proxy;
  if (envProxy) return normalizeProxyHref(envProxy);

  const winProxy = await readWindowsSystemProxy();
  if (!winProxy) return null;
  const selected = isHttps
    ? winProxy.https || winProxy.all || winProxy.http
    : winProxy.http || winProxy.all || winProxy.https;
  return normalizeProxyHref(selected);
}

function proxyAuthHeader(pUrl) {
  if (!pUrl.username && !pUrl.password) return {};
  const creds = `${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`;
  return { 'Proxy-Authorization': `Basic ${Buffer.from(creds).toString('base64')}` };
}

function openTunnelSocket(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const pUrl = new URL(proxyUrl);
    const pMod = pUrl.protocol === 'https:' ? https : http;
    const req = pMod.request({
      host: pUrl.hostname,
      port: Number(pUrl.port) || (pUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
        ...proxyAuthHeader(pUrl),
      },
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`Proxy CONNECT timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('connect', (res, socket) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

/** Zero-dependency HTTP/HTTPS client with proxy CONNECT tunnel, timeout, and optional disk streaming. */
async function httpRequest(targetUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 60_000,
    responseStreamPath = null,
  } = options;

  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const targetPort = Number(u.port) || (isHttps ? 443 : 80);
  const proxyUrl = await resolveProxyUrl(u);

  let tunnelSocket = null;
  if (proxyUrl && isHttps) {
    tunnelSocket = await openTunnelSocket(proxyUrl, u.hostname, targetPort, timeoutMs);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanupStream = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cleanupStream) {
        const fn = cleanupStream;
        cleanupStream = null;
        fn();
      }
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
      reject(err);
    };

    let reqOpts;
    if (proxyUrl && !isHttps) {
      const pUrl = new URL(proxyUrl);
      reqOpts = {
        protocol: pUrl.protocol,
        hostname: pUrl.hostname,
        port: Number(pUrl.port) || (pUrl.protocol === 'https:' ? 443 : 80),
        method,
        path: u.toString(),
        headers: { Host: u.host, ...proxyAuthHeader(pUrl), ...headers },
        agent: false,
      };
    } else if (proxyUrl && isHttps) {
      reqOpts = {
        protocol: 'https:',
        hostname: u.hostname,
        port: targetPort,
        method,
        path: `${u.pathname}${u.search}`,
        headers,
        agent: false,
        createConnection: () => tls.connect({ socket: tunnelSocket, servername: u.hostname }),
      };
    } else {
      reqOpts = {
        protocol: u.protocol,
        hostname: u.hostname,
        port: targetPort,
        method,
        path: `${u.pathname}${u.search}`,
        headers,
      };
    }

    const transport = reqOpts.protocol === 'https:' ? https : http;
    const req = transport.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const shouldStream = Boolean(responseStreamPath) && status >= 200 && status < 300;
      if (shouldStream) {
        const partPath = `${responseStreamPath}.part-${randomUUID().slice(0, 8)}`;
        fs.mkdirSync(path.dirname(responseStreamPath), { recursive: true });
        const ws = fs.createWriteStream(partPath);
        const removePart = () => {
          try { fs.rmSync(partPath, { force: true }); } catch {}
        };
        cleanupStream = () => {
          try { res.unpipe(ws); } catch {}
          if (!ws.closed) ws.once('close', removePart);
          try { ws.destroy(); } catch {}
          removePart();
        };
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.pipe(ws);
        const onStreamErr = (err) => {
          fail(err);
        };
        ws.on('finish', () => {
          if (settled) return;
          if (!res.complete) {
            onStreamErr(new Error(`Incomplete response stream (${method} ${u.pathname})`));
            return;
          }
          if (!res.headers['content-encoding']) {
            const cl = res.headers['content-length'];
            if (cl !== undefined && /^\d+$/.test(String(cl).trim()) && bytes !== Number(cl)) {
              onStreamErr(new Error(`Truncated response stream: got ${bytes}/${cl} bytes`));
              return;
            }
          }
          try {
            fs.renameSync(partPath, responseStreamPath);
            cleanupStream = null;
            settled = true;
            clearTimeout(timer);
            resolve({ status, headers: res.headers, bytes, bodyBuffer: Buffer.alloc(0), bodyText: '' });
          } catch (err) {
            onStreamErr(err);
          }
        });
        ws.on('error', onStreamErr);
        res.on('error', onStreamErr);
        res.on('aborted', () => onStreamErr(new Error(`Response stream aborted (${method} ${u.pathname})`)));
        res.on('close', () => {
          if (!res.complete && !settled) {
            onStreamErr(new Error(`Response stream closed prematurely (${method} ${u.pathname})`));
          }
        });
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        if (!res.complete) {
          fail(new Error(`Incomplete response (${method} ${u.pathname})`));
          return;
        }
        settled = true;
        clearTimeout(timer);
        const bodyBuffer = Buffer.concat(chunks);
        resolve({
          status,
          headers: res.headers,
          bytes: bodyBuffer.length,
          bodyBuffer,
          bodyText: bodyBuffer.toString('utf8'),
        });
      });
      res.on('aborted', () => fail(new Error(`Response aborted (${method} ${u.pathname})`)));
      res.on('close', () => {
        if (!res.complete && !settled) {
          fail(new Error(`Response closed prematurely (${method} ${u.pathname})`));
        }
      });
      res.on('error', fail);
    });

    const timer = setTimeout(() => {
      const err = new Error(`Request timeout after ${timeoutMs}ms (${method} ${u.pathname})`);
      fail(err);
      req.destroy(err);
    }, timeoutMs);

    req.on('error', fail);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

const tokenCache = new Map();
const tokenInFlight = new Map();
const tokenGen = new Map();

function getTokenKey(cloudSdkConfig) {
  return cloudSdkConfig || '__default__';
}

function getTokenGen(cloudSdkConfig) {
  return tokenGen.get(getTokenKey(cloudSdkConfig)) || 0;
}

function clearTokenCacheIfGen(cloudSdkConfig, expectedGen) {
  const key = getTokenKey(cloudSdkConfig);
  const currentGen = tokenGen.get(key) || 0;
  if (currentGen !== expectedGen) return false;
  tokenCache.delete(key);
  tokenInFlight.delete(key);
  tokenGen.set(key, currentGen + 1);
  return true;
}

/** Retrieve OAuth access token and its cache generation via ADC or manual override, with 45-min memory cache. */
async function getAccessTokenWithGen({ gcloudCmd, cloudSdkConfig, manualToken, forceRefresh = false } = {}) {
  if (manualToken) return { token: manualToken, gen: getTokenGen(cloudSdkConfig) };
  const cacheKey = getTokenKey(cloudSdkConfig);
  if (forceRefresh) {
    tokenCache.delete(cacheKey);
    tokenInFlight.delete(cacheKey);
    tokenGen.set(cacheKey, (tokenGen.get(cacheKey) || 0) + 1);
  } else {
    const hit = tokenCache.get(cacheKey);
    if (hit && Date.now() < hit.exp) return { token: hit.token, gen: hit.gen };
    const inflight = tokenInFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const myGen = tokenGen.get(cacheKey) || 0;
  const fetchPromise = (async () => {
    const gcloud = findGcloud(gcloudCmd);
    const env = { ...process.env };
    if (cloudSdkConfig) env.CLOUDSDK_CONFIG = cloudSdkConfig;
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(gcloud);
    const file = isWinCmd ? process.env.ComSpec || 'cmd.exe' : gcloud;
    const args = isWinCmd
      ? ['/d', '/s', '/c', `""${gcloud}" auth application-default print-access-token"`]
      : ['auth', 'application-default', 'print-access-token'];

    let out = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { stdout } = await execFileAsync(file, args, {
          encoding: 'utf8',
          timeout: 45_000,
          windowsHide: true,
          ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
          env,
        });
        out = stdout.trim();
        break;
      } catch (err) {
        const detail = `${err?.stderr || ''}\n${err?.message || ''}`;
        if (attempt < 3 && isTransientOrTimeoutError(detail)) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }
    }

    if (!out) throw new Error('no ADC token: run gcloud auth application-default login first');
    if ((tokenGen.get(cacheKey) || 0) === myGen) {
      tokenCache.set(cacheKey, { token: out, exp: Date.now() + 45 * 60 * 1000, gen: myGen });
    }
    return { token: out, gen: myGen };
  })();

  if (!forceRefresh) tokenInFlight.set(cacheKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (!forceRefresh && tokenInFlight.get(cacheKey) === fetchPromise) {
      tokenInFlight.delete(cacheKey);
    }
  }
}

/** Retrieve OAuth access token via ADC or manual override, with 45-min memory cache. */
async function getAccessToken(opts = {}) {
  return (await getAccessTokenWithGen(opts)).token;
}

function normalizeRemoteRelPath(remotePath) {
  let p = String(remotePath || '').replace(/\\/g, '/').trim();
  if (!p) throw new Error(`invalid remotePath: ${remotePath}`);
  const segments = p.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
    throw new Error(`invalid remotePath: ${remotePath}`);
  }
  p = segments.join('/');
  if (!String(remotePath).trim().startsWith('/') && !p.startsWith('content/')) {
    p = `content/${p}`;
  }
  return p;
}

export function normalizeRuntimeName(runtime) {
  const r = String(runtime || '').trim();
  if (!r) return '';
  return r.startsWith('runtimes/') ? r : `runtimes/${r}`;
}

export const pickRuntime = (text) => (String(text || '').match(/runtimes\/[A-Za-z0-9._-]+/) || [])[0] || null;
export const pickSession = (text) =>
  (String(text || '').match(/runtimes\/[A-Za-z0-9._-]+\/sessions\/[A-Za-z0-9._-]+/) || [])[0] || null;

function parseRpcBody(text) {
  if (!text) return null;
  if (text.trimStart().startsWith('event:') || text.includes('\ndata:')) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const j = JSON.parse(raw);
        if (j.id !== undefined || j.result !== undefined || j.error) {
          if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
          return j;
        }
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
    }
    return null;
  }
  const j = JSON.parse(text);
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j;
}

/** Create an auto-recovering Colab MCP + Jupyter connectionInfo client. */
export function createColabClient(opts = {}) {
  const endpoint = opts.endpoint || DEFAULT_ENDPOINT;
  const quotaProject = opts.quotaProject || process.env.COLAB_PROJECT || '';
  let sessionId = null;
  let initPromise = null;

  async function rawRpc(method, params = {}, { notify = false, timeoutMs = 60_000 } = {}) {
    const body = notify
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id: randomUUID(), method, params };
    const { token, gen: usedTokenGen } = await getAccessTokenWithGen(opts);
    const usedSessionId = sessionId;
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${token}`,
    };
    if (quotaProject) headers['x-goog-user-project'] = quotaProject;
    if (usedSessionId) headers['mcp-session-id'] = usedSessionId;

    const res = await httpRequest(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`HTTP ${res.status}: ${res.bodyText.slice(0, 400)}`);
      err.status = res.status;
      err.bodyText = res.bodyText;
      err.usedTokenGen = usedTokenGen;
      err.usedSessionId = usedSessionId;
      throw err;
    }
    const sid = res.headers['mcp-session-id'];
    if (sid) sessionId = Array.isArray(sid) ? sid[0] : sid;
    return parseRpcBody(res.bodyText);
  }

  async function ensureUpstream() {
    if (sessionId) return;
    if (!initPromise) {
      initPromise = (async () => {
        try {
          await rawRpc('initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'colab-train', version: '1.0.0' },
          });
          await rawRpc('notifications/initialized', {}, { notify: true }).catch(() => {});
        } finally {
          initPromise = null;
        }
      })();
    }
    await initPromise;
  }

  async function callTool(name, args = {}, timeoutMs) {
    const effTimeout = timeoutMs ?? (name === 'execute_code' ? 660_000 : 60_000);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await ensureUpstream();
        const r = await rawRpc('tools/call', { name, arguments: args }, { timeoutMs: effTimeout });
        const result = r?.result || {};
        const text = (result.content || []).map((c) => c.text || '').join('\n');
        return { text, structured: result.structuredContent, isError: !!result.isError };
      } catch (err) {
        const is401 = err.status === 401;
        const isStaleSession =
          Boolean(err.usedSessionId) &&
          (err.status === 400 || err.status === 404) &&
          /session|expired|invalid|not found/i.test(err.bodyText || err.message);
        if (attempt === 0 && (is401 || isStaleSession)) {
          if (is401) clearTokenCacheIfGen(opts.cloudSdkConfig, err.usedTokenGen);
          if (err.usedSessionId && sessionId === err.usedSessionId) {
            sessionId = null;
          }
          continue;
        }
        throw err;
      }
    }
  }

  const encodeRel = (rel) => rel.split('/').map(encodeURIComponent).join('/');
  const jupyterHeaders = (conn, isJson = false) => ({
    ...(isJson ? { 'content-type': 'application/json' } : {}),
    'X-Colab-Runtime-Proxy-Token': conn.token,
    Authorization: `token ${conn.token}`,
  });

  async function getConnectionInfo(runtimeName) {
    const name = normalizeRuntimeName(runtimeName);
    const r = await callTool('get_runtime', { name });
    const ci = r.structured?.connectionInfo;
    if (!ci?.url || !ci?.token) {
      throw new Error(`get_runtime missing connectionInfo for ${name}: ${r.text.slice(0, 300)}`);
    }
    return { url: ci.url.replace(/\/$/, ''), token: ci.token, expireTime: ci.expireTime };
  }

  async function ensureRemoteDir(conn, relDir) {
    if (!relDir || relDir === '.') return;
    const parts = relDir.split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const apiUrl = `${conn.url}/api/contents/${encodeRel(cur)}`;
      const res = await httpRequest(apiUrl, {
        method: 'PUT',
        headers: jupyterHeaders(conn, true),
        body: JSON.stringify({ type: 'directory' }),
        timeoutMs: 30_000,
      });
      if ((res.status < 200 || res.status >= 300) && res.status !== 409) {
        throw new Error(`mkdir ${cur} failed (${res.status}): ${res.bodyText.slice(0, 200)}`);
      }
    }
  }

  const isTransientUploadError = (err) => (err?.status >= 500) || isTransientOrTimeoutError(err?.message);

  async function putChunk(apiUrl, hdrs, payloadObj) {
    const res = await httpRequest(apiUrl, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify(payloadObj),
      timeoutMs: 120_000,
    });
    if (res.status >= 200 && res.status < 300) return;
    const err = new Error(`HTTP ${res.status}: ${res.bodyText.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }

  async function putChunkWithRetry(apiUrl, hdrs, payloadObj) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await putChunk(apiUrl, hdrs, payloadObj);
      } catch (err) {
        if (attempt < 3 && isTransientUploadError(err)) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        throw err;
      }
    }
  }

  async function uploadBufferWithConn(conn, rel, buf) {
    const dir = path.posix.dirname(rel);
    if (dir && dir !== '.') await ensureRemoteDir(conn, dir);
    const apiUrl = `${conn.url}/api/contents/${encodeRel(rel)}`;
    await putChunkWithRetry(apiUrl, jupyterHeaders(conn, true), {
      type: 'file',
      format: 'base64',
      content: buf.toString('base64'),
    });
    return { ok: true, remotePath: `/${rel}`, bytes: buf.length };
  }

  async function uploadBytes(runtimeName, remotePath, buf) {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const rel = normalizeRemoteRelPath(remotePath);
    const conn = await getConnectionInfo(runtimeName);
    return uploadBufferWithConn(conn, rel, raw);
  }

  async function deleteRemoteFile(runtimeName, remotePath) {
    const rel = normalizeRemoteRelPath(remotePath);
    const conn = await getConnectionInfo(runtimeName);
    const res = await httpRequest(`${conn.url}/api/contents/${encodeRel(rel)}`, {
      method: 'DELETE',
      headers: jupyterHeaders(conn),
      timeoutMs: 30_000,
    });
    if ((res.status >= 200 && res.status < 300) || res.status === 404) {
      return { ok: true, remotePath: `/${rel}`, status: res.status };
    }
    throw new Error(`delete ${rel} failed (${res.status}): ${res.bodyText.slice(0, 300)}`);
  }

  async function uploadFile(runtimeName, localPath, remotePath) {
    const abs = path.resolve(localPath);
    if (!fs.existsSync(abs)) throw new Error(`local file not found: ${abs}`);
    const stat = fs.statSync(abs);
    const rel = normalizeRemoteRelPath(remotePath);
    const conn = await getConnectionInfo(runtimeName);

    const CHUNK_BYTES = 4 * 1024 * 1024;
    if (stat.size <= CHUNK_BYTES) {
      return uploadBufferWithConn(conn, rel, fs.readFileSync(abs));
    }

    await ensureRemoteDir(conn, path.posix.dirname(rel));
    const apiUrl = `${conn.url}/api/contents/${encodeRel(rel)}`;
    const hdrs = jupyterHeaders(conn, true);
    const totalChunks = Math.ceil(stat.size / CHUNK_BYTES);
    const fd = fs.openSync(abs, 'r');
    const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          for (let i = 0; i < totalChunks; i++) {
            const toRead = Math.min(CHUNK_BYTES, stat.size - i * CHUNK_BYTES);
            let offset = 0;
            while (offset < toRead) {
              const n = fs.readSync(fd, chunkBuf, offset, toRead - offset, i * CHUNK_BYTES + offset);
              if (n <= 0) break;
              offset += n;
            }
            const slice = chunkBuf.subarray(0, offset);
            const chunkIdx = i === totalChunks - 1 ? -1 : i + 1;
            await putChunk(apiUrl, hdrs, {
              type: 'file',
              format: 'base64',
              chunk: chunkIdx,
              content: slice.toString('base64'),
            });
          }
          break;
        } catch (err) {
          if (attempt < 3 && isTransientUploadError(err)) {
            await new Promise((r) => setTimeout(r, 1000 * attempt));
            continue;
          }
          throw err;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, remotePath: `/${rel}`, bytes: stat.size };
  }

  async function downloadFile(runtimeName, remotePath, localPath) {
    const rel = normalizeRemoteRelPath(remotePath);
    const abs = path.resolve(localPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const conn = await getConnectionInfo(runtimeName);
    const hdrs = jupyterHeaders(conn);
    const enc = encodeRel(rel);
    const filesRes = await httpRequest(`${conn.url}/files/${enc}`, {
      method: 'GET',
      headers: hdrs,
      timeoutMs: 300_000,
      responseStreamPath: abs,
    });
    if (filesRes.status >= 200 && filesRes.status < 300) {
      return { ok: true, remotePath: `/${rel}`, localPath: abs, bytes: filesRes.bytes, via: 'files' };
    }

    const apiRes = await httpRequest(`${conn.url}/api/contents/${enc}?content=1`, {
      method: 'GET',
      headers: hdrs,
      timeoutMs: 300_000,
    });
    if (apiRes.status < 200 || apiRes.status >= 300) {
      throw new Error(
        `download ${rel} failed (files=${filesRes.status}, contents=${apiRes.status}): ${apiRes.bodyText.slice(0, 300)}`
      );
    }
    const j = JSON.parse(apiRes.bodyText);
    const out = j.format === 'base64' ? Buffer.from(j.content || '', 'base64') : Buffer.from(j.content || '', 'utf8');
    const partPath = `${abs}.part-${randomUUID().slice(0, 8)}`;
    fs.writeFileSync(partPath, out);
    fs.renameSync(partPath, abs);
    return { ok: true, remotePath: `/${rel}`, localPath: abs, bytes: out.length, via: 'contents' };
  }

  return {
    callTool,
    getConnectionInfo,
    uploadFile,
    uploadBytes,
    deleteRemoteFile,
    downloadFile,
    getToken: (forceRefresh = false) => getAccessToken({ ...opts, forceRefresh }),
  };
}
