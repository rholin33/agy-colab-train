#!/usr/bin/env node
// colab-mcp-server.mjs -- Minimal single-account stdio MCP server for Colab training.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  SPECS,
  createColabClient,
  findGcloud,
  formatSpecKey,
  isTransientOrTimeoutError,
  normalizeRuntimeName,
  pickRuntime,
  pickSession,
} from './colab_client.mjs';

const GCLOUD = findGcloud(process.env.GCLOUD_CMD);
const STATE_DIR =
  process.env.COLAB_STATE_DIR ||
  (process.env.CLOUDSDK_CONFIG ? path.join(process.env.CLOUDSDK_CONFIG, '.colab-train-mcp') : path.join(os.homedir(), '.colab-train-mcp'));
const STATE = path.join(STATE_DIR, 'state.json');
const REATTACH_DELAY_MS = Math.max(0, Number(process.env.COLAB_REATTACH_DELAY_MS ?? '3000'));
const RUNTIME_TTL_MS = 25 * 60 * 1000;
const QUOTA_PROJECT = process.env.COLAB_PROJECT || '';
const HELPER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'colab_drive_helper.py');

const client = createColabClient({
  endpoint: process.env.COLAB_MCP_URL,
  quotaProject: QUOTA_PROJECT,
  gcloudCmd: GCLOUD,
  cloudSdkConfig: process.env.CLOUDSDK_CONFIG,
  manualToken: process.env.COLAB_TOKEN,
});

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE);
}

function forgetRuntime(targetName) {
  const s = loadState();
  if (targetName && s.runtime && s.runtime !== targetName) return;
  delete s.runtime;
  delete s.spec;
  delete s.at;
  saveState(s);
}

let stateLock = Promise.resolve();
function withStateLock(fn) {
  const next = stateLock.then(fn, fn);
  stateLock = next.catch(() => {});
  return next;
}

const activeEphemeralRuntimes = new Set();
const pendingEphemeralCreates = new Set();
let shuttingDown = false;

async function deleteEphemeralRuntimeOnce(rt) {
  if (!rt || !activeEphemeralRuntimes.delete(rt)) return;
  await client.callTool('delete_runtime', { name: rt }, 8_000).catch(() => {});
}

