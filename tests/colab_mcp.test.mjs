import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER_PATH = path.join(ROOT, 'tools', 'colab-mcp-server.mjs');

function startMockColabServer() {
  const state = {
    validToken: 'tok-initial',
    activeSessionId: 'mcp-ses-1',
    nextRt: 1,
    runtimes: new Map(),
    sessions: new Map(),
    files: new Map(), // relPath -> { chunks: Map, buf: Buffer }
    deletedSessions: [],
    deletedRuntimes: [],
    execCalls: [],
    failFirstAuthCount: 0,
    failStaleSessionOnce: false,
    execTransientFailuresBeforeOk: 0,
    execThrowAfterCreateSession: false,
    disableFilesDownload: false,
    sseForNextExec: false,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');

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
            const addr = server.address();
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
        if (req.method === 'PUT') {
          const payload = JSON.parse(rawBody.toString('utf8'));
          if (payload.type === 'directory') {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          const buf = Buffer.from(payload.content || '', 'base64');
          if (payload.chunk === undefined) {
            state.files.set(rel, buf);
          } else {
            const prev = state.files.get(rel) || Buffer.alloc(0);
            state.files.set(rel, Buffer.concat([prev, buf]));
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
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
      resolve({
        state,
        url: `http://127.0.0.1:${addr.port}/mcp`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startMcpProcess(mcpUrl, stateDir) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      COLAB_MCP_URL: mcpUrl,
      COLAB_PROJECT: 'test-proj',
      COLAB_TOKEN: 'mock-adc-token',
      COLAB_STATE_DIR: stateDir,
      COLAB_REATTACH_DELAY_MS: '10',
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
      }, 10_000);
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
  const mcp = startMcpProcess(mock.url, stateDir);

  t.after(async () => {
    await mcp.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. initialize & tools/list expose exactly 7 training tools', async () => {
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

  await t.test('4. colab_ensure_runtime validates spec, checks liveness, and isolates spec changes', async () => {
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

    // Changing spec must not reuse cached T4 runtime
    const rtA100 = await mcp.callTool('colab_ensure_runtime', { spec: 'gpu_a100' });
    assert.equal(rtA100.structuredContent.reused, false);
    assert.equal(rtA100.structuredContent.previousRuntime, rtRecreated.structuredContent.runtime);

    // Cleanup both
    await mcp.callTool('colab_delete', { runtime: rtRecreated.structuredContent.runtime });
    await mcp.callTool('colab_delete', {});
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

  await t.test('7. streaming >4MiB upload and download (/files + /api/contents fallback) preserve SHA-256', async () => {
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
    const hashDirect = crypto.createHash('sha256').update(fs.readFileSync(outDirect)).digest('hex');
    assert.equal(hashDirect, expectedHash);

    mock.state.disableFilesDownload = true;
    const outFallback = path.join(tmpDir, 'out-fallback.bin');
    const dlFallback = await mcp.callTool('colab_download', { remotePath: 'ckpt/weights.bin', localPath: outFallback });
    assert.equal(dlFallback.structuredContent.via, 'contents');
    const hashFallback = crypto.createHash('sha256').update(fs.readFileSync(outFallback)).digest('hex');
    assert.equal(hashFallback, expectedHash);
    mock.state.disableFilesDownload = false;

    await mcp.callTool('colab_delete', {});
  });

  await t.test('8. colab_run_script env injection respects __future__, missing path fails without runtime, list & delete work', async () => {
    const missingRes = await mcp.callTool('colab_run_script', {
      path: path.join(tmpDir, 'does-not-exist.py'),
    });
    assert.equal(missingRes.structuredContent.ok, false);
    assert.match(missingRes.structuredContent.error, /script not found/);
    assert.equal(mock.state.runtimes.size, 0);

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
});
