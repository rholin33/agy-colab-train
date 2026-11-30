import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SPECS, createColabClient, findGcloud, formatSpecKey } from '../tools/colab_client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER_PATH = path.join(ROOT, 'tools', 'colab-mcp-server.mjs');

function detectPythonCommand() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    if (!res.error && res.status === 0) return cmd;
  }
  throw new Error('No working Python interpreter found (tried python3, python)');
}

const PYTHON_CMD = detectPythonCommand();

function runPythonCode(code, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_CMD, ['-'], {
      cwd,
      env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({
        code: exitCode ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    child.stdin.end(code, 'utf8');
  });
}

function unescapeDriveQ(raw) {
  return raw.replace(/\\(.)/g, '$1');
}

function createMockDriveState() {
  return {
    nextId: 1,
    nextUploadId: 1,
    nextTime: 1000,
    pageSizeLimit: 1000,
    items: new Map(), // id -> { id, parentId, name, mimeType, content: Buffer, modifiedTime, revisions }
    uploads: new Map(),
    calls: [],
    listQueries: [],
    headerViolations: [],
    saw308: false,
    sawPartial308: false,
    sawLocationUpdate: false,
    sawOffsetQuery: false,
    saw410: false,
    sawZeroByteNoRange: false,
    sawInPlacePatch: false,
    sawPagination: false,
    sawDroppedRange308: false,
    failNextUploadPut: false,
    simulatePartial308Once: false,
    dropRangeOn308Mode: null,
    failChunkPut503Once: false,
    failChunkPut410Once: false,
    failOffsetQuery410Once: false,
    postInitMetas: [],
    truncateMediaAttempts: 0,
    mediaGetAttempts: 0,
    offsetQueryCount: 0,
    chunkPutRanges: [],
    transferDelayMs: 0,
    activeTransfers: 0,
    peakActiveTransfers: 0,
  };
}

function putMockDriveItem(drive, { parentId = 'root', name, mimeType = 'application/octet-stream', content = Buffer.alloc(0) }) {
  const id = `drv-${drive.nextId++}`;
  const item = {
    id,
    parentId,
    name,
    mimeType,
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
    modifiedTime: new Date(1700000000000 + drive.nextTime++ * 1000).toISOString(),
    revisions: 1,
  };
  drive.items.set(id, item);
  return item;
}

function findMockDrivePath(drive, drivePath) {
  let curId = 'root';
  let item = null;
  for (const seg of drivePath.split('/').filter(Boolean)) {
    item = [...drive.items.values()].find((it) => it.parentId === curId && it.name === seg) || null;
    if (!item) return null;
    curId = item.id;
  }
  return item;
}

function finalizeMockDriveUpload(drive, sess) {
  const finalBuf = Buffer.concat(sess.chunks);
  let saved;
  if (sess.mode === 'patch') {
    drive.sawInPlacePatch = true;
    saved = drive.items.get(sess.fileId);
    saved.content = finalBuf;
    saved.mimeType = sess.mimeType;
    saved.revisions += 1;
    saved.modifiedTime = new Date(1700000000000 + drive.nextTime++ * 1000).toISOString();
  } else {
    saved = putMockDriveItem(drive, {
      parentId: sess.parentId,
      name: sess.name,
      mimeType: sess.mimeType,
      content: finalBuf,
    });
  }
  return saved;
}

async function handleMockDriveRequest(state, req, res, url, rawBody, origin) {
  if (!url.pathname.startsWith('/drive/') && !url.pathname.startsWith('/upload/')) {
    return false;
  }
  const drive = state.drive;
  if (state.contentRoot && fs.existsSync(state.contentRoot)) {
    const leftover = fs.readdirSync(state.contentRoot).filter((f) => f.startsWith('.colab_drv_'));
    if (leftover.length > 0) state.sawPayloadFileDuringDriveIo = true;
  }
  drive.calls.push(`${req.method} ${url.pathname}`);
  const auth = req.headers['authorization'] || '';
  const quota = req.headers['x-goog-user-project'] || '';
  if (!auth.startsWith('Bearer ') || quota !== 'test-proj') {
    drive.headerViolations.push({ method: req.method, path: url.pathname, auth: Boolean(auth), quota });
  }

  if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
    const q = url.searchParams.get('q') || '';
    drive.listQueries.push(q);
    const parentM = q.match(/'((?:\\.|[^'])*)'\s+in\s+parents/);
    const nameM = q.match(/name\s*=\s*'((?:\\.|[^'])*)'/);
    const mimeM = q.match(/mimeType\s*=\s*'((?:\\.|[^'])*)'/);
    const parentId = parentM ? unescapeDriveQ(parentM[1]) : null;
    const name = nameM ? unescapeDriveQ(nameM[1]) : null;
    const mime = mimeM ? unescapeDriveQ(mimeM[1]) : null;

    let matches = [...drive.items.values()].filter((it) => {
      if (parentId && it.parentId !== parentId) return false;
      if (name !== null && it.name !== name) return false;
      if (mime !== null && it.mimeType !== mime) return false;
      return true;
    });
    matches.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));

    const reqPageSize = Math.min(Number(url.searchParams.get('pageSize') || 1000), drive.pageSizeLimit);
    const offset = Number(url.searchParams.get('pageToken') || 0);
    const page = matches.slice(offset, offset + reqPageSize);
    const nextOffset = offset + page.length;
    const nextPageToken = nextOffset < matches.length ? String(nextOffset) : undefined;
    if (offset > 0 || nextPageToken) drive.sawPagination = true;

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...(nextPageToken ? { nextPageToken } : {}),
        files: page.map((it) => ({
          id: it.id,
          name: it.name,
          mimeType: it.mimeType,
          size: String(it.content.length),
          modifiedTime: it.modifiedTime,
        })),
      })
    );
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/drive/v3/files') {
    const meta = JSON.parse(rawBody.toString('utf8'));
    const created = putMockDriveItem(drive, {
      parentId: meta.parents?.[0] || 'root',
      name: meta.name,
      mimeType: meta.mimeType || 'application/vnd.google-apps.folder',
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: created.id, name: created.name, mimeType: created.mimeType }));
    return true;
  }

  const fileGetM = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
  if (req.method === 'GET' && fileGetM) {
    const item = drive.items.get(decodeURIComponent(fileGetM[1]));
    if (!item) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'not found' } }));
      return true;
    }
    if (url.searchParams.get('alt') === 'media') {
      drive.mediaGetAttempts += 1;
      if (drive.transferDelayMs > 0) {
        drive.activeTransfers += 1;
        drive.peakActiveTransfers = Math.max(drive.peakActiveTransfers, drive.activeTransfers);
        try {
          await new Promise((r) => setTimeout(r, drive.transferDelayMs));
        } finally {
          drive.activeTransfers -= 1;
        }
      }
      if (drive.truncateMediaAttempts > 0) {
        drive.truncateMediaAttempts -= 1;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(item.content.length),
        });
        const truncated = item.content.subarray(0, Math.min(256, item.content.length));
        res.write(truncated, () => {
          setTimeout(() => {
            const sock = res.socket || req.socket;
            if (sock && !sock.destroyed) sock.destroy();
          }, 15);
        });
        return true;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(item.content.length),
      });
      res.end(item.content);
      return true;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: item.id, name: item.name, mimeType: item.mimeType, size: String(item.content.length) }));
    return true;
  }

  const uploadInitM = url.pathname.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/);
  if (uploadInitM && (req.method === 'POST' || req.method === 'PATCH') && url.searchParams.get('uploadType') === 'resumable') {
    let meta;
    try {
      meta = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 400, message: 'invalid JSON metadata' } }));
      return true;
    }
    if (req.method === 'POST') {
      if (
        !meta ||
        typeof meta !== 'object' ||
        typeof meta.name !== 'string' ||
        !meta.name ||
        !Array.isArray(meta.parents) ||
        meta.parents.length === 0 ||
        meta.parents.some((p) => typeof p !== 'string' || !p)
      ) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'POST resumable init requires name and non-empty parents' } }));
        return true;
      }
      drive.postInitMetas.push({ name: meta.name, parents: [...meta.parents], mimeType: meta.mimeType });
    } else if (!meta || typeof meta !== 'object') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 400, message: 'PATCH resumable init requires JSON object metadata' } }));
      return true;
    }
    const expectedLength = Number(req.headers['x-upload-content-length'] ?? '0');
    const fileId = uploadInitM[1] ? decodeURIComponent(uploadInitM[1]) : null;
    if (req.method === 'PATCH' && (!fileId || !drive.items.has(fileId))) {
      res.writeHead(404);
      res.end('target missing for PATCH');
      return true;
    }
    const uploadId = `up-${drive.nextUploadId++}`;
    drive.uploads.set(uploadId, {
      mode: req.method === 'PATCH' ? 'patch' : 'create',
      fileId,
      parentId: meta.parents?.[0] || 'root',
      name: meta.name,
      mimeType: meta.mimeType || 'application/octet-stream',
      expectedLength,
      chunks: [],
      received: 0,
      completedMeta: null,
      rotatedUploadId: null,
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      location: `${origin}/upload/session/${uploadId}`,
    });
    res.end('{}');
    return true;
  }

  const sessionPutM = url.pathname.match(/^\/upload\/session\/([^/]+)$/);
  if (sessionPutM && req.method === 'PUT') {
    if (drive.failNextUploadPut) {
      drive.failNextUploadPut = false;
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 403, message: 'simulated upload forbidden' } }));
      return true;
    }
    if (drive.failChunkPut410Once) {
      drive.failChunkPut410Once = false;
      drive.saw410 = true;
      drive.uploads.delete(sessionPutM[1]);
      res.writeHead(410, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 410, message: 'upload session expired' } }));
      return true;
    }
    const sess = drive.uploads.get(sessionPutM[1]);
    if (!sess) {
      res.writeHead(404);
      res.end('unknown upload session');
      return true;
    }
    if (sess.rotatedUploadId && sessionPutM[1] === sess.rotatedUploadId) {
      drive.sawLocationUpdate = true;
    }

    const contentRange = req.headers['content-range'];
    const queryM = String(contentRange || '').match(/^bytes \*\/(\d+)$/);
    if (queryM) {
      drive.sawOffsetQuery = true;
      drive.offsetQueryCount += 1;
      if (Number(queryM[1]) !== sess.expectedLength) {
        res.writeHead(400);
        res.end(`bad Content-Range query: ${contentRange}`);
        return true;
      }
      if (drive.failOffsetQuery410Once) {
        drive.failOffsetQuery410Once = false;
        drive.saw410 = true;
        drive.uploads.delete(sessionPutM[1]);
        res.writeHead(410, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 410, message: 'upload session expired during offset query' } }));
        return true;
      }
      if (sess.completedMeta) {
        const meta = sess.completedMeta;
        drive.uploads.delete(sessionPutM[1]);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(meta));
        return true;
      }
      const hdrs = sess.received > 0 ? { range: `bytes=0-${sess.received - 1}` } : {};
      res.writeHead(308, hdrs);
      res.end();
      return true;
    }

    if (drive.transferDelayMs > 0) {
      drive.activeTransfers += 1;
      drive.peakActiveTransfers = Math.max(drive.peakActiveTransfers, drive.activeTransfers);
      try {
        await new Promise((r) => setTimeout(r, drive.transferDelayMs));
      } finally {
        drive.activeTransfers -= 1;
      }
    }

    if (sess.expectedLength === 0) {
      if (!contentRange && rawBody.length === 0) drive.sawZeroByteNoRange = true;
      else {
        res.writeHead(400);
        res.end(`unexpected Content-Range on 0-byte upload: ${contentRange}`);
        return true;
      }
    } else {
      drive.chunkPutRanges.push(String(contentRange || ''));
      const m = String(contentRange || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (!m || Number(m[1]) !== sess.received || Number(m[2]) - Number(m[1]) + 1 !== rawBody.length || Number(m[3]) !== sess.expectedLength) {
        res.writeHead(400);
        res.end(`bad Content-Range: ${contentRange}`);
        return true;
      }
      if (drive.dropRangeOn308Mode) {
        const mode = drive.dropRangeOn308Mode;
        drive.sawDroppedRange308 = true;
        const once = typeof mode === 'object' ? Boolean(mode.once) : mode !== 'always';
        const commitOnDropRange = typeof mode === 'object' && Boolean(mode.commitOnDropRange);
        if (once) drive.dropRangeOn308Mode = null;
        if (commitOnDropRange) {
          const partial = rawBody.subarray(0, Math.min(rawBody.length, 4 * 1024 * 1024));
          sess.chunks.push(partial);
          sess.received += partial.length;
        }
        drive.saw308 = true;
        res.writeHead(308);
        res.end();
        return true;
      }
      if (drive.simulatePartial308Once && rawBody.length > 4 * 1024 * 1024) {
        drive.simulatePartial308Once = false;
        drive.sawPartial308 = true;
        const partial = rawBody.subarray(0, 4 * 1024 * 1024);
        sess.chunks.push(partial);
        sess.received += partial.length;
        const newUploadId = `up-${drive.nextUploadId++}`;
        sess.rotatedUploadId = newUploadId;
        drive.uploads.delete(sessionPutM[1]);
        drive.uploads.set(newUploadId, sess);
        drive.saw308 = true;
        res.writeHead(308, {
          range: `bytes=0-${sess.received - 1}`,
          location: `${origin}/upload/session/${newUploadId}`,
        });
        res.end();
        return true;
      }
      sess.chunks.push(rawBody);
      sess.received += rawBody.length;
      if (drive.failChunkPut503Once) {
        drive.failChunkPut503Once = false;
        if (sess.received === sess.expectedLength) {
          const saved = finalizeMockDriveUpload(drive, sess);
          sess.completedMeta = { id: saved.id, name: saved.name, mimeType: saved.mimeType, size: String(saved.content.length) };
        }
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 503, message: 'simulated transient 503 after chunk commit' } }));
        return true;
      }
      if (sess.received < sess.expectedLength) {
        drive.saw308 = true;
        res.writeHead(308, { range: `bytes=0-${sess.received - 1}` });
        res.end();
        return true;
      }
    }

    const saved = finalizeMockDriveUpload(drive, sess);
    drive.uploads.delete(sessionPutM[1]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: saved.id, name: saved.name, mimeType: saved.mimeType, size: String(saved.content.length) }));
    return true;
  }

  return false;
}

