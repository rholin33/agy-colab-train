import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createColabClient } from '../tools/colab_client.mjs';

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
    failNextUploadPut: false,
    simulatePartial308Once: false,
    failChunkPut503Once: false,
    failChunkPut410Once: false,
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
      if (drive.transferDelayMs > 0) {
        drive.activeTransfers += 1;
        drive.peakActiveTransfers = Math.max(drive.peakActiveTransfers, drive.activeTransfers);
        try {
          await new Promise((r) => setTimeout(r, drive.transferDelayMs));
        } finally {
          drive.activeTransfers -= 1;
        }
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(item.content);
      return true;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: item.id, name: item.name, mimeType: item.mimeType, size: String(item.content.length) }));
    return true;
  }

  const uploadInitM = url.pathname.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/);
  if (uploadInitM && (req.method === 'POST' || req.method === 'PATCH') && url.searchParams.get('uploadType') === 'resumable') {
    const meta = JSON.parse(rawBody.toString('utf8'));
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
      if (Number(queryM[1]) !== sess.expectedLength) {
        res.writeHead(400);
        res.end(`bad Content-Range query: ${contentRange}`);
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
      const m = String(contentRange || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (!m || Number(m[1]) !== sess.received || Number(m[2]) - Number(m[1]) + 1 !== rawBody.length || Number(m[3]) !== sess.expectedLength) {
        res.writeHead(400);
        res.end(`bad Content-Range: ${contentRange}`);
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
    sessions: new Map(),
    files: new Map(), // relPath -> Buffer
    deletedSessions: [],
    deletedRuntimes: [],
    deletedContentsPaths: [],
    execCalls: [],
    failFirstAuthCount: 0,
    failStaleSessionOnce: false,
    failCreateRuntimeOnce: false,
    execTransientFailuresBeforeOk: 0,
    execThrowAfterCreateSession: false,
    execDelayMs: 0,
    disableFilesDownload: false,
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
            sendResult({
              content: [{ type: 'text', text: '{"specs":["gpu_t4","gpu_a100"]}' }],
              structuredContent: { specs: [{ accelerator: 'T4', eligible: true }] },
            });
            return;
          }
          if (toolName === 'create_runtime') {
            if (state.failCreateRuntimeOnce) {
              state.failCreateRuntimeOnce = false;
              sendResult({ content: [{ type: 'text', text: 'quota exceeded' }], isError: true });
              return;
            }
            const name = `runtimes/rt-${state.nextRt++}`;
            state.runtimes.set(name, { name, spec: args.runtime?.runtimeSpec });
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
            if (state.execDelayMs > 0) {
              await new Promise((r) => setTimeout(r, state.execDelayMs));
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
          const buf = state.files.get(rel);
          if (!buf) {
            res.writeHead(404);
            res.end('not found');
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
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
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
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startMcpProcess(mcpUrl, stateDir, extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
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

  child.stdout.on('data', (chunk) => {
    raw = Buffer.concat([raw, chunk]);
    let nl;
    while ((nl = raw.indexOf(0x0a)) >= 0) {
      const line = raw.subarray(0, nl).toString('utf8').trim();
      raw = raw.subarray(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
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
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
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
      new Promise((resolve) => {
        pending.set(id, resolve);
      }),
    close: async () => {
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
});