/** Insert `import os` + `os.environ` assignments after leading comments, docstrings, and `__future__` imports. */
function injectEnvVars(code, env) {
  const entries = env && typeof env === 'object' ? Object.entries(env) : [];
  if (entries.length === 0) return code;

  const hasBom = code.startsWith('\uFEFF');
  const body = hasBom ? code.slice(1) : code;
  const lines = body.split('\n');
  let i = 0;

  const skipTrivia = () => {
    while (i < lines.length && /^\s*(?:#.*)?$/.test(lines[i])) i++;
  };

  skipTrivia();

  // Optional leading module docstring (single or triple quoted) before any statements.
  if (i < lines.length) {
    const docMatch = lines[i].match(/^\s*[rRuU]?(?:("""|''')|(["']))/);
    if (docMatch) {
      const triple = docMatch[1];
      if (triple) {
        const afterOpen = lines[i].slice(docMatch[0].length);
        if (afterOpen.includes(triple)) {
          i++;
        } else {
          i++;
          while (i < lines.length && !lines[i].includes(triple)) i++;
          if (i < lines.length) i++;
        }
      } else {
        i++;
      }
      skipTrivia();
    }
  }

  while (i < lines.length && /^\s*from\s+__future__\s+import\b/.test(lines[i])) {
    let parenDepth = 0;
    let continued = false;
    while (i < lines.length) {
      const line = lines[i];
      for (const ch of line) {
        if (ch === '#') break;
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      }
      continued = line.trimEnd().endsWith('\\');
      i++;
      if (parenDepth === 0 && !continued) break;
    }
    skipTrivia();
  }

  const envLines = [
    'import os',
    ...entries.map(([k, v]) => `os.environ[${JSON.stringify(String(k))}] = ${JSON.stringify(String(v))}`),
  ];
  lines.splice(i, 0, ...envLines);
  return (hasBom ? '\uFEFF' : '') + lines.join('\n');
}

async function isRuntimeAlive(runtimeName) {
  try {
    const r = await client.callTool('get_runtime', { name: runtimeName });
    if (r.isError) return false;
    return Boolean(pickRuntime(r.text) || r.structured?.name || r.structured?.connectionInfo?.url);
  } catch {
    return false;
  }
}

async function resolveRuntimeSpec(rawSpec) {
  const norm = String(rawSpec || 'gpu_t4').trim().toLowerCase();
  if (Object.hasOwn(SPECS, norm)) {
    return { spec: norm, runtimeSpec: SPECS[norm] };
  }
  const r = await client.callTool('list_runtime_specs', {});
  const entries = Array.isArray(r.structured?.runtimeSpecs) ? r.structured.runtimeSpecs : [];
  const match = entries.find((item) => item?.key && formatSpecKey(item.key) === norm);
  if (match) {
    return { spec: norm, runtimeSpec: match.key };
  }
  const liveAliases = entries.filter((e) => e?.key).map((e) => formatSpecKey(e.key));
  const known = liveAliases.length > 0 ? [...new Set(liveAliases)] : Object.keys(SPECS);
  throw new Error(`unknown spec '${rawSpec}'; available specs: ${known.join(', ')}`);
}

async function createRuntimeForSpec(spec, preResolved = null) {
  const { runtimeSpec } = preResolved || (await resolveRuntimeSpec(spec));
  const rt = await client.callTool('create_runtime', {
    requestId: randomUUID(),
    runtime: { runtimeSpec },
  });
  const runtime = pickRuntime(rt.text) || rt.structured?.name || null;
  if (!runtime) return { ok: false, stage: 'create_runtime', detail: rt.text.slice(0, 500) };
  return { ok: true, runtime };
}

async function ensureManagedRuntime(spec = 'gpu_t4', { replaceExisting = true } = {}) {
  return withStateLock(async () => {
    const resolved = await resolveRuntimeSpec(spec);
    const normSpec = resolved.spec;
    const st = loadState();
    let previousRuntime;
    let replacedRuntime;
    let previousRuntimeDeleted;
    if (st.runtime && Date.now() - (st.at || 0) < RUNTIME_TTL_MS) {
      if (st.spec === normSpec) {
        if (await isRuntimeAlive(st.runtime)) {
          return { ok: true, runtime: st.runtime, spec: normSpec, reused: true };
        }
        forgetRuntime(st.runtime);
      } else if (replaceExisting) {
        let deleted = false;
        try {
          const del = await client.callTool('delete_runtime', { name: st.runtime });
          deleted = !del.isError;
        } catch {
          deleted = false;
        }
        forgetRuntime(st.runtime);
        replacedRuntime = st.runtime;
        previousRuntimeDeleted = deleted;
      } else {
        previousRuntime = st.runtime;
        previousRuntimeDeleted = false;
      }
    }

    const created = await createRuntimeForSpec(normSpec, resolved);
    if (!created.ok) return created;
    const { runtime } = created;

    saveState({ runtime, spec: normSpec, at: Date.now() });
    return {
      ok: true,
      runtime,
      spec: normSpec,
      reused: false,
      ...(replacedRuntime ? { replacedRuntime, previousRuntimeDeleted } : {}),
      ...(previousRuntime ? { previousRuntime, previousRuntimeDeleted } : {}),
    };
  });
}

function resolveRuntimeArg(runtime) {
  if (runtime) return normalizeRuntimeName(runtime);
  const st = loadState();
  if (st.runtime && Date.now() - (st.at || 0) < RUNTIME_TTL_MS) return st.runtime;
  throw new Error('no active kept runtime; call colab_ensure_runtime or pass runtime explicitly');
}

function scrubToken(text, token) {
  const s = String(text || '');
  return token ? s.split(token).join('[REDACTED]') : s;
}

function validateDrivePath(raw, field) {
  if (typeof raw !== 'string') throw new Error(`${field} must be a non-empty string`);
  let s = raw.trim().replace(/^\/+|\/+$/g, '');
  const low = s.toLowerCase();
  if (low === 'my drive' || low === 'mydrive') s = '';
  else if (low.startsWith('my drive/')) s = s.slice(9).replace(/^\/+/, '');
  else if (low.startsWith('mydrive/')) s = s.slice(8).replace(/^\/+/, '');
  const segs = s.split('/');
  if (!s || segs.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`invalid ${field}: ${raw}`);
  }
}

function validateRemotePath(raw, field) {
  if (typeof raw !== 'string') throw new Error(`${field} must be a non-empty string`);
  const s = raw.trim().replace(/\\/g, '/');
  const segs = s.split('/').filter(Boolean);
  if (!s || segs.length === 0 || segs.some((p) => p === '.' || p === '..')) {
    throw new Error(`invalid ${field}: ${raw}`);
  }
}

function validateDriveOptions({ drivePull, drivePush, saveScriptToDrive }) {
  if (saveScriptToDrive !== undefined) validateDrivePath(saveScriptToDrive, 'saveScriptToDrive');
  for (const [key, list, first, second] of [
    ['drivePull', drivePull, ['drivePath', validateDrivePath], ['remotePath', validateRemotePath]],
    ['drivePush', drivePush, ['remotePath', validateRemotePath], ['drivePath', validateDrivePath]],
  ]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`${key} must be an array`);
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`${key} items must be objects`);
      }
      first[1](item[first[0]], `${key}[].${first[0]}`);
      second[1](item[second[0]], `${key}[].${second[0]}`);
    }
  }
}

let cachedHelperB64 = null;
function buildDriveExecCode(payloadPath) {
  if (!cachedHelperB64) {
    cachedHelperB64 = Buffer.from(fs.readFileSync(HELPER_PATH, 'utf8'), 'utf8').toString('base64');
  }
  return [
    'def _colab_drive_entry():',
    '    import base64 as _b64',
    '    _ns = {}',
    `    _code = _b64.b64decode(${JSON.stringify(cachedHelperB64)}).decode("utf-8")`,
    `    _payload_path = ${JSON.stringify(payloadPath)}`,
    '    try:',
    '        exec(compile(_code, "colab_drive_helper.py", "exec"), _ns, _ns)',
    '        _ns["run_from_file"](_payload_path)',
    '    finally:',
    '        _ns.clear()',
    '        del _payload_path, _ns, _code',
    'try:',
    '    _colab_drive_entry()',
    'finally:',
    '    del _colab_drive_entry',
  ].join('\n');
}

function parseDriveResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('__COLAB_DRIVE_RESULT__:')) {
      return JSON.parse(line.slice('__COLAB_DRIVE_RESULT__:'.length));
    }
  }
  return null;
}

async function executeWithReattach(session, execId, code, retries) {
  let reattachedCount = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const execRes = await client.callTool('execute_code', { session, executionId: execId, code });
      return { execRes, reattachedCount };
    } catch (err) {
      if (attempt < retries && isTransientOrTimeoutError(err.message)) {
        reattachedCount += 1;
        if (REATTACH_DELAY_MS > 0) await new Promise((r) => setTimeout(r, REATTACH_DELAY_MS));
        continue;
      }
      throw err;
    }
  }
}

async function runDriveStep(runtime, session, retries, payload) {
  const token = payload.token;
  const tempRemotePath = `/content/.colab_drv_${randomUUID()}.json`;
  const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    await client.uploadBytes(runtime, tempRemotePath, payloadBuf);
  } finally {
    payloadBuf.fill(0);
  }
  try {
    const code = buildDriveExecCode(tempRemotePath);
    const { execRes } = await executeWithReattach(session, randomUUID(), code, retries);
    const pRes = execRes?.structured || {};
    const stdout = pRes.stdout ?? execRes?.text ?? '';
    const stderr = pRes.stderr ?? '';
    if (pRes.executionError || execRes?.isError) {
      const rawMsg = pRes.executionError?.evalue || pRes.executionError?.message || stderr || stdout || 'Drive helper failed';
      throw new Error(scrubToken(String(rawMsg), token));
    }
    const parsed = parseDriveResult(stdout);
    if (!parsed || !parsed.ok) {
      throw new Error(scrubToken(`Drive helper returned invalid result: ${stdout.slice(0, 300)}`, token));
    }
    return parsed;
  } finally {
    await client.deleteRemoteFile(runtime, tempRemotePath).catch(() => {});
  }
}

const tools = {
  colab_specs: {
    title: 'Available runtimes',
    description:
      'Query real-time Colab account runtime eligibility, canonical spec aliases (availableSpecs), runtimeSpecs entries, and subscriptionTier.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const r = await client.callTool('list_runtime_specs', {});
      const sub = await client.callTool('get_subscription', {}).catch(() => null);
      const subscriptionTier = sub && !sub.isError ? sub.structured?.tier || null : null;
      if (r.structured && typeof r.structured === 'object') {
        if (Array.isArray(r.structured.runtimeSpecs)) {
          const runtimeSpecs = r.structured.runtimeSpecs.map((entry) => ({
            ...entry,
            ...(entry?.key ? { spec: formatSpecKey(entry.key) } : {}),
          }));
          const availableSpecs = [...new Set(runtimeSpecs.filter((e) => e.eligible && e.spec).map((e) => e.spec))].sort();
          return {
            ...r.structured,
            runtimeSpecs,
            availableSpecs,
            ...(subscriptionTier ? { subscriptionTier } : {}),
          };
        }
        return { ...r.structured, ...(subscriptionTier ? { subscriptionTier } : {}) };
      }
      return r.text;
    },
  },

  colab_ensure_runtime: {
    title: 'Create or reuse a kept runtime',
    description:
      'Create a Colab runtime for the requested spec (or reuse the active kept runtime of the same spec after checking liveness). Remember to call colab_delete when finished.',
    inputSchema: {
      type: 'object',
      properties: {
        spec: {
          type: 'string',
          description:
            'Runtime spec alias (default gpu_t4). Common aliases: gpu_t4, gpu_t4_highmem, gpu_l4, gpu_g4, gpu_a100, gpu_a100_highmem, gpu_h100, cpu, cpu_highmem, tpu_v5e1, tpu_v6e1, or any alias returned by colab_specs.',
        },
        replaceExisting: {
          type: 'boolean',
          description: 'Delete any cached kept runtime of a different spec before creating the new one (default true)',
        },
      },
    },
    handler: async ({ spec = 'gpu_t4', replaceExisting = true } = {}) =>
      ensureManagedRuntime(spec, { replaceExisting }),
  },

  colab_run_script: {
    title: 'Run a local Python script on Colab',
    description:
      'Read a local .py script, optionally inject environment variables and sync datasets/scripts/artifacts with Google Drive, and run on Colab with automatic executionId reattach. Cleans up session (and runtime when keep=false) in finally.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative path to local .py script' },
        spec: {
          type: 'string',
          description:
            'Runtime spec alias (default gpu_t4). Common aliases: gpu_t4, gpu_t4_highmem, gpu_l4, gpu_g4, gpu_a100, gpu_a100_highmem, gpu_h100, cpu, cpu_highmem, tpu_v5e1, tpu_v6e1, or any alias returned by colab_specs.',
        },
        keep: { type: 'boolean', description: 'Keep runtime alive for subsequent upload/run/download (default false)' },
        runtime: { type: 'string', description: 'Optional existing runtime name (runtimes/...)' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional env vars injected into os.environ' },
        executionId: { type: 'string', description: 'Optional stable executionId to attach/reattach' },
        maxReattach: { type: 'integer', description: 'Max reattach attempts on transient/timeout errors (0..36, default 6)' },
        drivePull: {
          type: 'array',
          description: 'Optional list of { drivePath, remotePath } entries pulled recursively from Google Drive before script execution.',
          items: {
            type: 'object',
            properties: {
              drivePath: { type: 'string', description: 'Source file or folder path in Google Drive' },
              remotePath: { type: 'string', description: 'Destination path on Colab runtime (relative to /content or absolute)' },
            },
            required: ['drivePath', 'remotePath'],
          },
        },
        drivePush: {
          type: 'array',
          description: 'Optional list of { remotePath, drivePath } entries pushed recursively to Google Drive after script execution.',
          items: {
            type: 'object',
            properties: {
              remotePath: { type: 'string', description: 'Source file or folder path on Colab runtime' },
              drivePath: { type: 'string', description: 'Destination file or folder path in Google Drive' },
            },
            required: ['remotePath', 'drivePath'],
          },
        },
        saveScriptToDrive: {
          type: 'string',
          description: 'Optional Google Drive destination path (e.g. colab-train/runs/exp1/train.py) to archive the local script before execution.',
        },
      },
      required: ['path'],
    },
    handler: async ({
      path: p,
      spec = 'gpu_t4',
      keep = false,
      runtime: explicitRuntime,
      env,
      executionId,
      maxReattach = 6,
      drivePull,
      drivePush,
      saveScriptToDrive,
    }) => {
      validateDriveOptions({ drivePull, drivePush, saveScriptToDrive });
      const file = path.isAbsolute(p) ? p : path.resolve(p);
      if (!fs.existsSync(file)) return { ok: false, error: `script not found: ${file}` };
      const rawCode = fs.readFileSync(file, 'utf8');
      const code = injectEnvVars(rawCode, env);

      const pulls = Array.isArray(drivePull) ? drivePull : [];
      const pushes = Array.isArray(drivePush) ? drivePush : [];
      const hasSaveScript = Boolean(saveScriptToDrive);
      const hasPreDrive = hasSaveScript || pulls.length > 0;
      const hasPostDrive = pushes.length > 0;

      const normExplicit = normalizeRuntimeName(explicitRuntime);
      let targetRuntime;
      let reused;
      let shouldDeleteRuntime;
      if (normExplicit) {
        targetRuntime = normExplicit;
        reused = true;
        shouldDeleteRuntime = false;
      } else if (keep) {
        const ensured = await ensureManagedRuntime(spec);
        if (!ensured.ok) return ensured;
        targetRuntime = ensured.runtime;
        reused = ensured.reused;
        shouldDeleteRuntime = false;
      } else {
        if (shuttingDown) return { ok: false, error: 'server shutting down' };
        const createTask = (async () => {
          const created = await createRuntimeForSpec(spec);
          if (!created.ok) return created;
          activeEphemeralRuntimes.add(created.runtime);
          if (shuttingDown) {
            await deleteEphemeralRuntimeOnce(created.runtime);
            return { ok: false, error: 'server shutting down' };
          }
          return created;
        })();
        pendingEphemeralCreates.add(createTask);
        let created;
        try {
          created = await createTask;
        } finally {
          pendingEphemeralCreates.delete(createTask);
        }
        if (!created.ok) return created;
        if (shuttingDown) {
          await deleteEphemeralRuntimeOnce(created.runtime);
          return { ok: false, error: 'server shutting down' };
        }
        targetRuntime = created.runtime;
        reused = false;
        shouldDeleteRuntime = true;
      }
      const retries = Math.min(36, Math.max(0, Number.isFinite(Number(maxReattach)) ? Math.trunc(Number(maxReattach)) : 6));
      const execId = executionId || randomUUID();
      let session = null;

      try {
        const ses = await client.callTool('create_session', { parent: targetRuntime });
        session = pickSession(ses.text) || ses.structured?.name || null;
        if (!session) return { ok: false, stage: 'create_session', runtime: targetRuntime, detail: ses.text.slice(0, 500) };

        const driveBases = {
          ...(process.env.COLAB_DRIVE_API_BASE ? { api_base: process.env.COLAB_DRIVE_API_BASE } : {}),
          ...(process.env.COLAB_DRIVE_UPLOAD_BASE ? { upload_base: process.env.COLAB_DRIVE_UPLOAD_BASE } : {}),
        };

        let drivePre = null;
        if (hasPreDrive) {
          const preToken = await client.getToken(false);
          drivePre = await runDriveStep(targetRuntime, session, retries, {
            token: preToken,
            quota_project: QUOTA_PROJECT,
            ...driveBases,
            ...(hasSaveScript
              ? {
                  save_script: {
                    drivePath: saveScriptToDrive,
                    content_b64: Buffer.from(rawCode, 'utf8').toString('base64'),
                  },
                }
              : {}),
            ...(pulls.length > 0 ? { pulls: pulls.map(({ drivePath, remotePath }) => ({ drivePath, remotePath })) } : {}),
          });
        }

        const { execRes, reattachedCount } = await executeWithReattach(session, execId, code, retries);
        const pRes = execRes?.structured || {};
        const scriptOk = !pRes.executionError && !execRes?.isError;

        let drivePost = null;
        let driveError = null;
        if (hasPostDrive) {
          let pushToken = '';
          try {
            pushToken = await client.getToken(true);
            drivePost = await runDriveStep(targetRuntime, session, retries, {
              token: pushToken,
              quota_project: QUOTA_PROJECT,
              ...driveBases,
              pushes: pushes.map(({ remotePath, drivePath }) => ({
                remotePath,
                drivePath,
                allowMissing: !scriptOk,
              })),
            });
          } catch (err) {
            driveError = scrubToken(err.message, pushToken);
          }
        }

        return {
          ok: scriptOk && !driveError,
          reused,
          runtime: targetRuntime,
          session,
          executionId: execId,
          reattachedCount,
          stdout: pRes.stdout ?? execRes?.text ?? '',
          stderr: pRes.stderr ?? '',
          result: pRes.result ?? null,
          error: pRes.executionError ?? null,
          truncated: !!pRes.outputTruncated,
          ...(drivePre ? { drivePre } : {}),
          ...(drivePost ? { drivePost } : {}),
          ...(driveError ? { driveError } : {}),
        };
      } finally {
        if (session) {
          await client.callTool('delete_session', { name: session }).catch(() => {});
        }
        if (shouldDeleteRuntime && targetRuntime) {
          await deleteEphemeralRuntimeOnce(targetRuntime);
        }
      }
    },
  },

  colab_upload: {
    title: 'Upload a local file to Colab runtime',
    description: 'Stream a local file (dataset, script, weights) into /content/<remotePath> on a kept runtime.',
    inputSchema: {
      type: 'object',
      properties: {
        localPath: { type: 'string', description: 'Local file path' },
        remotePath: { type: 'string', description: 'Destination path relative to /content (e.g. train/train.py)' },
        runtime: { type: 'string', description: 'Optional runtime name; defaults to active kept runtime' },
      },
      required: ['localPath', 'remotePath'],
    },
    handler: async ({ localPath, remotePath, runtime }) => {
      const rt = resolveRuntimeArg(runtime);
      return client.uploadFile(rt, localPath, remotePath);
    },
  },

  colab_download: {
    title: 'Download a file from Colab runtime',
    description: 'Stream a training artifact (checkpoint, weights, logs) from /content/<remotePath> to localPath.',
    inputSchema: {
      type: 'object',
      properties: {
        remotePath: { type: 'string', description: 'Source path relative to /content (e.g. runs/ckpt.pt)' },
        localPath: { type: 'string', description: 'Destination local file path' },
        runtime: { type: 'string', description: 'Optional runtime name; defaults to active kept runtime' },
      },
      required: ['remotePath', 'localPath'],
    },
    handler: async ({ remotePath, localPath, runtime }) => {
      const rt = resolveRuntimeArg(runtime);
      return client.downloadFile(rt, remotePath, localPath);
    },
  },

  colab_list: {
    title: 'List runtimes',
    description: 'List active Colab runtimes on this account along with locally cached kept runtime state.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const r = await client.callTool('list_runtimes', {});
      const remote = r.structured || r.text;
      const st = loadState();
      if (typeof remote === 'object' && remote !== null) {
        return { ...remote, cachedRuntime: st.runtime || null, cachedSpec: st.spec || null };
      }
      return { text: remote, cachedRuntime: st.runtime || null, cachedSpec: st.spec || null };
    },
  },

  colab_delete: {
    title: 'Delete a runtime',
    description: 'Delete a runtime by name (defaults to the active kept runtime in state.json).',
    inputSchema: {
      type: 'object',
      properties: {
        runtime: { type: 'string', description: 'Runtime name to delete; omit to delete current kept runtime' },
      },
    },
    handler: async ({ runtime } = {}) => {
      const deleteAndForget = async (target) => {
        const r = await client.callTool('delete_runtime', { name: target });
        if (!r.isError) forgetRuntime(target);
        return { ok: !r.isError, runtime: target, detail: r.text || 'deleted' };
      };
      const explicitTarget = normalizeRuntimeName(runtime);
      if (explicitTarget) return deleteAndForget(explicitTarget);
      return withStateLock(async () => {
        const cachedTarget = loadState().runtime;
        if (!cachedTarget) return { ok: false, error: 'no runtime specified and no kept runtime cached' };
        return deleteAndForget(cachedTarget);
      });
    },
  },
};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

async function handleMessage(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'colab-train', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') return;

  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: Object.entries(tools).map(([name, t]) => ({
          name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      },
    });
    return;
  }

  if (msg.method === 'tools/call') {
    const t = tools[msg.params?.name];
    if (!t) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `unknown tool: ${msg.params?.name}` }], isError: true },
      });
      return;
    }
    try {
      const out = await t.handler(msg.params?.arguments || {});
      const result = {
        content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }],
        structuredContent: out && typeof out === 'object' ? out : undefined,
      };
      if (out && typeof out === 'object' && out.ok === false) {
        result.isError = true;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result,
      });
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `failed: ${e.message}` }], isError: true },
      });
    }
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unsupported ${msg.method}` } });
  }
}

let rawBuf = Buffer.alloc(0);
const inFlight = new Set();

process.stdin.on('data', (chunk) => {
  rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  let nl;
  while ((nl = rawBuf.indexOf(0x0a)) >= 0) {
    const lineBuf = rawBuf.subarray(0, nl);
    rawBuf = rawBuf.subarray(nl + 1);
    const line = lineBuf.toString('utf8').trim();
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const p = Promise.resolve()
      .then(() => handleMessage(msg))
      .catch((err) => {
        process.stderr.write(`colab-train dispatch error: ${err.message}\n`);
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  }
});

function exitAfterSettled(promises, timeoutMs) {
  const timer = setTimeout(() => process.exit(0), timeoutMs);
  timer.unref();
  Promise.allSettled(promises).finally(() => {
    clearTimeout(timer);
    process.exit(0);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (activeEphemeralRuntimes.size > 0 || pendingEphemeralCreates.size > 0) {
      const rawMs = Number(process.env.COLAB_SHUTDOWN_TIMEOUT_MS ?? '5000');
      const timeoutMs = Math.max(200, Number.isFinite(rawMs) ? rawMs : 5000);
      exitAfterSettled(
        [...[...activeEphemeralRuntimes].map((rt) => deleteEphemeralRuntimeOnce(rt)), ...pendingEphemeralCreates],
        timeoutMs
      );
    } else {
      exitAfterSettled([...inFlight], 2000);
    }
  });
}

process.stderr.write(
  `colab-train MCP ready (gcloud=${GCLOUD}, project=${QUOTA_PROJECT || '(COLAB_PROJECT not set)'}, stateDir=${STATE_DIR})\n`
);