function startMockColabServer() {
  const state = {
    validToken: 'tok-initial',
    activeSessionId: 'mcp-ses-1',
    nextRt: 1,
    runtimes: new Map(),
    createdRuntimes: [],
    sessions: new Map(),
    files: new Map(), // relPath -> Buffer
    deletedSessions: [],
    deletedRuntimes: [],
    deletedContentsPaths: [],
    execCalls: [],
    runtimeSpecs: null,
    subscriptionTier: null,
    failFirstAuthCount: 0,
    failStaleSessionOnce: false,
    failCreateRuntimeOnce: false,
    failDeleteRuntimeOnce: false,
    createRuntimeDelayMs: 0,
    onCreateRuntimeStart: null,
    execTransientFailuresBeforeOk: 0,
    execThrowAfterCreateSession: false,
    execDelayMs: 0,
    onExecStart: null,
    disableFilesDownload: false,
    filesDownloadMode: 'normal',
    contentsDownloadMode: 'normal',
    sseForNextExec: false,
    execPythonUserScripts: false,
    failAfterWriteOnChunk2Once: false,
    sawPayloadFileDuringDriveIo: false,
    contentRoot: null,
    drive: createMockDriveState(),
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const addr = server.address();
      const origin = `http://127.0.0.1:${addr.port}`;

      if (await handleMockDriveRequest(state, req, res, url, rawBody, origin)) {
        return;
      }

      if (url.pathname === '/mcp') {
        if (state.failFirstAuthCount > 0) {
          state.failFirstAuthCount -= 1;
          res.writeHead(401, { 'content-type': 'text/plain' });
          res.end('unauthorized');
          return;
        }
        const msg = JSON.parse(rawBody.toString('utf8'));
        if (msg.method === 'initialize') {
          state.activeSessionId = `mcp-ses-${Math.random().toString(36).slice(2, 8)}`;
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': state.activeSessionId,
          });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(204);
          res.end();
          return;
        }
        const sid = req.headers['mcp-session-id'];
        if (state.failStaleSessionOnce && sid) {
          state.failStaleSessionOnce = false;
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('session expired');
          return;
        }
        if (msg.method === 'tools/call') {
          const toolName = msg.params?.name;
          const args = msg.params?.arguments || {};

          const sendResult = (resultObj) => {
            if (toolName === 'execute_code' && state.sseForNextExec) {
              state.sseForNextExec = false;
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: resultObj })}\n\n`);
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: resultObj }));
          };

          if (toolName === 'list_runtime_specs') {
            if (Array.isArray(state.runtimeSpecs)) {
              sendResult({
                content: [{ type: 'text', text: JSON.stringify({ runtimeSpecs: state.runtimeSpecs }) }],
                structuredContent: { runtimeSpecs: state.runtimeSpecs },
              });
              return;
            }
            sendResult({
              content: [{ type: 'text', text: '{"specs":["gpu_t4","gpu_a100"]}' }],
              structuredContent: { specs: [{ accelerator: 'T4', eligible: true }] },
            });
            return;
          }
          if (toolName === 'get_subscription') {
            if (state.subscriptionTier) {
              sendResult({
                content: [{ type: 'text', text: JSON.stringify({ tier: state.subscriptionTier }) }],
                structuredContent: { tier: state.subscriptionTier },
              });
              return;
            }
            sendResult({ content: [{ type: 'text', text: 'subscription unavailable' }], isError: true });
            return;
          }
          if (toolName === 'create_runtime') {
            if (state.onCreateRuntimeStart) {
              const cb = state.onCreateRuntimeStart;
              state.onCreateRuntimeStart = null;
              cb();
            }
            if (state.createRuntimeDelayMs > 0) {
              await new Promise((r) => setTimeout(r, state.createRuntimeDelayMs));
            }
            if (state.failCreateRuntimeOnce) {
              state.failCreateRuntimeOnce = false;
              sendResult({ content: [{ type: 'text', text: 'quota exceeded' }], isError: true });
              return;
            }
            const name = `runtimes/rt-${state.nextRt++}`;
            state.runtimes.set(name, { name, spec: args.runtime?.runtimeSpec });
            state.createdRuntimes.push({ name, runtimeSpec: args.runtime?.runtimeSpec });
            sendResult({ content: [{ type: 'text', text: name }], structuredContent: { name } });
            return;
          }
          if (toolName === 'get_runtime') {
            const rt = state.runtimes.get(args.name);
            if (!rt) {
              sendResult({ content: [{ type: 'text', text: 'not found' }], isError: true });
              return;
            }
            sendResult({
              content: [{ type: 'text', text: rt.name }],
              structuredContent: {
                name: rt.name,
                connectionInfo: { url: `http://127.0.0.1:${addr.port}`, token: 'jupyter-tok' },
              },
            });
            return;
          }
          if (toolName === 'list_runtimes') {
            const list = Array.from(state.runtimes.keys());
            sendResult({ content: [{ type: 'text', text: JSON.stringify(list) }], structuredContent: { runtimes: list } });
            return;
          }
          if (toolName === 'delete_runtime') {
            if (state.failDeleteRuntimeOnce) {
              state.failDeleteRuntimeOnce = false;
              sendResult({ content: [{ type: 'text', text: 'delete failed' }], isError: true });
              return;
            }
            state.runtimes.delete(args.name);
            state.deletedRuntimes.push(args.name);
            sendResult({ content: [{ type: 'text', text: 'deleted' }] });
            return;
          }
          if (toolName === 'create_session') {
            const sName = `${args.parent}/sessions/ses-${Math.random().toString(36).slice(2, 8)}`;
            state.sessions.set(sName, args.parent);
            sendResult({ content: [{ type: 'text', text: sName }], structuredContent: { name: sName } });
            return;
          }
          if (toolName === 'delete_session') {
            state.sessions.delete(args.name);
            state.deletedSessions.push(args.name);
            sendResult({ content: [{ type: 'text', text: 'deleted' }] });
            return;
          }
          if (toolName === 'execute_code') {
            state.execCalls.push({ executionId: args.executionId, code: args.code, session: args.session });
            if (state.onExecStart) {
              const cb = state.onExecStart;
              state.onExecStart = null;
              cb();
            }
            if (state.execDelayMs > 0) {
              await new Promise((r) => {
                const t = setTimeout(r, state.execDelayMs);
                res.once('close', () => {
                  clearTimeout(t);
                  r();
                });
              });
              if (res.destroyed || res.writableEnded || req.socket?.destroyed) return;
            }
            if (state.execTransientFailuresBeforeOk > 0) {
              state.execTransientFailuresBeforeOk -= 1;
              res.writeHead(504, { 'content-type': 'text/plain' });
              res.end('gateway timeout');
              return;
            }
            if (state.execThrowAfterCreateSession) {
              state.execThrowAfterCreateSession = false;
              res.writeHead(500, { 'content-type': 'text/plain' });
              res.end('internal kernel error');
              return;
            }
            if (String(args.code || '').includes('_colab_drive_entry')) {
              const cleanEnv = { ...process.env };
              delete cleanEnv.COLAB_TOKEN;
              if (state.contentRoot) cleanEnv.COLAB_DRIVE_CONTENT_ROOT = state.contentRoot;
              const pyRes = await runPythonCode(args.code, {
                cwd: state.contentRoot || os.tmpdir(),
                env: cleanEnv,
              });
              if (pyRes.code !== 0) {
                sendResult({
                  content: [{ type: 'text', text: pyRes.stderr || pyRes.stdout }],
                  structuredContent: {
                    stdout: pyRes.stdout,
                    stderr: pyRes.stderr,
                    executionError: { ename: 'RuntimeError', evalue: pyRes.stderr || `python exit ${pyRes.code}` },
                  },
                  isError: true,
                });
                return;
              }
              sendResult({
                content: [{ type: 'text', text: pyRes.stdout }],
                structuredContent: { stdout: pyRes.stdout, stderr: pyRes.stderr, result: null },
              });
              return;
            }
            if (state.execPythonUserScripts) {
              const cleanEnv = { ...process.env };
              delete cleanEnv.COLAB_TOKEN;
              const pyRes = await runPythonCode(args.code, {
                cwd: state.contentRoot || os.tmpdir(),
                env: cleanEnv,
              });
              if (pyRes.code !== 0) {
                sendResult({
                  content: [{ type: 'text', text: pyRes.stderr || pyRes.stdout }],
                  structuredContent: {
                    stdout: pyRes.stdout,
                    stderr: pyRes.stderr,
                    executionError: { ename: 'RuntimeError', evalue: pyRes.stderr || `python exit ${pyRes.code}` },
                  },
                });
                return;
              }
              sendResult({
                content: [{ type: 'text', text: pyRes.stdout }],
                structuredContent: { stdout: pyRes.stdout, stderr: pyRes.stderr, result: 'ok' },
              });
              return;
            }
            sendResult({
              content: [{ type: 'text', text: `ran:${args.code}` }],
              structuredContent: { stdout: `ran:${args.code}`, stderr: '', result: 'ok' },
            });
            return;
          }
        }
      }

      if (url.pathname.startsWith('/api/contents/')) {
        const rel = decodeURIComponent(url.pathname.slice('/api/contents/'.length));
        const subRel = rel.startsWith('content/') ? rel.slice('content/'.length) : null;
        if (req.method === 'PUT') {
          const payload = JSON.parse(rawBody.toString('utf8'));
          if (payload.type === 'directory') {
            if (state.contentRoot && (rel === 'content' || subRel)) {
              const dirPath = rel === 'content' ? state.contentRoot : path.resolve(state.contentRoot, subRel);
              fs.mkdirSync(dirPath, { recursive: true });
            }
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          const buf = Buffer.from(payload.content || '', 'base64');
          let nextBuf;
          if (payload.chunk === undefined || payload.chunk === 1) {
            nextBuf = buf;
          } else {
            const prev = state.files.get(rel) || Buffer.alloc(0);
            nextBuf = Buffer.concat([prev, buf]);
          }
          state.files.set(rel, nextBuf);
          if (state.contentRoot && subRel) {
            const diskPath = path.resolve(state.contentRoot, subRel);
            fs.mkdirSync(path.dirname(diskPath), { recursive: true });
            fs.writeFileSync(diskPath, nextBuf);
          }
          if (payload.chunk === 2 && state.failAfterWriteOnChunk2Once) {
            state.failAfterWriteOnChunk2Once = false;
            res.writeHead(503, { 'content-type': 'text/plain' });
            res.end('simulated transient failure after chunk 2');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'DELETE') {
          state.deletedContentsPaths.push(rel);
          const existedInMap = state.files.delete(rel);
          let existedOnDisk = false;
          if (state.contentRoot && subRel) {
            const diskPath = path.resolve(state.contentRoot, subRel);
            if (fs.existsSync(diskPath)) {
              existedOnDisk = true;
              fs.rmSync(diskPath, { recursive: true, force: true });
            }
          }
          if (!existedInMap && !existedOnDisk) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'not found' }));
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === 'GET') {
          if (state.contentsDownloadMode === 'fail_500') {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('simulated contents failure');
            return;
          }
          const buf = state.files.get(rel);
          if (!buf) {
            res.writeHead(404);
            res.end('not found');
            return;
          }
          if (state.contentsDownloadMode === 'truncate_with_cl') {
            const payloadBuf = Buffer.from(JSON.stringify({ format: 'base64', content: buf.toString('base64') }), 'utf8');
            const totalLen = Math.max(4096, payloadBuf.length);
            const partial = payloadBuf.length >= 512 ? payloadBuf.subarray(0, 512) : Buffer.alloc(512, 0x7b);
            res.writeHead(200, {
              'content-type': 'application/json',
              'content-length': String(totalLen),
            });
            res.write(partial, () => {
              setTimeout(() => {
                const sock = res.socket || req.socket;
                if (sock && !sock.destroyed) sock.destroy();
              }, 15);
            });
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ format: 'base64', content: buf.toString('base64') }));
          return;
        }
      }

      if (url.pathname.startsWith('/files/')) {
        if (state.disableFilesDownload) {
          res.writeHead(404);
          res.end('disabled');
          return;
        }
        const rel = decodeURIComponent(url.pathname.slice('/files/'.length));
        const buf = state.files.get(rel);
        if (!buf) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        if (state.filesDownloadMode === 'truncate_with_cl') {
          const totalLen = Math.max(4096, buf.length);
          const partial = buf.length >= 512 ? buf.subarray(0, 512) : Buffer.alloc(512, 0xaa);
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(totalLen),
          });
          res.write(partial, () => {
            setTimeout(() => {
              const sock = res.socket || req.socket;
              if (sock && !sock.destroyed) sock.destroy();
            }, 15);
          });
          return;
        }
        if (state.filesDownloadMode === 'truncate_chunked') {
          const partial = buf.length >= 512 ? buf.subarray(0, 512) : Buffer.alloc(512, 0xbb);
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.write(partial, () => {
            setTimeout(() => {
              const sock = res.socket || req.socket;
              if (sock && !sock.destroyed) sock.destroy();
            }, 15);
          });
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      res.writeHead(404);
      res.end('unknown');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const origin = `http://127.0.0.1:${addr.port}`;
      resolve({
        state,
        origin,
        url: `${origin}/mcp`,
        driveApiBase: `${origin}/drive/v3`,
        driveUploadBase: `${origin}/upload/drive/v3`,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function startMcpProcess(mcpUrl, stateDir, extraEnv = {}, spawnOpts = {}) {
  const scriptPath = spawnOpts.scriptPath || SERVER_PATH;
  const stdio = spawnOpts.stdio || ['pipe', 'pipe', 'pipe'];
  const child = spawn(process.execPath, [scriptPath], {
    stdio,
    env: {
      ...process.env,
      COLAB_MCP_URL: mcpUrl,
      COLAB_PROJECT: 'test-proj',
      COLAB_TOKEN: 'mock-adc-token',
      COLAB_STATE_DIR: stateDir,
      COLAB_REATTACH_DELAY_MS: '10',
      ...extraEnv,
    },
  });

  let raw = Buffer.alloc(0);
  const pending = new Map();
  let nextId = 1;
  let exited = false;

  child.once('exit', (code, signal) => {
    exited = true;
    for (const [id, entry] of pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(`MCP server exited (code=${code}, signal=${signal})`));
    }
  });

  child.stdout.on('data', (chunk) => {
    raw = Buffer.concat([raw, chunk]);
    let nl;
    while ((nl = raw.indexOf(0x0a)) >= 0) {
      const line = raw.subarray(0, nl).toString('utf8').trim();
      raw = raw.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 20_000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    return res.result;
  };

  return {
    child,
    rpc,
    callTool,
    sendRawChunk: (buf) => child.stdin.write(buf),
    waitForId: (id) =>
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, timer: null });
      }),
    close: async () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await new Promise((r) => child.once('exit', r));
    },
  };
}

