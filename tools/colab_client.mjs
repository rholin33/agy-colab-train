// colab_client.mjs -- Zero-dependency Colab MCP JSON-RPC + streaming connectionInfo client.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const DEFAULT_ENDPOINT = process.env.COLAB_MCP_URL || 'https://colaboratory.googleapis.com/mcp';

export const SPECS = {
  gpu_t4: { accelerator: 'T4', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_t4_highmem: { accelerator: 'T4', shape: 'SHAPE_HIGHMEM', variant: 'VARIANT_GPU' },
  gpu_l4: { accelerator: 'L4', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_a100: { accelerator: 'A100', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  gpu_h100: { accelerator: 'H100', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' },
  cpu: { accelerator: 'NONE', shape: 'SHAPE_STANDARD', variant: 'VARIANT_CPU' },
};

export function isTransientOrTimeoutError(msg) {
  return /timeout|timed out|deadline|502|503|504|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|socket|terminated|closed|Request timeout|SSLEOFError|UNEXPECTED_EOF|Max retries exceeded|ConnectionResetError/i.test(
    String(msg || '')
  );
}

export function findGcloud(preferred) {
  const candidates = [
    preferred,
    process.env.GCLOUD_CMD,
    'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd'),
    '/usr/bin/gcloud',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'gcloud';
}

let winProxyCache;

function readWindowsSystemProxy() {
  if (winProxyCache !== undefined) return winProxyCache;
  winProxyCache = null;
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!enabled || !m?.[1]) return null;
    const raw = m[1].trim();
    if (!raw) return null;
    const map = {};
    if (raw.includes('=')) {
      for (const part of raw.split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0) map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
      }
    } else {
      map.all = raw;
    }
    winProxyCache = map;
  } catch {
    winProxyCache = null;
  }
  return winProxyCache;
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
function resolveProxyUrl(targetUrl) {
  const u = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  if (isBypassedByNoProxy(u.hostname)) return null;

  const isHttps = u.protocol === 'https:';
  const envProxy = isHttps
    ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy || process.env.HTTPS_PROXY || process.env.https_proxy;
  if (envProxy) return normalizeProxyHref(envProxy);

  const winProxy = readWindowsSystemProxy();
  if (!winProxy) return null;
  const selected = isHttps
    ? winProxy.https || winProxy.all || winProxy.http
    : winProxy.http || winProxy.all || winProxy.https;
  return normalizeProxyHref(selected);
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
        ...(pUrl.username || pUrl.password
          ? {
              'Proxy-Authorization':
                'Basic ' +
                Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64'),
            }
          : {}),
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
  const proxyUrl = resolveProxyUrl(u);

  let tunnelSocket = null;
  if (proxyUrl && isHttps) {
    tunnelSocket = await openTunnelSocket(proxyUrl, u.hostname, targetPort, timeoutMs);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
        headers: { Host: u.host, ...headers },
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
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.pipe(ws);
        ws.on('finish', () => {
          if (settled) return;
          try {
            fs.renameSync(partPath, responseStreamPath);
            settled = true;
            clearTimeout(timer);
            resolve({ status, headers: res.headers, bytes, bodyBuffer: Buffer.alloc(0), bodyText: '' });
          } catch (err) {
            try { fs.rmSync(partPath, { force: true }); } catch {}
            fail(err);
          }
        });
        const onStreamErr = (err) => {
          try { ws.destroy(); } catch {}
          try { fs.rmSync(partPath, { force: true }); } catch {}
          fail(err);
        };
        ws.on('error', onStreamErr);
        res.on('error', onStreamErr);
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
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
      res.on('error', fail);
    });

    const timer = setTimeout(() => {
      const err = new Error(`Request timeout after ${timeoutMs}ms (${method} ${u.pathname})`);
      req.destroy(err);
      fail(err);
    }, timeoutMs);

    req.on('error', fail);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

const tokenCache = new Map();

function clearTokenCache(cloudSdkConfig) {
  if (cloudSdkConfig) tokenCache.delete(cloudSdkConfig);
  else tokenCache.clear();
}

/** Retrieve OAuth access token via ADC or manual override, with 45-min memory cache. */
function getAccessToken({ gcloudCmd, cloudSdkConfig, manualToken, forceRefresh = false } = {}) {
  if (manualToken) return manualToken;
  const cacheKey = cloudSdkConfig || '__default__';
  if (forceRefresh) tokenCache.delete(cacheKey);
  const hit = tokenCache.get(cacheKey);
  if (hit && Date.now() < hit.exp) return hit.token;

  const gcloud = findGcloud(gcloudCmd);
  const env = { ...process.env };
  if (cloudSdkConfig) env.CLOUDSDK_CONFIG = cloudSdkConfig;

  let out = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(gcloud)) {
        // Node 20.12+ throws EINVAL if spawning .cmd directly without cmd.exe.
        const cmdLine = `""${gcloud}" auth application-default print-access-token"`;
        out = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
          encoding: 'utf8',
          timeout: 45_000,
          windowsHide: true,
          windowsVerbatimArguments: true,
          env,
        }).trim();
      } else {
        out = execFileSync(gcloud, ['auth', 'application-default', 'print-access-token'], {
          encoding: 'utf8',
          timeout: 45_000,
          windowsHide: true,
          env,
        }).trim();
      }
      break;
    } catch (err) {
      const detail = `${err?.stderr || ''}\n${err?.message || ''}`;
      if (attempt < 3 && isTransientOrTimeoutError(detail)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400 * attempt);
        continue;
      }
      throw err;
    }
  }

  if (!out) throw new Error('no ADC token: run gcloud auth application-default login first');
  tokenCache.set(cacheKey, { token: out, exp: Date.now() + 45 * 60 * 1000 });
  return out;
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
  if (!runtime) return '';
  const r = String(runtime).trim();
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
    const token = getAccessToken(opts);
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${token}`,
    };
    if (quotaProject) headers['x-goog-user-project'] = quotaProject;
    if (sessionId) headers['mcp-session-id'] = sessionId;

    const res = await httpRequest(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs,
    });
    const sid = res.headers['mcp-session-id'];
    if (sid) sessionId = Array.isArray(sid) ? sid[0] : sid;
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(`HTTP ${res.status}: ${res.bodyText.slice(0, 400)}`);
      err.status = res.status;
      err.bodyText = res.bodyText;
      throw err;
    }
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
      await ensureUpstream();
      const hadSession = Boolean(sessionId);
      try {
        const r = await rawRpc('tools/call', { name, arguments: args }, { timeoutMs: effTimeout });
        const result = r?.result || {};
        const text = (result.content || []).map((c) => c.text || '').join('\n');
        return { text, structured: result.structuredContent, isError: !!result.isError };
      } catch (err) {
        const is401 = err.status === 401;
        const isStaleSession =
          hadSession &&
          (err.status === 400 || err.status === 404) &&
          /session|expired|invalid|not found/i.test(err.bodyText || err.message);
        if (attempt === 0 && (is401 || isStaleSession)) {
          if (is401) clearTokenCache(opts.cloudSdkConfig);
          sessionId = null;
          initPromise = null;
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

  async function putChunkWithRetry(apiUrl, hdrs, payloadObj) {
    const body = JSON.stringify(payloadObj);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await httpRequest(apiUrl, { method: 'PUT', headers: hdrs, body, timeoutMs: 120_000 });
        if (res.status >= 200 && res.status < 300) return;
        const msg = `HTTP ${res.status}: ${res.bodyText.slice(0, 300)}`;
        if (attempt < 3 && (res.status >= 500 || isTransientOrTimeoutError(msg))) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        throw new Error(msg);
      } catch (err) {
        if (attempt < 3 && isTransientOrTimeoutError(err.message)) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }
        throw err;
      }
    }
  }

  async function uploadFile(runtimeName, localPath, remotePath) {
    const abs = path.resolve(localPath);
    if (!fs.existsSync(abs)) throw new Error(`local file not found: ${abs}`);
    const stat = fs.statSync(abs);
    const rel = normalizeRemoteRelPath(remotePath);
    const conn = await getConnectionInfo(runtimeName);
    await ensureRemoteDir(conn, path.posix.dirname(rel));

    const apiUrl = `${conn.url}/api/contents/${encodeRel(rel)}`;
    const hdrs = jupyterHeaders(conn, true);

    const CHUNK_BYTES = 4 * 1024 * 1024;
    if (stat.size <= CHUNK_BYTES) {
      const buf = fs.readFileSync(abs);
      await putChunkWithRetry(apiUrl, hdrs, {
        type: 'file',
        format: 'base64',
        content: buf.toString('base64'),
      });
      return { ok: true, remotePath: `/${rel}`, bytes: stat.size };
    }

    const totalChunks = Math.ceil(stat.size / CHUNK_BYTES);
    const fd = fs.openSync(abs, 'r');
    const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);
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
        await putChunkWithRetry(apiUrl, hdrs, {
          type: 'file',
          format: 'base64',
          chunk: chunkIdx,
          content: slice.toString('base64'),
        });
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
    downloadFile,
    getToken: (forceRefresh = false) => getAccessToken({ ...opts, forceRefresh }),
  };
}