test('agy-colab-train MCP server full offline suite', async (t) => {
  const mock = await startMockColabServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-train-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const mcp = startMcpProcess(mock.url, stateDir, {
    COLAB_DRIVE_API_BASE: mock.driveApiBase,
    COLAB_DRIVE_UPLOAD_BASE: mock.driveUploadBase,
  });

  t.after(async () => {
    await mcp.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. initialize & tools/list expose exactly 7 training tools with Drive params on colab_run_script', async () => {
    const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'colab-train');
    const list = await mcp.rpc('tools/list');
    const names = list.result.tools.map((x) => x.name).sort();
    assert.deepEqual(names, [
      'colab_delete',
      'colab_download',
      'colab_ensure_runtime',
      'colab_list',
      'colab_run_script',
      'colab_specs',
      'colab_upload',
    ]);
    const runTool = list.result.tools.find((x) => x.name === 'colab_run_script');
    assert.ok(runTool.inputSchema.properties.drivePull);
    assert.ok(runTool.inputSchema.properties.drivePush);
    assert.ok(runTool.inputSchema.properties.saveScriptToDrive);
  });

  await t.test('2. handles split multi-byte UTF-8 JSON-RPC chunks cleanly', async () => {
    const utf8Script = path.join(tmpDir, '测试脚本.py');
    fs.writeFileSync(utf8Script, 'print("中文测试训练🚀")\n', 'utf8');
    const reqBuf = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 9901,
        method: 'tools/call',
        params: { name: 'colab_run_script', arguments: { path: utf8Script, keep: false } },
      }) + '\n',
      'utf8'
    );
    const splitAt = reqBuf.indexOf(Buffer.from('测试脚本')) + 4; // split mid-character
    const waitP = mcp.waitForId(9901);
    mcp.sendRawChunk(reqBuf.subarray(0, splitAt));
    await new Promise((r) => setTimeout(r, 15));
    mcp.sendRawChunk(reqBuf.subarray(splitAt));
    const msg = await waitP;
    assert.equal(msg.result.structuredContent.ok, true);
    assert.match(msg.result.structuredContent.stdout, /中文测试训练🚀/);
  });

  await t.test('3. auto-recovers from 401 and stale mcp-session-id', async () => {
    mock.state.failFirstAuthCount = 1;
    const specsRes = await mcp.callTool('colab_specs', {});
    assert.equal(specsRes.structuredContent.specs[0].accelerator, 'T4');

    const okScript = path.join(tmpDir, 'ok.py');
    fs.writeFileSync(okScript, 'print(1)\n', 'utf8');
    mock.state.failStaleSessionOnce = true;
    mock.state.sseForNextExec = true;
    const execRes = await mcp.callTool('colab_run_script', { path: okScript, keep: false });
    assert.equal(execRes.structuredContent.ok, true);
  });

  await t.test('4. colab_ensure_runtime validates spec, checks liveness, and handles replaceExisting on spec switch', async () => {
    const bad = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_unknown' });
    assert.equal(bad.isError, true);

    const rt1 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    assert.equal(rt1.structuredContent.reused, false);
    const firstName = rt1.structuredContent.runtime;

    const rt1Again = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    assert.equal(rt1Again.structuredContent.reused, true);
    assert.equal(rt1Again.structuredContent.runtime, firstName);

    // Simulate remote runtime eviction -> must recreate instead of reusing dead id
    mock.state.runtimes.delete(firstName);
    const rtRecreated = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    assert.equal(rtRecreated.structuredContent.reused, false);
    assert.notEqual(rtRecreated.structuredContent.runtime, firstName);

    // Changing spec with default replaceExisting=true deletes old cached runtime before creating new one
    mock.state.deletedRuntimes.length = 0;
    const rtA100 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_a100' });
    assert.equal(rtA100.structuredContent.reused, false);
    assert.equal(rtA100.structuredContent.replacedRuntime, rtRecreated.structuredContent.runtime);
    assert.equal(rtA100.structuredContent.previousRuntimeDeleted, true);
    assert.equal(mock.state.runtimes.has(rtRecreated.structuredContent.runtime), false);
    assert.ok(mock.state.deletedRuntimes.includes(rtRecreated.structuredContent.runtime));

    // Changing spec with replaceExisting=false preserves old cached runtime
    const rtL4 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_l4', replaceExisting: false });
    assert.equal(rtL4.structuredContent.reused, false);
    assert.equal(rtL4.structuredContent.previousRuntime, rtA100.structuredContent.runtime);
    assert.equal(rtL4.structuredContent.previousRuntimeDeleted, false);
    assert.equal(mock.state.runtimes.has(rtA100.structuredContent.runtime), true);

    // Cleanup both remaining runtimes
    await mcp.callTool('colab_delete', { runtime: rtA100.structuredContent.runtime });
    await mcp.callTool('colab_delete', {});
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('5. colab_run_script keep=false cleans up session and runtime on execute_code failure', async () => {
    const boomScript = path.join(tmpDir, 'boom.py');
    fs.writeFileSync(boomScript, 'boom()\n', 'utf8');
    mock.state.deletedSessions.length = 0;
    mock.state.deletedRuntimes.length = 0;
    mock.state.execThrowAfterCreateSession = true;

    const res = await mcp.callTool('colab_run_script', { path: boomScript, keep: false });
    assert.equal(res.isError, true);
    assert.equal(mock.state.deletedSessions.length, 1);
    assert.equal(mock.state.deletedRuntimes.length, 1);
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('6. colab_run_script reattaches with identical/explicit executionId on transient errors', async () => {
    const trainScript = path.join(tmpDir, 'reattach.py');
    fs.writeFileSync(trainScript, 'train()\n', 'utf8');
    mock.state.execCalls.length = 0;
    mock.state.execTransientFailuresBeforeOk = 2;

    const res = await mcp.callTool('colab_run_script', {
      path: trainScript,
      keep: false,
      executionId: 'custom-exec-123',
      maxReattach: 3,
    });
    assert.equal(res.structuredContent.ok, true);
    assert.equal(res.structuredContent.reattachedCount, 2);
    assert.equal(res.structuredContent.executionId, 'custom-exec-123');
    assert.equal(mock.state.execCalls.length, 3);
    const ids = new Set(mock.state.execCalls.map((c) => c.executionId));
    assert.deepEqual([...ids], ['custom-exec-123']);
  });

  await t.test('7. colab_run_script ownership: default keep=false preserves kept runtime and explicit runtime is never deleted', async () => {
    const kept = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    const keptRt = kept.structuredContent.runtime;
    const ownScript = path.join(tmpDir, 'ownership.py');
    fs.writeFileSync(ownScript, 'print("own")\n', 'utf8');

    // Ephemeral keep=false (default) allocates & cleans its own runtime without touching keptRt in state.json
    mock.state.deletedRuntimes.length = 0;
    const ephemRes = await mcp.callTool('colab_run_script', { path: ownScript });
    assert.equal(ephemRes.structuredContent.ok, true);
    assert.equal(ephemRes.structuredContent.reused, false);
    assert.notEqual(ephemRes.structuredContent.runtime, keptRt);
    assert.equal(mock.state.runtimes.has(ephemRes.structuredContent.runtime), false);
    assert.equal(mock.state.runtimes.has(keptRt), true);
    assert.equal(mock.state.deletedRuntimes.includes(keptRt), false);

    const listMid = await mcp.callTool('colab_list', {});
    assert.equal(listMid.structuredContent.cachedRuntime, keptRt);
    assert.deepEqual(listMid.structuredContent.runtimes, [keptRt]);

    // Explicit runtime with keep=false runs on keptRt, deletes session, and does NOT delete keptRt
    mock.state.deletedSessions.length = 0;
    mock.state.deletedRuntimes.length = 0;
    const explicitRes = await mcp.callTool('colab_run_script', { path: ownScript, runtime: keptRt, keep: false });
    assert.equal(explicitRes.structuredContent.ok, true);
    assert.equal(explicitRes.structuredContent.reused, true);
    assert.equal(explicitRes.structuredContent.runtime, keptRt);
    assert.equal(mock.state.deletedSessions.length, 1);
    assert.equal(mock.state.deletedRuntimes.length, 0);
    assert.equal(mock.state.runtimes.has(keptRt), true);

    await mcp.callTool('colab_delete', {});
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('8. concurrent MCP dispatch: colab_list and colab_specs resolve before delayed execute_code finishes', async () => {
    const slowScript = path.join(tmpDir, 'slow_dispatch.py');
    fs.writeFileSync(slowScript, 'print("slow")\n', 'utf8');
    const completionOrder = [];

    mock.state.execDelayMs = 350;
    try {
      const runP = mcp.callTool('colab_run_script', { path: slowScript, keep: false }).then((r) => {
        completionOrder.push('run');
        return r;
      });
      await new Promise((r) => setTimeout(r, 40));
      const listP = mcp.callTool('colab_list', {}).then((r) => {
        completionOrder.push('list');
        return r;
      });
      const specsP = mcp.callTool('colab_specs', {}).then((r) => {
        completionOrder.push('specs');
        return r;
      });

      const [listRes, specsRes, runRes] = await Promise.all([listP, specsP, runP]);
      assert.ok(listRes.structuredContent.runtimes.length >= 1);
      assert.equal(specsRes.structuredContent.specs[0].accelerator, 'T4');
      assert.equal(runRes.structuredContent.ok, true);
      assert.equal(completionOrder.indexOf('run'), 2);
    } finally {
      mock.state.execDelayMs = 0;
    }
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('9. unified MCP isError: true on missing script, failed create_runtime, and empty colab_delete', async () => {
    const missingRes = await mcp.callTool('colab_run_script', {
      path: path.join(tmpDir, 'does-not-exist.py'),
    });
    assert.equal(missingRes.isError, true);
    assert.equal(missingRes.structuredContent.ok, false);
    assert.match(missingRes.structuredContent.error, /script not found/);
    assert.equal(mock.state.runtimes.size, 0);

    mock.state.failCreateRuntimeOnce = true;
    const ensureFailRes = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    assert.equal(ensureFailRes.isError, true);
    assert.equal(ensureFailRes.structuredContent.ok, false);
    assert.equal(ensureFailRes.structuredContent.stage, 'create_runtime');

    const okScript = path.join(tmpDir, 'create_fail.py');
    fs.writeFileSync(okScript, 'print(1)\n', 'utf8');
    mock.state.failCreateRuntimeOnce = true;
    const runFailRes = await mcp.callTool('colab_run_script', { path: okScript, keep: false });
    assert.equal(runFailRes.isError, true);
    assert.equal(runFailRes.structuredContent.ok, false);
    assert.equal(runFailRes.structuredContent.stage, 'create_runtime');

    const delEmptyRes = await mcp.callTool('colab_delete', {});
    assert.equal(delEmptyRes.isError, true);
    assert.equal(delEmptyRes.structuredContent.ok, false);
  });

  await t.test('10. streaming >4MiB upload/download (/files + /api/contents fallback) and idempotent chunked restart preserve SHA-256', async () => {
    await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });

    const bigFile = path.join(tmpDir, 'weights.bin');
    const data = crypto.randomBytes(5 * 1024 * 1024 + 123);
    fs.writeFileSync(bigFile, data);
    const expectedHash = crypto.createHash('sha256').update(data).digest('hex');

    const up = await mcp.callTool('colab_upload', { localPath: bigFile, remotePath: 'ckpt/weights.bin' });
    assert.equal(up.structuredContent.ok, true);
    assert.equal(up.structuredContent.bytes, data.length);

    const outDirect = path.join(tmpDir, 'out-direct.bin');
    const dlDirect = await mcp.callTool('colab_download', { remotePath: 'ckpt/weights.bin', localPath: outDirect });
    assert.equal(dlDirect.structuredContent.via, 'files');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(outDirect)).digest('hex'), expectedHash);

    mock.state.disableFilesDownload = true;
    const outFallback = path.join(tmpDir, 'out-fallback.bin');
    const dlFallback = await mcp.callTool('colab_download', { remotePath: 'ckpt/weights.bin', localPath: outFallback });
    assert.equal(dlFallback.structuredContent.via, 'contents');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(outFallback)).digest('hex'), expectedHash);
    mock.state.disableFilesDownload = false;

    // >8 MiB (3 Jupyter chunks) upload interrupted with 503 after chunk 2 restarts cleanly from chunk 1
    const multiChunkFile = path.join(tmpDir, 'restart_weights.bin');
    const multiData = crypto.randomBytes(8 * 1024 * 1024 + 512);
    const multiHash = crypto.createHash('sha256').update(multiData).digest('hex');
    fs.writeFileSync(multiChunkFile, multiData);

    mock.state.failAfterWriteOnChunk2Once = true;
    const upRestart = await mcp.callTool('colab_upload', { localPath: multiChunkFile, remotePath: 'ckpt/restart.bin' });
    assert.equal(upRestart.structuredContent.ok, true);
    assert.equal(upRestart.structuredContent.bytes, multiData.length);
    assert.equal(mock.state.failAfterWriteOnChunk2Once, false);

    const outRestart = path.join(tmpDir, 'out-restart.bin');
    const dlRestart = await mcp.callTool('colab_download', { remotePath: 'ckpt/restart.bin', localPath: outRestart });
    assert.equal(dlRestart.structuredContent.bytes, multiData.length);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(outRestart)).digest('hex'), multiHash);

    await mcp.callTool('colab_delete', {});
  });

  await t.test('11. colab_run_script env injection respects __future__, list & delete work', async () => {
    const futureScript = path.join(tmpDir, 'future_train.py');
    fs.writeFileSync(
      futureScript,
      '#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nfrom __future__ import annotations\nimport sys\nprint(os.environ.get("EPOCHS"))\n',
      'utf8'
    );
    const futureRes = await mcp.callTool('colab_run_script', {
      path: futureScript,
      keep: false,
      env: { EPOCHS: '5' },
    });
    assert.equal(futureRes.structuredContent.ok, true);
    const injectedCode = futureRes.structuredContent.stdout.replace(/^ran:/, '');
    const futureIdx = injectedCode.indexOf('from __future__ import annotations');
    const envIdx = injectedCode.indexOf('os.environ["EPOCHS"] = "5"');
    assert.ok(futureIdx >= 0 && envIdx > futureIdx);

    const scriptPath = path.join(tmpDir, 'train.py');
    fs.writeFileSync(scriptPath, 'import os\nprint(os.environ.get("EPOCHS"))\n', 'utf8');

    const runRes = await mcp.callTool('colab_run_script', {
      path: scriptPath,
      keep: true,
      env: { EPOCHS: '10', LR: '1e-4' },
    });
    assert.equal(runRes.structuredContent.ok, true);
    assert.match(runRes.structuredContent.stdout, /os\.environ\["EPOCHS"\] = "10"/);

    const listRes = await mcp.callTool('colab_list', {});
    assert.equal(listRes.structuredContent.runtimes.length, 1);
    assert.equal(listRes.structuredContent.cachedRuntime, runRes.structuredContent.runtime);

    const delRes = await mcp.callTool('colab_delete', {});
    assert.equal(delRes.structuredContent.ok, true);
    const listAfter = await mcp.callTool('colab_list', {});
    assert.equal(listAfter.structuredContent.runtimes.length, 0);
    assert.equal(listAfter.structuredContent.cachedRuntime, null);
  });

  await t.test('12. colab_client.getToken is async, force-refreshes, retries transient TLS errors, and deduplicates concurrent calls', async () => {
    const counterFile = path.join(tmpDir, 'tok-counter.txt');
    const failOnceFile = path.join(tmpDir, 'tok-fail-once.flag');
    const slowFlagFile = path.join(tmpDir, 'tok-slow.flag');
    fs.writeFileSync(counterFile, '0', 'utf8');
    fs.writeFileSync(failOnceFile, '1', 'utf8');
    const tokScript = path.join(tmpDir, 'mock_gcloud.py');
    fs.writeFileSync(
      tokScript,
      [
        'import pathlib, sys, time',
        `p = pathlib.Path(${JSON.stringify(counterFile)})`,
        `f = pathlib.Path(${JSON.stringify(failOnceFile)})`,
        `s = pathlib.Path(${JSON.stringify(slowFlagFile)})`,
        'if s.exists():',
        '    time.sleep(0.1)',
        'n = int(p.read_text()) + 1',
        'if n == 3 and f.exists():',
        '    f.unlink()',
        '    sys.stderr.write("ERROR: SSLEOFError(8, \'[SSL: UNEXPECTED_EOF_WHILE_READING]\')\\n")',
        '    sys.exit(1)',
        'p.write_text(str(n))',
        'print(f"adc-tok-{n}")',
      ].join('\n'),
      'utf8'
    );
    const fakeGcloud =
      process.platform === 'win32' ? path.join(tmpDir, 'gcloud.cmd') : path.join(tmpDir, 'gcloud');
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeGcloud, `@echo off\r\n${PYTHON_CMD} "${tokScript}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(fakeGcloud, `#!/usr/bin/env sh\nexec ${PYTHON_CMD} "${tokScript}"\n`, 'utf8');
      fs.chmodSync(fakeGcloud, 0o755);
    }

    const tokClient = createColabClient({ gcloudCmd: fakeGcloud, cloudSdkConfig: path.join(tmpDir, 'cfg-refresh') });
    assert.equal(await tokClient.getToken(false), 'adc-tok-1');
    assert.equal(await tokClient.getToken(false), 'adc-tok-1');
    assert.equal(await tokClient.getToken(true), 'adc-tok-2');
    assert.equal(await tokClient.getToken(false), 'adc-tok-2');
    assert.equal(await tokClient.getToken(true), 'adc-tok-3');

    // Concurrent getToken(false) deduplication -> invokes gcloud only once
    fs.writeFileSync(slowFlagFile, '1', 'utf8');
    const dedupClient = createColabClient({ gcloudCmd: fakeGcloud, cloudSdkConfig: path.join(tmpDir, 'cfg-dedup') });
    const beforeCalls = Number(fs.readFileSync(counterFile, 'utf8'));
    const concurrentTokens = await Promise.all([
      dedupClient.getToken(false),
      dedupClient.getToken(false),
      dedupClient.getToken(false),
      dedupClient.getToken(false),
    ]);
    assert.deepEqual(concurrentTokens, Array(4).fill(`adc-tok-${beforeCalls + 1}`));
    assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), beforeCalls + 1);
  });

  await t.test('13. invalid Drive paths fail fast without creating any runtime, and fast path makes zero Drive calls', async () => {
    const sPath = path.join(tmpDir, 'fast.py');
    fs.writeFileSync(sPath, 'print("fast")\n', 'utf8');
    mock.state.drive.calls.length = 0;
    const fastRes = await mcp.callTool('colab_run_script', { path: sPath, keep: false });
    assert.equal(fastRes.structuredContent.ok, true);
    assert.equal(mock.state.drive.calls.length, 0);

    const beforeRtCount = mock.state.nextRt;
    const badInputs = [
      { path: sPath, saveScriptToDrive: '../escape.py' },
      { path: sPath, saveScriptToDrive: 'My Drive/' },
      { path: sPath, drivePull: [{ drivePath: 'ok/file', remotePath: '/content/../etc/passwd' }] },
      { path: sPath, drivePull: 'not-an-array' },
      { path: sPath, drivePush: [{ remotePath: '', drivePath: 'out' }] },
      { path: sPath, drivePush: [{ remotePath: 'out', drivePath: 'a/./b' }] },
    ];
    for (const args of badInputs) {
      const badRes = await mcp.callTool('colab_run_script', args);
      assert.equal(badRes.isError, true);
      assert.equal(mock.state.nextRt, beforeRtCount);
      assert.equal(mock.state.runtimes.size, 0);
    }
  });

  await t.test('14. Google Drive full roundtrip, single-doc reject, SHA-256, 308 chunks, 0-byte, PATCH, partial push, zero-token & cleanup', async () => {
    const contentRoot = path.join(tmpDir, 'colab-content');
    fs.mkdirSync(contentRoot, { recursive: true });
    mock.state.contentRoot = contentRoot;
    mock.state.execPythonUserScripts = true;
    mock.state.execCalls.length = 0;
    mock.state.deletedContentsPaths.length = 0;
    mock.state.sawPayloadFileDuringDriveIo = false;

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const drive = mock.state.drive;
    drive.calls.length = 0;
    drive.headerViolations.length = 0;
    drive.pageSizeLimit = 2; // Force pageToken pagination in files.list

    const fDatasets = putMockDriveItem(drive, {
      parentId: 'root',
      name: 'datasets',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const noteBuf = Buffer.from("note with apostrophe ' and unicode 🚀\n", 'utf8');
    putMockDriveItem(drive, { parentId: fDatasets.id, name: "user's_notes.txt", content: noteBuf });
    putMockDriveItem(drive, {
      parentId: fDatasets.id,
      name: 'native_doc',
      mimeType: 'application/vnd.google-apps.document',
    });

    const fExp1 = putMockDriveItem(drive, {
      parentId: fDatasets.id,
      name: 'exp1',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const metaBuf = Buffer.from('{"lr": 0.001}\n', 'utf8');
    const extraBuf = Buffer.from('extra-page-item\n', 'utf8');
    putMockDriveItem(drive, { parentId: fExp1.id, name: 'meta.json', content: metaBuf });
    putMockDriveItem(drive, { parentId: fExp1.id, name: 'extra1.txt', content: extraBuf });
    putMockDriveItem(drive, {
      parentId: fExp1.id,
      name: 'gdoc_skip',
      mimeType: 'application/vnd.google-apps.document',
    });
    const fSub = putMockDriveItem(drive, {
      parentId: fExp1.id,
      name: 'sub',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const shardBuf = crypto.randomBytes(128 * 1024);
    putMockDriveItem(drive, { parentId: fSub.id, name: "shard's_0.bin", content: shardBuf });

    // Pre-seed existing file for in-place PATCH overwrite
    const fColabTrain = putMockDriveItem(drive, {
      parentId: 'root',
      name: 'colab-train',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const fRuns = putMockDriveItem(drive, {
      parentId: fColabTrain.id,
      name: 'runs',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const fRunExp = putMockDriveItem(drive, {
      parentId: fRuns.id,
      name: 'exp1',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const fRunOut = putMockDriveItem(drive, {
      parentId: fRunExp.id,
      name: 'out',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const existingItem = putMockDriveItem(drive, {
      parentId: fRunOut.id,
      name: 'existing.txt',
      content: Buffer.from('old-content\n', 'utf8'),
    });

    const largeBytes = crypto.randomBytes(9 * 1024 * 1024 + 321);
    const largeHex = sha256(largeBytes);
    const largeB64 = largeBytes.toString('base64');
    const metricsPayload = '{"acc": 0.99}\n';
    const existingPayload = 'new-patched-content\n';

    const trainScriptPath = path.join(tmpDir, 'drive_train.py');
    const trainScriptCode = [
      'import base64, hashlib, os, pathlib',
      'assert ("mock-" + "adc-token") not in repr(dict(os.environ)), "token leaked into os.environ"',
      'assert "COLAB_TOKEN" not in os.environ',
      'root = pathlib.Path(os.getcwd())',
      'assert (root / "notes.txt").read_bytes()',
      'assert (root / "data" / "meta.json").read_bytes()',
      'assert (root / "data" / "sub" / "shard\'s_0.bin").read_bytes()',
      'out_dir = root / "out"',
      'sub_out = out_dir / "sub"',
      'sub_out.mkdir(parents=True, exist_ok=True)',
      `(root / "metrics.json").write_bytes(${JSON.stringify(metricsPayload)}.encode("utf-8"))`,
      '(out_dir / "empty.bin").write_bytes(b"")',
      `(out_dir / "existing.txt").write_bytes(${JSON.stringify(existingPayload)}.encode("utf-8"))`,
      `(sub_out / "large_weights.bin").write_bytes(base64.b64decode(${JSON.stringify(largeB64)}))`,
      'print("TRAIN_OK:" + os.environ.get("RUN_TAG", ""))',
    ].join('\n');
    fs.writeFileSync(trainScriptPath, trainScriptCode, 'utf8');

    const res = await mcp.callTool('colab_run_script', {
      path: trainScriptPath,
      keep: false,
      env: { RUN_TAG: 'exp1' },
      saveScriptToDrive: 'My Drive/colab-train/runs/exp1/train.py',
      drivePull: [
        { drivePath: "datasets/user's_notes.txt", remotePath: 'notes.txt' },
        { drivePath: 'datasets/exp1', remotePath: '/content/data' },
      ],
      drivePush: [
        { remotePath: 'metrics.json', drivePath: 'colab-train/runs/exp1/metrics.json' },
        { remotePath: 'out', drivePath: 'colab-train/runs/exp1/out' },
      ],
    });

    assert.equal(res.structuredContent.ok, true);
    assert.match(res.structuredContent.stdout, /TRAIN_OK:exp1/);
    assert.equal(res.structuredContent.stdout.includes('mock-adc-token'), false);
    assert.equal(res.structuredContent.stderr.includes('mock-adc-token'), false);
    assert.equal(mock.state.runtimes.size, 0);

    // Zero OAuth token in execute_code source & .colab_drv_*.json wiped/removed before Drive I/O
    for (const c of mock.state.execCalls) {
      assert.equal(String(c.code || '').includes('mock-adc-token'), false);
    }
    assert.equal(mock.state.sawPayloadFileDuringDriveIo, false);
    assert.ok(mock.state.deletedContentsPaths.some((p) => /^content\/\.colab_drv_.*\.json$/.test(p)));
    assert.equal(fs.readdirSync(contentRoot).some((f) => f.startsWith('.colab_drv_')), false);
    assert.equal([...mock.state.files.keys()].some((k) => k.includes('.colab_drv_')), false);

    // Check pulled files SHA-256 & skipped Google Workspace native doc
    assert.equal(sha256(fs.readFileSync(path.join(contentRoot, 'notes.txt'))), sha256(noteBuf));
    assert.equal(sha256(fs.readFileSync(path.join(contentRoot, 'data', 'meta.json'))), sha256(metaBuf));
    assert.equal(sha256(fs.readFileSync(path.join(contentRoot, 'data', 'extra1.txt'))), sha256(extraBuf));
    assert.equal(sha256(fs.readFileSync(path.join(contentRoot, 'data', 'sub', "shard's_0.bin"))), sha256(shardBuf));
    const folderPull = res.structuredContent.drivePre.pulled[1];
    assert.equal(folderPull.skipped.length, 1);
    assert.equal(folderPull.skipped[0].drivePath, 'datasets/exp1/gdoc_skip');

    // Check saved script in Drive is original un-injected script
    const savedScriptItem = findMockDrivePath(drive, 'colab-train/runs/exp1/train.py');
    assert.ok(savedScriptItem);
    assert.equal(sha256(savedScriptItem.content), sha256(Buffer.from(trainScriptCode, 'utf8')));

    // Check pushed files, 0-byte, >8MiB 308 chunking, and in-place PATCH overwrite
    const pushedMetrics = findMockDrivePath(drive, 'colab-train/runs/exp1/metrics.json');
    const pushedEmpty = findMockDrivePath(drive, 'colab-train/runs/exp1/out/empty.bin');
    const pushedLarge = findMockDrivePath(drive, 'colab-train/runs/exp1/out/sub/large_weights.bin');
    const patchedExisting = findMockDrivePath(drive, 'colab-train/runs/exp1/out/existing.txt');
    assert.equal(pushedMetrics.content.toString('utf8'), metricsPayload);
    assert.equal(pushedEmpty.content.length, 0);
    assert.equal(sha256(pushedLarge.content), largeHex);
    assert.equal(patchedExisting.id, existingItem.id);
    assert.equal(patchedExisting.revisions, 2);
    assert.equal(patchedExisting.content.toString('utf8'), existingPayload);

    assert.equal(drive.headerViolations.length, 0);
    assert.ok(drive.calls.length > 0);
    assert.equal(drive.saw308, true);
    assert.equal(drive.sawZeroByteNoRange, true);
    assert.equal(drive.sawInPlacePatch, true);
    assert.equal(drive.sawPagination, true);

    // Reject single-file pull of Google Workspace native doc & cleanup runtime + .colab_drv_*.json in finally
    mock.state.deletedSessions.length = 0;
    mock.state.deletedRuntimes.length = 0;
    mock.state.deletedContentsPaths.length = 0;
    const docRejectRes = await mcp.callTool('colab_run_script', {
      path: trainScriptPath,
      keep: false,
      drivePull: [{ drivePath: 'datasets/native_doc', remotePath: 'native.txt' }],
    });
    assert.equal(docRejectRes.isError, true);
    assert.equal(mock.state.deletedSessions.length, 1);
    assert.equal(mock.state.deletedRuntimes.length, 1);
    assert.equal(mock.state.runtimes.size, 0);
    assert.ok(mock.state.deletedContentsPaths.some((p) => /^content\/\.colab_drv_.*\.json$/.test(p)));
    assert.equal(fs.readdirSync(contentRoot).some((f) => f.startsWith('.colab_drv_')), false);

    // Script execution failure STILL attempts drivePush with allowMissing: true, preserving ok: false
    const failScriptPath = path.join(tmpDir, 'fail_with_ckpt.py');
    fs.writeFileSync(
      failScriptPath,
      [
        'import pathlib',
        'p = pathlib.Path("partial/ckpt.pt")',
        'p.parent.mkdir(parents=True, exist_ok=True)',
        'p.write_bytes(b"partial-ckpt-bytes")',
        'raise RuntimeError("simulated OOM")',
      ].join('\n'),
      'utf8'
    );
    mock.state.deletedSessions.length = 0;
    mock.state.deletedRuntimes.length = 0;
    const partialRes = await mcp.callTool('colab_run_script', {
      path: failScriptPath,
      keep: false,
      drivePush: [
        { remotePath: 'partial/ckpt.pt', drivePath: 'colab-train/runs/fail1/ckpt.pt' },
        { remotePath: 'partial/never_created.pt', drivePath: 'colab-train/runs/fail1/never.pt' },
      ],
    });
    assert.equal(partialRes.isError, true);
    assert.equal(partialRes.structuredContent.ok, false);
    assert.ok(partialRes.structuredContent.error);
    assert.equal(partialRes.structuredContent.drivePost.pushed[0].missing, false);
    assert.equal(partialRes.structuredContent.drivePost.pushed[1].missing, true);
    assert.equal(
      findMockDrivePath(drive, 'colab-train/runs/fail1/ckpt.pt').content.toString('utf8'),
      'partial-ckpt-bytes'
    );
    assert.equal(mock.state.deletedSessions.length, 1);
    assert.equal(mock.state.deletedRuntimes.length, 1);
    assert.equal(mock.state.runtimes.size, 0);

    // Script succeeds (ok: true) but drivePush fails -> ok: false + driveError + runtime cleaned up
    const okSimplePath = path.join(tmpDir, 'ok_simple.py');
    fs.writeFileSync(okSimplePath, 'print("done")\n', 'utf8');
    drive.failNextUploadPut = true;
    mock.state.deletedSessions.length = 0;
    mock.state.deletedRuntimes.length = 0;
    const pushFailRes = await mcp.callTool('colab_run_script', {
      path: okSimplePath,
      keep: false,
      drivePush: [{ remotePath: 'partial/ckpt.pt', drivePath: 'colab-train/runs/fail2/ckpt.pt' }],
    });
    assert.equal(pushFailRes.isError, true);
    assert.equal(pushFailRes.structuredContent.ok, false);
    assert.ok(pushFailRes.structuredContent.driveError);
    assert.equal(mock.state.deletedSessions.length, 1);
    assert.equal(mock.state.deletedRuntimes.length, 1);
    assert.equal(mock.state.runtimes.size, 0);

    mock.state.execPythonUserScripts = false;
    mock.state.contentRoot = null;
    drive.pageSizeLimit = 1000;
  });

  await t.test('15. Google Drive resilience: 308 partial commit, 503 offset query recovery, 410 session restart, and batch _push_dir', async () => {
    const contentRoot = path.join(tmpDir, 'colab-content-hardening');
    fs.mkdirSync(contentRoot, { recursive: true });
    mock.state.contentRoot = contentRoot;
    mock.state.execPythonUserScripts = true;
    mock.state.execCalls.length = 0;
    mock.state.sawPayloadFileDuringDriveIo = false;

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const drive = mock.state.drive;
    drive.pageSizeLimit = 1000;
    drive.headerViolations.length = 0;

    const noopScript = path.join(tmpDir, 'noop_push.py');
    fs.writeFileSync(noopScript, 'print("PUSH_READY")\n', 'utf8');

    // A) Partial 308 commit (4 MiB of 8 MiB chunk) with updated Location header
    const partialBuf = crypto.randomBytes(9 * 1024 * 1024 + 17);
    fs.writeFileSync(path.join(contentRoot, 'partial308.bin'), partialBuf);
    drive.simulatePartial308Once = true;
    drive.sawPartial308 = false;
    drive.sawLocationUpdate = false;
    const res308 = await mcp.callTool('colab_run_script', {
      path: noopScript,
      keep: false,
      drivePush: [{ remotePath: 'partial308.bin', drivePath: 'hardening/partial308.bin' }],
    });
    assert.equal(res308.structuredContent.ok, true);
    assert.equal(drive.sawPartial308, true);
    assert.equal(drive.sawLocationUpdate, true);
    assert.equal(sha256(findMockDrivePath(drive, 'hardening/partial308.bin').content), sha256(partialBuf));

    // B) 503 after chunk 1 commit -> Content-Range: bytes */<total> returns 308 and resumes cleanly
    const recoverBuf = crypto.randomBytes(9 * 1024 * 1024 + 19);
    fs.writeFileSync(path.join(contentRoot, 'recover503.bin'), recoverBuf);
    drive.failChunkPut503Once = true;
    drive.sawOffsetQuery = false;
    const res503 = await mcp.callTool('colab_run_script', {
      path: noopScript,
      keep: false,
      drivePush: [{ remotePath: 'recover503.bin', drivePath: 'hardening/recover503.bin' }],
    });
    assert.equal(res503.structuredContent.ok, true);
    assert.equal(drive.sawOffsetQuery, true);
    assert.equal(sha256(findMockDrivePath(drive, 'hardening/recover503.bin').content), sha256(recoverBuf));

    // C) 503 after final small-file commit -> Content-Range: bytes */<total> returns 200 with metadata
    const final503Buf = Buffer.from('committed-before-503\n', 'utf8');
    fs.writeFileSync(path.join(contentRoot, 'final503.txt'), final503Buf);
    drive.failChunkPut503Once = true;
    drive.sawOffsetQuery = false;
    const resFinal503 = await mcp.callTool('colab_run_script', {
      path: noopScript,
      keep: false,
      drivePush: [{ remotePath: 'final503.txt', drivePath: 'hardening/final503.txt' }],
    });
    assert.equal(resFinal503.structuredContent.ok, true);
    assert.equal(drive.sawOffsetQuery, true);
    assert.equal(sha256(findMockDrivePath(drive, 'hardening/final503.txt').content), sha256(final503Buf));

    // D) 410 Gone -> session restarts cleanly from offset 0
    const restart410Buf = crypto.randomBytes(9 * 1024 * 1024 + 23);
    fs.writeFileSync(path.join(contentRoot, 'restart410.bin'), restart410Buf);
    drive.failChunkPut410Once = true;
    drive.saw410 = false;
    const res410 = await mcp.callTool('colab_run_script', {
      path: noopScript,
      keep: false,
      drivePush: [{ remotePath: 'restart410.bin', drivePath: 'hardening/restart410.bin' }],
    });
    assert.equal(res410.structuredContent.ok, true);
    assert.equal(drive.saw410, true);
    assert.equal(sha256(findMockDrivePath(drive, 'hardening/restart410.bin').content), sha256(restart410Buf));

    // E) Batch _push_dir listing (zero per-file _find_child GET queries) + bounded 4-thread concurrency
    const fHardening = findMockDrivePath(drive, 'hardening');
    const fBatch = putMockDriveItem(drive, {
      parentId: fHardening.id,
      name: 'batch_dir',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const pre0 = putMockDriveItem(drive, { parentId: fBatch.id, name: 'f0.bin', content: Buffer.from('stale0') });
    const pre1 = putMockDriveItem(drive, { parentId: fBatch.id, name: 'f1.bin', content: Buffer.from('stale1') });

    const localBatchDir = path.join(contentRoot, 'batch_local');
    const localSubDir = path.join(localBatchDir, 'nested');
    fs.mkdirSync(localSubDir, { recursive: true });
    const expectedBatch = new Map();
    for (let i = 0; i < 6; i++) {
      const b = crypto.randomBytes(16 * 1024 + i);
      fs.writeFileSync(path.join(localBatchDir, `f${i}.bin`), b);
      expectedBatch.set(`hardening/batch_dir/f${i}.bin`, b);
    }
    for (let i = 0; i < 2; i++) {
      const b = crypto.randomBytes(8 * 1024 + i);
      fs.writeFileSync(path.join(localSubDir, `sub${i}.bin`), b);
      expectedBatch.set(`hardening/batch_dir/nested/sub${i}.bin`, b);
    }

    drive.listQueries.length = 0;
    drive.transferDelayMs = 45;
    drive.activeTransfers = 0;
    drive.peakActiveTransfers = 0;
    try {
      const resBatch = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePush: [{ remotePath: 'batch_local', drivePath: 'hardening/batch_dir' }],
      });
      assert.equal(resBatch.structuredContent.ok, true);
      const pushedFiles = resBatch.structuredContent.drivePost.pushed[0].files;
      assert.equal(pushedFiles.length, 8);
      // Deterministic sort order by drivePath
      const paths = pushedFiles.map((f) => f.drivePath);
      assert.deepEqual(paths, [...paths].sort());
    } finally {
      drive.transferDelayMs = 0;
    }

    // Verify bounded 4-thread concurrency executed transfers in parallel (>=2, <=4)
    assert.ok(drive.peakActiveTransfers >= 2 && drive.peakActiveTransfers <= 4, `peak=${drive.peakActiveTransfers}`);

    // Verify zero per-file _find_child GET queries (only 2 folder lookups + 1 batch folder list!)
    const nonFolderNameQueries = drive.listQueries.filter(
      (q) => /\bname\s*=/.test(q) && !q.includes('application/vnd.google-apps.folder')
    );
    assert.deepEqual(nonFolderNameQueries, []);
    assert.equal(drive.listQueries.filter((q) => !/\bname\s*=/.test(q)).length, 1);

    // Verify SHA-256 and in-place PATCH on pre-existing f0.bin / f1.bin
    for (const [dPath, buf] of expectedBatch.entries()) {
      const item = findMockDrivePath(drive, dPath);
      assert.ok(item, `missing pushed Drive file: ${dPath}`);
      assert.equal(sha256(item.content), sha256(buf));
    }
    assert.equal(findMockDrivePath(drive, 'hardening/batch_dir/f0.bin').id, pre0.id);
    assert.equal(findMockDrivePath(drive, 'hardening/batch_dir/f0.bin').revisions, 2);
    assert.equal(findMockDrivePath(drive, 'hardening/batch_dir/f1.bin').id, pre1.id);
    assert.equal(findMockDrivePath(drive, 'hardening/batch_dir/f1.bin').revisions, 2);

    assert.equal(drive.headerViolations.length, 0);
    assert.equal(mock.state.sawPayloadFileDuringDriveIo, false);
    for (const c of mock.state.execCalls) {
      assert.equal(String(c.code || '').includes('mock-adc-token'), false);
    }
    assert.equal(fs.readdirSync(contentRoot).some((f) => f.startsWith('.colab_drv_')), false);
    assert.equal([...mock.state.files.keys()].some((k) => k.includes('.colab_drv_')), false);

    mock.state.execPythonUserScripts = false;
    mock.state.contentRoot = null;
  });

  await t.test('16. plain HTTP proxy attaches Proxy-Authorization Basic header', async () => {
    const proxyRequests = [];
    const proxyServer = http.createServer((req, res) => {
      const bodyChunks = [];
      req.on('data', (d) => bodyChunks.push(d));
      req.on('end', () => {
        const raw = Buffer.concat(bodyChunks).toString('utf8');
        proxyRequests.push({
          method: req.method,
          url: req.url,
          host: req.headers['host'],
          proxyAuth: req.headers['proxy-authorization'],
          auth: req.headers['authorization'],
        });
        const msg = raw ? JSON.parse(raw) : {};
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'proxy-ses-1' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: '{"specs":["gpu_t4"]}' }],
              structuredContent: { specs: [{ accelerator: 'T4', eligible: true }] },
            },
          })
        );
      });
    });

    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
    const proxyPort = proxyServer.address().port;
    const savedEnv = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      http_proxy: process.env.http_proxy,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      https_proxy: process.env.https_proxy,
      NO_PROXY: process.env.NO_PROXY,
      no_proxy: process.env.no_proxy,
    };

    try {
      delete process.env.http_proxy;
      delete process.env.HTTPS_PROXY;
      delete process.env.https_proxy;
      delete process.env.NO_PROXY;
      delete process.env.no_proxy;
      process.env.HTTP_PROXY = `http://puser:ppass@127.0.0.1:${proxyPort}`;

      const proxiedClient = createColabClient({
        endpoint: 'http://example.invalid/mcp',
        manualToken: 't',
      });
      const specsRes = await proxiedClient.callTool('list_runtime_specs', {});
      assert.equal(specsRes.structured.specs[0].accelerator, 'T4');
      assert.ok(proxyRequests.length >= 2);
      const expectedProxyAuth = `Basic ${Buffer.from('puser:ppass').toString('base64')}`;
      for (const pr of proxyRequests) {
        assert.equal(pr.method, 'POST');
        assert.equal(pr.url, 'http://example.invalid/mcp');
        assert.equal(pr.host, 'example.invalid');
        assert.equal(pr.proxyAuth, expectedProxyAuth);
        assert.equal(pr.auth, 'Bearer t');
      }
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise((r) => proxyServer.close(r));
    }
  });

  await t.test('17. state mutex deduplicates concurrent colab_ensure_runtime while explicit colab_delete stays non-blocking', async () => {
    assert.equal(mock.state.runtimes.size, 0);
    const beforeRt = mock.state.nextRt;
    mock.state.createRuntimeDelayMs = 150;
    try {
      const [res1, res2] = await Promise.all([
        mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' }),
        mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' }),
      ]);
      assert.equal(res1.structuredContent.ok, true);
      assert.equal(res2.structuredContent.ok, true);
      assert.equal(res1.structuredContent.reused, false);
      assert.equal(res2.structuredContent.reused, true);
      assert.equal(res1.structuredContent.runtime, res2.structuredContent.runtime);
      assert.equal(mock.state.runtimes.size, 1);
      assert.equal(mock.state.nextRt, beforeRt + 1);

      const rt1 = res1.structuredContent.runtime;
      mock.state.createRuntimeDelayMs = 300;
      const createStarted = new Promise((resolve) => {
        mock.state.onCreateRuntimeStart = resolve;
      });
      const completionOrder = [];
      const ensureP = mcp
        .callTool('colab_ensure_runtime', { spec: 'gpu_a100', replaceExisting: false })
        .then((r) => {
          completionOrder.push('ensure');
          return r;
        });
      await createStarted;
      const delP = mcp.callTool('colab_delete', { runtime: rt1 }).then((r) => {
        completionOrder.push('delete');
        return r;
      });

      const [delRes, ensureRes] = await Promise.all([delP, ensureP]);
      assert.deepEqual(completionOrder, ['delete', 'ensure']);
      assert.equal(delRes.structuredContent.ok, true);
      assert.equal(delRes.structuredContent.runtime, rt1);
      assert.equal(mock.state.runtimes.has(rt1), false);
      assert.equal(ensureRes.structuredContent.ok, true);
      assert.equal(mock.state.runtimes.size, 1);
      assert.equal(mock.state.runtimes.has(ensureRes.structuredContent.runtime), true);
    } finally {
      mock.state.createRuntimeDelayMs = 0;
      mock.state.onCreateRuntimeStart = null;
      await mcp.callTool('colab_delete', {});
    }
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('18. initialize 401 recovery & race-safe concurrent 401/404 recovery avoid wiping newer token/session', async () => {
    function createCounterGcloud(dirName) {
      const dir = path.join(tmpDir, dirName);
      fs.mkdirSync(dir, { recursive: true });
      const counterFile = path.join(dir, 'counter.txt');
      const pyScript = path.join(dir, 'mock_gcloud.py');
      fs.writeFileSync(counterFile, '0', 'utf8');
      fs.writeFileSync(
        pyScript,
        [
          'import pathlib',
          `p = pathlib.Path(${JSON.stringify(counterFile)})`,
          'n = int(p.read_text()) + 1',
          'p.write_text(str(n))',
          'print(f"tok-{n}")',
        ].join('\n'),
        'utf8'
      );
      const gcloudCmd =
        process.platform === 'win32' ? path.join(dir, 'gcloud.cmd') : path.join(dir, 'gcloud');
      if (process.platform === 'win32') {
        fs.writeFileSync(gcloudCmd, `@echo off\r\n${PYTHON_CMD} "${pyScript}"\r\n`, 'utf8');
      } else {
        fs.writeFileSync(gcloudCmd, `#!/usr/bin/env sh\nexec ${PYTHON_CMD} "${pyScript}"\n`, 'utf8');
        fs.chmodSync(gcloudCmd, 0o755);
      }
      return {
        gcloudCmd,
        cloudSdkConfig: path.join(dir, 'sdk-cfg'),
        readCount: () => Number(fs.readFileSync(counterFile, 'utf8')),
      };
    }

    let mode = 'init_401';
    let sessionSeq = 0;
    let initFail401Once = true;
    const reqLog = [];

    let resolveArrivedB = null;
    let arrivedB = new Promise((r) => {
      resolveArrivedB = r;
    });
    let releaseB = null;
    let releaseBP = new Promise((r) => {
      releaseB = r;
    });
    const resetBarrier = () => {
      arrivedB = new Promise((r) => {
        resolveArrivedB = r;
      });
      releaseBP = new Promise((r) => {
        releaseB = r;
      });
    };

    const raceServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', async () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const auth = req.headers['authorization'] || '';
        const sid = req.headers['mcp-session-id'] || '';
        const tag = msg.params?.arguments?.tag;

        if (msg.method === 'initialize') {
          if (mode === 'init_401' && initFail401Once) {
            initFail401Once = false;
            reqLog.push({ method: 'initialize', auth, sid, status: 401 });
            res.writeHead(401, { 'content-type': 'text/plain' });
            res.end('unauthorized');
            return;
          }
          const newSid = `S${++sessionSeq}`;
          reqLog.push({ method: 'initialize', auth, sid: newSid, status: 200 });
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': newSid });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (msg.method === 'tools/call') {
          if (mode === 'race_401' && auth === 'Bearer tok-1' && sid === 'S1') {
            if (tag === 'A') {
              reqLog.push({ method: 'tools/call', tag, auth, sid, status: 401 });
              res.writeHead(401, { 'content-type': 'text/plain' });
              res.end('unauthorized');
              return;
            }
            if (tag === 'B') {
              resolveArrivedB();
              await releaseBP;
              reqLog.push({ method: 'tools/call', tag, auth, sid, status: 401 });
              res.writeHead(401, { 'content-type': 'text/plain' });
              res.end('unauthorized');
              return;
            }
          }
          if (mode === 'race_404' && sid === 'S1') {
            if (tag === 'A') {
              reqLog.push({ method: 'tools/call', tag, auth, sid, status: 404 });
              res.writeHead(404, { 'content-type': 'text/plain' });
              res.end('session expired');
              return;
            }
            if (tag === 'B') {
              resolveArrivedB();
              await releaseBP;
              reqLog.push({ method: 'tools/call', tag, auth, sid, status: 404 });
              res.writeHead(404, { 'content-type': 'text/plain' });
              res.end('session expired');
              return;
            }
          }
          reqLog.push({ method: 'tools/call', tag, auth, sid, status: 200 });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: 'ok' }],
                structuredContent: { ok: true, auth, sessionId: sid, tag },
              },
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((r) => raceServer.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${raceServer.address().port}/mcp`;

    try {
      // A) initialize 401 recovery -> clears token cache, fetches tok-2 via gcloud, re-initializes, succeeds
      const g1 = createCounterGcloud('gc-init-401');
      const c1 = createColabClient({ endpoint, gcloudCmd: g1.gcloudCmd, cloudSdkConfig: g1.cloudSdkConfig });
      const r1 = await c1.callTool('list_runtime_specs', { tag: 'init' });
      assert.equal(r1.structured.ok, true);
      assert.equal(r1.structured.auth, 'Bearer tok-2');
      assert.equal(r1.structured.sessionId, 'S1');
      assert.equal(g1.readCount(), 2);
      assert.deepEqual(
        reqLog.map((e) => ({ method: e.method, auth: e.auth, status: e.status })),
        [
          { method: 'initialize', auth: 'Bearer tok-1', status: 401 },
          { method: 'initialize', auth: 'Bearer tok-2', status: 200 },
          { method: 'tools/call', auth: 'Bearer tok-2', status: 200 },
        ]
      );

      // B) Concurrent 401 race sharing S1 -> delayed Request B must NOT wipe T2 / S2
      mode = 'race_401';
      sessionSeq = 0;
      resetBarrier();
      const g2 = createCounterGcloud('gc-race-401');
      const c2 = createColabClient({ endpoint, gcloudCmd: g2.gcloudCmd, cloudSdkConfig: g2.cloudSdkConfig });
      const warm2 = await c2.callTool('list_runtime_specs', { tag: 'warmup' });
      assert.equal(warm2.structured.auth, 'Bearer tok-1');
      assert.equal(warm2.structured.sessionId, 'S1');
      reqLog.length = 0;

      const pA = c2.callTool('list_runtime_specs', { tag: 'A' });
      const pB = c2.callTool('list_runtime_specs', { tag: 'B' });
      const resA = await pA;
      await arrivedB;
      releaseB();
      const resB = await pB;
      const resC = await c2.callTool('list_runtime_specs', { tag: 'C' });

      assert.equal(resA.structured.auth, 'Bearer tok-2');
      assert.equal(resA.structured.sessionId, 'S2');
      assert.equal(resB.structured.auth, 'Bearer tok-2');
      assert.equal(resB.structured.sessionId, 'S2');
      assert.equal(resC.structured.auth, 'Bearer tok-2');
      assert.equal(resC.structured.sessionId, 'S2');
      assert.equal(g2.readCount(), 2);
      assert.equal(reqLog.filter((e) => e.method === 'initialize').length, 1);

      // C) Concurrent 404 stale-session race sharing S1 -> delayed Request B must NOT wipe S2
      mode = 'race_404';
      sessionSeq = 0;
      resetBarrier();
      const g3 = createCounterGcloud('gc-race-404');
      const c3 = createColabClient({ endpoint, gcloudCmd: g3.gcloudCmd, cloudSdkConfig: g3.cloudSdkConfig });
      const warm3 = await c3.callTool('list_runtime_specs', { tag: 'warmup' });
      assert.equal(warm3.structured.auth, 'Bearer tok-1');
      assert.equal(warm3.structured.sessionId, 'S1');
      reqLog.length = 0;

      const pA2 = c3.callTool('list_runtime_specs', { tag: 'A' });
      const pB2 = c3.callTool('list_runtime_specs', { tag: 'B' });
      const resA2 = await pA2;
      await arrivedB;
      releaseB();
      const resB2 = await pB2;
      const resC2 = await c3.callTool('list_runtime_specs', { tag: 'C' });

      assert.equal(resA2.structured.auth, 'Bearer tok-1');
      assert.equal(resA2.structured.sessionId, 'S2');
      assert.equal(resB2.structured.auth, 'Bearer tok-1');
      assert.equal(resB2.structured.sessionId, 'S2');
      assert.equal(resC2.structured.auth, 'Bearer tok-1');
      assert.equal(resC2.structured.sessionId, 'S2');
      assert.equal(g3.readCount(), 1);
      assert.equal(reqLog.filter((e) => e.method === 'initialize').length, 1);
    } finally {
      raceServer.closeAllConnections?.();
      await new Promise((r) => raceServer.close(r));
    }
  });

  await t.test('19. Drive chunk PUT 308 without Range queries offset (0 vs 4 MiB partial commit) and bounds persistent stall', async () => {
    const contentRoot = path.join(tmpDir, 'colab-content-308-norange');
    fs.mkdirSync(contentRoot, { recursive: true });
    mock.state.contentRoot = contentRoot;
    mock.state.execPythonUserScripts = true;
    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const drive = mock.state.drive;
    drive.pageSizeLimit = 1000;

    const noopScript = path.join(tmpDir, 'noop_308_norange.py');
    fs.writeFileSync(noopScript, 'print("READY")\n', 'utf8');

    try {
      // Case A: commitOnDropRange = false -> 308 without Range, query returns 308 without Range, re-uploads chunk 0
      const bufA = crypto.randomBytes(9 * 1024 * 1024 + 11);
      fs.writeFileSync(path.join(contentRoot, 'drop_no_commit.bin'), bufA);
      drive.dropRangeOn308Mode = { commitOnDropRange: false, once: true };
      drive.sawDroppedRange308 = false;
      drive.sawOffsetQuery = false;
      drive.offsetQueryCount = 0;
      drive.chunkPutRanges.length = 0;

      const resA = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePush: [{ remotePath: 'drop_no_commit.bin', drivePath: 'hardening/drop_no_commit.bin' }],
      });
      assert.equal(resA.structuredContent.ok, true);
      assert.equal(drive.sawDroppedRange308, true);
      assert.equal(drive.sawOffsetQuery, true);
      assert.equal(drive.offsetQueryCount, 1);
      assert.deepEqual(drive.chunkPutRanges, [
        `bytes 0-8388607/${bufA.length}`,
        `bytes 0-8388607/${bufA.length}`,
        `bytes 8388608-${bufA.length - 1}/${bufA.length}`,
      ]);
      assert.equal(sha256(findMockDrivePath(drive, 'hardening/drop_no_commit.bin').content), sha256(bufA));

      // Case B: commitOnDropRange = true -> 4 MiB committed, 308 without Range, query returns 0-4194303, resumes at 4194304
      const bufB = crypto.randomBytes(9 * 1024 * 1024 + 13);
      fs.writeFileSync(path.join(contentRoot, 'drop_commit_4m.bin'), bufB);
      drive.dropRangeOn308Mode = { commitOnDropRange: true, once: true };
      drive.sawDroppedRange308 = false;
      drive.sawOffsetQuery = false;
      drive.offsetQueryCount = 0;
      drive.chunkPutRanges.length = 0;

      const resB = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePush: [{ remotePath: 'drop_commit_4m.bin', drivePath: 'hardening/drop_commit_4m.bin' }],
      });
      assert.equal(resB.structuredContent.ok, true);
      assert.equal(drive.sawDroppedRange308, true);
      assert.equal(drive.sawOffsetQuery, true);
      assert.equal(drive.offsetQueryCount, 1);
      assert.deepEqual(drive.chunkPutRanges, [
        `bytes 0-8388607/${bufB.length}`,
        `bytes 4194304-${bufB.length - 1}/${bufB.length}`,
      ]);
      assert.equal(sha256(findMockDrivePath(drive, 'hardening/drop_commit_4m.bin').content), sha256(bufB));

      // Case C: persistent missing-Range stall hits bounded failure after >5 attempts rather than hanging
      fs.writeFileSync(path.join(contentRoot, 'drop_stall.bin'), crypto.randomBytes(1024));
      drive.dropRangeOn308Mode = 'always';
      drive.offsetQueryCount = 0;
      const resC = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePush: [{ remotePath: 'drop_stall.bin', drivePath: 'hardening/drop_stall.bin' }],
      });
      assert.equal(resC.isError, true);
      assert.equal(resC.structuredContent.ok, false);
      assert.match(resC.structuredContent.driveError, /stalled/i);
      assert.equal(drive.offsetQueryCount, 5);
      assert.equal(mock.state.runtimes.size, 0);
    } finally {
      drive.dropRangeOn308Mode = null;
      mock.state.execPythonUserScripts = false;
      mock.state.contentRoot = null;
    }
  });

  await t.test('20. SIGTERM/SIGINT cleans up active and mid-create ephemeral runtimes cleanly before exit', async () => {
    const sigScript = path.join(tmpDir, 'sig_slow.py');
    fs.writeFileSync(sigScript, 'print("running")\n', 'utf8');

    const sigWrapper = path.join(tmpDir, 'sig_wrapper.mjs');
    if (process.platform === 'win32') {
      fs.writeFileSync(
        sigWrapper,
        [
          "import { pathToFileURL } from 'node:url';",
          "process.on('message', (sig) => process.emit(sig));",
          'await import(pathToFileURL(process.env.COLAB_TEST_SERVER_PATH).href);',
        ].join('\n'),
        'utf8'
      );
    }

    const spawnSigServer = (subDirName, extraEnv = {}) => {
      const sDir = path.join(tmpDir, subDirName);
      if (process.platform === 'win32') {
        return startMcpProcess(
          mock.url,
          sDir,
          { COLAB_TEST_SERVER_PATH: SERVER_PATH, ...extraEnv },
          { scriptPath: sigWrapper, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }
        );
      }
      return startMcpProcess(mock.url, sDir, extraEnv);
    };

    const sendSig = (proc, sig) => {
      if (process.platform === 'win32') proc.child.send(sig);
      else proc.child.kill(sig);
    };

    // A) Active ephemeral runtime during delayed execute_code -> SIGTERM deletes it immediately before exit
    const mcpSig1 = spawnSigServer('sig-state-1');
    try {
      await mcpSig1.rpc('initialize', { protocolVersion: '2025-06-18' });
      mock.state.deletedRuntimes.length = 0;
      mock.state.execDelayMs = 2000;
      const execStarted = new Promise((resolve) => {
        mock.state.onExecStart = resolve;
      });
      const runP = mcpSig1.callTool('colab_run_script', { path: sigScript, keep: false }).catch((err) => err);
      await execStarted;
      assert.equal(mock.state.runtimes.size, 1);
      const [ephemeralRt] = [...mock.state.runtimes.keys()];

      const t0 = Date.now();
      const exitP = new Promise((resolve) => mcpSig1.child.once('exit', (code, signal) => resolve({ code, signal })));
      sendSig(mcpSig1, 'SIGTERM');
      const [exitInfo, runOutcome] = await Promise.all([exitP, runP]);
      const elapsedMs = Date.now() - t0;

      assert.equal(exitInfo.code, 0);
      assert.ok(elapsedMs < 1500, `expected prompt cleanup exit before 2s execDelay, took ${elapsedMs}ms`);
      assert.ok(mock.state.deletedRuntimes.includes(ephemeralRt));
      assert.equal(mock.state.runtimes.size, 0);
      assert.ok(runOutcome instanceof Error);
    } finally {
      mock.state.execDelayMs = 0;
      mock.state.onExecStart = null;
      await mcpSig1.close();
    }

    // B) Mid-create SIGINT -> shuttingDown guard deletes newly created runtime before exit
    const mcpSig2 = spawnSigServer('sig-state-2');
    try {
      await mcpSig2.rpc('initialize', { protocolVersion: '2025-06-18' });
      mock.state.deletedRuntimes.length = 0;
      mock.state.createRuntimeDelayMs = 150;
      const createStarted = new Promise((resolve) => {
        mock.state.onCreateRuntimeStart = resolve;
      });
      const runP2 = mcpSig2.callTool('colab_run_script', { path: sigScript, keep: false }).catch((err) => err);
      await createStarted;
      const exitP2 = new Promise((resolve) => mcpSig2.child.once('exit', (code, signal) => resolve({ code, signal })));
      sendSig(mcpSig2, 'SIGINT');
      const [exitInfo2, runOutcome2] = await Promise.all([exitP2, runP2]);

      assert.equal(exitInfo2.code, 0);
      assert.equal(mock.state.deletedRuntimes.length, 1);
      assert.equal(mock.state.runtimes.size, 0);
      assert.equal(runOutcome2.isError, true);
      assert.equal(runOutcome2.structuredContent.ok, false);
      assert.equal(runOutcome2.structuredContent.error, 'server shutting down');
    } finally {
      mock.state.createRuntimeDelayMs = 0;
      mock.state.onCreateRuntimeStart = null;
      await mcpSig2.close();
    }

    // C) Concurrent active execute_code + mid-create SIGTERM cleans up BOTH runtimes before exit
    const mcpSig3 = spawnSigServer('sig-state-3', { COLAB_SHUTDOWN_TIMEOUT_MS: '3000' });
    try {
      await mcpSig3.rpc('initialize', { protocolVersion: '2025-06-18' });
      mock.state.deletedRuntimes.length = 0;
      mock.state.execDelayMs = 2500;
      mock.state.createRuntimeDelayMs = 0;
      const execStarted3 = new Promise((resolve) => {
        mock.state.onExecStart = resolve;
      });
      const runActiveP = mcpSig3.callTool('colab_run_script', { path: sigScript, keep: false }).catch((err) => err);
      await execStarted3;
      assert.equal(mock.state.runtimes.size, 1);
      const [activeRt3] = [...mock.state.runtimes.keys()];

      mock.state.createRuntimeDelayMs = 400;
      const createStarted3 = new Promise((resolve) => {
        mock.state.onCreateRuntimeStart = resolve;
      });
      const runMidCreateP = mcpSig3.callTool('colab_run_script', { path: sigScript, keep: false }).catch((err) => err);
      await createStarted3;

      const t0 = Date.now();
      const exitP3 = new Promise((resolve) => mcpSig3.child.once('exit', (code, signal) => resolve({ code, signal })));
      sendSig(mcpSig3, 'SIGTERM');
      const [exitInfo3, activeOutcome, midCreateOutcome] = await Promise.all([exitP3, runActiveP, runMidCreateP]);
      const elapsedMs3 = Date.now() - t0;

      assert.equal(exitInfo3.code, 0);
      assert.ok(elapsedMs3 < 2000, `expected concurrent active+mid-create cleanup before 2.5s execDelay, took ${elapsedMs3}ms`);
      assert.equal(mock.state.deletedRuntimes.length, 2);
      assert.ok(mock.state.deletedRuntimes.includes(activeRt3));
      assert.equal(mock.state.runtimes.size, 0);
      assert.ok(activeOutcome instanceof Error);
      assert.equal(midCreateOutcome.isError, true);
      assert.equal(midCreateOutcome.structuredContent.ok, false);
      assert.equal(midCreateOutcome.structuredContent.error, 'server shutting down');
    } finally {
      mock.state.execDelayMs = 0;
      mock.state.createRuntimeDelayMs = 0;
      mock.state.onExecStart = null;
      mock.state.onCreateRuntimeStart = null;
      await mcpSig3.close();
    }
  });

  await t.test('21. _map_files fails fast on 403 and _push_dir skips symlink cycles and aliases cleanly', async () => {
    const helperPath = path.join(ROOT, 'tools', 'colab_drive_helper.py');

    // A) _map_files across 16 tasks where task #0 raises DriveHttpError(403) fails fast and cancels queued tasks
    const fastFailPy = [
      'import importlib.util, threading, time',
      `spec = importlib.util.spec_from_file_location("colab_drive_helper", ${JSON.stringify(helperPath)})`,
      'h = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(h)',
      'lock = threading.Lock()',
      'completed = []',
      'def worker(idx):',
      '    if idx == 0:',
      '        raise h.DriveHttpError("forbidden", status=403)',
      '    time.sleep(0.25)',
      '    with lock:',
      '        completed.append(idx)',
      '    return idx',
      't0 = time.monotonic()',
      'raised = None',
      'try:',
      '    h._map_files(worker, list(range(16)))',
      'except h.DriveHttpError as err:',
      '    raised = err.status',
      'elapsed = time.monotonic() - t0',
      'assert raised == 403, f"expected 403, got {raised}"',
      'assert elapsed < 0.8, f"expected fast-fail, took {elapsed:.3f}s"',
      'assert len(completed) < 8, f"expected <8 completed, got {len(completed)}"',
      'print("MAP_FAST_FAIL_OK")',
    ].join('\n');
    const fastFailRes = await runPythonCode(fastFailPy);
    assert.equal(fastFailRes.code, 0, fastFailRes.stderr);
    assert.match(fastFailRes.stdout, /MAP_FAST_FAIL_OK/);

    // B) Real end-to-end _push_dir via colab_run_script with checkpoint-100, latest -> checkpoint-100, and cycle -> root
    const contentRoot = path.join(tmpDir, 'colab-content-symlink');
    const symRunDir = path.join(contentRoot, 'sym_run');
    const ckptDir = path.join(symRunDir, 'checkpoint-100');
    fs.mkdirSync(ckptDir, { recursive: true });
    const weightsBuf = crypto.randomBytes(4096);
    const weightsSha = crypto.createHash('sha256').update(weightsBuf).digest('hex');
    fs.writeFileSync(path.join(ckptDir, 'weights.bin'), weightsBuf);

    const makeDirLink = (target, linkPath) => {
      try {
        fs.symlinkSync(target, linkPath, 'dir');
        return 'symlink';
      } catch (err) {
        if (err.code === 'EPERM' && process.platform === 'win32') {
          try {
            fs.symlinkSync(target, linkPath, 'junction');
            return 'junction';
          } catch (jErr) {
            if (jErr.code === 'EPERM') return 'eperm';
            throw jErr;
          }
        }
        if (err.code === 'EPERM') return 'eperm';
        throw err;
      }
    };

    const latestKind = makeDirLink(ckptDir, path.join(symRunDir, 'latest'));
    const cycleKind = makeDirLink(symRunDir, path.join(ckptDir, 'cycle'));

    if (latestKind !== 'eperm' && cycleKind !== 'eperm') {
      const noopScript = path.join(tmpDir, 'noop_sym.py');
      fs.writeFileSync(noopScript, 'print("SYM_READY")\n', 'utf8');
      mock.state.contentRoot = contentRoot;
      mock.state.execPythonUserScripts = true;
      try {
        const resSym = await mcp.callTool('colab_run_script', {
          path: noopScript,
          keep: false,
          drivePush: [{ remotePath: 'sym_run', drivePath: 'hardening/sym_run' }],
        });
        assert.equal(resSym.structuredContent.ok, true);
        const pushed = resSym.structuredContent.drivePost.pushed[0].files;
        assert.equal(pushed.length, 1);
        assert.equal(pushed[0].drivePath, 'hardening/sym_run/checkpoint-100/weights.bin');
        assert.equal(findMockDrivePath(mock.state.drive, 'hardening/sym_run/latest'), null);
        assert.equal(findMockDrivePath(mock.state.drive, 'hardening/sym_run/latest/weights.bin'), null);
        assert.equal(findMockDrivePath(mock.state.drive, 'hardening/sym_run/checkpoint-100/cycle'), null);
        const uploadedItem = findMockDrivePath(mock.state.drive, 'hardening/sym_run/checkpoint-100/weights.bin');
        assert.equal(crypto.createHash('sha256').update(uploadedItem.content).digest('hex'), weightsSha);
      } finally {
        mock.state.execPythonUserScripts = false;
        mock.state.contentRoot = null;
      }
    }

    // C) Python helper test for alphabetical-before-target symlink priority (a_latest -> z_target) + cycle -> root
    const aliasDir = path.join(tmpDir, 'py-sym-alias');
    const zTarget = path.join(aliasDir, 'z_target');
    const aLatest = path.join(aliasDir, 'a_latest');
    const zCycle = path.join(zTarget, 'cycle');
    fs.mkdirSync(zTarget, { recursive: true });
    fs.writeFileSync(path.join(zTarget, 'model.pt'), Buffer.from('weights-v1', 'utf8'));

    const aliasKind = makeDirLink(zTarget, aLatest);
    const aliasCycleKind = makeDirLink(aliasDir, zCycle);
    const needFullPatch = aliasKind === 'eperm' || aliasCycleKind === 'eperm';
    const needIslinkPatch = needFullPatch || aliasKind === 'junction' || aliasCycleKind === 'junction';
    if (aliasKind === 'eperm') fs.mkdirSync(aLatest, { recursive: true });
    if (aliasCycleKind === 'eperm') fs.mkdirSync(zCycle, { recursive: true });

    const aliasPy = [
      'import importlib.util, os',
      `spec = importlib.util.spec_from_file_location("colab_drive_helper", ${JSON.stringify(helperPath)})`,
      'h = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(h)',
      `alias_dir = ${JSON.stringify(aliasDir)}`,
      `z_target = ${JSON.stringify(zTarget)}`,
      `a_latest = ${JSON.stringify(aLatest)}`,
      `z_cycle = ${JSON.stringify(zCycle)}`,
      `need_islink_patch = ${needIslinkPatch ? 'True' : 'False'}`,
      `need_full_patch = ${needFullPatch ? 'True' : 'False'}`,
      'orig_islink = os.path.islink',
      'orig_realpath = os.path.realpath',
      'if need_islink_patch:',
      '    def fake_islink(p):',
      '        np = os.path.normcase(os.path.abspath(p))',
      '        if np in (os.path.normcase(os.path.abspath(a_latest)), os.path.normcase(os.path.abspath(z_cycle))):',
      '            return True',
      '        return orig_islink(p)',
      '    os.path.islink = fake_islink',
      'if need_full_patch:',
      '    def fake_realpath(p):',
      '        np = os.path.normcase(os.path.abspath(p))',
      '        if np == os.path.normcase(os.path.abspath(a_latest)):',
      '            return orig_realpath(z_target)',
      '        if np == os.path.normcase(os.path.abspath(z_cycle)):',
      '            return orig_realpath(alias_dir)',
      '        return orig_realpath(p)',
      '    os.path.realpath = fake_realpath',
      'uploaded = []',
      'h._list_files = lambda cfg, q: []',
      'h._create_folder = lambda cfg, parent_id, name: f"fld-{name}"',
      'def fake_upload(cfg, local_path, parent_id, name, drive_path, existing_item=None, files_out=None):',
      '    uploaded.append(drive_path)',
      '    return {"remotePath": local_path, "drivePath": drive_path, "id": "id-1", "bytes": os.path.getsize(local_path)}',
      'h._upload_local_file = fake_upload',
      'try:',
      '    files_out = []',
      '    h._push_dir({"token": "t", "api_base": "http://invalid", "upload_base": "http://invalid"}, alias_dir, "root-fld", "run", files_out)',
      '    assert uploaded == ["run/z_target/model.pt"], f"unexpected uploads: {uploaded}"',
      '    assert [f["drivePath"] for f in files_out] == ["run/z_target/model.pt"]',
      '    print("SYMLINK_ALIAS_CYCLE_OK")',
      'finally:',
      '    os.path.islink = orig_islink',
      '    os.path.realpath = orig_realpath',
    ].join('\n');
    const aliasRes = await runPythonCode(aliasPy);
    assert.equal(aliasRes.code, 0, aliasRes.stderr);
    assert.match(aliasRes.stdout, /SYMLINK_ALIAS_CYCLE_OK/);
  });

  await t.test('22. Drive 410 via _query_resumable_offset preserves POST metadata (name & parents) across session restart', async () => {
    const postRaw = (targetUrl, bodyObj) =>
      new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const body = JSON.stringify(bodyObj);
        const req = http.request(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: `${u.pathname}${u.search}`,
            method: 'POST',
            headers: {
              authorization: 'Bearer mock-adc-token',
              'x-goog-user-project': 'test-proj',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (d) => chunks.push(d));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
          }
        );
        req.on('error', reject);
        req.write(body);
        req.end();
      });

    // Validate mock POST /upload/drive/v3/files guard rejects missing/empty name or parents with HTTP 400
    const badNoParents = await postRaw(`${mock.driveUploadBase}/files?uploadType=resumable`, { name: 'bad.bin' });
    assert.equal(badNoParents.status, 400);
    const badEmptyParents = await postRaw(`${mock.driveUploadBase}/files?uploadType=resumable`, {
      name: 'bad.bin',
      parents: [],
    });
    assert.equal(badEmptyParents.status, 400);
    const badNoName = await postRaw(`${mock.driveUploadBase}/files?uploadType=resumable`, { parents: ['root'] });
    assert.equal(badNoName.status, 400);

    const contentRoot = path.join(tmpDir, 'colab-content-query410');
    fs.mkdirSync(contentRoot, { recursive: true });
    mock.state.contentRoot = contentRoot;
    mock.state.execPythonUserScripts = true;
    const drive = mock.state.drive;
    drive.pageSizeLimit = 1000;
    drive.headerViolations.length = 0;

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const payloadBuf = crypto.randomBytes(9 * 1024 * 1024 + 37);
    const payloadSha = sha256(payloadBuf);
    fs.writeFileSync(path.join(contentRoot, 'restart_via_query.bin'), payloadBuf);

    const noopScript = path.join(tmpDir, 'noop_query410.py');
    fs.writeFileSync(noopScript, 'print("QUERY410_READY")\n', 'utf8');

    try {
      drive.postInitMetas.length = 0;
      drive.failChunkPut503Once = true;
      drive.failOffsetQuery410Once = true;
      drive.sawOffsetQuery = false;
      drive.saw410 = false;
      drive.offsetQueryCount = 0;

      const res = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePush: [{ remotePath: 'restart_via_query.bin', drivePath: 'hardening/query410/restart_via_query.bin' }],
      });

      assert.equal(res.structuredContent.ok, true);
      assert.equal(drive.failChunkPut503Once, false);
      assert.equal(drive.failOffsetQuery410Once, false);
      assert.equal(drive.sawOffsetQuery, true);
      assert.equal(drive.saw410, true);
      assert.equal(drive.offsetQueryCount, 1);

      const targetFolder = findMockDrivePath(drive, 'hardening/query410');
      assert.ok(targetFolder);
      assert.equal(drive.postInitMetas.length, 2);
      for (const initMeta of drive.postInitMetas) {
        assert.equal(initMeta.name, 'restart_via_query.bin');
        assert.deepEqual(initMeta.parents, [targetFolder.id]);
      }

      const uploaded = findMockDrivePath(drive, 'hardening/query410/restart_via_query.bin');
      assert.ok(uploaded);
      assert.equal(uploaded.parentId, targetFolder.id);
      assert.equal(res.structuredContent.drivePost.pushed[0].files[0].id, uploaded.id);
      assert.equal(sha256(uploaded.content), payloadSha);
      assert.equal(drive.headerViolations.length, 0);
      assert.equal(mock.state.runtimes.size, 0);
    } finally {
      drive.failChunkPut503Once = false;
      drive.failOffsetQuery410Once = false;
      mock.state.execPythonUserScripts = false;
      mock.state.contentRoot = null;
    }
  });

  await t.test('23. streaming download truncation rejection and zero leaked .part-* files (Node colab_download + Python drivePull)', async () => {
    const waitZeroPartFiles = async (dir) => {
      for (let i = 0; i < 40; i++) {
        const parts = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes('.part-')) : [];
        if (parts.length === 0) return [];
        await new Promise((r) => setTimeout(r, 15));
      }
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes('.part-')) : [];
    };

    // A) Node colab_download truncation & fallback rejection
    const dlDir = path.join(tmpDir, 'dl-trunc');
    fs.mkdirSync(dlDir, { recursive: true });
    const srcSample = path.join(tmpDir, 'sample4k.bin');
    fs.writeFileSync(srcSample, crypto.randomBytes(4096));
    const sentinelPath = path.join(dlDir, 'sentinel.bin');
    fs.writeFileSync(sentinelPath, 'sentinel-keep-intact', 'utf8');

    await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    try {
      const up = await mcp.callTool('colab_upload', { localPath: srcSample, remotePath: 'trunc/sample4k.bin' });
      assert.equal(up.structuredContent.ok, true);

      // A1) /files/ returns 200 OK with Content-Length: 4096, writes 512 bytes, destroys socket -> rejects on fresh path
      mock.state.filesDownloadMode = 'truncate_with_cl';
      const missingPath = path.join(dlDir, 'missing1.bin');
      const r1 = await mcp.callTool('colab_download', { remotePath: 'trunc/sample4k.bin', localPath: missingPath });
      assert.equal(r1.isError, true);
      assert.equal(fs.existsSync(missingPath), false);
      assert.deepEqual(await waitZeroPartFiles(dlDir), []);

      // A2) /files/ truncation must not overwrite pre-existing sentinel destination
      const r2 = await mcp.callTool('colab_download', { remotePath: 'trunc/sample4k.bin', localPath: sentinelPath });
      assert.equal(r2.isError, true);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'sentinel-keep-intact');
      assert.deepEqual(await waitZeroPartFiles(dlDir), []);

      // A3) /files/ chunked 200 OK without Content-Length destroyed mid-stream -> res.on('close') with !res.complete rejects
      mock.state.filesDownloadMode = 'truncate_chunked';
      const missingChunked = path.join(dlDir, 'missing2.bin');
      const r3 = await mcp.callTool('colab_download', { remotePath: 'trunc/sample4k.bin', localPath: missingChunked });
      assert.equal(r3.isError, true);
      assert.equal(fs.existsSync(missingChunked), false);
      assert.deepEqual(await waitZeroPartFiles(dlDir), []);

      // A4) /files/ 404 + /api/contents 500 -> throws and leaves sentinel intact with zero .part-* files
      mock.state.filesDownloadMode = 'normal';
      mock.state.disableFilesDownload = true;
      mock.state.contentsDownloadMode = 'fail_500';
      const r4 = await mcp.callTool('colab_download', { remotePath: 'trunc/sample4k.bin', localPath: sentinelPath });
      assert.equal(r4.isError, true);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'sentinel-keep-intact');
      assert.deepEqual(await waitZeroPartFiles(dlDir), []);

      // A5) /files/ 404 + /api/contents truncated 512/4096 -> rejects and leaves sentinel intact with zero .part-* files
      mock.state.contentsDownloadMode = 'truncate_with_cl';
      const r5 = await mcp.callTool('colab_download', { remotePath: 'trunc/sample4k.bin', localPath: sentinelPath });
      assert.equal(r5.isError, true);
      assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'sentinel-keep-intact');
      assert.deepEqual(await waitZeroPartFiles(dlDir), []);
    } finally {
      mock.state.filesDownloadMode = 'normal';
      mock.state.contentsDownloadMode = 'normal';
      mock.state.disableFilesDownload = false;
      await mcp.callTool('colab_delete', {});
    }
    assert.equal(mock.state.runtimes.size, 0);

    // B) Python drivePull truncation retry & exhaustion
    const contentRoot = path.join(tmpDir, 'colab-content-pull-trunc');
    const pulledDir = path.join(contentRoot, 'pulled');
    fs.mkdirSync(pulledDir, { recursive: true });
    mock.state.contentRoot = contentRoot;
    mock.state.execPythonUserScripts = true;

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const drive = mock.state.drive;
    const fTrunc = putMockDriveItem(drive, {
      parentId: 'root',
      name: 'trunc_pull',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const payload2k = crypto.randomBytes(2048);
    const payload2kSha = sha256(payload2k);
    putMockDriveItem(drive, { parentId: fTrunc.id, name: 'payload2k.bin', content: payload2k });

    const noopScript = path.join(tmpDir, 'noop_pull_trunc.py');
    fs.writeFileSync(noopScript, 'print("PULL_TRUNC_READY")\n', 'utf8');

    try {
      // B1) Attempt 1 truncates 256/2048 bytes and destroys socket; Attempt 2 succeeds with exact SHA-256
      drive.truncateMediaAttempts = 1;
      drive.mediaGetAttempts = 0;
      const okDest = path.join(pulledDir, 'ok_after_retry.bin');
      const pullOkRes = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePull: [{ drivePath: 'trunc_pull/payload2k.bin', remotePath: 'pulled/ok_after_retry.bin' }],
      });
      assert.equal(pullOkRes.structuredContent.ok, true);
      assert.equal(drive.mediaGetAttempts, 2);
      assert.equal(drive.truncateMediaAttempts, 0);
      assert.equal(sha256(fs.readFileSync(okDest)), payload2kSha);
      assert.deepEqual(await waitZeroPartFiles(pulledDir), []);
      assert.deepEqual(await waitZeroPartFiles(contentRoot), []);

      // B2) All 3 attempts truncate 256/2048 bytes -> fails (ok: false), does not create destination or leak .part-*
      drive.truncateMediaAttempts = 3;
      drive.mediaGetAttempts = 0;
      const neverCreated = path.join(pulledDir, 'never_created.bin');
      const pullFailRes = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePull: [{ drivePath: 'trunc_pull/payload2k.bin', remotePath: 'pulled/never_created.bin' }],
      });
      assert.equal(pullFailRes.isError, true);
      assert.equal(drive.mediaGetAttempts, 3);
      assert.equal(drive.truncateMediaAttempts, 0);
      assert.equal(fs.existsSync(neverCreated), false);
      assert.deepEqual(await waitZeroPartFiles(pulledDir), []);
      assert.deepEqual(await waitZeroPartFiles(contentRoot), []);

      // B3) All 3 attempts truncate against pre-existing destination -> sentinel stays intact with zero .part-*
      const sentinelDrive = path.join(pulledDir, 'sentinel_drive.bin');
      fs.writeFileSync(sentinelDrive, 'drive-sentinel-intact', 'utf8');
      drive.truncateMediaAttempts = 3;
      drive.mediaGetAttempts = 0;
      const pullFailSentinel = await mcp.callTool('colab_run_script', {
        path: noopScript,
        keep: false,
        drivePull: [{ drivePath: 'trunc_pull/payload2k.bin', remotePath: 'pulled/sentinel_drive.bin' }],
      });
      assert.equal(pullFailSentinel.isError, true);
      assert.equal(drive.mediaGetAttempts, 3);
      assert.equal(fs.readFileSync(sentinelDrive, 'utf8'), 'drive-sentinel-intact');
      assert.deepEqual(await waitZeroPartFiles(pulledDir), []);
      assert.deepEqual(await waitZeroPartFiles(contentRoot), []);
      assert.equal(mock.state.runtimes.size, 0);
    } finally {
      drive.truncateMediaAttempts = 0;
      mock.state.execPythonUserScripts = false;
      mock.state.contentRoot = null;
    }
  });

  await t.test('24. real-time colab_specs, formatSpecKey 11+ specs, dynamic spec resolution, and unknown spec rejection', async () => {
    const expectedBuiltinSpecs = [
      'cpu',
      'cpu_highmem',
      'gpu_a100',
      'gpu_a100_highmem',
      'gpu_g4',
      'gpu_h100',
      'gpu_l4',
      'gpu_t4',
      'gpu_t4_highmem',
      'tpu_v5e1',
      'tpu_v6e1',
    ];
    assert.deepEqual(Object.keys(SPECS).sort(), expectedBuiltinSpecs);
    for (const k of expectedBuiltinSpecs) {
      assert.equal(formatSpecKey(SPECS[k]), k);
    }
    assert.equal(
      formatSpecKey({ variant: 'VARIANT_NPU', accelerator: 'X1', shape: 'SHAPE_EXTREME' }),
      'npu_x1_extreme'
    );
    assert.equal(
      formatSpecKey({ variant: 'VARIANT_TPU', accelerator: 'V6E1', shape: 'SHAPE_UNSPECIFIED' }),
      'tpu_v6e1'
    );
    assert.equal(formatSpecKey({}), 'custom_none');

    const b200Key = { accelerator: 'B200', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' };
    const v100Key = { accelerator: 'V100', shape: 'SHAPE_STANDARD', variant: 'VARIANT_GPU' };
    mock.state.runtimeSpecs = [
      ...expectedBuiltinSpecs.map((k) => ({ key: SPECS[k], eligible: true })),
      { key: b200Key, eligible: true },
      { key: v100Key, eligible: false },
    ];
    mock.state.subscriptionTier = 'SUBSCRIPTION_TIER_PRO_PLUS';

    const okScript = path.join(tmpDir, 'spec_run.py');
    fs.writeFileSync(okScript, 'print("SPEC_OK")\n', 'utf8');

    try {
      const specsRes = await mcp.callTool('colab_specs', {});
      const sc = specsRes.structuredContent;
      assert.equal(sc.subscriptionTier, 'SUBSCRIPTION_TIER_PRO_PLUS');
      assert.equal(sc.runtimeSpecs.length, 13);
      for (const entry of sc.runtimeSpecs) {
        assert.equal(entry.spec, formatSpecKey(entry.key));
      }
      const expectedAvailable = [...expectedBuiltinSpecs, 'gpu_b200'].sort();
      assert.deepEqual(sc.availableSpecs, expectedAvailable);
      assert.equal(sc.availableSpecs.includes('gpu_v100'), false);

      // colab_ensure_runtime creates newly built-in specs (gpu_g4, tpu_v6e1) + dynamic future spec (gpu_b200)
      const rtG4 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_g4' });
      assert.equal(rtG4.structuredContent.ok, true);
      assert.equal(rtG4.structuredContent.spec, 'gpu_g4');
      assert.deepEqual(mock.state.runtimes.get(rtG4.structuredContent.runtime).spec, SPECS.gpu_g4);

      const rtTpu6 = await mcp.callTool('colab_ensure_runtime', { spec: 'tpu_v6e1' });
      assert.equal(rtTpu6.structuredContent.ok, true);
      assert.equal(rtTpu6.structuredContent.spec, 'tpu_v6e1');
      assert.deepEqual(mock.state.runtimes.get(rtTpu6.structuredContent.runtime).spec, SPECS.tpu_v6e1);

      const rtB200 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_b200' });
      assert.equal(rtB200.structuredContent.ok, true);
      assert.equal(rtB200.structuredContent.spec, 'gpu_b200');
      assert.deepEqual(mock.state.runtimes.get(rtB200.structuredContent.runtime).spec, b200Key);

      const rtB200Reuse = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_b200' });
      assert.equal(rtB200Reuse.structuredContent.reused, true);
      assert.equal(rtB200Reuse.structuredContent.runtime, rtB200.structuredContent.runtime);

      await mcp.callTool('colab_delete', {});
      assert.equal(mock.state.runtimes.size, 0);

      // colab_run_script creates newly built-in specs + dynamic future spec and cleans up
      for (const [alias, expectedSpecObj] of [
        ['gpu_g4', SPECS.gpu_g4],
        ['tpu_v6e1', SPECS.tpu_v6e1],
        ['gpu_b200', b200Key],
      ]) {
        mock.state.createdRuntimes.length = 0;
        const runRes = await mcp.callTool('colab_run_script', { path: okScript, spec: alias, keep: false });
        assert.equal(runRes.structuredContent.ok, true);
        assert.equal(mock.state.createdRuntimes.length, 1);
        assert.deepEqual(mock.state.createdRuntimes[0].runtimeSpec, expectedSpecObj);
        assert.equal(mock.state.runtimes.size, 0);
      }

      // Genuinely unknown spec fails on both colab_ensure_runtime and colab_run_script
      const beforeRtCount = mock.state.nextRt;
      const badEnsure = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_nonexistent' });
      assert.equal(badEnsure.isError, true);
      assert.match(badEnsure.content[0].text, /unknown spec 'gpu_nonexistent'/);
      assert.match(badEnsure.content[0].text, /gpu_b200/);

      const badRun = await mcp.callTool('colab_run_script', { path: okScript, spec: 'gpu_nonexistent', keep: false });
      assert.equal(badRun.isError, true);
      assert.match(badRun.content[0].text, /unknown spec 'gpu_nonexistent'/);
      assert.equal(mock.state.nextRt, beforeRtCount);
      assert.equal(mock.state.runtimes.size, 0);
    } finally {
      mock.state.runtimeSpecs = null;
      mock.state.subscriptionTier = null;
    }
  });

  await t.test('25. previousRuntimeDeleted reflects delete_runtime failure vs success on spec switch', async () => {
    const rt1Res = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_t4' });
    assert.equal(rt1Res.structuredContent.ok, true);
    const rt1 = rt1Res.structuredContent.runtime;

    mock.state.failDeleteRuntimeOnce = true;
    const rt2Res = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_a100', replaceExisting: true });
    assert.equal(rt2Res.structuredContent.ok, true);
    assert.equal(rt2Res.structuredContent.replacedRuntime, rt1);
    assert.equal(rt2Res.structuredContent.previousRuntimeDeleted, false);
    assert.equal(mock.state.failDeleteRuntimeOnce, false);
    assert.equal(mock.state.runtimes.has(rt1), true);
    const rt2 = rt2Res.structuredContent.runtime;

    const rt3Res = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_l4', replaceExisting: true });
    assert.equal(rt3Res.structuredContent.ok, true);
    assert.equal(rt3Res.structuredContent.replacedRuntime, rt2);
    assert.equal(rt3Res.structuredContent.previousRuntimeDeleted, true);
    assert.equal(mock.state.runtimes.has(rt2), false);

    await mcp.callTool('colab_delete', { runtime: rt1 });
    await mcp.callTool('colab_delete', {});
    assert.equal(mock.state.runtimes.size, 0);
  });

  await t.test('26. findGcloud guards unset LOCALAPPDATA and install.sh enforces pure LF via .gitattributes', async () => {
    const savedLocalAppData = process.env.LOCALAPPDATA;
    const savedGcloudCmd = process.env.GCLOUD_CMD;
    try {
      delete process.env.LOCALAPPDATA;
      delete process.env.GCLOUD_CMD;
      const found = findGcloud();
      assert.equal(typeof found, 'string');
      assert.ok(found.length > 0);
      assert.equal(found.startsWith('Google'), false);
      assert.ok(found === 'gcloud' || path.isAbsolute(found), `expected 'gcloud' or absolute path, got: ${found}`);

      const customGcloud = path.join(tmpDir, 'custom-gcloud-bin');
      fs.writeFileSync(customGcloud, '#!/bin/sh\n', 'utf8');
      assert.equal(findGcloud(customGcloud), customGcloud);
    } finally {
      if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = savedLocalAppData;
      if (savedGcloudCmd === undefined) delete process.env.GCLOUD_CMD;
      else process.env.GCLOUD_CMD = savedGcloudCmd;
    }

    const installSh = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
    assert.equal(installSh.includes('\r'), false);
    assert.ok(installSh.includes('\n'));

    const gitattributes = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');
    assert.ok(gitattributes.includes('*.sh text eol=lf'));
  });
});
