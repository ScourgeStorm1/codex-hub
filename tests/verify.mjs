#!/usr/bin/env node
// Codex Hub Verification Suite (Offline & Isolated by Default — 0 Tokens, 0 User-State Mutation)
// Zero dependencies. Flags:
//   --live   Also run live 2-turn Codex CLI E2E (invokes real codex-cli and consumes model quota)
//   --sync   Also sync repository into the real ~/.gemini/config/plugins/codex-hub directory

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error(
    `codex-hub verify requires built-in node:sqlite (Node.js >= 22.13; verified on v24). Current Node: ${process.version}`,
  );
  process.exit(1);
}

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const CLI_ARGS = new Set(process.argv.slice(2));
const ENABLE_LIVE = CLI_ARGS.has('--live');
const ENABLE_SYNC = CLI_ARGS.has('--sync');

const RUN_TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-verify-'));
const SCRATCH_DIR = path.join(RUN_TMP_ROOT, 'scratch');
const TEST_CONV_ID = crypto.randomUUID();
const ISOLATED_DATA_DIR = path.join(RUN_TMP_ROOT, 'plugin-data');
const ISOLATED_CODEX_HOME = path.join(RUN_TMP_ROOT, 'codex-home');
const ISOLATED_SYNC_DEST = path.join(RUN_TMP_ROOT, 'deployed-plugin');
const REAL_SYNC_DEST = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'codex-hub');

let MOCK_CODEX_SHIM = null;

function createOfflineMockCodexCli(baseDir) {
  const binRoot = path.join(baseDir, 'mock-codex-npm');
  const codexJs = path.join(binRoot, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(codexJs), { recursive: true });
  const mockScript = `#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
  });
}
function upsertMockThread(home, { sessionId, cwd, sandbox, title }) {
  if (!home || !fs.existsSync(path.join(home, 'state_5.sqlite'))) return;
  return import('node:sqlite').then(({ DatabaseSync }) => {
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    try {
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const existing = db.prepare('SELECT id FROM threads WHERE id = ?').get(sessionId);
      if (existing) {
        db.prepare('UPDATE threads SET updated_at = ?, updated_at_ms = ?, cwd = COALESCE(?, cwd) WHERE id = ?')
          .run(nowSec, nowMs, cwd || null, sessionId);
      } else {
        db.prepare(
          'INSERT INTO threads (id, created_at, created_at_ms, updated_at, updated_at_ms, title, cwd, sandbox_policy, tokens_used, archived, model, reasoning_effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
        ).run(
          sessionId,
          nowSec,
          nowMs,
          nowSec,
          nowMs,
          title || 'mock-exec-session',
          cwd || process.cwd(),
          sandbox || 'workspace-write',
          120,
          'gpt-mock',
          'medium',
        );
      }
    } finally {
      db.close();
    }
  });
}
async function handleExec(args, home) {
  let subMode = 'run';
  let targetCwd = process.cwd();
  let sandbox = 'workspace-write';
  let outFile = null;
  let schemaFile = null;
  let hasWorktree = false;
  let isEphemeral = false;
  let resumeSid = null;
  let reviewFlag = null;
  const images = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === 'resume' && subMode === 'run') { subMode = 'resume'; continue; }
    if (a === 'fork' && subMode === 'run') { subMode = 'fork'; continue; }
    if (a === 'review' && subMode === 'run') { subMode = 'review'; sandbox = 'read-only'; continue; }
    if (a === '-C' && i + 1 < args.length) { targetCwd = args[++i]; continue; }
    if (a === '-s' && i + 1 < args.length) { sandbox = args[++i]; continue; }
    if (a === '-o' && i + 1 < args.length) { outFile = args[++i]; continue; }
    if (a === '--output-schema' && i + 1 < args.length) { schemaFile = args[++i]; continue; }
    if ((a === '-i' || a === '--image') && i + 1 < args.length) { images.push(args[++i]); continue; }
    if (a === '--base' && i + 1 < args.length) { reviewFlag = 'base:' + args[++i]; continue; }
    if (a === '--commit' && i + 1 < args.length) { reviewFlag = 'commit:' + args[++i]; continue; }
    if (a === '--uncommitted') { reviewFlag = 'uncommitted'; continue; }
    if ((a === '-m' || a === '-c') && i + 1 < args.length) { i++; continue; }
    if (a === '--worktree') { hasWorktree = true; continue; }
    if (a === '--ephemeral') { isEphemeral = true; continue; }
    if (a === '--json' || a === '--skip-git-repo-check' || a === '-') continue;
    if ((subMode === 'resume' || subMode === 'fork') && !resumeSid && !a.startsWith('-')) { resumeSid = a; }
  }
  const prompt = await readStdin();
  let spec = {};
  const m = prompt.match(/MOCK_SPEC:(\\{[\\s\\S]*\\})/);
  if (m) {
    try { spec = JSON.parse(m[1]); } catch { spec = {}; }
  }
  const sessionId = spec.sessionId || (subMode === 'resume' ? resumeSid : null) || crypto.randomUUID();
  const effectiveCwd = spec.worktreeCwd || targetCwd;
  if (spec.preThreadDelayMs > 0) {
    await sleep(spec.preThreadDelayMs);
  }
  if (!spec.noJsonl) {
    const startedEv = { type: 'thread.started', thread_id: sessionId };
    if (hasWorktree && spec.worktreeCwd) startedEv.cwd = spec.worktreeCwd;
    console.log(JSON.stringify(startedEv));
    if (spec.emitCommandEvent !== false) {
      console.log(JSON.stringify({
        type: 'item.completed',
        item: { id: 'cmd_mock_1', type: 'command_execution', command: spec.commandLabel || ('mock-' + subMode) },
      }));
    }
  }
  if (!spec.skipDb && !isEphemeral) {
    await upsertMockThread(home, { sessionId, cwd: effectiveCwd, sandbox, title: spec.title || ('mock-' + subMode) });
  }
  if (spec.readyFile) {
    fs.mkdirSync(path.dirname(spec.readyFile), { recursive: true });
    fs.writeFileSync(spec.readyFile, JSON.stringify({ pid: process.pid, sessionId, cwd: effectiveCwd, subMode, images, reviewFlag, isEphemeral, schemaExists: schemaFile ? fs.existsSync(schemaFile) : false }), 'utf8');
  }
  if (spec.waitForFile) {
    const deadline = Date.now() + (Number(spec.maxWaitMs) || 30000);
    while (!fs.existsSync(spec.waitForFile) && Date.now() < deadline) {
      await sleep(25);
    }
  }
  if (spec.delayMs > 0) {
    await sleep(spec.delayMs);
  }
  const eventChanges = [];
  if (Array.isArray(spec.eventWrites)) {
    for (const w of spec.eventWrites) {
      const abs = path.resolve(effectiveCwd, w.path);
      if (w.kind === 'delete') {
        fs.rmSync(abs, { force: true });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, w.content ?? '', 'utf8');
      }
      eventChanges.push({ path: w.path, kind: w.kind || 'add' });
    }
  }
  if (Array.isArray(spec.shellWrites)) {
    for (const w of spec.shellWrites) {
      const abs = path.resolve(effectiveCwd, w.path);
      if (w.kind === 'delete') {
        fs.rmSync(abs, { force: true });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, w.content ?? '', 'utf8');
      }
    }
  }
  if (eventChanges.length > 0 && !spec.suppressFileChangeEvent && !spec.noJsonl) {
    console.log(JSON.stringify({
      type: 'item.completed',
      item: { id: 'fc_mock_1', type: 'file_change', changes: eventChanges },
    }));
  }
  let defaultFinalMsg = 'MOCK_DONE:' + sessionId;
  if (subMode === 'review') {
    defaultFinalMsg = 'MOCK_NATIVE_REVIEW:' + (reviewFlag || 'uncommitted') + (isEphemeral ? ':ephemeral' : '');
  } else if (schemaFile) {
    const schemaPresent = fs.existsSync(schemaFile);
    defaultFinalMsg = JSON.stringify({
      verdict: 'needs-attention',
      summary: 'Mock structured review completed (schemaPresent=' + schemaPresent + ').',
      findings: [
        {
          severity: 'low',
          title: 'Minor naming nit',
          body: 'Consider clarifying helper name.',
          file: 'src/app.js',
          line_start: 10,
          line_end: 12,
          confidence: 0.7,
          recommendation: 'Rename helper for readability.',
        },
        {
          severity: 'critical',
          title: 'Missing lock guard',
          body: 'Concurrent write path lacks lock.',
          file: 'src/lock.js',
          line_start: 42,
          line_end: 58,
          confidence: 0.95,
          recommendation: 'Wrap mutation inside admission lock.',
        },
      ],
      next_steps: ['Fix critical lock issue first'],
    });
  } else if (subMode === 'fork') {
    defaultFinalMsg = 'MOCK_FORK:' + sessionId + ':FROM:' + (resumeSid || 'none') + (images.length ? ':IMG:' + images.length : '');
  } else if (images.length > 0) {
    defaultFinalMsg = 'MOCK_DONE:' + sessionId + ':IMG:' + images.length + (isEphemeral ? ':EPHEMERAL' : '');
  } else if (isEphemeral) {
    defaultFinalMsg = 'MOCK_DONE:' + sessionId + ':EPHEMERAL';
  }
  const finalMessage = typeof spec.finalMessage === 'string' ? spec.finalMessage : defaultFinalMsg;
  if (outFile) {
    fs.writeFileSync(outFile, finalMessage, 'utf8');
  }
  if (!spec.noJsonl) {
    console.log(JSON.stringify({
      type: 'item.completed',
      item: { id: 'msg_mock_1', type: 'agent_message', text: finalMessage },
    }));
    console.log(JSON.stringify({
      type: 'turn.completed',
      usage: spec.usage || { input_tokens: 120, cached_input_tokens: 60, output_tokens: 25 },
    }));
  }
  if (spec.doneFile) {
    fs.mkdirSync(path.dirname(spec.doneFile), { recursive: true });
    fs.writeFileSync(spec.doneFile, 'done', 'utf8');
  }
  process.exit(typeof spec.exitCode === 'number' ? spec.exitCode : 0);
}
async function main() {
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME || '';
if (args[0] === '--version') {
  console.log('codex-cli 0.173.0-offline-mock');
  process.exit(0);
}
if (args[0] === 'exec') {
  await handleExec(args, home);
  return;
}
if (args[0] === 'login' && args[1] === 'status') {
  if (home && fs.existsSync(path.join(home, 'auth.json'))) {
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
if (args[0] === 'login' && args[1] === '--with-api-key') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { buf += c; });
  process.stdin.on('end', () => {
    if (!buf.trim()) process.exit(1);
    if (home) {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ mock: true }), 'utf8');
    }
    console.log('Logged in using API key');
    process.exit(0);
  });
  return;
}
if (args[0] === 'login') {
  console.log('Open this URL to sign in: https://auth.openai.com/mock-cross-proc-oauth');
  setTimeout(() => process.exit(0), 20000);
  return;
}
if (args[0] === 'archive') {
  const sid = args[1] || '';
  if (home && fs.existsSync(path.join(home, 'state_5.sqlite'))) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(sid);
    db.close();
  }
  console.log('Archived session ' + sid + '.');
  process.exit(0);
}
if (args[0] === 'unarchive') {
  const sid = args[1] || '';
  if (home && fs.existsSync(path.join(home, 'state_5.sqlite'))) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.prepare('UPDATE threads SET archived = 0 WHERE id = ?').run(sid);
    db.close();
  }
  console.log('Unarchived session ' + sid + '.');
  process.exit(0);
}
if (args[0] === 'delete') {
  const sid = args[args.length - 1] || '';
  if (sid.startsWith('deadbeef-')) {
    console.error('Session not found: ' + sid);
    process.exit(1);
  }
  if (home && fs.existsSync(path.join(home, 'state_5.sqlite'))) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.prepare('DELETE FROM threads WHERE id = ?').run(sid);
    db.close();
  }
  console.log('Deleted session ' + sid + '.');
  process.exit(0);
}
process.exit(0);
}
main();
`;
  fs.writeFileSync(codexJs, mockScript, 'utf8');
  const shimPath =
    process.platform === 'win32'
      ? path.join(binRoot, 'codex.cmd')
      : path.join(binRoot, 'codex');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      shimPath,
      '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8',
    );
  } else {
    fs.writeFileSync(
      shimPath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${codexJs}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return shimPath;
}

function seedIsolatedCodexHome(codexHome) {
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ mock: true }), 'utf8');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      created_at_ms INTEGER,
      updated_at INTEGER,
      updated_at_ms INTEGER,
      title TEXT,
      name TEXT,
      cwd TEXT,
      sandbox_policy TEXT,
      tokens_used INTEGER,
      archived INTEGER DEFAULT 0,
      archived_at INTEGER,
      git_branch TEXT,
      first_user_message TEXT,
      model TEXT,
      reasoning_effort TEXT
    );
  `);
  db.close();
  return dbPath;
}

if (!ENABLE_LIVE) {
  process.env.CODEX_HUB_DATA_DIR = ISOLATED_DATA_DIR;
  process.env.CODEX_HOME = ISOLATED_CODEX_HOME;
  seedIsolatedCodexHome(ISOLATED_CODEX_HOME);
  MOCK_CODEX_SHIM = createOfflineMockCodexCli(RUN_TMP_ROOT);
  process.env.CODEX_BIN = MOCK_CODEX_SHIM;
}

const CODEX_HOME = process.env.CODEX_HOME
  ? path.resolve(process.env.CODEX_HOME)
  : path.join(os.homedir(), '.codex');
const STATE_DB_PATH = path.join(CODEX_HOME, 'state_5.sqlite');
const BINDINGS_DIR = ENABLE_LIVE
  ? path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-hub', 'bindings')
  : path.join(ISOLATED_DATA_DIR, 'bindings');
const SYNC_DEST_DIR = ENABLE_SYNC ? REAL_SYNC_DEST : ISOLATED_SYNC_DEST;

const results = [];
const metrics = {
  mode: ENABLE_LIVE ? 'live' : 'offline-isolated',
  syncTarget: ENABLE_SYNC ? 'real-agy-plugin-dir' : 'isolated-temp-dir',
  codexVersion: null,
  codexBinary: null,
  codexStartupMs: null,
  loginStatus: null,
  sessionId: null,
  turn1: null,
  turn2: null,
  sessionDetailUsage: null,
  syncCopiedFiles: null,
};

function record(section, name, status, detail = '') {
  results.push({ section, name, status, detail });
  const icon = status === 'PASS' ? 'PASS' : 'FAIL';
  console.log(`[${icon}] (${section}) ${name}${detail ? ` — ${detail}` : ''}`);
}

async function runCheck(section, name, fn) {
  try {
    const detail = await fn();
    record(section, name, 'PASS', typeof detail === 'string' ? detail : '');
    return true;
  } catch (err) {
    const msg = err?.stack || err?.message || String(err);
    record(section, name, 'FAIL', err?.message || String(err));
    console.error(`  >>> Detail:\n${msg}`);
    return false;
  }
}

function queryThreadRow(sessionId) {
  const db = new DatabaseSync(STATE_DB_PATH, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, archived, cwd, rollout_path, model, tokens_used FROM threads WHERE id = ?')
      .get(sessionId);
  } finally {
    db.close();
  }
}

function listMjsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listMjsFiles(full));
    } else if (ent.isFile() && ent.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotDirHashes(rootDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        map.set(rel, sha256File(full));
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return map;
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function acquireExclusiveWindowsFileLock(filePath) {
  return new Promise((resolve, reject) => {
    const escaped = filePath.replace(/'/g, "''");
    const psCmd =
      `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); ` +
      `[Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); ` +
      `[void][Console]::In.ReadLine(); $fs.Dispose()`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Timed out acquiring exclusive file lock on ${filePath}: ${err}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (!settled && out.includes('LOCKED')) {
        settled = true;
        clearTimeout(timer);
        resolve({
          release: () =>
            new Promise((resRelease) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                resRelease();
              };
              const t = setTimeout(() => {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // ignore
                }
                finish();
              }, 3000);
              child.once('exit', () => {
                clearTimeout(t);
                finish();
              });
              try {
                child.stdin.write('\n');
                child.stdin.end();
              } catch {
                // ignore
              }
            }),
        });
      }
    });
    child.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    child.on('error', (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Lock holder exited early (code=${code}): ${err}`));
      }
    });
  });
}

async function waitForCondition(predicate, timeoutMs = 10000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return await predicate();
}

function isProcessAlivePid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

class McpStdioClient {
  constructor(scriptPath, options = {}) {
    this.scriptPath = scriptPath;
    this.env = options.env || process.env;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.rawListeners = new Set();
    this.stdoutBuf = '';
    this.stderrLog = '';
    this.stdoutPollution = [];
    this.nullIdErrors = [];
    this.rawStdoutLines = 0;
  }

  start() {
    this.child = spawn(process.execPath, [this.scriptPath], {
      cwd: REPO_ROOT,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        this.rawStdoutLines++;
        this._handleLine(line);
      }
    });

    this.child.stderr.on('data', (chunk) => {
      this.stderrLog += chunk.toString('utf8');
    });

    this.child.on('exit', (code, signal) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(`MCP server exited prematurely (code=${code}, signal=${signal}) waiting for id=${id}`),
        );
      }
      this.pending.clear();
    });
  }

  onMessage(fn) {
    this.rawListeners.add(fn);
    return () => this.rawListeners.delete(fn);
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.stdoutPollution.push(line);
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      this.stdoutPollution.push(line);
      return;
    }
    for (const fn of this.rawListeners) {
      try {
        fn(msg);
      } catch {
        // ignore
      }
    }
    if (msg.id === null && msg.error) {
      this.nullIdErrors.push(msg.error);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
        err.rpcCode = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  writeRaw(textOrBuf) {
    this.child.stdin.write(textOrBuf);
  }

  notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  requestWithId(method, params, timeoutMs = 300000) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
    return { id, promise };
  }

  request(method, params, timeoutMs = 300000) {
    return this.requestWithId(method, params, timeoutMs).promise;
  }

  callToolWithId(name, args = {}, timeoutMs = 300000) {
    const { id, promise } = this.requestWithId('tools/call', { name, arguments: args }, timeoutMs);
    return {
      id,
      promise: promise.then((res) => {
        const parsed =
          res?.structuredContent !== undefined
            ? res.structuredContent
            : JSON.parse(res?.content?.[0]?.text || '{}');
        return { raw: res, data: parsed };
      }),
    };
  }

  async callTool(name, args = {}, timeoutMs = 300000) {
    return this.callToolWithId(name, args, timeoutMs).promise;
  }

  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const t = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        finish();
      });
    });
  }
}

async function main() {
  console.log('=== Codex Hub Verification Suite ===');
  console.log(`Mode: ${ENABLE_LIVE ? 'LIVE (--live: invokes real Codex CLI and consumes quota)' : 'OFFLINE ISOLATED (0 tokens, zero mutation of real user state)'}`);
  console.log(`Sync: ${ENABLE_SYNC ? `REAL (${REAL_SYNC_DEST})` : `ISOLATED TEMP (${ISOLATED_SYNC_DEST})`}`);
  console.log(`Repo: ${REPO_ROOT}`);
  console.log(`Node: ${process.version}`);
  console.log('');

  let mcp = null;
  let mcpFraming = null;
  let dashboardSrv = null;
  let hostGatedSrv = null;
  let revealMockSrv = null;
  let onboardingMockSrv = null;
  let createdSessionId = null;
  let sessionDeleted = false;
  const tempDirsToClean = [];
  const tempTombstonesToClean = [];

  const lib = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href);
  const syncMod = await import(pathToFileURL(path.join(REPO_ROOT, 'scripts', 'sync-to-agy.mjs')).href);
  const dashMod = await import(
    pathToFileURL(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'main.mjs')).href
  );

  try {
    // =========================================================================
    // 1. Static & Schema Checks
    // =========================================================================
    await runCheck('1.Static', 'node --check on all scripts/ and sidecars/dashboard/ .mjs files', () => {
      const files = [
        ...listMjsFiles(path.join(REPO_ROOT, 'scripts')),
        ...listMjsFiles(path.join(REPO_ROOT, 'sidecars', 'dashboard')),
      ];
      assert.ok(files.length >= 5, `Expected >= 5 .mjs files, found ${files.length}`);
      for (const f of files) {
        execFileSync(process.execPath, ['--check', f], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      return `${files.length} .mjs files passed syntax check`;
    });

    await runCheck('1.Static', 'plugin.json + assets/logo.svg + rules/AGENTS.md + SKILL.md + README.md', () => {
      const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
      assert.equal(pluginJson.name, 'codex-hub');
      assert.ok(typeof pluginJson.displayName === 'string' && pluginJson.displayName.length > 0);
      assert.ok(typeof pluginJson.version === 'string' && /^\d+\.\d+\.\d+/.test(pluginJson.version));
      assert.ok(typeof pluginJson.description === 'string' && pluginJson.description.length > 10);
      assert.equal(pluginJson.logo, 'assets/logo.svg');
      assert.ok(Array.isArray(pluginJson.suggestedPrompts) && pluginJson.suggestedPrompts.length === 3);

      const logo = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'logo.svg'), 'utf8').trim();
      assert.ok(logo.startsWith('<svg') && logo.endsWith('</svg>'), 'Invalid SVG markup');
      assert.ok(logo.includes('viewBox="0 0 64 64"'), 'Expected viewBox="0 0 64 64"');

      const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
      const agentsBytes = Buffer.byteLength(agentsMd, 'utf8');
      assert.ok(!agentsMd.trimStart().startsWith('---'), 'rules/AGENTS.md must NOT have YAML frontmatter');
      assert.ok(agentsBytes <= 3200, `rules/AGENTS.md must stay lean (<= 3200 bytes for progressive disclosure), got ${agentsBytes}B`);
      assert.ok(agentsMd.includes('sandbox: "read-only"'), 'rules/AGENTS.md missing explicit read-only sandbox rule');
      assert.ok(agentsMd.includes('agyConversationId') && agentsMd.includes('codex_resume') && agentsMd.includes('codex-hub'));
      for (const coreRuleToken of ['Token ROI', 'Explicit Non-Goals', '反过度防御三问', 'unattributedChanges']) {
        assert.ok(agentsMd.includes(coreRuleToken), `rules/AGENTS.md missing core routing/triage token: ${coreRuleToken}`);
      }

      const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'codex-hub', 'SKILL.md'), 'utf8');
      const skillLines = skillMd.trimEnd().split(/\r?\n/);
      assert.ok(skillLines.length <= 100, `SKILL.md must be <= 100 lines, got ${skillLines.length}`);
      assert.ok(
        skillMd.startsWith('---') && /name:\s*codex-hub/.test(skillMd) && /description:\s*/.test(skillMd),
        'SKILL.md missing valid YAML frontmatter (name + description)',
      );
      for (const reqToken of [
        'codex_run',
        'codex_resume',
        'codex_review',
        'codex_wait',
        'codex_cancel',
        'codex_list',
        'codex_archive',
        'codex_delete',
        'codex_doctor',
        'waitSeconds',
        'ERR_SLOTS_FULL',
        'ERR_WORKTREE_BUSY',
        'ERR_SESSION_BUSY',
        'ERR_SESSION_HAS_ACTIVE_JOB',
        'unattributedChanges',
        'CODEX_CLI_MISSING',
        'CODEX_AUTH_REQUIRED',
        'state_<N>.sqlite',
        'destructiveHint: true',
      ]) {
        assert.ok(skillMd.includes(reqToken), `SKILL.md missing required token: ${reqToken}`);
      }
      assert.ok(!skillMd.includes('state_5.sqlite'), 'SKILL.md must reference state_<N>.sqlite, not hardcoded state_5.sqlite');
      for (const forbiddenUi of ['sidecar://', 'Aux Pane', '侧边调度台', '当前对话', '全局总览', 'Dashboard']) {
        assert.ok(
          !skillMd.includes(forbiddenUi),
          `SKILL.md must contain ZERO Dashboard/Sidecar UI prose (found "${forbiddenUi}")`,
        );
      }

      const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
      assert.ok(/MIT License/i.test(licenseText), 'LICENSE must exist with valid MIT text');
      const gitignoreText = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
      assert.ok(gitignoreText.includes('.env') && gitignoreText.includes('node_modules/'), '.gitignore missing hygiene patterns');

      const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
      assert.ok(readme.includes('22.13') && readme.includes('v24') && readme.includes('MIT License'));
      assert.ok(readme.includes('./docs/ARCHITECTURE.md'), 'README.md must link to ./docs/ARCHITECTURE.md');
      assert.ok(
        !/[A-Z]:\\Users\\[^\\\s`"']+|\/Users\/[^/\s`"']+\/|\b[A-Z]:\\Project\\/i.test(readme),
        'README.md must not contain hardcoded personal user or drive paths',
      );
      const archDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
      assert.ok(archDoc.includes('X-Sidecar-Token') && archDoc.includes('.codex-hub-manifest.json'));
      assert.ok(
        archDoc.includes('codex_wait') && archDoc.includes('codex_cancel') && archDoc.includes('unattributedChanges'),
        'docs/ARCHITECTURE.md missing async orchestration technical documentation',
      );
      assert.ok(
        !/[A-Z]:\\Users\\[^\\\s`"']+|\/Users\/[^/\s`"']+\/|\b[A-Z]:\\Project\\/i.test(archDoc),
        'docs/ARCHITECTURE.md must not contain hardcoded personal user or drive paths',
      );
      return `name=${pluginJson.name}, v${pluginJson.version}, LICENSE+gitignore, pure SKILL.md (${skillLines.length} lines, 9 tools, 0 UI prose) & clean README/ARCHITECTURE verified`;
    });

    await runCheck('1.Static', 'mcp_config.json strict JSON & timeoutSeconds > 1200 (P1-11)', () => {
      const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
      const srv = mcpCfg?.mcpServers?.codex_hub;
      assert.ok(srv, 'mcpServers.codex_hub missing');
      assert.equal(srv.command, 'node');
      assert.ok(Array.isArray(srv.args) && srv.args.includes('${PLUGIN_ROOT}/scripts/mcp-server.mjs'));
      assert.ok(
        typeof srv.timeoutSeconds === 'number' && srv.timeoutSeconds > 1200,
        `Expected timeoutSeconds > 1200, got ${srv.timeoutSeconds}`,
      );
      return `codex_hub -> node ${srv.args.join(' ')} (timeout=${srv.timeoutSeconds}s > 1200s)`;
    });

    await runCheck('1.Static', 'sidecars/dashboard/sidecar.json & index.html strict schema', () => {
      const sidecar = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'sidecar.json'), 'utf8'),
      );
      assert.equal(sidecar.command, 'node');
      assert.deepEqual(sidecar.args, ['main.mjs']);
      assert.equal(sidecar.restart_policy, 'on-failure');
      assert.equal(sidecar.has_web_ui, true);
      assert.equal(sidecar.display_name, 'Codex Hub');
      const view = sidecar?.ui_config?.views?.[0];
      assert.ok(view, 'ui_config.views[0] missing');
      assert.equal(view.path, '/');
      assert.equal(view.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
      assert.equal(view.title, 'Codex Hub');

      const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'index.html'), 'utf8');
      assert.ok(html.includes('当前对话') && html.includes('全局总览'), 'Missing required two primary tabs');
      assert.ok(
        html.includes('CODEX_CLI_MISSING') &&
          html.includes('CODEX_AUTH_REQUIRED') &&
          html.includes('type="password"') &&
          html.includes('autocomplete="off"'),
        'index.html missing conditional first-run onboarding UI markers',
      );
      assert.ok(!/<(script|link)\b[^>]+https?:\/\//i.test(html), 'index.html must be zero-CDN');
      assert.ok(
        html.includes('__ANTIGRAVITY_SIDECAR_CONFIG__') &&
          html.includes('app.apiError') &&
          html.includes("ev.data.type === 'theme-change'") &&
          html.includes('pane-resizer') &&
          html.includes('btn-toggle-sidebar') &&
          html.includes('function renderMarkdown') &&
          html.includes('cancel-job') &&
          html.includes('unattributedChanges') &&
          html.includes('orphaned'),
        'index.html missing SafeContentFrame config, fail-loud error banner, theme-change sync, resizable/collapsible split pane, GFM Markdown renderer, or async jobs/unattributedChanges UI markers',
      );
      return `entrypoint=${view.entrypoint}, zero-CDN + onboarding + fail-loud host contract + GFM Markdown + async jobs & unattributedChanges UI verified`;
    });

    await runCheck('1.Static', 'Export contract match between lib-codex-native.mjs and sidecars/dashboard/main.mjs', () => {
      const requiredLibExports = [
        'DATA_DIR',
        'BINDINGS_DIR',
        'TOMBSTONES_DIR',
        'JOBS_DIR',
        'ADMISSION_LOCK_PATH',
        'MAX_CONCURRENT_JOBS',
        'MIN_WAIT_SECONDS',
        'MAX_WAIT_SECONDS',
        'DEFAULT_WAIT_SECONDS',
        'JOB_TERMINAL_RETENTION_MS',
        'ACTIVE_JOB_STATUSES',
        'TERMINAL_JOB_STATUSES',
        'JOB_ID_RE',
        'ALLOWED_WAIT_MODES',
        'CODEX_HOME',
        'atomicRenameWithRetry',
        'writeJsonAtomic',
        'getProcessStartTime',
        'getProcessStartTimeAsync',
        'getProcessStartTimes',
        'getCurrentProcessStartTime',
        'killProcessTreeByPid',
        'resolvePhysicalWorktreeRoot',
        'attributeTurnFileChanges',
        'isValidJobId',
        'isJobActive',
        'isJobTerminal',
        'loadJob',
        'loadAllJobs',
        'saveJobAtomic',
        'reconcileActiveJobs',
        'cleanupExpiredTerminalJobs',
        'listActiveJobs',
        'listDashboardJobs',
        'waitCodexJobs',
        'cancelCodexJob',
        'validateWaitParams',
        'validateCancelParams',
        'resolveCodexCliBinary',
        'inspectCodexEnvironment',
        'startCodexOAuthLogin',
        'isOAuthLoginRunning',
        'cancelOAuthLoginAsync',
        'configureCodexApiKey',
        'ALLOWED_AUTH_STATUS_ENUMS',
        'isLockMetadataStale',
        'withSessionLock',
        'runCodexDoctor',
        'readNativeThreadsMap',
        'parseRolloutDetails',
        'resolveAgyCallerInfo',
        'resolveAgyConversationMeta',
        'getCallerActiveSessionsSnapshot',
        'loadAllBindings',
        'loadBinding',
        'saveBindingAtomic',
        'deleteBindingFile',
        'hasSessionTombstone',
        'clearSessionTombstone',
        'captureWorkspaceSnapshot',
        'compareWorkspaceSnapshots',
        'diffWorkspaceSnapshots',
        'getActiveDashboardState',
        'getSessionDetail',
        'getFilePreviewOrDiff',
        'dispatchCodexRun',
        'dispatchCodexResume',
        'archiveCodexSession',
        'deleteCodexSession',
      ];
      for (const exp of requiredLibExports) {
        assert.ok(exp in lib, `Missing required export "${exp}" in lib-codex-native.mjs`);
      }

      const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'main.mjs'), 'utf8');
      const importMatch = mainSrc.match(
        /import\s*\{([^{}]*)\}\s*from\s*['"]\.\.\/\.\.\/scripts\/lib-codex-native\.mjs['"]/,
      );
      assert.ok(importMatch, 'sidecars/dashboard/main.mjs must import from ../../scripts/lib-codex-native.mjs');
      const importedNames = importMatch[1]
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      assert.ok(importedNames.length >= 12, `Expected >= 12 imports from lib-codex-native.mjs, got ${importedNames.length}`);
      assert.ok(importedNames.includes('listDashboardJobs'), 'dashboard main.mjs must import listDashboardJobs');
      assert.ok(importedNames.includes('cancelCodexJob'), 'dashboard main.mjs must import cancelCodexJob');
      for (const name of importedNames) {
        assert.equal(typeof lib[name], 'function', `Imported "${name}" is not a function export on lib-codex-native.mjs`);
      }
      assert.equal(typeof dashMod.createDashboardServer, 'function', 'createDashboardServer export missing');
      assert.equal(typeof dashMod.verifyManifestBundleReady, 'function', 'verifyManifestBundleReady export missing');
      return `${requiredLibExports.length} core exports verified; ${importedNames.length} dashboard imports (incl. listDashboardJobs, cancelCodexJob) + verifyManifestBundleReady matched`;
    });

    await runCheck('1.Static', 'Timeout contract: 0 = unlimited, finite bounds, env default', () => {
      const unlimited = lib.validateRunParams({ cwd: REPO_ROOT, prompt: 'test', timeoutMs: 0 });
      assert.equal(unlimited.timeoutMs, 0);
      assert.equal(unlimited.waitSeconds, 0, 'an unlimited timeout without waitSeconds must return a jobId immediately');

      const unlimitedResume = lib.validateResumeParams({ sessionId: 'deadbeef-0000-4000-8000-000000000001', prompt: 'test', timeoutMs: 0 });
      assert.equal(unlimitedResume.timeoutMs, 0);
      assert.equal(unlimitedResume.waitSeconds, 0);

      const explicitWait = lib.validateRunParams({ cwd: REPO_ROOT, prompt: 'test', timeoutMs: 0, waitSeconds: 30 });
      assert.equal(explicitWait.timeoutMs, 0);
      assert.equal(explicitWait.waitSeconds, 30, 'an explicit waitSeconds must still be honored');

      const max = lib.validateRunParams({ cwd: REPO_ROOT, prompt: 'test', timeoutMs: 1_200_000 });
      assert.equal(max.timeoutMs, 1_200_000);

      for (const bad of [4_999, -1, 1_200_001, 1.5]) {
        assert.throws(
          () => lib.validateRunParams({ cwd: REPO_ROOT, prompt: 'test', timeoutMs: bad }),
          /timeoutMs/,
        );
      }

      const libUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href;
      const script = `import { DEFAULT_TIMEOUT_MS, validateRunParams } from ${JSON.stringify(libUrl)}; const p = validateRunParams({ cwd: ${JSON.stringify(REPO_ROOT)}, prompt: 'x' }); console.log(JSON.stringify({ d: DEFAULT_TIMEOUT_MS, t: p.timeoutMs, w: p.waitSeconds }));`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HUB_DEFAULT_TIMEOUT_MS: '0' },
        windowsHide: true,
      });
      const envDefault = JSON.parse(out.trim());
      assert.deepEqual(envDefault, { d: 0, t: 0, w: 0 }, 'CODEX_HUB_DEFAULT_TIMEOUT_MS=0 must make unlimited the default');
      return '0 disables; finite range 5000..1200000; explicit waitSeconds honored; env default 0 honored';
    });

    // =========================================================================
    // 2. P0-1 & Regression 4: Windows Launcher Guard & npm Shim Parser
    // =========================================================================
    await runCheck('2.P0-1/Reg4', 'Windows launcher: no cmd.exe /c, rejects bare node.exe shim, resolves valid @openai/codex npm shim', () => {
      const libSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs'), 'utf8');
      assert.ok(!/ComSpec/i.test(libSrc), 'lib-codex-native.mjs must not reference ComSpec');
      assert.ok(!/['"]\/c['"]/.test(libSrc), 'lib-codex-native.mjs must not invoke cmd /c');

      const resolvedReal = lib.resolveCodexCliBinary({ noCache: true });
      assert.ok(resolvedReal.path, `Expected resolved Codex binary, got ${JSON.stringify(resolvedReal)}`);
      assert.equal(resolvedReal.isCmd, false);
      assert.ok(!/[\\/]app[\\/]Codex\.exe$/.test(resolvedReal.path), 'Must never resolve GUI Codex.exe');
      if (ENABLE_LIVE && process.platform === 'win32') {
        assert.match(resolvedReal.path, /\.exe$/i, `Expected native .exe in live win32 mode, got ${JSON.stringify(resolvedReal)}`);
        assert.equal(resolvedReal.launchMode, 'exe');
      }

      const shimTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p01-reg4-'));
      tempDirsToClean.push(shimTmp);

      // 2a. Unknown batch shim rejected
      const maliciousShim = path.join(shimTmp, 'evil-codex.cmd');
      fs.writeFileSync(maliciousShim, '@echo off\r\necho pwned\r\n', 'utf8');

      // 2b. Regression 4 negative: .cmd referencing bare node.exe (both %dp0%\ and %~dp0\ forms) MUST be rejected!
      const fakeNodeExe = path.join(shimTmp, 'node.exe');
      fs.writeFileSync(fakeNodeExe, 'MZ-dummy', 'utf8');
      const nodeOnlyShimDp0 = path.join(shimTmp, 'node-only-dp0.cmd');
      fs.writeFileSync(
        nodeOnlyShimDp0,
        '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node.exe" -e "console.log(1)" %*\r\n',
        'utf8',
      );
      const nodeOnlyShimTilde = path.join(shimTmp, 'node-only-tilde.cmd');
      fs.writeFileSync(nodeOnlyShimTilde, '@ECHO off\r\n"%~dp0\\node.exe" -e "console.log(1)" %*\r\n', 'utf8');

      // 2c. Regression 4 positive: realistic npm @openai/codex shims (%dp0%\ AND %~dp0\) referencing BOTH node.exe AND @openai\codex\bin\codex.js
      const codexJsPath = path.join(shimTmp, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      fs.mkdirSync(path.dirname(codexJsPath), { recursive: true });
      fs.writeFileSync(codexJsPath, '// verified openai codex entrypoint\n', 'utf8');
      const validNpmShimDp0 = path.join(shimTmp, 'codex-dp0.cmd');
      fs.writeFileSync(
        validNpmShimDp0,
        '@ECHO off\r\nSET dp0=%~dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  "%dp0%\\node.exe" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
        'utf8',
      );
      const validNpmShimTilde = path.join(shimTmp, 'codex-tilde.cmd');
      fs.writeFileSync(
        validNpmShimTilde,
        '@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
        'utf8',
      );

      const prevEnv = process.env.CODEX_BIN;
      try {
        process.env.CODEX_BIN = maliciousShim;
        const rej1 = lib.resolveCodexCliBinary({ noCache: true });
        assert.equal(rej1.path, null);
        assert.equal(rej1.source, 'rejected-batch-shim');

        for (const badNodeShim of [nodeOnlyShimDp0, nodeOnlyShimTilde]) {
          process.env.CODEX_BIN = badNodeShim;
          const rejNode = lib.resolveCodexCliBinary({ noCache: true });
          assert.equal(
            rejNode.path,
            null,
            `Shim referencing only node.exe MUST NOT resolve as Codex (${badNodeShim})! Got: ${JSON.stringify(rejNode)}`,
          );
          assert.equal(rejNode.source, 'rejected-batch-shim');
        }

        for (const goodNpmShim of [validNpmShimDp0, validNpmShimTilde]) {
          process.env.CODEX_BIN = goodNpmShim;
          const okNpm = lib.resolveCodexCliBinary({ noCache: true });
          assert.equal(okNpm.launchMode, 'node', `Expected launchMode='node' for ${goodNpmShim}, got ${JSON.stringify(okNpm)}`);
          assert.equal(okNpm.isCmd, false);
          assert.equal(okNpm.launcherPath, process.execPath);
          assert.equal(path.resolve(okNpm.path), fs.realpathSync(codexJsPath));
          assert.deepEqual(okNpm.entryArgs, [fs.realpathSync(codexJsPath)]);
        }
      } finally {
        if (prevEnv === undefined) delete process.env.CODEX_BIN;
        else process.env.CODEX_BIN = prevEnv;
        lib.resolveCodexCliBinary({ noCache: true });
      }
      return `native .exe OK; unknown .cmd & bare node.exe shim rejected; valid @openai/codex shim resolved -> node`;
    });

    // =========================================================================
    // 3. Blocker #2/#15 & Regressions 1-2: sync-to-agy.mjs + Sidecar Manifest Check
    // =========================================================================
    await runCheck('3.Sync-Hardening', 'Blocker #2/#15 & Reg 1-2: source-closure guard, overwrite guard, pendingDeletes retry, sha256 manifest, junctions', async () => {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-sync-optA-'));
      tempDirsToClean.push(tmpBase);

      // 3a. Overlapping src/dest rejected
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, REPO_ROOT), /overlapping/i);
      assert.throws(
        () => syncMod.syncPluginToAntigravity(REPO_ROOT, path.join(REPO_ROOT, 'sub-inside-src')),
        /overlapping/i,
      );

      // 3b. First-deploy overwrite guard (non-empty unknown --dest without manifest refuses colliding file unless --force)
      const noManifestDest = path.join(tmpBase, 'no-manifest-dest');
      fs.mkdirSync(noManifestDest, { recursive: true });
      fs.writeFileSync(path.join(noManifestDest, 'plugin.json'), '{"userOwned":true}\n', 'utf8');
      assert.throws(
        () => syncMod.syncPluginToAntigravity(REPO_ROOT, noManifestDest),
        /Refusing to overwrite|manifest|--force/i,
        'Must refuse overwriting colliding file without manifest unless force=true',
      );
      assert.equal(
        fs.readFileSync(path.join(noManifestDest, 'plugin.json'), 'utf8'),
        '{"userOwned":true}\n',
        'Colliding file must remain untouched after refusal',
      );
      const forcedRes = syncMod.syncPluginToAntigravity(REPO_ROOT, noManifestDest, { force: true });
      assert.equal(forcedRes.ok, true);
      assert.ok(fs.existsSync(path.join(noManifestDest, '.codex-hub-manifest.json')));

      // Verify Sidecar #15 verifyManifestBundleReady: valid -> ok:true, tampered -> ok:false
      const readyOk = dashMod.verifyManifestBundleReady(noManifestDest);
      assert.equal(readyOk.ok, true, `Expected manifest bundle ready: ${JSON.stringify(readyOk)}`);
      const mainMjsCopy = path.join(noManifestDest, 'sidecars', 'dashboard', 'main.mjs');
      const origMainBuf = fs.readFileSync(mainMjsCopy);
      fs.appendFileSync(mainMjsCopy, '\n// tamper\n');
      const readyTampered = dashMod.verifyManifestBundleReady(noManifestDest);
      assert.equal(readyTampered.ok, false, 'Tampered bundle SHA-256 MUST fail verifyManifestBundleReady');
      fs.writeFileSync(mainMjsCopy, origMainBuf);

      // 3c. Required source-closure check: missing mcp_config.json / scripts / sidecar fails with 0 dest SHA-256 changes!
      const cloneSrc = path.join(tmpBase, 'cloned-src');
      syncMod.syncPluginToAntigravity(REPO_ROOT, cloneSrc);
      fs.rmSync(path.join(cloneSrc, '.codex-hub-manifest.json'), { force: true });

      const closureDest = path.join(tmpBase, 'closure-dest');
      const initialSync = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
      assert.equal(initialSync.ok, true);
      const hashesBefore = snapshotDirHashes(closureDest);

      // Verify per-file sha256 in .codex-hub-manifest.json matches disk
      const manifestData = JSON.parse(
        fs.readFileSync(path.join(closureDest, '.codex-hub-manifest.json'), 'utf8'),
      );
      for (const [rel, meta] of Object.entries(manifestData.files)) {
        assert.match(meta.sha256, /^[0-9a-f]{64}$/, `Invalid sha256 for ${rel}`);
        assert.equal(meta.sha256, hashesBefore.get(rel), `Manifest sha256 mismatch for ${rel}`);
      }

      for (const requiredRel of [
        'LICENSE',
        'mcp_config.json',
        'assets/logo.svg',
        'scripts/mcp-server.mjs',
        'sidecars/dashboard/main.mjs',
      ]) {
        const absReq = path.join(cloneSrc, ...requiredRel.split('/'));
        const backup = fs.readFileSync(absReq);
        fs.unlinkSync(absReq);
        try {
          assert.throws(
            () => syncMod.syncPluginToAntigravity(cloneSrc, closureDest),
            /missing|required/i,
            `Missing required source ${requiredRel} MUST throw`,
          );
          const hashesAfter = snapshotDirHashes(closureDest);
          assert.deepEqual(
            [...hashesAfter.entries()].sort(),
            [...hashesBefore.entries()].sort(),
            `Dest files mutated when required source ${requiredRel} was missing!`,
          );
        } finally {
          fs.writeFileSync(absReq, backup);
        }
      }

      // Turn-3 polish: Manifest-tracked upgrade MUST refuse overwriting a pre-existing UNOWNED file at a newly added source path unless --force!
      const newSrcExtra = path.join(cloneSrc, 'assets', 'new-extra.txt');
      const unownedDestExtra = path.join(closureDest, 'assets', 'new-extra.txt');
      fs.writeFileSync(newSrcExtra, 'from-new-plugin-version\n', 'utf8');
      fs.writeFileSync(unownedDestExtra, 'pre-existing-unowned-user-file\n', 'utf8');
      try {
        assert.throws(
          () => syncMod.syncPluginToAntigravity(cloneSrc, closureDest),
          /Refusing to overwrite|unowned|--force/i,
          'Manifest-tracked upgrade must refuse overwriting unowned colliding file without force',
        );
        assert.equal(
          fs.readFileSync(unownedDestExtra, 'utf8'),
          'pre-existing-unowned-user-file\n',
          'Pre-existing unowned file must remain intact after refusal',
        );
        const forcedUpgrade = syncMod.syncPluginToAntigravity(cloneSrc, closureDest, { force: true });
        assert.equal(forcedUpgrade.ok, true);
        assert.equal(fs.readFileSync(unownedDestExtra, 'utf8'), 'from-new-plugin-version\n');
      } finally {
        fs.rmSync(newSrcExtra, { force: true });
        syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
      }

      // 3d. pendingDeletes recorded on Windows FileShare.None lock & retried cleanly once released!
      if (process.platform === 'win32') {
        const userKeep = path.join(closureDest, 'scripts', 'user-keep.txt');
        fs.writeFileSync(userKeep, 'do not delete', 'utf8');
        const lockedStale = path.join(closureDest, 'scripts', 'locked-stale.mjs');
        fs.writeFileSync(lockedStale, '// locked stale file\n', 'utf8');
        const mPath = path.join(closureDest, '.codex-hub-manifest.json');
        const mObj = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        mObj.files['scripts/locked-stale.mjs'] = { sha256: sha256File(lockedStale), size: 22 };
        fs.writeFileSync(mPath, JSON.stringify(mObj, null, 2), 'utf8');

        const lockHandle = await acquireExclusiveWindowsFileLock(lockedStale);
        try {
          const lockedSyncRes = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
          assert.equal(lockedSyncRes.ok, false, 'Sync with failed stale unlink must return ok: false');
          assert.equal(lockedSyncRes.cleanupPending, true);
          assert.ok(
            lockedSyncRes.pendingDeletes.includes('scripts/locked-stale.mjs'),
            `Expected pendingDeletes to include scripts/locked-stale.mjs: ${JSON.stringify(lockedSyncRes)}`,
          );
          const persistedManifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          assert.ok(persistedManifest.pendingDeletes.includes('scripts/locked-stale.mjs'));
        } finally {
          await lockHandle.release();
        }

        const retrySyncRes = syncMod.syncPluginToAntigravity(cloneSrc, closureDest);
        assert.equal(retrySyncRes.ok, true, `Retry sync after unlock must succeed: ${JSON.stringify(retrySyncRes)}`);
        assert.equal(retrySyncRes.cleanupPending, false);
        assert.equal(retrySyncRes.pendingDeletes.length, 0);
        assert.ok(retrySyncRes.removedStale >= 1);
        assert.equal(fs.existsSync(lockedStale), false, 'Locked stale file must be deleted on retry');
        assert.equal(fs.existsSync(userKeep), true, 'Unrelated user file must remain untouched');
      }

      // 3e. Root + subdir symlink/junction rejection
      const outsideDir = path.join(tmpBase, 'outside-target');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'canary.txt'), 'untouched', 'utf8');

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const juncRoot = path.join(tmpBase, 'junc-root');
      fs.symlinkSync(outsideDir, juncRoot, linkType);
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, juncRoot), /symlink|junction/i);
      assert.equal(fs.existsSync(path.join(outsideDir, 'plugin.json')), false);

      const juncSubDest = path.join(tmpBase, 'junc-sub-dest');
      fs.mkdirSync(juncSubDest, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(juncSubDest, 'scripts'), linkType);
      assert.throws(() => syncMod.syncPluginToAntigravity(REPO_ROOT, juncSubDest), /symlink|junction|escapes/i);

      // 3f. Never create `.codex-hub-stage-*` inside plugins parent dir AND auto-clean legacy sibling stage dirs
      const pluginsMockParent = path.join(tmpBase, 'mock-plugins-root');
      const legacyStage = path.join(pluginsMockParent, '.codex-hub-stage-61612-1796613915474-22a466ec');
      fs.mkdirSync(legacyStage, { recursive: true });
      fs.writeFileSync(path.join(legacyStage, 'plugin.json'), '{"name":"codex-hub"}\n', 'utf8');
      const cleanDest = path.join(pluginsMockParent, 'codex-hub');
      const stageCleanRes = syncMod.syncPluginToAntigravity(REPO_ROOT, cleanDest);
      assert.equal(stageCleanRes.ok, true);
      assert.equal(fs.existsSync(legacyStage), false, 'Legacy sibling .codex-hub-stage-* shadow dir must be cleaned');
      const remainingSiblings = fs.readdirSync(pluginsMockParent).filter((n) => n.startsWith('.codex-hub-stage-'));
      assert.deepEqual(remainingSiblings, [], 'Sync must never leave .codex-hub-stage-* inside plugins parent');

      return `closure guard (5 missing files incl. LICENSE+logo.svg -> 0 hash changes), unowned overwrite guard, pendingDeletes, sha256 + verifyManifestBundleReady, symlinks/junctions rejected & tmpdir-only staging verified`;
    });

    // =========================================================================
    // 4. Core Regressions & Phase 2 Environment / Onboarding / Turn-3 Polish
    // =========================================================================
    await runCheck('4.Phase2-Env', 'inspectCodexEnvironment() auto-scan + P1-2 enum allowlist + P1-4 prototype safety & env_key readiness', async () => {
      const allowedEnums = new Set([
        'logged-in-chatgpt',
        'logged-in-api-key',
        'logged-in',
        'not-logged-in',
        'unknown',
      ]);

      // 4a. Real machine environment -> ready: true, zero secrets leaked, zero raw CLI statusText
      const realEnv = lib.inspectCodexEnvironment({ force: true });
      assert.equal(realEnv.ready, true, `Real environment expected ready=true: ${JSON.stringify(realEnv)}`);
      assert.equal(realEnv.reasonCode, null);
      assert.equal(realEnv.cli?.found, true);
      assert.equal('statusText' in (realEnv.auth || {}), false, 'P1-2: auth.statusText raw CLI output must NOT exist');
      if (realEnv.auth?.status !== undefined) {
        assert.ok(
          allowedEnums.has(realEnv.auth.status),
          `P1-2: auth.status "${realEnv.auth.status}" not in fixed enum allowlist`,
        );
      }
      const realJson = JSON.stringify(realEnv);
      assert.ok(!/sk-[a-zA-Z0-9]{16,}/.test(realJson), 'inspectCodexEnvironment must never return raw API keys');

      const dashState = lib.getActiveDashboardState(TEST_CONV_ID);
      assert.equal(dashState.setupStatus?.ready, true);

      // 4b. Isolated empty temp CODEX_HOME (never mutating real ~/.codex!) -> CODEX_AUTH_REQUIRED + dispatchCodexRun fast-fail
      const envTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-env-'));
      tempDirsToClean.push(envTmp);
      const emptyHome = path.join(envTmp, 'empty-codex-home');
      fs.mkdirSync(emptyHome, { recursive: true });

      const prevApiKey = process.env.OPENAI_API_KEY;
      const prevCodexHome = process.env.CODEX_HOME;
      const prevMissingTestKey = process.env.CODEX_HUB_MISSING_TEST_KEY;
      try {
        delete process.env.OPENAI_API_KEY;
        delete process.env.CODEX_HUB_MISSING_TEST_KEY;
        const emptyStatus = lib.inspectCodexEnvironment({ force: true, codexHome: emptyHome });
        assert.equal(emptyStatus.ready, false, `Empty CODEX_HOME expected ready=false: ${JSON.stringify(emptyStatus)}`);
        assert.equal(emptyStatus.reasonCode, 'CODEX_AUTH_REQUIRED');
        assert.equal('statusText' in (emptyStatus.auth || {}), false);
        if (emptyStatus.auth?.status !== undefined) {
          assert.ok(allowedEnums.has(emptyStatus.auth.status));
        }

        process.env.CODEX_HOME = emptyHome;
        const fastFail = await lib.dispatchCodexRun({
          cwd: REPO_ROOT,
          prompt: 'should fail fast before spawning codex',
          sandbox: 'read-only',
        });
        assert.equal(fastFail.ok, false);
        assert.equal(fastFail.errorCode, 'CODEX_AUTH_REQUIRED');
        assert.equal(fastFail.setupStatus?.ready, false);

        // 4c. Isolated custom config.toml with requires_openai_auth=false + bearer token -> ready (0 secret leak)
        const customHome = path.join(envTmp, 'custom-codex-home');
        fs.mkdirSync(customHome, { recursive: true });
        const secretCanary = 'sk-canary-must-never-leak-778899';
        fs.writeFileSync(
          path.join(customHome, 'config.toml'),
          [
            'model_provider = "custom"',
            'model = "gpt-test-custom"',
            '',
            '[model_providers.custom]',
            'base_url = "https://custom.example.invalid/v1"',
            'requires_openai_auth = false',
            `experimental_bearer_token = "${secretCanary}"`,
            '',
          ].join('\n'),
          'utf8',
        );
        const customStatus = lib.inspectCodexEnvironment({ force: true, codexHome: customHome });
        assert.equal(customStatus.ready, true, `Custom config.toml expected ready=true: ${JSON.stringify(customStatus)}`);
        assert.equal(customStatus.authMethod, 'config-toml');
        assert.equal(customStatus.config?.activeProvider?.requiresOpenaiAuth, false);
        assert.equal(customStatus.config?.activeProvider?.hasBearerToken, true);
        assert.equal(customStatus.config?.activeProvider?.hasBaseUrl, true);
        assert.ok(
          !JSON.stringify(customStatus).includes(secretCanary),
          'inspectCodexEnvironment MUST NEVER leak bearer token value!',
        );

        // 4d. P1-4 Prototype safety: [model_providers.constructor] & [model_providers.__proto__] MUST NOT pollute Object.prototype!
        const protoHome = path.join(envTmp, 'proto-codex-home');
        fs.mkdirSync(protoHome, { recursive: true });
        fs.writeFileSync(
          path.join(protoHome, 'config.toml'),
          [
            'model_provider = "constructor"',
            '',
            '[model_providers.__proto__]',
            'polluted = "yes"',
            'requires_openai_auth = false',
            '',
            '[model_providers.constructor]',
            'base_url = "https://proto.example.invalid/v1"',
            'requires_openai_auth = false',
            'env_key = "CODEX_HUB_MISSING_TEST_KEY"',
            '',
          ].join('\n'),
          'utf8',
        );
        const protoStatus = lib.inspectCodexEnvironment({ force: true, codexHome: protoHome });
        assert.equal(({}).polluted, undefined, 'P1-4: Object.prototype MUST NOT be polluted!');
        assert.equal(Object.prototype.polluted, undefined);
        assert.equal(
          Object.getPrototypeOf(protoStatus.config?.providers),
          null,
          'P1-4: providers map must use Object.create(null)',
        );
        // P1-4 env_key accuracy: declared env_key is missing -> MUST be ready=false (CODEX_AUTH_REQUIRED), even with requires_openai_auth=false!
        assert.equal(
          protoStatus.ready,
          false,
          `P1-4: Missing declared env_key MUST report ready=false, got ${JSON.stringify(protoStatus)}`,
        );
        assert.equal(protoStatus.reasonCode, 'CODEX_AUTH_REQUIRED');

        // Once env_key IS set -> ready=true without leaking env value!
        const envKeyCanary = 'sk-env-key-canary-never-leak-554433';
        process.env.CODEX_HUB_MISSING_TEST_KEY = envKeyCanary;
        const envKeyReady = lib.inspectCodexEnvironment({ force: true, codexHome: protoHome });
        assert.equal(envKeyReady.ready, true, `Expected ready=true when declared env_key is set: ${JSON.stringify(envKeyReady)}`);
        assert.equal(envKeyReady.authMethod, 'config-toml');
        assert.ok(!JSON.stringify(envKeyReady).includes(envKeyCanary), 'Must never leak env_key value');
      } finally {
        if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevApiKey;
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
        if (prevMissingTestKey === undefined) delete process.env.CODEX_HUB_MISSING_TEST_KEY;
        else process.env.CODEX_HUB_MISSING_TEST_KEY = prevMissingTestKey;
        lib.inspectCodexEnvironment({ force: true });
      }

      return `real=ready(${realEnv.authMethod}), enum-only auth OK, proto-safe (null proto), missing env_key -> CODEX_AUTH_REQUIRED, set env_key -> ready`;
    });

    await runCheck('4.Phase2-ApiKey', 'configureCodexApiKey() P1-3 HTTPS non-loopback check, injection guard & 409 ERR_CONFIG_EXISTS', async () => {
      const cfgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-apikey-'));
      tempDirsToClean.push(cfgTmp);
      const existingTomlPath = path.join(cfgTmp, 'config.toml');
      const origToml = 'model = "keep-original"\n';
      fs.writeFileSync(existingTomlPath, origToml, 'utf8');

      // Newline / control-char injection in apiKey -> 400 without echoing secret
      const badKey = 'sk-injected-secret-112233\nline2';
      const rBadKey = await lib.configureCodexApiKey({ apiKey: badKey, codexHome: cfgTmp });
      assert.equal(rBadKey.ok, false);
      assert.equal(rBadKey.status, 400);
      assert.ok(!JSON.stringify(rBadKey).includes('sk-injected-secret-112233'), 'Must never echo apiKey');

      // P1-3: Non-loopback plain HTTP MUST be rejected (400 ERR_INVALID_BASE_URL), along with bad schemes/injections
      for (const badUrl of [
        'http://api.example.com/v1',
        'http://192.168.1.10:8080/v1',
        'https://ok.example/v1\nfoo',
        'ftp://bad.example/v1',
        'https://bad"quote.example/v1',
      ]) {
        const rBadUrl = await lib.configureCodexApiKey({
          apiKey: 'sk-valid-key-999',
          baseUrl: badUrl,
          codexHome: cfgTmp,
        });
        assert.equal(rBadUrl.ok, false, `Bad/non-loopback-http baseUrl must fail: ${badUrl}`);
        assert.equal(rBadUrl.status, 400, `Expected 400 for ${badUrl}, got ${rBadUrl.status}`);
        assert.equal(rBadUrl.errorCode, 'ERR_INVALID_BASE_URL');
        assert.ok(!JSON.stringify(rBadUrl).includes('sk-valid-key-999'));
      }

      // Injection in model -> 400
      const rBadModel = await lib.configureCodexApiKey({
        apiKey: 'sk-valid-key-999',
        model: 'gpt-5\n[evil]',
        codexHome: cfgTmp,
      });
      assert.equal(rBadModel.ok, false);
      assert.equal(rBadModel.status, 400);

      // P1-3 positive + 409 check: BOTH https:// and loopback http://127.0.0.1:... pass URL validation and reach 409 ERR_CONFIG_EXISTS (without running codex login!)
      const secretKey = 'sk-must-never-echo-445566';
      for (const allowedUrl of ['https://custom.example.invalid/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:11434/v1']) {
        const rConflict = await lib.configureCodexApiKey({
          apiKey: secretKey,
          baseUrl: allowedUrl,
          model: 'gpt-5',
          overwriteConfig: false,
          codexHome: cfgTmp,
        });
        assert.equal(rConflict.ok, false);
        assert.equal(
          rConflict.status,
          409,
          `Allowed URL ${allowedUrl} should pass URL validation and hit 409 ERR_CONFIG_EXISTS, got ${JSON.stringify(rConflict)}`,
        );
        assert.equal(rConflict.errorCode, 'ERR_CONFIG_EXISTS');
        assert.ok(!JSON.stringify(rConflict).includes(secretKey), '409 response must never echo apiKey');
      }
      assert.equal(fs.readFileSync(existingTomlPath, 'utf8'), origToml, 'Existing temp config.toml must remain untouched');

      return `non-loopback http:// rejected (400), https:// & loopback http:// accepted -> 409 ERR_CONFIG_EXISTS, 0 secret echo`;
    });

    await runCheck('4.P1-3-CrossProc', 'Two-process OAuth lease lock (same CODEX_HOME, DIFFERENT CODEX_HUB_DATA_DIR): Process 2 returns 409 until Process 1 cancels', async () => {
      const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p13-race-'));
      tempDirsToClean.push(raceRoot);
      const raceCodexHome = path.join(raceRoot, 'codex-home');
      const raceDataDir1 = path.join(raceRoot, 'data-dir-proc-1');
      const raceDataDir2 = path.join(raceRoot, 'data-dir-proc-2');
      fs.mkdirSync(raceCodexHome, { recursive: true });
      const mockBin = MOCK_CODEX_SHIM || createOfflineMockCodexCli(raceRoot);
      const libUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href;
      const raceEnv1 = {
        ...process.env,
        CODEX_HOME: raceCodexHome,
        CODEX_HUB_DATA_DIR: raceDataDir1,
        CODEX_BIN: mockBin,
      };
      const raceEnv2 = {
        ...process.env,
        CODEX_HOME: raceCodexHome,
        CODEX_HUB_DATA_DIR: raceDataDir2,
        CODEX_BIN: mockBin,
      };

      const holderScript = `
        import { startCodexOAuthLogin, cancelOAuthLoginAsync } from ${JSON.stringify(libUrl)};
        const r = await startCodexOAuthLogin({ codexHome: process.env.CODEX_HOME, waitMs: 1200 });
        if (!r.ok || r.status !== 'started') {
          console.error('HOLDER_START_FAIL', JSON.stringify(r));
          process.exit(2);
        }
        console.log('HOLDER_READY ' + JSON.stringify({ status: r.status, authUrl: r.authUrl }));
        process.stdin.resume();
        process.stdin.once('data', async () => {
          await cancelOAuthLoginAsync(2000);
          console.log('HOLDER_CANCELLED');
          process.exit(0);
        });
      `;
      const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
        env: raceEnv1,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let holderOut = '';
      let holderErr = '';
      try {
        await new Promise((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error(`Holder timed out: ${holderOut} / ${holderErr}`)), 10000);
          holder.stdout.on('data', (c) => {
            holderOut += c.toString('utf8');
            if (holderOut.includes('HOLDER_READY')) {
              clearTimeout(timer);
              resolveReady();
            }
          });
          holder.stderr.on('data', (c) => { holderErr += c.toString('utf8'); });
          holder.once('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`Holder exited early (${code}): ${holderErr}`));
          });
        });

        // Verify lockfile lives directly under CODEX_HOME (not under CODEX_HUB_DATA_DIR)
        assert.ok(
          fs.existsSync(path.join(raceCodexHome, '.codex-hub-onboarding.lock')),
          'Expected per-CODEX_HOME lockfile inside CODEX_HOME',
        );

        // Process 2 (separate OS process AND different CODEX_HUB_DATA_DIR!) tries BOTH configureCodexApiKey and startCodexOAuthLogin on same CODEX_HOME
        const contenderScript = `
          import { configureCodexApiKey, startCodexOAuthLogin } from ${JSON.stringify(libUrl)};
          const rApi = await configureCodexApiKey({ apiKey: 'sk-race-secret-999', codexHome: process.env.CODEX_HOME });
          const rOauth = await startCodexOAuthLogin({ codexHome: process.env.CODEX_HOME, waitMs: 500 });
          console.log(JSON.stringify({ rApi, rOauth }));
        `;
        const contenderRaw = execFileSync(process.execPath, ['--input-type=module', '-e', contenderScript], {
          env: raceEnv2,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
        });
        assert.ok(!contenderRaw.includes('sk-race-secret-999'), 'Contender 409 must not echo apiKey');
        const { rApi, rOauth } = JSON.parse(contenderRaw);
        assert.equal(rApi.ok, false);
        assert.equal(rApi.status, 409, `Cross-process configureCodexApiKey expected 409, got ${JSON.stringify(rApi)}`);
        assert.equal(rApi.errorCode, 'ERR_ONBOARDING_BUSY');
        assert.equal(rOauth.ok, false);
        assert.equal(rOauth.status, 409, `Cross-process startCodexOAuthLogin expected 409, got ${JSON.stringify(rOauth)}`);
        assert.equal(rOauth.errorCode, 'ERR_ONBOARDING_BUSY');

        // Tell Process 1 to cancel OAuth and exit -> releases cross-process lease lock
        await new Promise((resolveExit, rejectExit) => {
          const timer = setTimeout(() => rejectExit(new Error('Holder cancel timed out')), 8000);
          holder.once('exit', () => {
            clearTimeout(timer);
            resolveExit();
          });
          holder.stdin.write('cancel\n');
          holder.stdin.end();
        });

        assert.equal(
          fs.existsSync(path.join(raceCodexHome, '.codex-hub-onboarding.lock')),
          false,
          'Per-CODEX_HOME lockfile must be cleaned up after OAuth cancel',
        );

        // Process 3 (with raceEnv2) retries configureCodexApiKey -> lock is released and call succeeds!
        const afterScript = `
          import { configureCodexApiKey } from ${JSON.stringify(libUrl)};
          const r = await configureCodexApiKey({ apiKey: 'sk-after-release-111', codexHome: process.env.CODEX_HOME });
          console.log(JSON.stringify(r));
        `;
        const afterRaw = execFileSync(process.execPath, ['--input-type=module', '-e', afterScript], {
          env: raceEnv2,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
        });
        assert.ok(!afterRaw.includes('sk-after-release-111'));
        const afterRes = JSON.parse(afterRaw);
        assert.equal(afterRes.ok, true, `Expected configureCodexApiKey to succeed after OAuth cancel, got ${afterRaw}`);
        assert.equal(afterRes.credentialsUpdated, true);
      } finally {
        try { holder.kill('SIGKILL'); } catch {}
      }
      return `Same CODEX_HOME + distinct DATA_DIRs: Process 2 apiKey & OAuth both 409 ERR_ONBOARDING_BUSY -> post-cancel lock removed & Process 3 succeeds`;
    });

    await runCheck('4.P2-CallerAndRoster', 'Caller origin detection (main/swarm/subagent/unknown/unbound) & activeSessions scope isolation', async () => {
      const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-p2-brain-'));
      tempDirsToClean.push(tmpBrain);
      const rootConv = crypto.randomUUID();
      const swarmConv = crypto.randomUUID();
      const subConv = crypto.randomUUID();
      const sibConv = crypto.randomUUID();

      fs.mkdirSync(path.join(tmpBrain, rootConv, '.system_generated', 'swarm'), { recursive: true });
      fs.mkdirSync(path.join(tmpBrain, rootConv, '.system_generated', 'subagents'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpBrain, rootConv, '.system_generated', 'swarm', 'members.json'),
        JSON.stringify({ members: { core: { conversation_id: swarmConv, role: 'worker' } } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpBrain, rootConv, '.system_generated', 'subagents', `${subConv}.json`),
        JSON.stringify({ conversationId: subConv, subagentDescriptor: { typeName: 'research', role: 'Codebase Researcher' } }),
        'utf8',
      );

      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: rootConv, agyRootConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'main', callerRole: '' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: swarmConv, agyRootConversationId: rootConv, parentConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'swarm', callerRole: 'core' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: subConv, agyRootConversationId: rootConv, parentConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'subagent', callerRole: 'Codebase Researcher' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: '../../evil', agyRootConversationId: rootConv, brainDir: tmpBrain }), { callerKind: 'subagent', callerRole: '' });
      assert.deepEqual(lib.resolveAgyCallerInfo({ agyConversationId: 'unbound', agyRootConversationId: 'unbound', brainDir: tmpBrain }), { callerKind: 'unbound', callerRole: '' });

      // Missing host LS address -> honest callerKind='unknown' (does not falsely claim 'main')
      const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
      try {
        delete process.env.ANTIGRAVITY_LS_ADDRESS;
        const noHostMeta = await lib.resolveAgyConversationMeta(subConv);
        assert.equal(noHostMeta.callerKind, 'unknown');
      } finally {
        if (prevLs !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
      }

      // activeSessions scoping: root sees main + swarm + sibling; worker sees only own; unbound -> empty
      const sMain = crypto.randomUUID();
      const sSwarm = crypto.randomUUID();
      const sSib = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const leaseEnd = Date.now() + 60000;
      try {
        for (const [sid, conv, kind, role, title] of [
          [sMain, rootConv, 'main', '', 'Task Main'],
          [sSwarm, swarmConv, 'swarm', 'core', 'Task Core'],
          [sSib, sibConv, 'swarm', 'dashboard', 'Task Sibling'],
        ]) {
          lib.saveBindingAtomic({
            sessionId: sid,
            title,
            cwd: REPO_ROOT,
            sandbox: 'read-only',
            agyConversationId: conv,
            agyRootConversationId: rootConv,
            agyCallerKind: kind,
            agyCallerRole: role,
            running: true,
            runningPid: process.pid,
            leaseExpiresAtMs: leaseEnd,
            archived: false,
            createdAt: nowIso,
            updatedAt: nowIso,
            turns: [{ turnIndex: 1 }],
            filesTouched: [],
          });
        }
        const rootSnap = lib.getCallerActiveSessionsSnapshot(rootConv);
        assert.equal(rootSnap.activeSessionCount, 3);
        const swarmSnap = lib.getCallerActiveSessionsSnapshot(swarmConv);
        assert.equal(swarmSnap.activeSessionCount, 1);
        assert.equal(swarmSnap.activeSessions[0].sessionId, sSwarm);
        assert.equal(swarmSnap.activeSessions[0].caller, 'swarm:core');
        assert.deepEqual(lib.getCallerActiveSessionsSnapshot('unbound'), { activeSessionCount: 0, activeSessions: [] });
      } finally {
        lib.deleteBindingFile(sMain);
        lib.deleteBindingFile(sSwarm);
        lib.deleteBindingFile(sSib);
      }
      return `callerKind (main/swarm/subagent/unknown/unbound) + root/sibling/unbound activeSessions isolation verified`;
    });

    await runCheck('4.Turn3-Polish', 'Live PID lock protection (no TTL steal while PID alive) & deleteCodexSession cancelled-unverified', async () => {
      // 4d. Live PID lock staleness check: expired TTL with alive process.pid is NEVER stale!
      assert.equal(
        lib.isLockMetadataStale({ pid: process.pid, owner: 'alive-test', createdAtMs: 1, expiresAtMs: 1 }),
        false,
        'Live PID lock MUST NOT be considered stale even when TTL expired',
      );
      assert.equal(
        lib.isLockMetadataStale({ pid: 999999999, owner: 'dead-test', createdAtMs: 1, expiresAtMs: Date.now() + 999999 }),
        true,
        'Dead PID lock MUST be considered stale',
      );

      const lockTestId = 'cccccccc-0000-4000-8000-00000000000c';
      const locksDir = path.join(BINDINGS_DIR, '.locks');
      const lockFile = path.join(locksDir, `${lockTestId}.lock`);
      fs.mkdirSync(locksDir, { recursive: true });
      const liveMeta = JSON.stringify({
        pid: process.pid,
        owner: 'live-pid-holder-sentinel',
        createdAtMs: 1,
        expiresAtMs: 1,
      });
      fs.writeFileSync(lockFile, liveMeta, 'utf8');
      try {
        assert.throws(
          () => lib.withSessionLock(lockTestId, () => 'should-not-run', { timeoutMs: 180 }),
          /lock|timed out/i,
          'withSessionLock MUST NOT steal lock held by alive PID even when TTL expired!',
        );
        assert.ok(
          fs.readFileSync(lockFile, 'utf8').includes('live-pid-holder-sentinel'),
          'Live PID lockfile must remain untouched',
        );
      } finally {
        fs.rmSync(lockFile, { force: true });
      }

      // 4e. deleteCodexSession cancelled/aborted -> cancelled-unverified, nativeDeleted: null, binding preserved!
      const cancelId = 'dddddddd-0000-4000-8000-00000000000d';
      const cancelBindingPath = path.join(BINDINGS_DIR, `${cancelId}.json`);
      try {
        lib.saveBindingAtomic({
          sessionId: cancelId,
          title: 'cancel-delete-test',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          running: false,
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turns: [],
          filesTouched: [],
        });
        const ac = new AbortController();
        ac.abort('verifier-test-cancel');
        const cancelRes = await lib.deleteCodexSession(cancelId, { signal: ac.signal });
        assert.equal(cancelRes.ok, false);
        assert.equal(cancelRes.status, 'cancelled-unverified');
        assert.equal(cancelRes.nativeDeleted, null);
        assert.equal(cancelRes.bindingDeleted, false);
        assert.ok(fs.existsSync(cancelBindingPath), 'Binding MUST be preserved when delete is cancelled!');
      } finally {
        lib.deleteBindingFile(cancelId);
      }

      return `live-PID expired-TTL lock preserved (no steal); cancelled delete -> cancelled-unverified, nativeDeleted=null, binding preserved`;
    });

    await runCheck('4.Core', 'P1-4 deleteCodexSession preserves binding on native failure + #10 Git-vs-FS snapshotComplete=false', async () => {
      const fakeId = 'deadbeef-0000-4000-8000-000000000404';
      const fakeBindingPath = path.join(BINDINGS_DIR, `${fakeId}.json`);
      try {
        lib.saveBindingAtomic({
          sessionId: fakeId,
          title: 'p1-4-regression-test',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          running: false,
          archived: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turns: [],
          filesTouched: [],
        });
        assert.ok(fs.existsSync(fakeBindingPath));

        const delRes = await lib.deleteCodexSession(fakeId);
        assert.equal(delRes.ok, false);
        assert.equal(delRes.status, 'native-delete-failed');
        assert.equal(delRes.nativeDeleted, false);
        assert.equal(delRes.bindingDeleted, false);
        assert.ok(fs.existsSync(fakeBindingPath), 'Binding MUST be preserved when native delete fails!');
      } finally {
        lib.deleteBindingFile(fakeId);
      }

      // #10: Git-vs-FS snapshot mismatch MUST yield comparable=false, complete=false (never true!)
      const snapGit = {
        cwd: REPO_ROOT,
        mode: 'git',
        isGit: true,
        root: REPO_ROOT,
        gitRoot: REPO_ROOT,
        head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        statusMap: new Map(),
        numstatMap: new Map(),
        files: new Map(),
        complete: true,
        truncated: false,
        error: null,
      };
      const snapFs = {
        cwd: REPO_ROOT,
        mode: 'fs',
        isGit: false,
        root: REPO_ROOT,
        gitRoot: null,
        head: null,
        statusMap: new Map(),
        numstatMap: new Map(),
        files: new Map(),
        complete: true,
        truncated: false,
        error: null,
      };
      const cmp = lib.compareWorkspaceSnapshots(REPO_ROOT, snapGit, snapFs);
      assert.equal(cmp.comparable, false, `Expected comparable=false on Git-vs-FS mismatch: ${JSON.stringify(cmp)}`);
      assert.equal(cmp.complete, false, `Expected complete=false on Git-vs-FS mismatch: ${JSON.stringify(cmp)}`);

      const diffArr = lib.diffWorkspaceSnapshots(REPO_ROOT, snapGit, snapFs);
      assert.equal(diffArr.comparable, false);
      assert.equal(diffArr.complete, false);

      return `P1-4 native-delete-failed preserved binding; #10 Git-vs-FS -> comparable=false, complete=false`;
    });

    await runCheck('4.Core', 'P1-9 tri-state SQLite, P2-16 unbound fallback & Regression 5 `codex-ctl list --scope current` text==JSON', async () => {
      const nativeRes = lib.readNativeThreadsMap();
      assert.equal(nativeRes.status, 'ok');
      assert.ok(nativeRes.threads instanceof Map);

      const dashState = lib.getActiveDashboardState(TEST_CONV_ID);
      assert.equal(dashState.stale, false);
      assert.equal(dashState.sqliteStatus, 'ok');
      assert.equal(dashState.codexStatus?.sqliteAvailable, true);

      // P2-16: missing explicit & env conv ID -> unbound
      const prevConvEnv = process.env.ANTIGRAVITY_CONVERSATION_ID;
      try {
        delete process.env.ANTIGRAVITY_CONVERSATION_ID;
        const meta = await lib.resolveAgyConversationMeta();
        assert.equal(meta.rootConversationId, 'unbound');
        assert.equal(meta.title, '');
      } finally {
        if (prevConvEnv !== undefined) process.env.ANTIGRAVITY_CONVERSATION_ID = prevConvEnv;
      }

      // Regression 5: codex-ctl.mjs list --scope current text excludes other AGY conversations just like --json
      const convA = '11111111-1111-4111-8111-111111111111';
      const convB = '22222222-2222-4222-8222-222222222222';
      const sessA = 'aaaaaaaa-0000-4000-8000-00000000000a';
      const sessB = 'bbbbbbbb-0000-4000-8000-00000000000b';
      const leaseEnd = Date.now() + 60000;
      const nowIso = new Date().toISOString();
      try {
        lib.saveBindingAtomic({
          sessionId: sessA,
          title: 'ONLY_IN_CONV_A_TITLE',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: convA,
          agyRootConversationId: convA,
          agyConversationTitle: 'Conv A',
          running: true,
          runningPid: process.pid,
          leaseExpiresAtMs: leaseEnd,
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [],
          filesTouched: [],
        });
        lib.saveBindingAtomic({
          sessionId: sessB,
          title: 'SECRET_CONV_B_TITLE',
          cwd: REPO_ROOT,
          sandbox: 'read-only',
          agyConversationId: convB,
          agyRootConversationId: convB,
          agyConversationTitle: 'Conv B',
          running: true,
          runningPid: process.pid,
          leaseExpiresAtMs: leaseEnd,
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [],
          filesTouched: [],
        });

        const ctlPath = path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs');
        const txt = execFileSync(
          process.execPath,
          [ctlPath, 'list', '--agy-conv', convA, '--scope', 'current'],
          { encoding: 'utf8', windowsHide: true, timeout: 10000 },
        );
        const jsOut = JSON.parse(
          execFileSync(
            process.execPath,
            [ctlPath, 'list', '--agy-conv', convA, '--scope', 'current', '--json'],
            { encoding: 'utf8', windowsHide: true, timeout: 10000 },
          ),
        );

        assert.ok(txt.includes('ONLY_IN_CONV_A_TITLE'), `Expected Conv A in text output:\n${txt}`);
        assert.ok(!txt.includes('SECRET_CONV_B_TITLE'), `Conv B leaked into --scope current text output:\n${txt}`);
        assert.ok(!txt.includes(convB), `Conv B ID leaked into --scope current text output:\n${txt}`);
        assert.ok((jsOut.currentSessions || []).some((s) => s.sessionId === sessA));
        assert.equal((jsOut.currentSessions || []).some((s) => s.sessionId === sessB), false);
      } finally {
        lib.deleteBindingFile(sessA);
        lib.deleteBindingFile(sessB);
      }

      return `sqlite=ok, missing convId -> unbound, --scope current text & JSON strictly filtered to convA`;
    });

    // =========================================================================
    // 5. CLI `doctor` Check
    // =========================================================================
    await runCheck('5.Doctor', 'CLI `codex-ctl.mjs doctor` + P1-2 enum-only loginStatus + P1-6 strictly read-only (0 probe writes)', async () => {
      const allowedEnums = new Set([
        'logged-in-chatgpt',
        'logged-in-api-key',
        'logged-in',
        'not-logged-in',
        'unknown',
      ]);

      // P1-6: Ensure runCodexDoctor() is 100% read-only (no probe file created/unlinked in BINDINGS_DIR)
      const libSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs'), 'utf8');
      assert.ok(!libSrc.includes('.doctor-probe-'), 'P1-6: runCodexDoctor must NOT write .doctor-probe-* files');
      fs.mkdirSync(BINDINGS_DIR, { recursive: true });
      const beforeEntries = fs.readdirSync(BINDINGS_DIR).sort();
      const beforeMtimeMs = fs.statSync(BINDINGS_DIR).mtimeMs;
      const directDoc = await lib.runCodexDoctor();
      const afterEntries = fs.readdirSync(BINDINGS_DIR).sort();
      const afterMtimeMs = fs.statSync(BINDINGS_DIR).mtimeMs;
      assert.deepEqual(afterEntries, beforeEntries, 'runCodexDoctor mutated BINDINGS_DIR contents');
      assert.equal(afterMtimeMs, beforeMtimeMs, 'runCodexDoctor mutated BINDINGS_DIR mtime (wrote/unlinked probe!)');
      assert.equal(directDoc.ok, true);
      assert.ok(allowedEnums.has(directDoc.codex?.loginStatus), `P1-2: unexpected loginStatus enum: ${directDoc.codex?.loginStatus}`);

      const ctlPath = path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs');
      const textOut = execFileSync(process.execPath, [ctlPath, 'doctor'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      assert.ok(/codex-cli/i.test(textOut), `Expected Rust codex-cli in text output:\n${textOut}`);
      assert.ok(/logged-in(-chatgpt|-api-key)?/i.test(textOut), `Expected fixed auth enum in text output:\n${textOut}`);
      assert.ok(/node:sqlite/i.test(textOut), `Expected node:sqlite in text output:\n${textOut}`);

      const jsonOut = execFileSync(process.execPath, [ctlPath, 'doctor', '--json'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
      });
      const doc = JSON.parse(jsonOut);
      assert.equal(doc.ok, true, `doctor.ok expected true: ${jsonOut}`);
      assert.equal(doc.nodeSqliteAvailable, true);
      assert.ok(doc.codex?.path && !/[\\/]app[\\/]Codex\.exe$/.test(doc.codex.path), 'Must not resolve GUI Codex.exe');
      assert.ok(/codex-cli/i.test(doc.codex.version), `Unexpected version: ${doc.codex.version}`);
      assert.equal(typeof doc.codex.startupMs, 'number');
      if (ENABLE_LIVE) {
        assert.ok(doc.codex.startupMs < 200, `Expected live startup < 200ms, got ${doc.codex.startupMs}ms`);
      }
      assert.equal(doc.codex.loggedIn, true);
      assert.ok(
        allowedEnums.has(doc.codex.loginStatus),
        `P1-2: doctor.codex.loginStatus must be fixed enum, got "${doc.codex.loginStatus}"`,
      );
      assert.equal(doc.sqlite?.ok, true);
      assert.equal(doc.bindingsDir?.ok, true);

      metrics.codexVersion = doc.codex.version;
      metrics.codexBinary = doc.codex.path;
      metrics.codexStartupMs = doc.codex.startupMs;
      metrics.loginStatus = doc.codex.loginStatus;
      return `${doc.codex.version}, startup=${doc.codex.startupMs}ms, enum=${doc.codex.loginStatus}, read-only (0 probe writes), sqlite threads=${doc.sqlite.threadCount}`;
    });

    // =========================================================================
    // 6. P1-7, P2-14 & Regression 3: MCP Framing, Strict Validation & Duplicate ID
    // =========================================================================
    mcpFraming = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'));
    mcpFraming.start();

    await runCheck('6.MCP-Hardening', 'Protocol negotiation, strict validation, malformed/17MiB recovery & Reg 3 duplicate in-flight id', async () => {
      const initRes = await mcpFraming.request('initialize', {
        protocolVersion: '1999-01-01',
        capabilities: {},
        clientInfo: { name: 'codex-hub-verifier', version: '0.1.0' },
      });
      assert.equal(initRes.protocolVersion, '2025-03-26');
      mcpFraming.notify('notifications/initialized', {});

      // Invalid sandbox enum, string "false" worktree, unknown key, out-of-range timeoutMs, invalid async params
      for (const [tool, badArgs, label] of [
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', sandbox: 'root-all' }, 'invalid sandbox enum'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', worktree: 'false' }, 'string "false" worktree'],
        ['codex_list', { unexpectedFlag: true }, 'unknown param'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', timeoutMs: 4999 }, 'out-of-range timeoutMs'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', waitSeconds: 121 }, 'out-of-range waitSeconds'],
        ['codex_run', { cwd: REPO_ROOT, prompt: 'test', waitSeconds: '0' }, 'non-integer string waitSeconds'],
        ['codex_wait', { jobIds: [] }, 'empty jobIds array'],
        ['codex_wait', { jobIds: ['job_abc'], mode: 'invalid' }, 'invalid codex_wait mode'],
        ['codex_cancel', { jobId: '../escape' }, 'invalid codex_cancel jobId'],
      ]) {
        const res = await mcpFraming.callTool(tool, badArgs);
        assert.equal(res.raw.isError, true, `Expected isError=true for ${label}`);
        assert.equal(res.data.ok, false, `Expected ok=false for ${label}`);
      }

      // Regression 3: Duplicate in-flight JSON-RPC id rejected cleanly (-32600) while original completes!
      const dupId = 9001;
      const dupMsgs = [];
      const gotBoth = new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`Timed out waiting for duplicate id=${dupId} responses (got ${dupMsgs.length})`)),
          15000,
        );
        const unsub = mcpFraming.onMessage((msg) => {
          if (msg.id === dupId) {
            dupMsgs.push(msg);
            if (dupMsgs.length >= 2) {
              clearTimeout(t);
              unsub();
              resolve();
            }
          }
        });
      });
      // Send a slow tool call (`codex_doctor` runs child processes ~100ms) followed immediately by duplicate id
      mcpFraming.writeRaw(
        JSON.stringify({
          jsonrpc: '2.0',
          id: dupId,
          method: 'tools/call',
          params: { name: 'codex_doctor', arguments: {} },
        }) +
          '\n' +
          JSON.stringify({
            jsonrpc: '2.0',
            id: dupId,
            method: 'ping',
            params: {},
          }) +
          '\n',
      );
      await gotBoth;
      const dupErr = dupMsgs.find((m) => m.error);
      const dupOk = dupMsgs.find((m) => m.result);
      assert.ok(dupErr && dupErr.error.code === -32600, `Expected -32600 duplicate error: ${JSON.stringify(dupMsgs)}`);
      assert.ok(
        dupOk && dupOk.result?.structuredContent?.ok === true,
        `Original in-flight codex_doctor must complete unclobbered: ${JSON.stringify(dupMsgs)}`,
      );

      // Malformed JSON line -> error, next ping succeeds
      const prevNullErrs = mcpFraming.nullIdErrors.length;
      mcpFraming.writeRaw('{not-valid-json\n');
      assert.deepEqual(await mcpFraming.request('ping', {}, 5000), {});
      assert.ok(mcpFraming.nullIdErrors.length > prevNullErrs);

      // Oversized 17 MiB NDJSON line -> error, next ping succeeds
      const prevNullErrs2 = mcpFraming.nullIdErrors.length;
      const chunk1MB = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 17; i++) mcpFraming.writeRaw(chunk1MB);
      mcpFraming.writeRaw('\n');
      assert.deepEqual(await mcpFraming.request('ping', {}, 10000), {});
      assert.ok(mcpFraming.nullIdErrors.length > prevNullErrs2);
      assert.equal(mcpFraming.stdoutPollution.length, 0);

      return `negotiated=${initRes.protocolVersion}, 9 invalid payloads rejected, dup-id -> -32600 + original OK, malformed + 17MiB recovered`;
    });

    await mcpFraming.stop();
    mcpFraming = null;

    // =========================================================================
    // 7. Real 2-Turn MCP Stdio JSON-RPC E2E + Prompt Cache + File Snapshot
    // =========================================================================
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });

    mcp = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'));
    mcp.start();

    await runCheck('7.MCP-E2E', 'stdio initialize -> notifications/initialized -> tools/list (9 tools, annotations, zero stdout pollution)', async () => {
      const initRes = await mcp.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codex-hub-verifier', version: '0.2.0' },
      });
      assert.equal(initRes?.serverInfo?.name, 'codex-hub');
      assert.ok(initRes?.capabilities?.tools);

      mcp.notify('notifications/initialized', {});

      const listRes = await mcp.request('tools/list', {});
      const tools = listRes?.tools || [];
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'codex_archive',
        'codex_cancel',
        'codex_delete',
        'codex_doctor',
        'codex_list',
        'codex_resume',
        'codex_review',
        'codex_run',
        'codex_wait',
      ]);

      // Verify MCP Tool Annotations on all 9 tools
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const toolName of names) {
        const ann = byName.get(toolName)?.annotations;
        assert.ok(ann && typeof ann === 'object', `Tool ${toolName} missing annotations`);
        for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
          assert.equal(typeof ann[k], 'boolean', `Tool ${toolName}.annotations.${k} must be boolean`);
        }
      }
      assert.equal(byName.get('codex_list').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_list').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_doctor').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_doctor').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_review').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_review').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_review').annotations.openWorldHint, true);
      assert.equal(byName.get('codex_wait').annotations.readOnlyHint, true);
      assert.equal(byName.get('codex_wait').annotations.destructiveHint, false);
      assert.equal(byName.get('codex_wait').annotations.idempotentHint, true);
      assert.equal(byName.get('codex_wait').annotations.openWorldHint, false);
      assert.equal(byName.get('codex_cancel').annotations.readOnlyHint, false);
      assert.equal(byName.get('codex_cancel').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_cancel').annotations.idempotentHint, true);
      assert.equal(byName.get('codex_cancel').annotations.openWorldHint, false);
      assert.equal(byName.get('codex_delete').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_run').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_run').annotations.openWorldHint, true);
      assert.equal(byName.get('codex_resume').annotations.destructiveHint, true);
      assert.equal(byName.get('codex_resume').annotations.openWorldHint, true);
      assert.equal(byName.get('codex_archive').annotations.idempotentHint, true);

      // Verify camelCase schema additions (v0.2)
      assert.equal(byName.get('codex_run').inputSchema?.properties?.waitSeconds?.type, 'integer');
      assert.equal(byName.get('codex_run').inputSchema?.properties?.images?.type, 'array');
      assert.equal(byName.get('codex_run').inputSchema?.properties?.ephemeral?.type, 'boolean');
      assert.equal(byName.get('codex_resume').inputSchema?.properties?.waitSeconds?.type, 'integer');
      assert.equal(byName.get('codex_resume').inputSchema?.properties?.fork?.type, 'boolean');
      assert.equal(byName.get('codex_resume').inputSchema?.properties?.images?.type, 'array');
      assert.equal(byName.get('codex_archive').inputSchema?.properties?.unarchive?.type, 'boolean');
      assert.deepEqual(byName.get('codex_review').inputSchema?.required, ['cwd']);
      assert.deepEqual(byName.get('codex_wait').inputSchema?.required, ['jobIds']);
      assert.deepEqual(byName.get('codex_cancel').inputSchema?.required, ['jobId']);

      const docCall = await mcp.callTool('codex_doctor', {});
      assert.equal(docCall.data?.ok, true);
      assert.equal(docCall.data?.setupStatus?.ready, true);
      assert.equal(mcp.stdoutPollution.length, 0);
      return `9 tools + annotations verified (review readOnly, fork/images/ephemeral/unarchive schemas), 0 stdout pollution`;
    });

    if (ENABLE_LIVE) {
      await runCheck('7.MCP-E2E', 'Turn 1 (--live): codex_run creates calc.js + snapshot created + state_5.sqlite archived=0', async () => {
        const { data } = await mcp.callTool(
          'codex_run',
          {
            cwd: SCRATCH_DIR,
            sandbox: 'workspace-write',
            title: 'verify-e2e-test',
            agyConversationId: TEST_CONV_ID,
            prompt:
              'Create a file named calc.js exporting `add(a, b)` returning `a + b`. Reply with only DONE.',
          },
          300000,
        );

        assert.equal(data.ok, true, `Turn 1 codex_run failed: ${JSON.stringify(data)}`);
        assert.match(data.sessionId, /^[0-9a-fA-F-]{8,64}$/);
        createdSessionId = data.sessionId;
        metrics.sessionId = createdSessionId;

        const calcPath = path.join(SCRATCH_DIR, 'calc.js');
        assert.ok(fs.existsSync(calcPath), 'calc.js was not created on disk');
        assert.match(fs.readFileSync(calcPath, 'utf8'), /\badd\b/);

        const changedCalc = (data.filesChanged || []).find((f) => f.path === 'calc.js');
        assert.ok(changedCalc && changedCalc.action === 'created');

        const row = queryThreadRow(createdSessionId);
        assert.ok(row && Number(row.archived) === 0);

        metrics.turn1 = { durationMs: data.durationMs, finalMessage: data.finalMessage, usage: data.usage };
        return `sessionId=${createdSessionId}, action=created, archived=0, in=${data.usage?.inputTokens}, cached=${data.usage?.cachedInputTokens} (${data.usage?.cacheHitRate}%), ${data.durationMs}ms`;
      });

      await runCheck('7.MCP-E2E', 'Turn 2 (--live): codex_resume (no overrides) updates calc.js + Prompt Cache measurement', async () => {
        assert.ok(createdSessionId);
        const { data } = await mcp.callTool(
          'codex_resume',
          {
            sessionId: createdSessionId,
            prompt:
              'Update calc.js to also export `mul(a, b)` returning `a * b`. Reply with only DONE2.',
          },
          300000,
        );

        assert.equal(data.ok, true, `Turn 2 codex_resume failed: ${JSON.stringify(data)}`);
        const calcSrc = fs.readFileSync(path.join(SCRATCH_DIR, 'calc.js'), 'utf8');
        assert.ok(/\badd\b/.test(calcSrc) && /\bmul\b/.test(calcSrc));

        const changedCalc = (data.filesChanged || []).find((f) => f.path === 'calc.js');
        assert.ok(changedCalc && changedCalc.action === 'modified');

        const usage = data.usage || {};
        assert.ok(Number(usage.inputTokens) > 0);
        metrics.turn2 = { durationMs: data.durationMs, finalMessage: data.finalMessage, usage };
        return `action=modified, in=${usage.inputTokens}, cached=${usage.cachedInputTokens}, hitRate=${usage.cacheHitRate}%, out=${usage.outputTokens}, ${data.durationMs}ms`;
      });
    } else {
      await runCheck('7.MCP-Offline', 'Seed isolated 2-turn fixture (0 Codex tokens; pass --live for real model E2E)', () => {
        createdSessionId = crypto.randomUUID();
        metrics.sessionId = createdSessionId;
        fs.writeFileSync(
          path.join(SCRATCH_DIR, 'calc.js'),
          'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
          'utf8',
        );
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const db = new DatabaseSync(STATE_DB_PATH);
        db.prepare(
          'INSERT INTO threads (id, created_at, created_at_ms, updated_at, updated_at_ms, title, cwd, sandbox_policy, tokens_used, archived, model, reasoning_effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
        ).run(
          createdSessionId,
          Math.floor(nowMs / 1000),
          nowMs,
          Math.floor(nowMs / 1000),
          nowMs,
          'offline-fixture-session',
          SCRATCH_DIR,
          'workspace-write',
          1500,
          'gpt-mock',
          'medium',
        );
        db.close();
        lib.saveBindingAtomic({
          sessionId: createdSessionId,
          title: 'offline-fixture-session',
          cwd: SCRATCH_DIR,
          sandbox: 'workspace-write',
          model: 'gpt-mock',
          effort: 'medium',
          agyConversationId: TEST_CONV_ID,
          agyRootConversationId: TEST_CONV_ID,
          agyConversationTitle: 'Offline Test Conversation',
          agyCallerKind: 'main',
          agyCallerRole: '',
          state: 'idle',
          running: false,
          archived: false,
          deleted: false,
          revision: 2,
          createdAt: nowIso,
          updatedAt: nowIso,
          turns: [
            {
              turnIndex: 1,
              mode: 'run',
              prompt: 'Create calc.js',
              finalMessage: 'DONE',
              exitCode: 0,
              durationMs: 120,
              startedAt: nowIso,
              completedAt: nowIso,
              usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 50, cacheHitRate: 0 },
              filesChanged: [{ path: 'calc.js', action: 'created' }],
            },
            {
              turnIndex: 2,
              mode: 'resume',
              prompt: 'Add mul',
              finalMessage: 'DONE2',
              exitCode: 0,
              durationMs: 90,
              startedAt: nowIso,
              completedAt: nowIso,
              usage: { inputTokens: 500, cachedInputTokens: 450, outputTokens: 40, cacheHitRate: 90 },
              filesChanged: [{ path: 'calc.js', action: 'modified' }],
            },
          ],
          filesTouched: [
            { path: 'calc.js', lastAction: 'modified', turns: [1, 2] },
          ],
        });
        return `offline isolated 2-turn fixture seeded (${createdSessionId.slice(0, 8)}), 0 Codex tokens consumed`;
      });
    }

    // Write an untouched file inside SCRATCH_DIR for P1-6 filesTouched authorization test
    fs.writeFileSync(path.join(SCRATCH_DIR, 'secret-untouched.txt'), 'TOP_SECRET\n', 'utf8');

    // =========================================================================
    // 8. P1-2 Standalone Lockdown + Host-Authenticated Dashboard API & Security E2E
    // =========================================================================
    dashboardSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '' });
    const baseUrl = dashboardSrv.origin;
    const authHeaders = { 'X-Sidecar-Token': dashboardSrv.token };

    const hostApiSecret = `host-api-secret-${crypto.randomBytes(12).toString('hex')}`;
    hostGatedSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: hostApiSecret });
    const authedBaseUrl = hostGatedSrv.origin;
    const authedHeaders = { 'X-Sidecar-Token': hostGatedSrv.token };

    await runCheck('8.Dashboard', 'P1-2 Standalone lockdown (diagnostics only, 403 on session/file/mutations) + Host/Origin/CSRF checks', async () => {
      assert.equal(dashboardSrv.hostAuthMode, 'standalone');
      assert.equal(dashboardSrv.standaloneLocked, true);

      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).plugin, 'codex-hub');

      // Proxied loopback Host/Origin -> 200 on GET / and diagnostic /api/state
      const proxiedPort = dashboardSrv.port === 54321 ? 54322 : 54321;
      const proxiedRoot = await rawHttpRequest({
        port: dashboardSrv.port,
        reqPath: `/?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        headers: { Host: `localhost:${proxiedPort}` },
      });
      assert.equal(proxiedRoot.status, 200, `Proxied GET / expected 200, got ${proxiedRoot.status}: ${proxiedRoot.text}`);
      assert.ok(proxiedRoot.text.includes('window.__SIDECAR_BOOT__') && proxiedRoot.text.includes('当前对话'));
      assert.ok(!proxiedRoot.text.includes('/preload.js?token='));

      const proxiedApi = await rawHttpRequest({
        port: dashboardSrv.port,
        reqPath: `/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        headers: {
          Host: `localhost:${proxiedPort}`,
          Origin: `http://localhost:${proxiedPort}`,
          'X-Sidecar-Token': dashboardSrv.token,
        },
      });
      assert.equal(proxiedApi.status, 200, `Proxied loopback /api/state expected 200, got ${proxiedApi.status}`);
      assert.equal(proxiedApi.json?.standaloneLocked, true);
      assert.equal(proxiedApi.json?.canAccessSessions, false);
      assert.deepEqual(proxiedApi.json?.currentSessions, [], 'Standalone /api/state MUST NOT expose sessions');
      assert.deepEqual(proxiedApi.json?.agyGroups, [], 'Standalone /api/state MUST NOT expose agyGroups');
      assert.deepEqual(proxiedApi.json?.jobs, [], 'Standalone /api/state MUST NOT expose jobs');

      // P1-2: Even WITH instance token, unauthenticated standalone MUST reject session detail, file-diff, archive, delete, cancel-job, reveal-file with 403 ERR_HOST_AUTH_REQUIRED!
      const stSess = await fetch(`${baseUrl}/api/session?id=${encodeURIComponent(createdSessionId)}`, { headers: authHeaders });
      assert.equal(stSess.status, 403);
      assert.equal((await stSess.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      const stDiff = await fetch(`${baseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=calc.js`, { headers: authHeaders });
      assert.equal(stDiff.status, 403);
      assert.equal((await stDiff.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      for (const blockedAction of [
        { action: 'archive', sessionId: createdSessionId },
        { action: 'delete', sessionId: createdSessionId },
        { action: 'cancel-job', jobId: 'job_standalone_blocked_1' },
        { action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' },
      ]) {
        const actRes = await fetch(`${baseUrl}/api/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(blockedAction),
        });
        assert.equal(actRes.status, 403, `Standalone ${blockedAction.action} expected 403, got ${actRes.status}`);
        assert.equal((await actRes.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');
      }

      // Non-loopback Host (DNS rebinding), External Origin, Unauth /api/* -> 403!
      // SafeContentFrame Origin: null WITH valid token -> 200 (still 403 without token!)
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: 'evil.example.com', 'X-Sidecar-Token': dashboardSrv.token } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'https://evil.example', 'X-Sidecar-Token': dashboardSrv.token } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'null' } })).status, 403);
      assert.equal((await rawHttpRequest({ port: dashboardSrv.port, reqPath: '/api/state', headers: { Host: `127.0.0.1:${dashboardSrv.port}`, Origin: 'null', 'X-Sidecar-Token': dashboardSrv.token } })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/state`)).status, 403);

      // /preload.js contains origFetch + event.source validation + redirect = 'error'
      const preloadJs = await (await fetch(`${baseUrl}/preload.js`)).text();
      assert.ok(preloadJs.includes('event.source') && preloadJs.includes('origFetch'));
      assert.ok(preloadJs.includes("redirect = 'error'"), "preload.js missing init.redirect = 'error' guard");

      return `standalone locked (sessions hidden, detail/diff/archive/delete/reveal -> 403 ERR_HOST_AUTH_REQUIRED); evil Host/Origin -> 403; Origin:null requires token`;
    });

    await runCheck('8.Dashboard-Onboarding', 'Turn-4 P0 & P1-5: standalone blocks credential writes (403 ERR_HOST_AUTH_REQUIRED), hostAuth/allowStandalone allows mocked 200/409, OAuth reload barrier & close cancel', async () => {
      // Live check-env on standalone server (unauth -> 403, authed -> 200 ready)
      assert.equal(
        (
          await fetch(`${baseUrl}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'check-env' }),
          })
        ).status,
        403,
      );
      const checkEnvRes = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'check-env', conversationId: TEST_CONV_ID }),
      });
      assert.equal(checkEnvRes.status, 200);
      const checkEnvJson = await checkEnvRes.json();
      assert.equal(checkEnvJson.ok, true);
      assert.equal(checkEnvJson.setupStatus?.ready, true);
      assert.equal(checkEnvJson.state?.hostAuthMode, 'standalone');
      assert.equal(checkEnvJson.state?.canMutateCredentials, false);

      // P0: Standalone server (hostAuthMode === 'standalone' without allowStandaloneOnboarding) MUST reject start-oauth-login & setup-api-key with 403 ERR_HOST_AUTH_REQUIRED!
      const standaloneOauth = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'start-oauth-login' }),
      });
      assert.equal(standaloneOauth.status, 403, `Standalone start-oauth-login expected 403, got ${standaloneOauth.status}`);
      assert.equal((await standaloneOauth.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

      const standaloneApiKey = await fetch(`${baseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ action: 'setup-api-key', apiKey: 'sk-blocked-standalone' }),
      });
      assert.equal(standaloneApiKey.status, 403, `Standalone setup-api-key expected 403, got ${standaloneApiKey.status}`);
      const standaloneApiKeyText = await standaloneApiKey.text();
      assert.equal(JSON.parse(standaloneApiKeyText).errorCode, 'ERR_HOST_AUTH_REQUIRED');
      assert.ok(!standaloneApiKeyText.includes('sk-blocked-standalone'));

      // P0 + P1-5: hostAuthMode === 'enabled' (with hostEnvToken) + mocked OAuth lifecycle & onboarding APIs
      const mockSecret = 'sk-dashboard-mock-secret-334455';
      let oauthActive = false;
      let cancelCalledWith = null;
      onboardingMockSrv = await dashMod.createDashboardServer({
        port: 0,
        hostEnvToken: 'test-host-onboarding-gate-token',
        api: {
          inspectCodexEnvironment: () => ({ ready: true, reasonCode: null, authMethod: 'codex-login' }),
          getActiveDashboardState: () => ({
            currentConversationId: TEST_CONV_ID,
            currentSessions: [],
            agyGroups: [],
            stats: { totalAlive: 0, runningCount: 0, currentCount: 0, agyGroupCount: 0, totalFilesTouched: 0 },
            setupStatus: { ready: true, reasonCode: null, authMethod: 'codex-login' },
          }),
          isOAuthLoginRunning: () => oauthActive,
          cancelOAuthLoginAsync: async (ms) => {
            cancelCalledWith = ms;
            oauthActive = false;
          },
          startCodexOAuthLogin: async () => {
            oauthActive = true;
            return {
              ok: true,
              status: 'started',
              authUrl: 'https://auth.openai.com/mock-oauth',
            };
          },
          configureCodexApiKey: async ({ overwriteConfig }) => {
            if (!overwriteConfig) {
              return {
                ok: false,
                status: 409,
                errorCode: 'ERR_CONFIG_EXISTS',
                error: 'config.toml already exists; confirm overwrite or edit manually.',
              };
            }
            return {
              ok: true,
              credentialsUpdated: true,
              configUpdated: true,
              setupStatus: { ready: true, reasonCode: null, authMethod: 'codex-login' },
            };
          },
        },
      });
      assert.equal(onboardingMockSrv.hostAuthMode, 'enabled');
      assert.equal(onboardingMockSrv.canRestartForDiskUpdate(), true, 'Idle server must allow disk restart');

      const mockHeaders = {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': onboardingMockSrv.token,
      };

      const oauthRes = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({ action: 'start-oauth-login' }),
      });
      assert.equal(oauthRes.status, 200);
      const oauthJson = await oauthRes.json();
      assert.equal(oauthJson.ok, true);
      assert.equal(oauthJson.status, 'started');
      assert.equal(oauthJson.authUrl, 'https://auth.openai.com/mock-oauth');

      // P1-5: While OAuth login is running, canRestartForDiskUpdate() MUST return false!
      assert.equal(
        onboardingMockSrv.canRestartForDiskUpdate(),
        false,
        'P1-5: canRestartForDiskUpdate() MUST return false while isOAuthLoginRunning() is true!',
      );

      const key409Res = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({
          action: 'setup-api-key',
          apiKey: mockSecret,
          baseUrl: 'https://api.example.invalid/v1',
          overwriteConfig: false,
        }),
      });
      assert.equal(key409Res.status, 409);
      const key409Text = await key409Res.text();
      assert.ok(!key409Text.includes(mockSecret), '409 setup-api-key MUST NOT echo apiKey');
      assert.equal(JSON.parse(key409Text).errorCode, 'ERR_CONFIG_EXISTS');

      const key200Res = await fetch(`${onboardingMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({
          action: 'setup-api-key',
          apiKey: mockSecret,
          baseUrl: 'https://api.example.invalid/v1',
          overwriteConfig: true,
        }),
      });
      assert.equal(key200Res.status, 200);
      const key200Text = await key200Res.text();
      assert.ok(!key200Text.includes(mockSecret), '200 setup-api-key MUST NOT echo apiKey');
      const key200Json = JSON.parse(key200Text);
      assert.equal(key200Json.ok, true);
      assert.equal(key200Json.setupStatus?.ready, true);

      // P1-5: close() MUST invoke cancelOAuthLoginAsync!
      await onboardingMockSrv.close();
      onboardingMockSrv = null;
      assert.equal(cancelCalledWith, 2000, `P1-5: close() must call cancelOAuthLoginAsync(2000), got ${cancelCalledWith}`);

      return `standalone blocked 403 ERR_HOST_AUTH_REQUIRED; hostAuth enabled -> 200/409 (0 secret echo); OAuth reload barrier=false & close()->cancelOAuthLoginAsync(2000)`;
    });

    await runCheck('8.Dashboard', 'Host Contract & Gateway Proxy: 401-enforcing Antigravity gateway (/ + /preload.js + /api/state) & trustedLocal opt-in', async () => {
      assert.equal(hostGatedSrv.hostAuthMode, 'enabled');
      assert.equal(hostGatedSrv.standaloneLocked, false);

      // Anonymous GET / must still be rejected with 403 (never leaks hostEnvToken)
      assert.equal((await fetch(`${hostGatedSrv.origin}/`)).status, 403);
      assert.equal((await fetch(`${hostGatedSrv.origin}/?token=wrong`)).status, 403);

      // Simulate Antigravity Desktop's real reverse-proxy gateway in front of the sidecar:
      // the gateway enforces ?token=<hostEnvToken> OR X-Sidecar-Token: <hostEnvToken> on EVERY
      // request (/ , /preload.js , /api/*) and returns HTTP 401 Unauthorized otherwise!
      const gatewaySrv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const qTok = (u.searchParams.get('token') || '').trim();
        const hTok = String(req.headers['x-sidecar-token'] || '').trim();
        if (qTok !== hostApiSecret && hTok !== hostApiSecret) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        const upstream = http.request(
          {
            hostname: '127.0.0.1',
            port: hostGatedSrv.port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: `127.0.0.1:${hostGatedSrv.port}` },
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on('error', (err) => {
          res.writeHead(502);
          res.end(String(err));
        });
        req.pipe(upstream);
      });
      await new Promise((r) => gatewaySrv.listen(0, '127.0.0.1', r));
      const gwPort = gatewaySrv.address().port;
      const gwOrigin = `http://127.0.0.1:${gwPort}`;

      try {
        const authed = await fetch(`${gwOrigin}/?token=${encodeURIComponent(hostApiSecret)}`);
        assert.equal(authed.status, 200);
        const html = await authed.text();
        // After passing host auth on GET /, boot token & /preload.js query token must carry hostApiSecret
        // so browser sub-requests pass Antigravity's 401-enforcing reverse-proxy gateway!
        const bootMatch = html.match(/window\.__SIDECAR_BOOT__=(\{.*?\});/);
        assert.ok(bootMatch, 'GET / must inject window.__SIDECAR_BOOT__');
        const bootObj = JSON.parse(bootMatch[1]);
        assert.equal(bootObj.token, hostApiSecret, 'Authenticated boot.token must match hostEnvToken for gateway proxy');
        assert.ok(
          html.includes(`/preload.js?token=${encodeURIComponent(hostApiSecret)}`),
          'GET / must append hostEnvToken to /preload.js src so gateway proxy does not 401 preload.js',
        );

        // /preload.js through gateway using the exact rewritten src URL -> 200
        const preloadRes = await fetch(`${gwOrigin}/preload.js?token=${encodeURIComponent(hostApiSecret)}`);
        assert.equal(preloadRes.status, 200);

        // /api/state through 401-enforcing gateway using bootObj.token + Origin: null -> 200!
        const gwApiRes = await rawHttpRequest({
          port: gwPort,
          reqPath: `/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
          headers: {
            Host: `127.0.0.1:${gwPort}`,
            Origin: 'null',
            'X-Sidecar-Token': bootObj.token,
          },
        });
        assert.equal(gwApiRes.status, 200, `Gateway /api/state expected 200, got ${gwApiRes.status}`);
        assert.equal(gwApiRes.json?.standaloneLocked, false);
        assert.ok(Array.isArray(gwApiRes.json?.currentSessions) && gwApiRes.json.currentSessions.length >= 1, 'Gateway /api/state must return active sessions');
      } finally {
        await new Promise((r) => gatewaySrv.close(r));
      }

      // Direct upstream checks: wrong token or external origin MUST still be rejected with 403
      assert.equal(
        (await rawHttpRequest({
          port: hostGatedSrv.port,
          reqPath: '/api/state',
          headers: { Host: `127.0.0.1:${hostGatedSrv.port}`, Origin: 'null', 'X-Sidecar-Token': 'wrong-token' },
        })).status,
        403,
      );
      assert.equal(
        (await rawHttpRequest({
          port: hostGatedSrv.port,
          reqPath: '/api/state',
          headers: { Host: `127.0.0.1:${hostGatedSrv.port}`, Origin: 'https://evil.example', 'X-Sidecar-Token': hostApiSecret },
        })).status,
        403,
      );
      assert.equal(
        (await fetch(`${hostGatedSrv.origin}/api/state`, { headers: { 'X-Sidecar-Token': hostGatedSrv.token } })).status,
        200,
      );

      const trustedSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '', trustedLocal: true });
      try {
        assert.equal(trustedSrv.hostAuthMode, 'standalone');
        assert.equal(trustedSrv.standaloneLocked, false);
        const trState = await (await fetch(`${trustedSrv.origin}/api/state`, { headers: { 'X-Sidecar-Token': trustedSrv.token } })).json();
        assert.equal(trState.standaloneLocked, false);
        assert.equal(trState.canAccessSessions, true);
      } finally {
        await trustedSrv.close();
      }
      return `401-enforcing gateway (/ + /preload.js + /api/state with Origin:null) -> 200; anon/wrong/evil -> 403; trustedLocal OK`;
    });

    let hadOtherSessionsInTestConv = false;
    let stateSessionUsage = null;

    await runCheck('8.Dashboard', 'Host-authed GET /api/state & GET /api/session (2 turns, filesTouched, token accounting)', async () => {
      const stateRes = await fetch(
        `${authedBaseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`,
        { headers: authedHeaders },
      );
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.stale, false);
      assert.equal(state.standaloneLocked, false);
      const sessionInCurrent = (state.currentSessions || []).find((s) => s.sessionId === createdSessionId);
      assert.ok(sessionInCurrent);
      assert.equal(sessionInCurrent.agyCallerKind, 'main');
      stateSessionUsage = sessionInCurrent.usage;

      const group = (state.agyGroups || []).find((g) => g.agyConversationId === TEST_CONV_ID);
      assert.ok(group && group.sessions.some((s) => s.sessionId === createdSessionId));
      hadOtherSessionsInTestConv = group.sessions.some((s) => s.sessionId !== createdSessionId);

      const sessRes = await fetch(`${authedBaseUrl}/api/session?id=${encodeURIComponent(createdSessionId)}`, {
        headers: authedHeaders,
      });
      assert.equal(sessRes.status, 200);
      const detail = await sessRes.json();
      assert.equal(detail.turns?.length, 2);
      assert.ok((detail.filesTouched || []).some((f) => f.path === 'calc.js' && f.lastAction === 'modified'));

      const sumIn = (detail.turns[0]?.usage?.inputTokens || 0) + (detail.turns[1]?.usage?.inputTokens || 0);
      const sumCached =
        (detail.turns[0]?.usage?.cachedInputTokens || 0) +
        (detail.turns[1]?.usage?.cachedInputTokens || 0);
      if (ENABLE_LIVE) {
        assert.equal(sumIn, detail.rolloutUsage?.inputTokens);
        assert.equal(sumCached, detail.rolloutUsage?.cachedInputTokens);
        assert.equal(stateSessionUsage?.inputTokens, detail.rolloutUsage?.inputTokens);
        assert.equal(stateSessionUsage?.cachedInputTokens, detail.rolloutUsage?.cachedInputTokens);
      } else {
        assert.equal(sumIn, 1500);
        assert.equal(sumCached, 450);
      }

      metrics.sessionDetailUsage = {
        effective: detail.usage,
        rollout: detail.rolloutUsage,
        stateSummary: stateSessionUsage,
        turns: detail.turns.map((t) => ({ turnIndex: t.turnIndex, usage: t.usage })),
      };
      return `turns=2, callerKind=main, sum=${sumCached}/${sumIn} (session=${detail.usage?.cacheHitRate}%, turn2=${detail.turns[1]?.usage?.cacheHitRate}%)`;
    });

    await runCheck('8.Dashboard', 'P1-6 & #28: /api/file-diff authorization, traversal 403 & reveal-file final root containment', async () => {
      const okRes = await fetch(
        `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=calc.js`,
        { headers: authedHeaders },
      );
      assert.equal(okRes.status, 200);
      assert.ok((await okRes.json()).text.includes('mul'));

      assert.equal(
        (
          await fetch(
            `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=secret-untouched.txt`,
            { headers: authedHeaders },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(
            `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(createdSessionId)}&path=${encodeURIComponent('../../secret')}`,
            { headers: authedHeaders },
          )
        ).status,
        403,
      );

      // Verify trusted explorer.exe AND #28 final root containment (escaping absPath -> 403 with 0 spawns!)
      const spawnedCalls = [];
      let injectEscapedPath = false;
      revealMockSrv = await dashMod.createDashboardServer({
        port: 0,
        hostEnvToken: 'reveal-host-token',
        getFilePreviewOrDiff: (sid, rel) => {
          if (injectEscapedPath) {
            return {
              ok: true,
              mode: 'content',
              absPath: path.join(REPO_ROOT, 'plugin.json'), // outside SCRATCH_DIR!
              rootDir: SCRATCH_DIR,
            };
          }
          return lib.getFilePreviewOrDiff(sid, rel);
        },
        spawnImpl: (exe, args, opts) => {
          spawnedCalls.push({ exe, args, opts });
          const fakeChild = new EventEmitter();
          fakeChild.unref = () => {};
          process.nextTick(() => fakeChild.emit('spawn'));
          return fakeChild;
        },
      });

      const rOk = await fetch(`${revealMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': revealMockSrv.token },
        body: JSON.stringify({ action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' }),
      });
      assert.equal(rOk.status, 200);
      assert.equal(spawnedCalls.length, 1);
      if (process.platform === 'win32') {
        assert.match(spawnedCalls[0].exe, /^[a-zA-Z]:\\.+\\explorer\.exe$/i);
      }

      // Post-check root escape -> 403 ERR_PATH_ESCAPE with 0 extra spawns!
      injectEscapedPath = true;
      const rEscape = await fetch(`${revealMockSrv.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': revealMockSrv.token },
        body: JSON.stringify({ action: 'reveal-file', sessionId: createdSessionId, path: 'calc.js' }),
      });
      assert.equal(rEscape.status, 403, `Expected 403 on post-check root escape, got ${rEscape.status}`);
      assert.equal(spawnedCalls.length, 1, 'Escaped path MUST NOT spawn file manager');

      await revealMockSrv.close();
      revealMockSrv = null;
      return `calc.js=200, untouched=403, traversal=403, reveal=${spawnedCalls[0].exe}, post-check escape=403 (0 spawns)`;
    });

    await runCheck('8.Dashboard', 'POST /api/action CSRF rejection (403) & archive hide + sqlite archived=1', async () => {
      assert.equal(
        (
          await fetch(`${authedBaseUrl}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'archive', sessionId: createdSessionId }),
          })
        ).status,
        403,
      );

      const archRes = await fetch(`${authedBaseUrl}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authedHeaders },
        body: JSON.stringify({
          action: 'archive',
          sessionId: createdSessionId,
          conversationId: TEST_CONV_ID,
        }),
      });
      assert.equal(archRes.status, 200);
      assert.equal((await archRes.json()).ok, true);

      const state = await (
        await fetch(`${authedBaseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`, {
          headers: authedHeaders,
        })
      ).json();
      assert.equal((state.currentSessions || []).some((s) => s.sessionId === createdSessionId), false);
      for (const g of state.agyGroups || []) {
        assert.ok(g.sessions.length > 0);
        assert.equal(g.sessions.some((s) => s.sessionId === createdSessionId), false);
      }
      if (!hadOtherSessionsInTestConv) {
        assert.equal((state.agyGroups || []).some((g) => g.agyConversationId === TEST_CONV_ID), false);
      }

      const row = queryThreadRow(createdSessionId);
      assert.ok(row && Number(row.archived) === 1);
      return `CSRF 403, archive hidden immediately, sqlite archived=1`;
    });

    // =========================================================================
    // 9. Cleanup + Blocker #5 Tombstone Anti-Resurrection + Live Sync
    // =========================================================================
    await runCheck('9.Cleanup/B5', 'MCP codex_delete + Blocker #5 tombstone anti-resurrection + scratch removal', async () => {
      assert.ok(createdSessionId);
      const { data } = await mcp.callTool('codex_delete', { sessionId: createdSessionId }, 30000);
      assert.equal(data.ok, true, `codex_delete failed: ${JSON.stringify(data)}`);
      assert.equal(data.status, 'completed');
      assert.equal(data.nativeDeleted, true);
      sessionDeleted = true;
      tempTombstonesToClean.push(createdSessionId);

      const bindingPath = path.join(BINDINGS_DIR, `${createdSessionId}.json`);
      assert.equal(fs.existsSync(bindingPath), false);
      assert.equal(queryThreadRow(createdSessionId), undefined);

      // Blocker #5: Tombstone MUST exist after delete, MUST reject resume, and MUST hide even if a stale binding reappears!
      const tomb = lib.hasSessionTombstone(createdSessionId);
      assert.ok(tomb && tomb.state === 'deleted', `Tombstone missing/invalid after deleteCodexSession: ${JSON.stringify(tomb)}`);

      await assert.rejects(
        () => lib.dispatchCodexResume({ sessionId: createdSessionId, prompt: 'should not resurrect' }),
        /deleted|tombstone|not found/i,
        'dispatchCodexResume MUST refuse tombstoned session',
      );

      // Simulate a stale/rogue binding file reappearing on disk while tombstoned
      lib.saveBindingAtomic({
        sessionId: createdSessionId,
        title: 'stale-late-resurrection-attempt',
        cwd: SCRATCH_DIR,
        sandbox: 'workspace-write',
        agyConversationId: TEST_CONV_ID,
        agyRootConversationId: TEST_CONV_ID,
        running: true,
        runningPid: process.pid,
        leaseExpiresAtMs: Date.now() + 60000,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        turns: [],
        filesTouched: [],
      });
      try {
        const stAfterStale = lib.getActiveDashboardState(TEST_CONV_ID);
        assert.equal(
          (stAfterStale.currentSessions || []).some((s) => s.sessionId === createdSessionId),
          false,
          'Tombstoned session MUST NEVER resurrect into getActiveDashboardState!',
        );
      } finally {
        lib.deleteBindingFile(createdSessionId);
        lib.clearSessionTombstone(createdSessionId);
      }

      assert.equal(mcp.stdoutPollution.length, 0);
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
      assert.equal(fs.existsSync(SCRATCH_DIR), false);
      return `deleted + tombstone verified (resume blocked, late resurrection blocked), scratch removed, 0 stdout pollution`;
    });

    await runCheck('9.Sync', `sync-to-agy.mjs deploys complete plugin (${ENABLE_SYNC ? 'real AGY dir' : 'isolated temp dir'}) + LICENSE + SHA-256 manifest`, () => {
      const syncArgs = [path.join(REPO_ROOT, 'scripts', 'sync-to-agy.mjs'), '--json'];
      if (!ENABLE_SYNC) {
        syncArgs.push('--dest', SYNC_DEST_DIR);
      }
      const syncOut = execFileSync(process.execPath, syncArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
      const syncData = JSON.parse(syncOut);
      assert.equal(syncData.ok, true);
      assert.equal(syncData.cleanupPending, false);
      assert.equal(path.resolve(syncData.destRoot), path.resolve(SYNC_DEST_DIR));
      assert.ok(syncData.copiedFiles >= 14);

      const requiredSynced = [
        'plugin.json',
        'mcp_config.json',
        'LICENSE',
        'README.md',
        '.codex-hub-manifest.json',
        'assets/logo.svg',
        'rules/AGENTS.md',
        'skills/codex-hub/SKILL.md',
        'scripts/lib-codex-native.mjs',
        'scripts/mcp-server.mjs',
        'scripts/codex-ctl.mjs',
        'scripts/sync-to-agy.mjs',
        'sidecars/dashboard/sidecar.json',
        'sidecars/dashboard/main.mjs',
        'sidecars/dashboard/index.html',
      ];
      for (const rel of requiredSynced) {
        assert.ok(fs.existsSync(path.join(SYNC_DEST_DIR, rel)), `Synced file missing: ${rel}`);
      }
      assert.equal(fs.existsSync(path.join(SYNC_DEST_DIR, 'tests')), false);

      // Verify Sidecar's own #15 SHA-256 manifest readiness check passes on the live deployed plugin dir!
      const liveBundleReady = dashMod.verifyManifestBundleReady(SYNC_DEST_DIR);
      assert.equal(liveBundleReady.ok, true, `Live deployed bundle failed SHA-256 check: ${JSON.stringify(liveBundleReady)}`);

      const syncedSkill = fs.readFileSync(path.join(SYNC_DEST_DIR, 'skills', 'codex-hub', 'SKILL.md'), 'utf8');
      assert.ok(syncedSkill.trimEnd().split(/\r?\n/).length <= 100);
      assert.ok(!syncedSkill.includes('sidecar://'));
      assert.ok(syncedSkill.includes('state_<N>.sqlite') && !syncedSkill.includes('state_5.sqlite'));

      for (const mjs of [
        ...listMjsFiles(path.join(SYNC_DEST_DIR, 'scripts')),
        ...listMjsFiles(path.join(SYNC_DEST_DIR, 'sidecars', 'dashboard')),
      ]) {
        execFileSync(process.execPath, ['--check', mjs], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }

      metrics.syncCopiedFiles = syncData.copiedFiles;
      return `${syncData.copiedFiles} files + SHA-256 manifest synced to ${SYNC_DEST_DIR}, verifyManifestBundleReady=OK`;
    });

    // =========================================================================
    // 10. Async Orchestration v0.2 Offline Regression Suite (§10)
    //     100% offline & isolated (0 Codex tokens, never mutates real ~/.codex)
    // =========================================================================
    const asyncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-async-v02-'));
    tempDirsToClean.push(asyncRoot);
    const asyncMockBin = MOCK_CODEX_SHIM || createOfflineMockCodexCli(asyncRoot);
    const mcpScriptPath = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
    const asyncSpawnedClients = [];
    const asyncSpawnedProcs = [];

    function canonicalPath(p) {
      try {
        return typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(p)
          : fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    }

    function makeMockPrompt(spec) {
      return `MOCK_SPEC:${JSON.stringify(spec)}`;
    }

    function createIsolatedAsyncSandbox(label) {
      const root = path.join(asyncRoot, `${label}-${crypto.randomBytes(3).toString('hex')}`);
      const dataDir = path.join(root, 'data');
      const codexHome = path.join(root, 'codex-home');
      const signalsDir = path.join(root, 'signals');
      const workspacesDir = path.join(root, 'workspaces');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(signalsDir, { recursive: true });
      fs.mkdirSync(workspacesDir, { recursive: true });
      seedIsolatedCodexHome(codexHome);
      const env = {
        ...process.env,
        CODEX_HUB_DATA_DIR: dataDir,
        CODEX_HOME: codexHome,
        CODEX_BIN: asyncMockBin,
      };
      return { root, dataDir, codexHome, signalsDir, workspacesDir, env };
    }

    async function spawnInitedMcp(env) {
      const client = new McpStdioClient(mcpScriptPath, { env });
      asyncSpawnedClients.push(client);
      client.start();
      const init = await client.request(
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'codex-hub-async-verifier', version: '0.2.0' },
        },
        15000,
      );
      assert.equal(init?.serverInfo?.name, 'codex-hub');
      client.notify('notifications/initialized', {});
      return client;
    }

    function spawnSleeperProcess(stopFilePath = null) {
      const script = stopFilePath
        ? `const fs = require('node:fs'); const f = ${JSON.stringify(stopFilePath)}; const t = setInterval(() => { if (fs.existsSync(f)) { clearInterval(t); process.exit(0); } }, 30); setTimeout(() => process.exit(0), 60000);`
        : `setTimeout(() => process.exit(0), 60000);`;
      const child = spawn(process.execPath, ['-e', script], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref();
      asyncSpawnedProcs.push(child.pid);
      return child;
    }

    function forceKillPidBestEffort(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlivePid(pid)) return;
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 4000,
          });
        } else {
          process.kill(-pid, 'SIGKILL');
        }
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }

    try {
      // 10.1 Tool behavior: waitSeconds:0, sync omission, fast-job non-consuming re-read, codex_wait any/all/0/timeout/unknown, codex_resume async, codex_list.jobs
      await runCheck('10.Async-Tools', 'waitSeconds:0, sync omission, fast-job re-read, codex_wait (any/all/0/timeout/unknown), async resume & codex_list.jobs', async () => {
        const sb = createIsolatedAsyncSandbox('tools');
        const ws1 = path.join(sb.workspacesDir, 'ws1');
        fs.mkdirSync(ws1, { recursive: true });
        const convId = crypto.randomUUID();
        const client = await spawnInitedMcp(sb.env);

        try {
          // a. Omitting waitSeconds stays synchronous
          const syncRes = await client.callTool('codex_run', {
            cwd: ws1,
            sandbox: 'workspace-write',
            title: 'sync-default-job',
            agyConversationId: convId,
            prompt: makeMockPrompt({ delayMs: 80, finalMessage: 'SYNC_OK_RESULT' }),
          });
          assert.equal(syncRes.raw.isError, undefined);
          assert.equal(syncRes.data.ok, true);
          assert.equal(syncRes.data.status, 'completed');
          assert.equal(syncRes.data.finalMessage, 'SYNC_OK_RESULT');
          assert.match(syncRes.data.sessionId, /^[0-9a-fA-F-]{8,64}$/);

          // b. Fast job finishing after codex_run(waitSeconds:0) returns and BEFORE first codex_wait -> retrievable & repeatable!
          const fastDoneFile = path.join(sb.signalsDir, 'fast.done');
          const tFastStart = Date.now();
          const fastRun = await client.callTool('codex_run', {
            cwd: ws1,
            sandbox: 'read-only',
            title: 'fast-race-job',
            agyConversationId: convId,
            waitSeconds: 0,
            prompt: makeMockPrompt({
              delayMs: 30,
              doneFile: fastDoneFile,
              finalMessage: 'FAST_COMPLETED_MSG',
            }),
          });
          assert.equal(fastRun.data.ok, true);
          assert.equal(fastRun.data.status, 'running');
          assert.ok(typeof fastRun.data.jobId === 'string' && fastRun.data.jobId.startsWith('job_'));
          assert.ok(Date.now() - tFastStart < 3000, 'waitSeconds: 0 must return promptly');

          const fastDoneArrived = await waitForCondition(() => fs.existsSync(fastDoneFile), 8000, 25);
          assert.ok(fastDoneArrived, 'Fast mock job should finish before first codex_wait');
          await waitForCondition(() => {
            const jPath = path.join(sb.dataDir, 'jobs', `${fastRun.data.jobId}.json`);
            if (!fs.existsSync(jPath)) return false;
            try {
              return JSON.parse(fs.readFileSync(jPath, 'utf8')).status === 'completed';
            } catch {
              return false;
            }
          }, 8000, 25);

          const waitFast1 = await client.callTool('codex_wait', {
            jobIds: [fastRun.data.jobId],
            mode: 'all',
            waitSeconds: 5,
          });
          assert.equal(waitFast1.data.ok, true);
          assert.equal(waitFast1.data.timedOut, false);
          assert.equal(waitFast1.data.jobs[0].status, 'completed');
          assert.equal(waitFast1.data.jobs[0].finalMessage, 'FAST_COMPLETED_MSG');

          // Second read MUST return identical completed result (non-consuming)
          const waitFast2 = await client.callTool('codex_wait', {
            jobIds: [fastRun.data.jobId],
            mode: 'all',
            waitSeconds: 0,
          });
          assert.equal(waitFast2.data.ok, true);
          assert.equal(waitFast2.data.timedOut, false);
          assert.equal(waitFast2.data.jobs[0].status, 'completed');
          assert.equal(waitFast2.data.jobs[0].finalMessage, 'FAST_COMPLETED_MSG');

          // c. Launch 2 held jobs (1 write + 1 read-only) with waitSeconds: 0
          const ready1 = path.join(sb.signalsDir, 'j1.ready');
          const rel1 = path.join(sb.signalsDir, 'j1.release');
          const ready2 = path.join(sb.signalsDir, 'j2.ready');
          const rel2 = path.join(sb.signalsDir, 'j2.release');

          const t0 = Date.now();
          const run1 = await client.callTool('codex_run', {
            cwd: ws1,
            sandbox: 'workspace-write',
            title: 'async-job-1',
            agyConversationId: convId,
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile: ready1,
              waitForFile: rel1,
              finalMessage: 'JOB_1_FINISHED',
            }),
          });
          assert.equal(run1.data.ok, true);
          assert.equal(run1.data.status, 'running');
          assert.ok(Date.now() - t0 < 3000, 'waitSeconds: 0 should not block on held job');

          const run2 = await client.callTool('codex_run', {
            cwd: ws1,
            sandbox: 'read-only',
            title: 'async-job-2',
            agyConversationId: convId,
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile: ready2,
              waitForFile: rel2,
              finalMessage: 'JOB_2_FINISHED',
            }),
          });
          assert.equal(run2.data.ok, true);
          assert.equal(run2.data.status, 'running');

          assert.ok(await waitForCondition(() => fs.existsSync(ready1) && fs.existsSync(ready2), 8000, 25));

          // d. codex_list returns non-terminal jobs (incl. jobId, sessionId, status, cwd, worktreeRoot, startedAt)
          const listWhileActive = await client.callTool('codex_list', {
            agyConversationId: convId,
            scope: 'current',
          });
          assert.equal(listWhileActive.data.ok, true);
          const listedIds = (listWhileActive.data.jobs || []).map((j) => j.jobId);
          assert.ok(listedIds.includes(run1.data.jobId), `codex_list.jobs missing job1: ${JSON.stringify(listWhileActive.data.jobs)}`);
          assert.ok(listedIds.includes(run2.data.jobId), `codex_list.jobs missing job2: ${JSON.stringify(listWhileActive.data.jobs)}`);
          const listedJ1 = listWhileActive.data.jobs.find((j) => j.jobId === run1.data.jobId);
          assert.ok(listedJ1.sessionId && listedJ1.cwd && listedJ1.worktreeRoot && listedJ1.startedAt);

          // e. codex_wait(waitSeconds: 0) non-blocking query
          const poll0 = await client.callTool('codex_wait', {
            jobIds: [run1.data.jobId, run2.data.jobId],
            mode: 'any',
            waitSeconds: 0,
          });
          assert.equal(poll0.data.ok, true);
          assert.equal(poll0.data.timedOut, false);
          assert.equal(poll0.data.jobs.length, 2);
          assert.equal(poll0.data.jobs[0].status, 'running');
          assert.equal(poll0.data.jobs[1].status, 'running');

          // f. codex_wait timeout returns timedOut: true without killing jobs
          const waitTimeout = await client.callTool('codex_wait', {
            jobIds: [run1.data.jobId, run2.data.jobId],
            mode: 'any',
            waitSeconds: 1,
          });
          assert.equal(waitTimeout.data.ok, true);
          assert.equal(waitTimeout.data.timedOut, true);
          assert.equal(waitTimeout.data.jobs[0].status, 'running');
          assert.equal(waitTimeout.data.jobs[1].status, 'running');

          // g. Release job1 while job2 runs -> mode: "any" + unknown jobId only errors on unknown entry
          fs.writeFileSync(rel1, 'go', 'utf8');
          const waitAny = await client.callTool('codex_wait', {
            jobIds: [run1.data.jobId, run2.data.jobId, 'job_unknown_missing_999'],
            mode: 'any',
            waitSeconds: 10,
          });
          assert.equal(waitAny.data.ok, true);
          assert.equal(waitAny.data.timedOut, false);
          assert.equal(waitAny.data.jobs.length, 3);
          const anyJ1 = waitAny.data.jobs.find((j) => j.jobId === run1.data.jobId);
          const anyJ2 = waitAny.data.jobs.find((j) => j.jobId === run2.data.jobId);
          const anyUnk = waitAny.data.jobs.find((j) => j.jobId === 'job_unknown_missing_999');
          assert.equal(anyJ1.status, 'completed');
          assert.equal(anyJ1.finalMessage, 'JOB_1_FINISHED');
          assert.equal(anyJ2.status, 'running');
          assert.equal(anyUnk.ok, false);
          assert.equal(anyUnk.errorCode, 'ERR_JOB_NOT_FOUND');

          // h. Release job2 -> mode: "all" waits until all known jobs reach terminal state
          fs.writeFileSync(rel2, 'go', 'utf8');
          const waitAll = await client.callTool('codex_wait', {
            jobIds: [run1.data.jobId, run2.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(waitAll.data.ok, true);
          assert.equal(waitAll.data.timedOut, false);
          assert.equal(waitAll.data.jobs[0].status, 'completed');
          assert.equal(waitAll.data.jobs[1].status, 'completed');
          assert.equal(waitAll.data.jobs[1].finalMessage, 'JOB_2_FINISHED');

          // i. codex_resume with waitSeconds: 0 -> codex_wait completes cleanly
          const resumeAsync = await client.callTool('codex_resume', {
            sessionId: anyJ1.sessionId,
            waitSeconds: 0,
            prompt: makeMockPrompt({ delayMs: 40, finalMessage: 'RESUME_ASYNC_OK' }),
          });
          assert.equal(resumeAsync.data.ok, true);
          assert.equal(resumeAsync.data.status, 'running');
          const waitResume = await client.callTool('codex_wait', {
            jobIds: [resumeAsync.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(waitResume.data.jobs[0].status, 'completed');
          assert.equal(waitResume.data.jobs[0].finalMessage, 'RESUME_ASYNC_OK');

          // j. codex_list has 0 active jobs after all complete
          const listAfter = await client.callTool('codex_list', {
            agyConversationId: convId,
            scope: 'current',
          });
          assert.deepEqual(listAfter.data.jobs, []);
          assert.equal(client.stdoutPollution.length, 0);
        } finally {
          await client.stop();
        }
        return `sync omission, waitSeconds:0, fast-job idempotent re-read, any/all/0/timeout/unknown jobId, async resume & codex_list.jobs all passed`;
      });

      // 10.1b timeoutMs:0 disables the timer, forces async, and still cancels cleanly
      await runCheck('10.Async-Tools', 'timeoutMs:0 skips the timer, forces async, and releases the worktree lock on cancel', async () => {
        const sb = createIsolatedAsyncSandbox('unlimited');
        const ws = path.join(sb.workspacesDir, 'ws');
        fs.mkdirSync(ws, { recursive: true });
        const convId = crypto.randomUUID();
        const client = await spawnInitedMcp(sb.env);
        try {
          const t0 = Date.now();
          const unlimited = await client.callTool('codex_run', {
            cwd: ws,
            sandbox: 'workspace-write',
            title: 'unlimited-job',
            agyConversationId: convId,
            timeoutMs: 0,
            prompt: makeMockPrompt({ delayMs: 2500, finalMessage: 'UNLIMITED_DONE' }),
          });
          assert.equal(unlimited.data.ok, true);
          assert.equal(unlimited.data.status, 'running', 'timeoutMs:0 must force async');
          assert.ok(typeof unlimited.data.jobId === 'string' && unlimited.data.jobId.startsWith('job_'));
          assert.ok(Date.now() - t0 < 3000, 'timeoutMs:0 must return a jobId instead of blocking');

          const finished = await client.callTool('codex_wait', {
            jobIds: [unlimited.data.jobId],
            mode: 'all',
            waitSeconds: 30,
          });
          assert.equal(finished.data.timedOut, false);
          assert.equal(finished.data.jobs[0].status, 'completed', 'unlimited job must not be killed by a zero-delay timer');
          assert.equal(finished.data.jobs[0].finalMessage, 'UNLIMITED_DONE');

          const readyFile = path.join(sb.signalsDir, 'held.ready');
          const releaseFile = path.join(sb.signalsDir, 'held.release');
          const held = await client.callTool('codex_run', {
            cwd: ws,
            sandbox: 'workspace-write',
            title: 'unlimited-held-job',
            agyConversationId: convId,
            timeoutMs: 0,
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile,
              waitForFile: releaseFile,
              maxWaitMs: 30000,
              finalMessage: 'SHOULD_NOT_FINISH',
            }),
          });
          assert.equal(held.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyFile), 10000, 25), 'held unlimited job must start');

          const cancelRes = await client.callTool('codex_cancel', { jobId: held.data.jobId });
          assert.equal(cancelRes.data.ok, true);
          const heldFinal = await client.callTool('codex_wait', {
            jobIds: [held.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(heldFinal.data.jobs[0].status, 'cancelled');

          // Cancelled unlimited writer must release the worktree lock for the next writer.
          const afterCancel = await client.callTool('codex_run', {
            cwd: ws,
            sandbox: 'workspace-write',
            title: 'after-cancel',
            agyConversationId: convId,
            timeoutMs: 20000,
            prompt: makeMockPrompt({ delayMs: 40, finalMessage: 'LOCK_RELEASED' }),
          });
          assert.equal(afterCancel.data.ok, true, `worktree lock not released: ${JSON.stringify(afterCancel.data)}`);
          assert.equal(afterCancel.data.status, 'completed');
          assert.equal(afterCancel.data.finalMessage, 'LOCK_RELEASED');

          const finite = await client.callTool('codex_run', {
            cwd: ws,
            sandbox: 'read-only',
            title: 'finite-timeout-job',
            agyConversationId: convId,
            timeoutMs: 5_000,
            waitSeconds: 0,
            prompt: makeMockPrompt({ delayMs: 6_500, finalMessage: 'SHOULD_TIMEOUT' }),
          });
          assert.equal(finite.data.ok, true);
          const finiteFinal = await client.callTool('codex_wait', {
            jobIds: [finite.data.jobId],
            mode: 'all',
            waitSeconds: 20,
          });
          assert.equal(finiteFinal.data.jobs[0].status, 'timed_out', 'finite timeout behavior must be unchanged');
          assert.equal(client.stdoutPollution.length, 0);
        } finally {
          await client.stop();
        }
        return `timeoutMs:0 returned a jobId, completed without a timer, cancelled on demand, and released the write lock; finite 5s timeout still fired`;
      });

      // 10.2 notifications/cancelled cancelling codex_wait does NOT cancel background job
      await runCheck('10.Async-Tools', 'notifications/cancelled cancels codex_wait request WITHOUT cancelling background job', async () => {
        const sb = createIsolatedAsyncSandbox('wait-cancel');
        const ws = path.join(sb.workspacesDir, 'ws');
        fs.mkdirSync(ws, { recursive: true });
        const readyFile = path.join(sb.signalsDir, 'bg.ready');
        const releaseFile = path.join(sb.signalsDir, 'bg.release');
        const client = await spawnInitedMcp(sb.env);

        try {
          const runRes = await client.callTool('codex_run', {
            cwd: ws,
            sandbox: 'workspace-write',
            title: 'survives-wait-cancel',
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile,
              waitForFile: releaseFile,
              finalMessage: 'SURVIVED_WAIT_CANCEL',
            }),
          });
          assert.equal(runRes.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyFile), 8000, 25));
          const { pid: bgChildPid } = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
          assert.ok(isProcessAlivePid(bgChildPid), 'Background child must be alive');

          const { id: waitReqId, promise: waitProm } = client.callToolWithId(
            'codex_wait',
            { jobIds: [runRes.data.jobId], mode: 'all', waitSeconds: 30 },
            15000,
          );
          await new Promise((r) => setTimeout(r, 200));
          client.notify('notifications/cancelled', { requestId: waitReqId, reason: 'client-stop-waiting' });

          const cancelledWait = await waitProm;
          assert.equal(cancelledWait.data.ok, true);
          assert.equal(cancelledWait.data.waitCancelled, true);
          assert.equal(cancelledWait.data.timedOut, false);
          assert.equal(cancelledWait.data.jobs[0].status, 'running');

          // Background child MUST still be running!
          await new Promise((r) => setTimeout(r, 150));
          assert.ok(isProcessAlivePid(bgChildPid), 'Background Codex child MUST NOT be killed when codex_wait is cancelled!');

          // Release and confirm completion via subsequent codex_wait
          fs.writeFileSync(releaseFile, 'finish', 'utf8');
          const doneWait = await client.callTool('codex_wait', {
            jobIds: [runRes.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(doneWait.data.ok, true);
          assert.equal(doneWait.data.jobs[0].status, 'completed');
          assert.equal(doneWait.data.jobs[0].finalMessage, 'SURVIVED_WAIT_CANCEL');
        } finally {
          fs.writeFileSync(releaseFile, 'cleanup', 'utf8');
          await client.stop();
        }
        return `notifications/cancelled aborted codex_wait (waitCancelled=true) while background child stayed alive and completed`;
      });

      // 10.3 Cross-process admission (TWO independent MCP subprocesses): concurrent write race, Git subdir collision, sync <-> async blocking
      await runCheck('10.Async-Admission', 'Two independent MCP processes: same-worktree write race -> 1 winner + ERR_WORKTREE_BUSY, Git subdir & sync<->async blocking', async () => {
        const sb = createIsolatedAsyncSandbox('dual-mcp-race');
        const gitRepo = path.join(sb.workspacesDir, 'repo');
        const gitSub = path.join(gitRepo, 'packages', 'sub');
        fs.mkdirSync(gitSub, { recursive: true });
        execFileSync('git', ['init', '-q'], { cwd: gitRepo, windowsHide: true });
        fs.writeFileSync(path.join(gitRepo, 'README.md'), 'init\n', 'utf8');

        const mcp1 = await spawnInitedMcp(sb.env);
        const mcp2 = await spawnInitedMcp(sb.env);

        const readyRace1 = path.join(sb.signalsDir, 'race1.ready');
        const readyRace2 = path.join(sb.signalsDir, 'race2.ready');
        const relRace = path.join(sb.signalsDir, 'race.release');
        const readySync = path.join(sb.signalsDir, 'sync.ready');
        const relSync = path.join(sb.signalsDir, 'sync.release');

        try {
          // 10.3a Simultaneous dual-process write race on same worktree
          const [r1, r2] = await Promise.all([
            mcp1.callTool('codex_run', {
              cwd: gitRepo,
              sandbox: 'workspace-write',
              title: 'race-proc-1',
              waitSeconds: 0,
              prompt: makeMockPrompt({ readyFile: readyRace1, waitForFile: relRace, finalMessage: 'RACE1' }),
            }),
            mcp2.callTool('codex_run', {
              cwd: gitRepo,
              sandbox: 'workspace-write',
              title: 'race-proc-2',
              waitSeconds: 0,
              prompt: makeMockPrompt({ readyFile: readyRace2, waitForFile: relRace, finalMessage: 'RACE2' }),
            }),
          ]);

          const winners = [r1, r2].filter((r) => r.data.ok === true);
          const losers = [r1, r2].filter((r) => r.data.ok === false);
          assert.equal(winners.length, 1, `Expected exactly 1 admission winner, got r1=${JSON.stringify(r1.data)} r2=${JSON.stringify(r2.data)}`);
          assert.equal(losers.length, 1);
          assert.equal(losers[0].raw.isError, true);
          assert.equal(losers[0].data.errorCode, 'ERR_WORKTREE_BUSY');
          assert.ok(Array.isArray(losers[0].data.conflictingJobs) && losers[0].data.conflictingJobs.length >= 1);
          assert.equal(losers[0].data.conflictingJobs[0].jobId, winners[0].data.jobId);

          const winnerClient = r1.data.ok ? mcp1 : mcp2;
          const otherClient = r1.data.ok ? mcp2 : mcp1;
          const winnerJobId = winners[0].data.jobId;
          assert.ok(await waitForCondition(() => fs.existsSync(readyRace1) || fs.existsSync(readyRace2), 8000, 25));

          // 10.3b Same Git repo subdirectory from other MCP process -> ERR_WORKTREE_BUSY
          const subdirReject = await otherClient.callTool('codex_run', {
            cwd: gitSub,
            sandbox: 'workspace-write',
            title: 'subdir-blocked',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'SHOULD_NOT_RUN' }),
          });
          assert.equal(subdirReject.raw.isError, true);
          assert.equal(subdirReject.data.errorCode, 'ERR_WORKTREE_BUSY');

          // 10.3c Async holding -> Sync call on other MCP process rejected immediately!
          const syncBlocked = await otherClient.callTool('codex_run', {
            cwd: gitRepo,
            sandbox: 'workspace-write',
            title: 'sync-blocked-by-async',
            prompt: makeMockPrompt({ finalMessage: 'SHOULD_NOT_RUN' }),
          });
          assert.equal(syncBlocked.raw.isError, true);
          assert.equal(syncBlocked.data.errorCode, 'ERR_WORKTREE_BUSY');
          assert.ok(syncBlocked.data.conflictingJobs.some((j) => j.jobId === winnerJobId));

          // Release async winner & wait completion
          fs.writeFileSync(relRace, 'done', 'utf8');
          const raceDone = await winnerClient.callTool('codex_wait', {
            jobIds: [winnerJobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(raceDone.data.jobs[0].status, 'completed');

          // 10.3d Sync holding on mcp1 -> Async call on mcp2 rejected with ERR_WORKTREE_BUSY!
          const syncHolderProm = mcp1.callTool('codex_run', {
            cwd: gitRepo,
            sandbox: 'workspace-write',
            title: 'sync-holder',
            prompt: makeMockPrompt({ readyFile: readySync, waitForFile: relSync, finalMessage: 'SYNC_HOLDER_OK' }),
          });
          assert.ok(await waitForCondition(() => fs.existsSync(readySync), 8000, 25));

          const asyncBlocked = await mcp2.callTool('codex_run', {
            cwd: gitRepo,
            sandbox: 'workspace-write',
            title: 'async-blocked-by-sync',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'SHOULD_NOT_RUN' }),
          });
          assert.equal(asyncBlocked.raw.isError, true);
          assert.equal(asyncBlocked.data.errorCode, 'ERR_WORKTREE_BUSY');
          assert.ok(Array.isArray(asyncBlocked.data.conflictingJobs) && asyncBlocked.data.conflictingJobs.length >= 1);

          fs.writeFileSync(relSync, 'go', 'utf8');
          const syncHolderRes = await syncHolderProm;
          assert.equal(syncHolderRes.data.ok, true);
          assert.equal(syncHolderRes.data.finalMessage, 'SYNC_HOLDER_OK');
        } finally {
          fs.writeFileSync(relRace, 'cleanup', 'utf8');
          fs.writeFileSync(relSync, 'cleanup', 'utf8');
          await mcp1.stop();
          await mcp2.stop();
        }
        return `2-process race: 1 admitted + 1 ERR_WORKTREE_BUSY; Git subdir blocked; async->sync & sync->async both mutually blocked`;
      });

      // 10.4 Concurrency rules: write+RO+worktree parallel, 3-slot limit (incl. starting/orphaned/RO), danger-full-access, ERR_SESSION_BUSY & ERR_SESSION_HAS_ACTIVE_JOB
      await runCheck('10.Async-Admission', 'Parallel write+RO+worktree, 3-slot ERR_SLOTS_FULL (starting/orphaned/RO), danger-full-access & active session archive/delete guard', async () => {
        const sb = createIsolatedAsyncSandbox('slots-and-rules');
        const wsA = path.join(sb.workspacesDir, 'wsA');
        const wsB = path.join(sb.workspacesDir, 'wsB');
        const wsWt = path.join(sb.workspacesDir, 'wsWt');
        fs.mkdirSync(wsA, { recursive: true });
        fs.mkdirSync(wsB, { recursive: true });
        fs.mkdirSync(wsWt, { recursive: true });

        const mcp1 = await spawnInitedMcp(sb.env);
        const mcp2 = await spawnInitedMcp(sb.env);

        const readyW = path.join(sb.signalsDir, 'w.ready');
        const relW = path.join(sb.signalsDir, 'w.rel');
        const readyRo = path.join(sb.signalsDir, 'ro.ready');
        const relRo = path.join(sb.signalsDir, 'ro.rel');
        const readyWt = path.join(sb.signalsDir, 'wt.ready');
        const relWt = path.join(sb.signalsDir, 'wt.rel');
        const readyD = path.join(sb.signalsDir, 'd.ready');
        const relD = path.join(sb.signalsDir, 'd.rel');
        const relRoSlot = path.join(sb.signalsDir, 'roslot.rel');
        let orphanSlotChild = null;

        try {
          // 10.4a Write + Read-Only + worktree:true all pass admission in parallel (3 slots)
          const jW = await mcp1.callTool('codex_run', {
            cwd: wsA,
            sandbox: 'workspace-write',
            title: 'slot1-write',
            waitSeconds: 0,
            prompt: makeMockPrompt({ readyFile: readyW, waitForFile: relW, finalMessage: 'W_OK' }),
          });
          assert.equal(jW.data.ok, true);

          const jRo = await mcp2.callTool('codex_run', {
            cwd: wsA,
            sandbox: 'read-only',
            title: 'slot2-readonly',
            waitSeconds: 0,
            prompt: makeMockPrompt({ readyFile: readyRo, waitForFile: relRo, finalMessage: 'RO_OK' }),
          });
          assert.equal(jRo.data.ok, true, `Read-only must run in parallel with write: ${JSON.stringify(jRo.data)}`);

          const jWt = await mcp2.callTool('codex_run', {
            cwd: wsA,
            sandbox: 'workspace-write',
            worktree: true,
            title: 'slot3-worktree',
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile: readyWt,
              waitForFile: relWt,
              worktreeCwd: wsWt,
              finalMessage: 'WT_OK',
            }),
          });
          assert.equal(jWt.data.ok, true, `worktree:true write must not conflict with current worktree lock: ${JSON.stringify(jWt.data)}`);

          assert.ok(
            await waitForCondition(
              () => fs.existsSync(readyW) && fs.existsSync(readyRo) && fs.existsSync(readyWt),
              8000,
              25,
            ),
          );

          // Verify worktree:true job recorded its actual worktreeRoot separately from wsA
          const expectedWtRoot = canonicalPath(wsWt).toLowerCase();
          const wtRootUpdated = await waitForCondition(async () => {
            const snap = await mcp2.callTool('codex_wait', {
              jobIds: [jWt.data.jobId],
              waitSeconds: 0,
            });
            const root = snap.data.jobs[0]?.worktreeRoot;
            return root && canonicalPath(root).toLowerCase() === expectedWtRoot ? snap : null;
          }, 5000, 30);
          assert.ok(
            wtRootUpdated,
            `Expected worktreeRoot to update to ${expectedWtRoot}`,
          );

          // 4th task -> ERR_SLOTS_FULL
          const j4 = await mcp1.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'read-only',
            title: 'slot4-rejected',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'NOPE' }),
          });
          assert.equal(j4.raw.isError, true);
          assert.equal(j4.data.errorCode, 'ERR_SLOTS_FULL');
          assert.equal(j4.data.conflictingJobs.length, 3);

          // Active session guards:
          // #13: When all 3 slots are full AND target session is busy, ERR_SLOTS_FULL takes priority!
          const { sessionId: activeSid } = JSON.parse(fs.readFileSync(readyW, 'utf8'));
          assert.ok(
            await waitForCondition(async () => {
              const s = await mcp1.callTool('codex_wait', { jobIds: [jW.data.jobId], waitSeconds: 0 });
              return s.data.jobs[0]?.sessionId === activeSid;
            }, 5000, 30),
          );

          const fullAndBusyResume = await mcp2.callTool('codex_resume', {
            sessionId: activeSid,
            prompt: 'should hit slots full first',
          });
          assert.equal(fullAndBusyResume.raw.isError, true);
          assert.equal(fullAndBusyResume.data.errorCode, 'ERR_SLOTS_FULL');
          assert.equal(fullAndBusyResume.data.conflictingJobs.length, 3);

          // Free 1 slot (release read-only job) so slots < 3, THEN resuming activeSid MUST return ERR_SESSION_BUSY!
          fs.writeFileSync(relRo, 'go', 'utf8');
          const roDone = await mcp1.callTool('codex_wait', {
            jobIds: [jRo.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(roDone.data.jobs[0].status, 'completed');

          const busyResume = await mcp2.callTool('codex_resume', {
            sessionId: activeSid,
            prompt: 'should be blocked by session busy',
          });
          assert.equal(busyResume.raw.isError, true);
          assert.equal(busyResume.data.errorCode, 'ERR_SESSION_BUSY');
          assert.equal(busyResume.data.conflictingJobs.length, 1);
          assert.equal(busyResume.data.conflictingJobs[0].jobId, jW.data.jobId);

          const activeArchive = await mcp2.callTool('codex_archive', { sessionId: activeSid });
          assert.equal(activeArchive.raw.isError, true);
          assert.equal(activeArchive.data.errorCode, 'ERR_SESSION_HAS_ACTIVE_JOB');
          assert.ok(activeArchive.data.conflictingJobs.some((j) => j.jobId === jW.data.jobId));

          const activeDelete = await mcp2.callTool('codex_delete', { sessionId: activeSid });
          assert.equal(activeDelete.raw.isError, true);
          assert.equal(activeDelete.data.errorCode, 'ERR_SESSION_HAS_ACTIVE_JOB');
          assert.ok(activeDelete.data.conflictingJobs.some((j) => j.jobId === jW.data.jobId));

          // Release remaining 2 jobs
          fs.writeFileSync(relW, 'go', 'utf8');
          fs.writeFileSync(relWt, 'go', 'utf8');
          const all3Done = await mcp1.callTool('codex_wait', {
            jobIds: [jW.data.jobId, jWt.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.ok(all3Done.data.jobs.every((j) => j.status === 'completed'));

          // 10.4b Explicitly verify starting + orphaned + read-only count toward the 3 execution slots!
          orphanSlotChild = spawnSleeperProcess();
          const orphanStartTime = lib.getProcessStartTime(orphanSlotChild.pid, { noCache: true });
          assert.ok(orphanStartTime, 'Expected valid OS start time for sleeper child');
          const selfStartTime = lib.getCurrentProcessStartTime();
          const nowIso = new Date().toISOString();
          const jobsDir = path.join(sb.dataDir, 'jobs');
          fs.mkdirSync(jobsDir, { recursive: true });
          const startingJobFile = path.join(jobsDir, 'job_slot_starting_1.json');
          const orphanedJobFile = path.join(jobsDir, 'job_slot_orphaned_2.json');
          fs.writeFileSync(
            startingJobFile,
            JSON.stringify({
              jobId: 'job_slot_starting_1',
              status: 'starting',
              title: 'slot-starting',
              cwd: wsA,
              worktreeRoot: canonicalPath(wsA),
              worktree: false,
              sandbox: 'read-only',
              isWriter: false,
              pid: null,
              pidStartTime: null,
              ownerPid: process.pid,
              ownerStartTime: selfStartTime,
              startedAt: nowIso,
              updatedAt: nowIso,
              revision: 1,
            }),
            'utf8',
          );
          fs.writeFileSync(
            orphanedJobFile,
            JSON.stringify({
              jobId: 'job_slot_orphaned_2',
              status: 'orphaned',
              title: 'slot-orphaned',
              cwd: wsA,
              worktreeRoot: canonicalPath(wsA),
              worktree: false,
              sandbox: 'read-only',
              isWriter: false,
              pid: orphanSlotChild.pid,
              pidStartTime: orphanStartTime,
              ownerPid: 999999999,
              ownerStartTime: '120000000000000000',
              startedAt: nowIso,
              updatedAt: nowIso,
              revision: 1,
            }),
            'utf8',
          );

          // 3rd slot taken by a real read-only running job -> admitted!
          const jRo3 = await mcp1.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'read-only',
            title: 'slot-ro-3',
            waitSeconds: 0,
            prompt: makeMockPrompt({ waitForFile: relRoSlot, finalMessage: 'RO3_OK' }),
          });
          assert.equal(jRo3.data.ok, true, `3rd slot (starting+orphaned+ro) should succeed: ${JSON.stringify(jRo3.data)}`);

          // 4th job -> ERR_SLOTS_FULL with all 3 statuses counted!
          const jFullMix = await mcp2.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'read-only',
            title: 'slot-4-over-mix',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'NOPE' }),
          });
          assert.equal(jFullMix.raw.isError, true);
          assert.equal(jFullMix.data.errorCode, 'ERR_SLOTS_FULL');
          const mixStatuses = new Set(jFullMix.data.conflictingJobs.map((j) => j.status));
          assert.ok(mixStatuses.has('starting'), 'starting job must count toward slot limit');
          assert.ok(mixStatuses.has('orphaned'), 'orphaned job must count toward slot limit');
          assert.ok(mixStatuses.has('running'), 'running read-only job must count toward slot limit');

          fs.writeFileSync(relRoSlot, 'go', 'utf8');
          await mcp1.callTool('codex_wait', { jobIds: [jRo3.data.jobId], mode: 'all', waitSeconds: 10 });
          fs.rmSync(startingJobFile, { force: true });
          fs.rmSync(orphanedJobFile, { force: true });
          forceKillPidBestEffort(orphanSlotChild.pid);
          orphanSlotChild = null;

          // 10.4c danger-full-access global write exclusivity (both directions!)
          // Direction 1: active normal write in wsA blocks incoming danger-full-access in DIFFERENT wsB
          const readyNorm = path.join(sb.signalsDir, 'norm.ready');
          const relNorm = path.join(sb.signalsDir, 'norm.rel');
          const jNorm = await mcp1.callTool('codex_run', {
            cwd: wsA,
            sandbox: 'workspace-write',
            title: 'normal-write-blocks-danger',
            waitSeconds: 0,
            prompt: makeMockPrompt({ readyFile: readyNorm, waitForFile: relNorm, finalMessage: 'NORM_OK' }),
          });
          assert.equal(jNorm.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyNorm), 8000, 25));

          const dangerBlocked = await mcp2.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'danger-full-access',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'NOPE' }),
          });
          assert.equal(dangerBlocked.raw.isError, true);
          assert.equal(dangerBlocked.data.errorCode, 'ERR_WORKTREE_BUSY');

          fs.writeFileSync(relNorm, 'go', 'utf8');
          await mcp1.callTool('codex_wait', { jobIds: [jNorm.data.jobId], mode: 'all', waitSeconds: 10 });

          // Direction 2: active danger-full-access in wsA blocks ANY new write job (other dir & worktree:true)
          const jDanger = await mcp1.callTool('codex_run', {
            cwd: wsA,
            sandbox: 'danger-full-access',
            title: 'danger-global-write',
            waitSeconds: 0,
            prompt: makeMockPrompt({ readyFile: readyD, waitForFile: relD, finalMessage: 'DANGER_OK' }),
          });
          assert.equal(jDanger.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyD), 8000, 25));

          // Any new write job (different workspace AND even worktree: true!) must be rejected with ERR_WORKTREE_BUSY
          const wOtherDir = await mcp2.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'workspace-write',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'NOPE' }),
          });
          assert.equal(wOtherDir.raw.isError, true);
          assert.equal(wOtherDir.data.errorCode, 'ERR_WORKTREE_BUSY');

          const wWorktree = await mcp2.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'workspace-write',
            worktree: true,
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'NOPE' }),
          });
          assert.equal(wWorktree.raw.isError, true);
          assert.equal(wWorktree.data.errorCode, 'ERR_WORKTREE_BUSY');

          // Read-only is still allowed alongside danger-full-access
          const roAlongsideDanger = await mcp2.callTool('codex_run', {
            cwd: wsB,
            sandbox: 'read-only',
            prompt: makeMockPrompt({ delayMs: 20, finalMessage: 'RO_ALONGSIDE_DANGER' }),
          });
          assert.equal(roAlongsideDanger.data.ok, true);
          assert.equal(roAlongsideDanger.data.finalMessage, 'RO_ALONGSIDE_DANGER');

          fs.writeFileSync(relD, 'done', 'utf8');
          const dDone = await mcp1.callTool('codex_wait', {
            jobIds: [jDanger.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          assert.equal(dDone.data.jobs[0].status, 'completed');
        } finally {
          for (const f of [relW, relRo, relWt, relD, relRoSlot]) {
            try { fs.writeFileSync(f, 'cleanup', 'utf8'); } catch {}
          }
          if (orphanSlotChild) forceKillPidBestEffort(orphanSlotChild.pid);
          await mcp1.stop();
          await mcp2.stop();
        }
        return `write+RO+worktree parallel OK, 4th -> ERR_SLOTS_FULL (starting/orphaned/RO all counted), danger-full-access blocks all writes, active session archive/delete -> ERR_SESSION_HAS_ACTIVE_JOB`;
      });

      // 10.5 Lifecycle: live-owner immutability, owner-crash -> orphaned (retains lock) -> lost (releases lock), cross-process & orphan codex_cancel, PID-reuse refusal
      await runCheck('10.Async-Lifecycle', 'Live-owner protection, orphaned->lost lock transition, cross-process/orphan tree cancel & PID-reuse refusal', async () => {
        const sb = createIsolatedAsyncSandbox('lifecycle');
        const wsLive = path.join(sb.workspacesDir, 'wsLive');
        const wsOrphan = path.join(sb.workspacesDir, 'wsOrphan');
        const wsTree = path.join(sb.workspacesDir, 'wsTree');
        fs.mkdirSync(wsLive, { recursive: true });
        fs.mkdirSync(wsOrphan, { recursive: true });
        fs.mkdirSync(wsTree, { recursive: true });

        const mcp1 = await spawnInitedMcp(sb.env);
        let mcp2 = null;
        let orphanChildPid = null;
        let treeParentPid = null;
        let treeGrandchildPid = null;
        let innocentPid = null;

        try {
          // 10.5a Start live job in mcp1; boot fresh mcp2 and prove mcp2 NEVER modifies live-owner jobs
          const readyLive = path.join(sb.signalsDir, 'live.ready');
          const relLive = path.join(sb.signalsDir, 'live.rel');
          const jLive = await mcp1.callTool('codex_run', {
            cwd: wsLive,
            sandbox: 'workspace-write',
            title: 'live-owner-job',
            waitSeconds: 0,
            prompt: makeMockPrompt({ readyFile: readyLive, waitForFile: relLive, finalMessage: 'LIVE' }),
          });
          assert.equal(jLive.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyLive), 8000, 25));
          const { pid: liveChildPid } = JSON.parse(fs.readFileSync(readyLive, 'utf8'));
          const liveJobPath = path.join(sb.dataDir, 'jobs', `${jLive.data.jobId}.json`);
          // Wait for pidStartTime to populate so snapshot is settled before mcp2 starts
          await waitForCondition(() => {
            try {
              return Boolean(JSON.parse(fs.readFileSync(liveJobPath, 'utf8')).pidStartTime);
            } catch {
              return false;
            }
          }, 8000, 50);

          // Also seed a starting job owned by THIS live process
          const liveStartId = 'job_live_owner_starting_1';
          const liveStartPath = path.join(sb.dataDir, 'jobs', `${liveStartId}.json`);
          const fixedUpdatedAt = '2026-01-01T00:00:00.000Z';
          fs.writeFileSync(
            liveStartPath,
            JSON.stringify({
              jobId: liveStartId,
              status: 'starting',
              title: 'live-owner-starting',
              cwd: wsTree,
              worktreeRoot: canonicalPath(wsTree),
              worktree: false,
              sandbox: 'read-only',
              isWriter: false,
              pid: null,
              pidStartTime: null,
              ownerPid: process.pid,
              ownerStartTime: lib.getCurrentProcessStartTime(),
              startedAt: fixedUpdatedAt,
              updatedAt: fixedUpdatedAt,
              revision: 7,
            }),
            'utf8',
          );

          // Spawn brand-new mcp2 (runs startup reconcileActiveJobs) & call codex_list + codex_wait
          mcp2 = await spawnInitedMcp(sb.env);
          await mcp2.callTool('codex_list', {});
          const checkLiveViaMcp2 = await mcp2.callTool('codex_wait', {
            jobIds: [jLive.data.jobId, liveStartId],
            waitSeconds: 0,
          });
          assert.equal(checkLiveViaMcp2.data.jobs[0].status, 'running');
          assert.equal(checkLiveViaMcp2.data.jobs[1].status, 'starting');
          const afterLiveStartDisk = JSON.parse(fs.readFileSync(liveStartPath, 'utf8'));
          assert.equal(afterLiveStartDisk.status, 'starting');
          assert.equal(afterLiveStartDisk.revision, 7, 'New MCP process MUST NOT modify job with alive owner!');
          assert.equal(afterLiveStartDisk.updatedAt, fixedUpdatedAt);
          fs.rmSync(liveStartPath, { force: true });

          // 10.5b Cross-process codex_cancel (mcp2 cancels job started by mcp1!)
          const crossCancel = await mcp2.callTool('codex_cancel', { jobId: jLive.data.jobId });
          assert.equal(crossCancel.data.ok, true, `Cross-process cancel failed: ${JSON.stringify(crossCancel.data)}`);
          assert.equal(crossCancel.data.status, 'cancelled');
          assert.ok(
            await waitForCondition(() => !isProcessAlivePid(liveChildPid), 5000, 30),
            `Cross-process cancelled child PID ${liveChildPid} must exit`,
          );
          // Write lock on wsLive is immediately released
          const afterCancelRun = await mcp2.callTool('codex_run', {
            cwd: wsLive,
            sandbox: 'workspace-write',
            prompt: makeMockPrompt({ delayMs: 20, finalMessage: 'POST_CANCEL_OK' }),
          });
          assert.equal(afterCancelRun.data.ok, true);

          // 10.5c Owner exits while child stays alive -> orphaned (keeps write lock) -> child exits -> lost (releases write lock)
          const orphanStopFile = path.join(sb.signalsDir, 'orphan1.stop');
          const orphanJobId = 'job_orphan_lifecycle_1';
          const orphanJobPath = path.join(sb.dataDir, 'jobs', `${orphanJobId}.json`);
          const ownerHelperScript = `
            const { spawn } = require('node:child_process');
            const fs = require('node:fs');
            const childCode = "const fs = require('node:fs'); const f = " + JSON.stringify(${JSON.stringify(orphanStopFile)}) + "; const t = setInterval(() => { if (fs.existsSync(f)) { clearInterval(t); process.exit(0); } }, 30); setTimeout(() => process.exit(0), 60000);";
            const ch = spawn(process.execPath, ['-e', childCode], { detached: true, windowsHide: true, stdio: 'ignore' });
            ch.unref();
            console.log(JSON.stringify({ ownerPid: process.pid, childPid: ch.pid }));
            process.exit(0);
          `;
          const ownerOut = execFileSync(process.execPath, ['-e', ownerHelperScript], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 10000,
          });
          const { ownerPid: deadOwnerPid, childPid } = JSON.parse(ownerOut.trim());
          orphanChildPid = childPid;
          asyncSpawnedProcs.push(orphanChildPid);
          assert.ok(await waitForCondition(() => !isProcessAlivePid(deadOwnerPid), 5000, 25), 'Owner helper must have exited');
          assert.ok(isProcessAlivePid(orphanChildPid), 'Orphan child must still be alive');

          const orphanChildStart = lib.getProcessStartTime(orphanChildPid, { noCache: true });
          assert.ok(orphanChildStart, 'Expected valid start time for orphan child');
          const nowIso = new Date().toISOString();
          fs.writeFileSync(
            orphanJobPath,
            JSON.stringify({
              jobId: orphanJobId,
              status: 'running',
              title: 'will-become-orphaned',
              cwd: wsOrphan,
              worktreeRoot: canonicalPath(wsOrphan),
              worktree: false,
              sandbox: 'workspace-write',
              isWriter: true,
              pid: orphanChildPid,
              pidStartTime: orphanChildStart,
              ownerPid: deadOwnerPid,
              ownerStartTime: orphanChildStart,
              startedAt: nowIso,
              updatedAt: nowIso,
              revision: 1,
            }),
            'utf8',
          );

          // Reconcile via mcp2 -> status MUST become 'orphaned' and KEEP write lock!
          const orphanWait1 = await mcp2.callTool('codex_wait', { jobIds: [orphanJobId], waitSeconds: 0 });
          assert.equal(orphanWait1.data.jobs[0].status, 'orphaned');

          const blockedByOrphan = await mcp2.callTool('codex_run', {
            cwd: wsOrphan,
            sandbox: 'workspace-write',
            waitSeconds: 0,
            prompt: makeMockPrompt({ finalMessage: 'BLOCKED' }),
          });
          assert.equal(blockedByOrphan.raw.isError, true);
          assert.equal(blockedByOrphan.data.errorCode, 'ERR_WORKTREE_BUSY');
          assert.equal(blockedByOrphan.data.conflictingJobs[0].status, 'orphaned');

          // Now let orphan child exit -> status MUST become 'lost' (NOT 'completed') and RELEASE write lock!
          fs.writeFileSync(orphanStopFile, 'exit', 'utf8');
          assert.ok(await waitForCondition(() => !isProcessAlivePid(orphanChildPid), 5000, 30));
          orphanChildPid = null;

          const lostWait = await mcp2.callTool('codex_wait', { jobIds: [orphanJobId], waitSeconds: 0 });
          assert.equal(lostWait.data.jobs[0].status, 'lost');

          const afterLostRun = await mcp2.callTool('codex_run', {
            cwd: wsOrphan,
            sandbox: 'workspace-write',
            prompt: makeMockPrompt({ delayMs: 20, finalMessage: 'LOCK_RELEASED_AFTER_LOST' }),
          });
          assert.equal(afterLostRun.data.ok, true);
          assert.equal(afterLostRun.data.finalMessage, 'LOCK_RELEASED_AFTER_LOST');

          // 10.5d Cancel an orphaned job with a grandchild process (process tree kill!)
          const treeMetaFile = path.join(sb.signalsDir, 'tree.json');
          const treeParentCode = `
            const { spawn } = require('node:child_process');
            const fs = require('node:fs');
            const gc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60000)'], { windowsHide: true, stdio: 'ignore' });
            fs.writeFileSync(${JSON.stringify(treeMetaFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }), 'utf8');
            setTimeout(() => process.exit(0), 60000);
          `;
          const treeParent = spawn(process.execPath, ['-e', treeParentCode], {
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
          });
          treeParent.unref();
          assert.ok(await waitForCondition(() => fs.existsSync(treeMetaFile), 8000, 25));
          const treeInfo = JSON.parse(fs.readFileSync(treeMetaFile, 'utf8'));
          treeParentPid = treeInfo.parentPid;
          treeGrandchildPid = treeInfo.grandchildPid;
          asyncSpawnedProcs.push(treeParentPid, treeGrandchildPid);
          assert.ok(isProcessAlivePid(treeParentPid) && isProcessAlivePid(treeGrandchildPid));

          const treeStartTime = lib.getProcessStartTime(treeParentPid, { noCache: true });
          const orphanTreeJobId = 'job_orphan_tree_cancel_1';
          fs.writeFileSync(
            path.join(sb.dataDir, 'jobs', `${orphanTreeJobId}.json`),
            JSON.stringify({
              jobId: orphanTreeJobId,
              status: 'running',
              title: 'orphan-tree-job',
              cwd: wsTree,
              worktreeRoot: canonicalPath(wsTree),
              worktree: false,
              sandbox: 'workspace-write',
              isWriter: true,
              pid: treeParentPid,
              pidStartTime: treeStartTime,
              ownerPid: 999999999,
              ownerStartTime: '120000000000000000',
              startedAt: nowIso,
              updatedAt: nowIso,
              revision: 1,
            }),
            'utf8',
          );

          const orphanList = await mcp2.callTool('codex_wait', { jobIds: [orphanTreeJobId], waitSeconds: 0 });
          assert.equal(orphanList.data.jobs[0].status, 'orphaned');

          const cancelOrphan = await mcp2.callTool('codex_cancel', { jobId: orphanTreeJobId });
          assert.equal(cancelOrphan.data.ok, true);
          assert.equal(cancelOrphan.data.status, 'cancelled');
          assert.ok(
            await waitForCondition(
              () => !isProcessAlivePid(treeParentPid) && !isProcessAlivePid(treeGrandchildPid),
              5000,
              30,
            ),
            'Orphan process tree (parent + grandchild) MUST be terminated!',
          );
          treeParentPid = null;
          treeGrandchildPid = null;

          // 10.5e PID reuse / start-time mismatch MUST refuse termination and leave innocent process ALIVE!
          const innocentChild = spawnSleeperProcess();
          innocentPid = innocentChild.pid;
          const wrongStartTime = '120000000000000000';

          const directMismatch = lib.killProcessTreeByPid(innocentPid, wrongStartTime);
          assert.equal(directMismatch.ok, false);
          assert.equal(directMismatch.killed, false);
          assert.equal(directMismatch.errorCode, 'ERR_PID_START_TIME_MISMATCH');
          assert.ok(isProcessAlivePid(innocentPid), 'Innocent process MUST stay alive on start-time mismatch!');

          const directMissing = lib.killProcessTreeByPid(innocentPid, null);
          assert.equal(directMissing.ok, false);
          assert.equal(directMissing.errorCode, 'ERR_MISSING_START_TIME');
          assert.ok(isProcessAlivePid(innocentPid), 'Innocent process MUST stay alive when start time is missing!');

          const pidReuseJobId = 'job_pid_reuse_guard_1';
          fs.writeFileSync(
            path.join(sb.dataDir, 'jobs', `${pidReuseJobId}.json`),
            JSON.stringify({
              jobId: pidReuseJobId,
              status: 'orphaned',
              title: 'pid-reuse-guard',
              cwd: wsTree,
              worktreeRoot: canonicalPath(wsTree),
              worktree: false,
              sandbox: 'read-only',
              isWriter: false,
              pid: innocentPid,
              pidStartTime: wrongStartTime,
              ownerPid: 999999999,
              ownerStartTime: wrongStartTime,
              startedAt: nowIso,
              updatedAt: nowIso,
              revision: 1,
            }),
            'utf8',
          );

          const cancelReuse = await mcp2.callTool('codex_cancel', { jobId: pidReuseJobId });
          assert.equal(cancelReuse.raw.isError, true);
          assert.equal(cancelReuse.data.ok, false);
          assert.equal(cancelReuse.data.errorCode, 'ERR_PID_START_TIME_MISMATCH');
          assert.ok(isProcessAlivePid(innocentPid), 'codex_cancel MUST NOT kill process whose start time mismatches!');
        } finally {
          for (const pid of [orphanChildPid, treeParentPid, treeGrandchildPid, innocentPid]) {
            if (pid) forceKillPidBestEffort(pid);
          }
          await mcp1.stop();
          if (mcp2) await mcp2.stop();
        }
        return `live-owner untouched; owner-exit->orphaned (lock held)->lost (lock freed); cross-proc & orphan tree killed; PID-reuse mismatch refused (innocent alive)`;
      });

      // 10.6 Windows EPERM/EBUSY rename backoff retry unit test + 24h terminal job retention cleanup
      await runCheck('10.Async-Lifecycle', 'Windows EPERM/EBUSY atomic rename backoff retry & 24h terminal job retention cleanup', async () => {
        const retryDir = path.join(asyncRoot, 'rename-retry-unit');
        fs.mkdirSync(retryDir, { recursive: true });

        // a. Retry succeeds on attempt 4 after EPERM, EBUSY, EACCES
        const failCodes = ['EPERM', 'EBUSY', 'EACCES'];
        let calls = 0;
        const sleepDelays = [];
        const resOk = lib.atomicRenameWithRetry('src.tmp', 'dst.json', {
          maxAttempts: 5,
          delayMs: 35,
          renameSync: () => {
            calls++;
            if (calls <= failCodes.length) {
              const err = new Error(`mock ${failCodes[calls - 1]}`);
              err.code = failCodes[calls - 1];
              throw err;
            }
          },
          sleepSync: (ms) => sleepDelays.push(ms),
        });
        assert.equal(resOk.ok, true);
        assert.equal(resOk.attempts, 4);
        assert.deepEqual(sleepDelays, [35, 35, 35]);

        // b. Exhausted retries rethrows EPERM after maxAttempts
        let exhaustCalls = 0;
        assert.throws(
          () =>
            lib.atomicRenameWithRetry('src.tmp', 'dst.json', {
              maxAttempts: 5,
              delayMs: 10,
              renameSync: () => {
                exhaustCalls++;
                const err = new Error('persistent EPERM');
                err.code = 'EPERM';
                throw err;
              },
              sleepSync: () => {},
            }),
          (err) => err?.code === 'EPERM',
        );
        assert.equal(exhaustCalls, 5);

        // c. Non-retryable ENOENT fails immediately on attempt 1
        let enoentCalls = 0;
        assert.throws(
          () =>
            lib.atomicRenameWithRetry('missing.tmp', 'dst.json', {
              maxAttempts: 5,
              delayMs: 10,
              renameSync: () => {
                enoentCalls++;
                const err = new Error('ENOENT');
                err.code = 'ENOENT';
                throw err;
              },
              sleepSync: () => assert.fail('Must not sleep on non-retryable ENOENT'),
            }),
          (err) => err?.code === 'ENOENT',
        );
        assert.equal(enoentCalls, 1);

        // d. writeJsonAtomic with EPERM + EBUSY transient failure succeeds & leaves 0 .tmp files
        const targetJson = path.join(retryDir, 'job-state.json');
        let realRenameAttempt = 0;
        lib.writeJsonAtomic(
          targetJson,
          { jobId: 'job_retry_ok', ok: true },
          {
            maxAttempts: 5,
            delayMs: 5,
            sleepSync: () => {},
            renameSync: (src, dest) => {
              realRenameAttempt++;
              if (realRenameAttempt <= 2) {
                const err = new Error('transient lock');
                err.code = realRenameAttempt === 1 ? 'EPERM' : 'EBUSY';
                throw err;
              }
              fs.renameSync(src, dest);
            },
          },
        );
        assert.equal(realRenameAttempt, 3);
        assert.deepEqual(JSON.parse(fs.readFileSync(targetJson, 'utf8')), { jobId: 'job_retry_ok', ok: true });
        assert.equal(
          fs.readdirSync(retryDir).some((n) => n.includes('.tmp-')),
          false,
          'writeJsonAtomic must not leave stray .tmp files',
        );

        // e. 24h terminal job retention cleanup (run in isolated child process so DATA_DIR is fresh!)
        const cleanupSb = createIsolatedAsyncSandbox('cleanup-24h');
        const oldIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        const freshIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const cJobsDir = path.join(cleanupSb.dataDir, 'jobs');
        fs.mkdirSync(cJobsDir, { recursive: true });
        fs.writeFileSync(
          path.join(cJobsDir, 'job_old_done.json'),
          JSON.stringify({ jobId: 'job_old_done', status: 'completed', completedAt: oldIso }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(cJobsDir, 'job_fresh_done.json'),
          JSON.stringify({ jobId: 'job_fresh_done', status: 'completed', completedAt: freshIso }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(cJobsDir, 'job_old_active.json'),
          JSON.stringify({ jobId: 'job_old_active', status: 'running', startedAt: oldIso, updatedAt: oldIso }),
          'utf8',
        );
        const libUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib-codex-native.mjs')).href;
        const cleanOut = JSON.parse(
          execFileSync(
            process.execPath,
            ['--input-type=module', '-e', `import { cleanupExpiredTerminalJobs } from ${JSON.stringify(libUrl)}; console.log(JSON.stringify(cleanupExpiredTerminalJobs()));`],
            { env: cleanupSb.env, encoding: 'utf8', windowsHide: true, timeout: 10000 },
          ),
        );
        assert.equal(cleanOut.cleaned, 1);
        assert.deepEqual(cleanOut.removedJobIds, ['job_old_done']);
        assert.equal(fs.existsSync(path.join(cJobsDir, 'job_old_done.json')), false);
        assert.equal(fs.existsSync(path.join(cJobsDir, 'job_fresh_done.json')), true);
        assert.equal(fs.existsSync(path.join(cJobsDir, 'job_old_active.json')), true);

        return `EPERM/EBUSY/EACCES retry (4 attempts), exhaust (5), ENOENT fast-fail (1), writeJsonAtomic clean, 24h retention only prunes expired terminal jobs`;
      });

      // 10.7 Two-way honest file change attribution (filesChanged vs unattributedChanges vs attribution === "snapshot")
      await runCheck('10.Async-Attribution', 'Event file_change -> filesChanged; shell + external writes -> unattributedChanges (not in filesTouched); no events -> snapshot', async () => {
        const sb = createIsolatedAsyncSandbox('attribution');
        const wsAttr1 = path.join(sb.workspacesDir, 'attr-events');
        const wsAttr2 = path.join(sb.workspacesDir, 'attr-snapshot');
        fs.mkdirSync(wsAttr1, { recursive: true });
        fs.mkdirSync(wsAttr2, { recursive: true });

        const client = await spawnInitedMcp(sb.env);
        const readyAttr = path.join(sb.signalsDir, 'attr.ready');
        const relAttr = path.join(sb.signalsDir, 'attr.rel');

        try {
          // 10.7a Event-attributed write + shell command write + external mid-run write
          const runAttr = await client.callTool('codex_run', {
            cwd: wsAttr1,
            sandbox: 'workspace-write',
            title: 'attr-events-and-external',
            waitSeconds: 0,
            prompt: makeMockPrompt({
              readyFile: readyAttr,
              waitForFile: relAttr,
              eventWrites: [
                { path: 'attributed.js', content: 'export const a = 1;\nexport const b = 2;\n', kind: 'add' },
              ],
              shellWrites: [{ path: 'shell-generated.txt', content: 'written-by-shell-command\n' }],
              finalMessage: 'ATTR_DONE',
            }),
          });
          assert.equal(runAttr.data.ok, true);
          assert.ok(await waitForCondition(() => fs.existsSync(readyAttr), 8000, 25));

          // External write while Codex job is running!
          fs.writeFileSync(path.join(wsAttr1, 'external-write.txt'), 'written-by-external-actor\n', 'utf8');
          fs.writeFileSync(relAttr, 'go', 'utf8');

          const doneAttr = await client.callTool('codex_wait', {
            jobIds: [runAttr.data.jobId],
            mode: 'all',
            waitSeconds: 10,
          });
          const jobRes = doneAttr.data.jobs[0];
          assert.equal(jobRes.status, 'completed');
          assert.equal(jobRes.attribution, 'events+snapshot');
          assert.deepEqual(
            (jobRes.filesChanged || []).map((f) => f.path),
            ['attributed.js'],
            `Only event-attributed files should enter filesChanged: ${JSON.stringify(jobRes.filesChanged)}`,
          );
          assert.equal(jobRes.filesChanged[0].action, 'created');
          assert.equal(jobRes.filesChanged[0].additions, 2);

          const unattrPaths = (jobRes.unattributedChanges || []).map((f) => f.path).sort();
          assert.deepEqual(
            unattrPaths,
            ['external-write.txt', 'shell-generated.txt'],
            `Both shell & external writes must enter unattributedChanges: ${JSON.stringify(jobRes.unattributedChanges)}`,
          );

          // Verify persisted binding keeps unattributedChanges strictly OUT of filesTouched!
          const bindingDisk = JSON.parse(
            fs.readFileSync(path.join(sb.dataDir, 'bindings', `${jobRes.sessionId}.json`), 'utf8'),
          );
          assert.deepEqual(
            (bindingDisk.filesTouched || []).map((f) => f.path),
            ['attributed.js'],
            `unattributedChanges MUST NOT leak into filesTouched: ${JSON.stringify(bindingDisk.filesTouched)}`,
          );
          assert.deepEqual(
            (bindingDisk.turns[0].unattributedChanges || []).map((f) => f.path).sort(),
            ['external-write.txt', 'shell-generated.txt'],
          );

          // 10.7b CLI outputs NO file_change events -> attribution === "snapshot", all changes in unattributedChanges
          const snapOnly = await client.callTool('codex_run', {
            cwd: wsAttr2,
            sandbox: 'workspace-write',
            title: 'attr-snapshot-only',
            prompt: makeMockPrompt({
              shellWrites: [{ path: 'legacy-cli-output.txt', content: 'no file_change event emitted\n' }],
              finalMessage: 'SNAPSHOT_ONLY_DONE',
            }),
          });
          assert.equal(snapOnly.data.ok, true);
          assert.equal(snapOnly.data.attribution, 'snapshot');
          assert.deepEqual(snapOnly.data.filesChanged, []);
          assert.deepEqual(
            (snapOnly.data.unattributedChanges || []).map((f) => f.path),
            ['legacy-cli-output.txt'],
          );
          const snapBinding = JSON.parse(
            fs.readFileSync(path.join(sb.dataDir, 'bindings', `${snapOnly.data.sessionId}.json`), 'utf8'),
          );
          assert.deepEqual(snapBinding.filesTouched, []);
        } finally {
          fs.writeFileSync(relAttr, 'cleanup', 'utf8');
          await client.stop();
        }
        return `events+snapshot separated attributed.js from shell-generated.txt & external-write.txt (0 leak to filesTouched); no-event CLI -> attribution="snapshot"`;
      });

      // 10.8 Dashboard API: host-authed GET /api/state jobs + POST /api/action cancel-job + session unattributedChanges vs standalone lockdown
      await runCheck('10.Async-Dashboard', 'Dashboard API: host-authed state.jobs, cancel-job (200/400/404/409), session unattributedChanges & standalone 403/empty jobs', async () => {
        if (!ENABLE_LIVE) {
          // Real end-to-end test against dashboardSrv (standalone) and hostGatedSrv (host-authed) sharing ISOLATED_DATA_DIR!
          const dashWs = path.join(asyncRoot, 'dash-ws');
          fs.mkdirSync(dashWs, { recursive: true });
          const dashReady = path.join(asyncRoot, 'dash.ready');
          const dashRel = path.join(asyncRoot, 'dash.rel');
          const dashMcp = await spawnInitedMcp({
            ...process.env,
            CODEX_HUB_DATA_DIR: ISOLATED_DATA_DIR,
            CODEX_HOME: ISOLATED_CODEX_HOME,
            CODEX_BIN: asyncMockBin,
          });
          const createdJobIds = [];
          const createdSids = [];

          try {
            const dashRun = await dashMcp.callTool('codex_run', {
              cwd: dashWs,
              sandbox: 'workspace-write',
              title: 'dashboard-live-cancel-job',
              agyConversationId: TEST_CONV_ID,
              waitSeconds: 0,
              prompt: makeMockPrompt({
                readyFile: dashReady,
                waitForFile: dashRel,
                finalMessage: 'DASH_JOB',
              }),
            });
            assert.equal(dashRun.data.ok, true);
            const dashJobId = dashRun.data.jobId;
            createdJobIds.push(dashJobId);
            assert.ok(await waitForCondition(() => fs.existsSync(dashReady), 8000, 25));
            const { pid: dashChildPid, sessionId: dashSid } = JSON.parse(fs.readFileSync(dashReady, 'utf8'));
            createdSids.push(dashSid);
            // Wait for pidStartTime so cross-process cancel from Dashboard server can verify it
            await waitForCondition(() => Boolean(lib.loadJob(dashJobId)?.pidStartTime), 8000, 50);

            // Standalone mode while an active job exists on disk -> jobs === [], cancel-job -> 403 ERR_HOST_AUTH_REQUIRED
            const standState = await (
              await fetch(`${baseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`, {
                headers: authHeaders,
              })
            ).json();
            assert.equal(standState.standaloneLocked, true);
            assert.deepEqual(standState.jobs, [], 'Unauthenticated standalone /api/state MUST hide jobs');

            const standCancel = await fetch(`${baseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders },
              body: JSON.stringify({ action: 'cancel-job', jobId: dashJobId }),
            });
            assert.equal(standCancel.status, 403);
            assert.equal((await standCancel.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');
            assert.ok(isProcessAlivePid(dashChildPid), 'Rejected standalone cancel-job must not kill job');

            // Host-authenticated mode -> GET /api/state returns jobs with our running job!
            const authedState = await (
              await fetch(`${authedBaseUrl}/api/state?conversationId=${encodeURIComponent(TEST_CONV_ID)}`, {
                headers: authedHeaders,
              })
            ).json();
            assert.equal(authedState.standaloneLocked, false);
            const foundJob = (authedState.jobs || []).find((j) => j.jobId === dashJobId);
            assert.ok(foundJob, `Host-authed /api/state.jobs missing ${dashJobId}: ${JSON.stringify(authedState.jobs)}`);
            assert.equal(foundJob.status, 'running');
            assert.equal(foundJob.title, 'dashboard-live-cancel-job');
            assert.equal(foundJob.agyConversationId, TEST_CONV_ID);

            // Archiving/deleting session with active job via Dashboard API -> 409 ERR_SESSION_HAS_ACTIVE_JOB
            const dashArchBusy = await fetch(`${authedBaseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authedHeaders },
              body: JSON.stringify({ action: 'archive', sessionId: dashSid }),
            });
            assert.equal(dashArchBusy.status, 409);
            assert.equal((await dashArchBusy.json()).errorCode, 'ERR_SESSION_HAS_ACTIVE_JOB');

            // cancel-job validation error mappings: missing jobId -> 400, unknown -> 404
            const missCancel = await fetch(`${authedBaseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authedHeaders },
              body: JSON.stringify({ action: 'cancel-job' }),
            });
            assert.equal(missCancel.status, 400);
            assert.equal((await missCancel.json()).errorCode, 'ERR_MISSING_JOB_ID');

            const notFoundCancel = await fetch(`${authedBaseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authedHeaders },
              body: JSON.stringify({ action: 'cancel-job', jobId: 'job_missing_404_test' }),
            });
            assert.equal(notFoundCancel.status, 404);
            assert.equal((await notFoundCancel.json()).errorCode, 'ERR_JOB_NOT_FOUND');

            // Host-authenticated cancel-job -> 200, kills child, removes from active jobs!
            const okCancel = await fetch(`${authedBaseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authedHeaders },
              body: JSON.stringify({ action: 'cancel-job', jobId: dashJobId, conversationId: TEST_CONV_ID }),
            });
            assert.equal(okCancel.status, 200);
            const okCancelJson = await okCancel.json();
            assert.equal(okCancelJson.ok, true);
            assert.equal(okCancelJson.action, 'cancel-job');
            assert.equal(okCancelJson.result?.status, 'cancelled');
            assert.equal(
              (okCancelJson.state?.jobs || []).some((j) => j.jobId === dashJobId),
              false,
              'Cancelled job should no longer appear in active Dashboard jobs list',
            );
            assert.ok(await waitForCondition(() => !isProcessAlivePid(dashChildPid), 5000, 30));

            // Completed job -> cancel-job returns 409 ERR_JOB_ALREADY_TERMINAL, and /api/session separates unattributedChanges
            const attrRun = await dashMcp.callTool('codex_run', {
              cwd: dashWs,
              sandbox: 'workspace-write',
              title: 'dashboard-attr-session',
              agyConversationId: TEST_CONV_ID,
              prompt: makeMockPrompt({
                eventWrites: [{ path: 'clean-event.js', content: 'export const ok = true;\n', kind: 'add' }],
                shellWrites: [{ path: 'unattr-shell.txt', content: 'shell-secret\n' }],
                finalMessage: 'DASH_ATTR_OK',
              }),
            });
            assert.equal(attrRun.data.ok, true);
            createdJobIds.push(attrRun.data.jobId);
            createdSids.push(attrRun.data.sessionId);

            const termCancel = await fetch(`${authedBaseUrl}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authedHeaders },
              body: JSON.stringify({ action: 'cancel-job', jobId: attrRun.data.jobId }),
            });
            assert.equal(termCancel.status, 409);
            assert.equal((await termCancel.json()).errorCode, 'ERR_JOB_ALREADY_TERMINAL');

            const sessDetailRes = await fetch(
              `${authedBaseUrl}/api/session?id=${encodeURIComponent(attrRun.data.sessionId)}`,
              { headers: authedHeaders },
            );
            assert.equal(sessDetailRes.status, 200);
            const sessDetail = await sessDetailRes.json();
            assert.deepEqual((sessDetail.filesTouched || []).map((f) => f.path), ['clean-event.js']);
            assert.deepEqual((sessDetail.unattributedChanges || []).map((f) => f.path), ['unattr-shell.txt']);
            assert.equal(sessDetail.unattributedChangesCount, 1);

            // /api/file-diff permits clean-event.js (200) and BLOCKS unattr-shell.txt (403, not in filesTouched!)
            assert.equal(
              (
                await fetch(
                  `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(attrRun.data.sessionId)}&path=clean-event.js`,
                  { headers: authedHeaders },
                )
              ).status,
              200,
            );
            assert.equal(
              (
                await fetch(
                  `${authedBaseUrl}/api/file-diff?sessionId=${encodeURIComponent(attrRun.data.sessionId)}&path=unattr-shell.txt`,
                  { headers: authedHeaders },
                )
              ).status,
              403,
            );
          } finally {
            try { fs.writeFileSync(dashRel, 'cleanup', 'utf8'); } catch {}
            await dashMcp.stop();
            for (const jid of createdJobIds) {
              try { fs.rmSync(path.join(ISOLATED_DATA_DIR, 'jobs', `${jid}.json`), { force: true }); } catch {}
            }
            for (const sid of createdSids) {
              try { lib.deleteBindingFile(sid); } catch {}
            }
          }
          return `host-authed state.jobs & cancel-job (200/400/404/409) OK, archive active -> 409, session unattributedChanges separated (file-diff 403), standalone jobs=[] & cancel-job 403`;
        }

        // In --live mode, test Dashboard jobs & cancel-job via isolated mock API server without mutating real plugin_data
        let liveMockJobs = [
          {
            jobId: 'job_live_dash_1',
            sessionId: null,
            title: 'mock-live-job',
            status: 'running',
            cwd: REPO_ROOT,
            sandbox: 'workspace-write',
            startedAt: new Date().toISOString(),
            elapsedMs: 1200,
            lastEvent: 'thread.started',
            agyConversationId: TEST_CONV_ID,
            agyRootConversationId: TEST_CONV_ID,
          },
        ];
        const mockDashApi = {
          getActiveDashboardState: () => ({
            currentConversationId: TEST_CONV_ID,
            currentSessions: [],
            agyGroups: [],
            stats: { totalAlive: 0, runningCount: 0, currentCount: 0, agyGroupCount: 0, totalFilesTouched: 0 },
            setupStatus: { ready: true, reasonCode: null },
          }),
          listDashboardJobs: () => liveMockJobs,
          cancelCodexJob: async (jid) => {
            if (jid !== 'job_live_dash_1') return { ok: false, errorCode: 'ERR_JOB_NOT_FOUND', error: 'not found' };
            liveMockJobs = [];
            return { ok: true, jobId: jid, status: 'cancelled' };
          },
        };
        const liveStand = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '', api: mockDashApi });
        const liveAuthed = await dashMod.createDashboardServer({
          port: 0,
          hostEnvToken: 'live-dash-host-secret',
          api: mockDashApi,
        });
        try {
          const stS = await (await fetch(`${liveStand.origin}/api/state`, { headers: { 'X-Sidecar-Token': liveStand.token } })).json();
          assert.deepEqual(stS.jobs, []);
          const cS = await fetch(`${liveStand.origin}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': liveStand.token },
            body: JSON.stringify({ action: 'cancel-job', jobId: 'job_live_dash_1' }),
          });
          assert.equal(cS.status, 403);
          assert.equal((await cS.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

          const stA = await (await fetch(`${liveAuthed.origin}/api/state`, { headers: { 'X-Sidecar-Token': liveAuthed.token } })).json();
          assert.equal(stA.jobs.length, 1);
          const cA = await fetch(`${liveAuthed.origin}/api/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': liveAuthed.token },
            body: JSON.stringify({ action: 'cancel-job', jobId: 'job_live_dash_1' }),
          });
          assert.equal(cA.status, 200);
          assert.deepEqual((await cA.json()).state.jobs, []);
        } finally {
          await liveStand.close();
          await liveAuthed.close();
        }
        return `--live isolated mock Dashboard server verified state.jobs, cancel-job 200, standalone jobs=[] & 403`;
      });

      await runCheck(
        '11.LocalAgyMeta',
        'Offline local AGY metadata (SQLite + .pbtxt + brain/), binding self-heal & transcript parser',
        async () => {
          const { DatabaseSync } = await import('node:sqlite');
          const tmpAgyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-agy-meta-'));
          tempDirsToClean.push(tmpAgyDir);

          const rootA = '11111111-2222-4333-8444-555555555555';
          const subA = '22222222-2222-4333-8444-555555555555';
          const swarmA = '33333333-2222-4333-8444-555555555555';
          const convC = '44444444-2222-4333-8444-555555555555';

          // Build local conversation_summaries.db
          const db = new DatabaseSync(path.join(tmpAgyDir, 'conversation_summaries.db'));
          try {
            db.exec(`CREATE TABLE conversation_summaries (
              conversation_id TEXT PRIMARY KEY,
              title TEXT NOT NULL DEFAULT "",
              parent_conversation_id TEXT NOT NULL DEFAULT "",
              nesting_depth INTEGER NOT NULL DEFAULT 0,
              agent_name TEXT NOT NULL DEFAULT "",
              status TEXT NOT NULL DEFAULT "",
              killed NUMERIC NOT NULL DEFAULT 0,
              last_modified_time TEXT NOT NULL DEFAULT ""
            )`);
            const ins = db.prepare(
              `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            ins.run(rootA, 'Real SQLite Title A', '', 0, '', 'CASCADE_RUN_STATUS_RUNNING', 0, '2026-12-07 02:00:00');
            ins.run(subA, '', rootA, 1, 'self', 'CASCADE_RUN_STATUS_IDLE', 0, '2026-12-07 02:05:00');
            ins.run(swarmA, '', rootA, 1, 'probe-a', 'CASCADE_RUN_STATUS_IDLE', 0, '2026-12-07 02:06:00');
          } finally {
            db.close();
          }

          // Build .pbtxt fallback for convC (no space after colon + escaped quote)
          fs.mkdirSync(path.join(tmpAgyDir, 'annotations'), { recursive: true });
          fs.writeFileSync(
            path.join(tmpAgyDir, 'annotations', `${convC}.pbtxt`),
            'title:"Pbtxt \\"Real\\" Title C"  pinned:true\n',
            'utf8',
          );

          // Build brain/ swarm roster, subagent descriptor & transcript.jsonl
          const rootSys = path.join(tmpAgyDir, 'brain', rootA, '.system_generated');
          fs.mkdirSync(path.join(rootSys, 'swarm'), { recursive: true });
          fs.mkdirSync(path.join(rootSys, 'subagents'), { recursive: true });
          fs.writeFileSync(
            path.join(rootSys, 'swarm', 'members.json'),
            JSON.stringify({ members: { 'probe-a': { conversation_id: swarmA, role: 'worker', phase: 'RUNNING' } } }),
            'utf8',
          );
          fs.writeFileSync(
            path.join(rootSys, 'subagents', `${subA}.json`),
            JSON.stringify({
              conversationId: subA,
              subagentDescriptor: { typeName: 'self', role: 'Subagent Probe' },
              state: 'SUBAGENT_STATE_ALIVE',
            }),
            'utf8',
          );
          const subLogsDir = path.join(tmpAgyDir, 'brain', subA, '.system_generated', 'logs');
          fs.mkdirSync(subLogsDir, { recursive: true });
          fs.writeFileSync(
            path.join(subLogsDir, 'transcript.jsonl'),
            [
              JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-07T02:04:00Z', content: '<USER_REQUEST>\nSay 1\n</USER_REQUEST>' }),
              JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:04:05Z', model: 'gemini', tool_calls: [{ name: 'call_mcp_tool', arguments: { ToolName: 'codex_run' } }] }),
              JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:04:10Z', model: 'gemini', content: 'Done: 1' }),
              JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR', error: 'Sample tool error' }),
            ].join('\n') + '\n',
            'utf8',
          );

          const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
          const prevAgyDir = process.env.CODEX_HUB_AGY_DATA_DIR;
          const legacySid = '01a24f01-0000-7000-8000-000000000001';
          try {
            delete process.env.ANTIGRAVITY_LS_ADDRESS;
            process.env.CODEX_HUB_AGY_DATA_DIR = tmpAgyDir;
            lib.clearAgyLocalMetadataCache();

            const subMeta = await lib.resolveAgyConversationMeta(subA);
            assert.equal(subMeta.rootConversationId, rootA);
            assert.equal(subMeta.callerKind, 'subagent');
            assert.equal(subMeta.callerRole, 'Subagent Probe');
            assert.equal(subMeta.title, 'Real SQLite Title A');

            const swarmMeta = await lib.resolveAgyConversationMeta(swarmA);
            assert.equal(swarmMeta.rootConversationId, rootA);
            assert.equal(swarmMeta.callerKind, 'swarm');
            assert.equal(swarmMeta.callerRole, 'probe-a');
            assert.equal(swarmMeta.title, 'Real SQLite Title A');

            const cMeta = await lib.resolveAgyConversationMeta(convC);
            assert.equal(cMeta.callerKind, 'main');
            assert.equal(cMeta.title, 'Pbtxt "Real" Title C');

            // Legacy binding self-heal on Dashboard read (stale manual title + wrong rootId + missing callerKind)
            lib.saveBindingAtomic({
              sessionId: legacySid,
              title: 'Legacy Subagent Binding',
              cwd: REPO_ROOT,
              sandbox: 'read-only',
              agyConversationId: subA,
              agyRootConversationId: subA,
              agyConversationTitle: 'Stale Wrong Manual Title',
              running: true,
              runningPid: process.pid,
              leaseExpiresAtMs: Date.now() + 60000,
              archived: false,
              deleted: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              turns: [],
              filesTouched: [],
            });

            const state = lib.getActiveDashboardState(rootA);
            const healedGroup = state.agyGroups.find((g) => g.agyConversationId === rootA);
            assert.ok(healedGroup, 'expected legacy subagent binding to fold under rootA');
            assert.equal(healedGroup.agyConversationTitle, 'Real SQLite Title A');
            assert.equal(healedGroup.subagentCount, 1);
            const healedSess = healedGroup.sessions.find((s) => s.sessionId === legacySid);
            assert.ok(healedSess);
            assert.equal(healedSess.agyCallerKind, 'subagent');
            assert.equal(healedSess.agyCallerRole, 'Subagent Probe');
            assert.ok(state.currentSessions.some((s) => s.sessionId === legacySid));

            // Transcript parser + path traversal guard
            const badTr = lib.getAgyConversationTranscript('../../evil');
            assert.equal(badTr.ok, false);
            assert.equal(badTr.status, 400);

            const tr = lib.getAgyConversationTranscript(subA);
            assert.equal(tr.ok, true);
            assert.equal(tr.rootTitle, 'Real SQLite Title A');
            assert.equal(tr.callerKind, 'subagent');
            assert.equal(tr.callerRole, 'Subagent Probe');
            assert.equal(tr.hasTranscript, true);
            assert.equal(tr.entries.length, 4);
            assert.equal(tr.entries[0].role, 'user');
            assert.equal(tr.entries[0].text, 'Say 1');
            assert.equal(tr.entries[1].role, 'tool');
            assert.equal(tr.entries[2].role, 'assistant');
            assert.equal(tr.entries[3].role, 'error');
            assert.ok(tr.relatedConversations.some((r) => r.conversationId === rootA && r.callerKind === 'main'));
            assert.ok(tr.relatedConversations.some((r) => r.conversationId === swarmA && r.callerKind === 'swarm' && r.callerRole === 'probe-a'));
          } finally {
            try { lib.deleteBindingFile(legacySid); } catch {}
            if (prevLs !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
            if (prevAgyDir !== undefined) process.env.CODEX_HUB_AGY_DATA_DIR = prevAgyDir;
            else delete process.env.CODEX_HUB_AGY_DATA_DIR;
            lib.clearAgyLocalMetadataCache();
          }
          return `SQLite + .pbtxt + brain/ offline metadata, legacy binding self-heal & transcript parser verified`;
        },
      );

      await runCheck(
        '12.AgyConvApiAndCli',
        'Dashboard /api/agy-conversation auth/validation, collapsible UI contracts & codex-ctl Swarm CLI flags',
        async () => {
          const validConv = '55555555-2222-4333-8444-555555555555';
          const mockApi = {
            getAgyConversationTranscript: (id) => {
              if (id !== validConv) return { ok: false, status: 400, error: 'Invalid Antigravity conversation ID' };
              return {
                ok: true,
                conversationId: validConv,
                rootConversationId: validConv,
                title: 'Mock AGY Conv',
                rootTitle: 'Mock AGY Conv',
                callerKind: 'main',
                callerRole: '',
                conversationUri: `conversation://${validConv}`,
                hasTranscript: true,
                entries: [{ stepIndex: 0, role: 'user', label: '用户', text: 'hello' }],
                relatedConversations: [],
              };
            },
          };
          const standSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '', api: mockApi });
          const authSrv = await dashMod.createDashboardServer({
            port: 0,
            hostEnvToken: 'agy-conv-api-secret',
            api: mockApi,
          });
          try {
            const rStand = await fetch(`${standSrv.origin}/api/agy-conversation?id=${validConv}`, {
              headers: { 'X-Sidecar-Token': standSrv.token },
            });
            assert.equal(rStand.status, 403);
            assert.equal((await rStand.json()).errorCode, 'ERR_HOST_AUTH_REQUIRED');

            const rBad = await fetch(`${authSrv.origin}/api/agy-conversation?id=..%2Fevil`, {
              headers: { 'X-Sidecar-Token': authSrv.token },
            });
            assert.equal(rBad.status, 400);

            const rOk = await fetch(`${authSrv.origin}/api/agy-conversation?id=${validConv}`, {
              headers: { 'X-Sidecar-Token': authSrv.token },
            });
            assert.equal(rOk.status, 200);
            const jOk = await rOk.json();
            assert.equal(jOk.ok, true);
            assert.equal(jOk.title, 'Mock AGY Conv');
            assert.equal(jOk.entries.length, 1);
          } finally {
            await standSrv.close();
            await authSrv.close();
          }

          // codex-ctl CLI supports wait & --wait-seconds for /swarm workers
          const helpOut = execFileSync(
            process.execPath,
            [path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs'), '--help'],
            { encoding: 'utf8' },
          );
          assert.match(helpOut, /\bwait <jobId\.\.\.>/);
          assert.match(helpOut, /--wait-seconds/);

          const waitHelpOut = execFileSync(
            process.execPath,
            [path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs'), 'wait', '--help'],
            { encoding: 'utf8' },
          );
          assert.match(waitHelpOut, /codex-ctl/);

          // Verify Dashboard HTML contains collapsible accordion, pop-up unread notification, vivid caller badges, non-gray cache, and split AGY viewer
          const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'index.html'), 'utf8');
          for (const token of [
            'data-toggle-group',
            'hidden="until-found"',
            'detectCollapsedGroupCompletions',
            'group-notif-pill',
            'data-open-agy-conv',
            '/api/agy-conversation?id=',
            'agy-switcher',
            '--ch-cache-low',
            '--ch-cache-cold',
            'id="i-swarm"',
            'id="i-bot"',
          ]) {
            assert.ok(html.includes(token), `index.html missing expected feature token: ${token}`);
          }

          return `/api/agy-conversation (403/400/200), codex-ctl wait/--wait-seconds & Dashboard UI contracts verified`;
        },
      );

      await runCheck(
        '13.AdversarialHardening',
        'Fault-injection hardening: 3-state identity, kill verify (Win+POSIX), remote cancel, strict ledger, maint guard, Git probe, async snap, mem GC & attribution',
        async () => {
          const jobsDir = path.join(ISOLATED_DATA_DIR, 'jobs');
          fs.mkdirSync(jobsDir, { recursive: true });
          const cleanupFiles = [];
          try {
            // (#1) 3-state identity: live owner + empty startTime lookup MUST NOT transition to orphaned/lost
            assert.equal(
              lib.evaluateProcessIdentity(4242, 'winft:100', new Map(), { isPidAlive: () => true }),
              'unverified',
            );
            assert.equal(
              lib.evaluateProcessIdentity(4242, 'winft:100', new Map([[4242, 'winft:100']]), { isPidAlive: () => true }),
              'matched',
            );
            assert.equal(
              lib.evaluateProcessIdentity(4242, 'winft:100', new Map([[4242, 'winft:200']]), { isPidAlive: () => true }),
              'mismatched',
            );
            assert.equal(
              lib.evaluateProcessIdentity(4242, 'winft:100', new Map(), { isPidAlive: () => false }),
              'dead',
            );

            const jUnvOwner = 'job_adv_unverified_owner_1';
            const jUnvOwnerPath = path.join(jobsDir, `${jUnvOwner}.json`);
            cleanupFiles.push(jUnvOwnerPath);
            fs.writeFileSync(
              jUnvOwnerPath,
              JSON.stringify({
                jobId: jUnvOwner,
                status: 'running',
                title: 'unverified-owner',
                cwd: REPO_ROOT,
                worktreeRoot: REPO_ROOT,
                sandbox: 'workspace-write',
                isWriter: true,
                pid: 88881,
                pidStartTime: 'winft:1000',
                ownerPid: 77771,
                ownerStartTime: 'winft:900',
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                revision: 3,
              }),
              'utf8',
            );
            const recUnv = lib.reconcileActiveJobs({
              cleanupExpired: false,
              onlyJobIds: [jUnvOwner],
              isPidAlive: (p) => p === 77771 || p === 88881,
              getProcessStartTimes: () => new Map(), // simulate PowerShell lookup timeout!
            });
            assert.equal(recUnv.activeJobs.length, 1);
            assert.equal(recUnv.activeJobs[0].status, 'running');
            assert.equal(JSON.parse(fs.readFileSync(jUnvOwnerPath, 'utf8')).revision, 3);
            fs.rmSync(jUnvOwnerPath, { force: true });

            // (#2) Dead owner + live child with pidStartTime: null -> orphaned (NO ±30s backfill!)
            const jNoStart = 'job_adv_no_start_1';
            const jNoStartPath = path.join(jobsDir, `${jNoStart}.json`);
            cleanupFiles.push(jNoStartPath);
            fs.writeFileSync(
              jNoStartPath,
              JSON.stringify({
                jobId: jNoStart,
                status: 'running',
                title: 'no-pid-start-time',
                cwd: REPO_ROOT,
                worktreeRoot: REPO_ROOT,
                sandbox: 'workspace-write',
                isWriter: true,
                pid: 88882,
                pidStartTime: null,
                ownerPid: 77772,
                ownerStartTime: 'winft:900',
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                revision: 1,
              }),
              'utf8',
            );
            const recNoStart = lib.reconcileActiveJobs({
              cleanupExpired: false,
              onlyJobIds: [jNoStart],
              isPidAlive: (p) => p === 88882, // owner 77772 dead, child 88882 alive
              getProcessStartTimes: () => new Map([[88882, `winft:${BigInt(Date.now()) * 10000n + 116444736000000000n}`]]),
            });
            assert.equal(recNoStart.activeJobs.length, 1);
            assert.equal(recNoStart.activeJobs[0].status, 'orphaned');
            const noStartDisk = JSON.parse(fs.readFileSync(jNoStartPath, 'utf8'));
            assert.equal(noStartDisk.pidStartTime, null, 'MUST NOT backfill pidStartTime via ±30s heuristic');
            assert.equal(noStartDisk.identityUnverified, true);
            fs.rmSync(jNoStartPath, { force: true });

            // (#3) Windows killProcessTreeByPid verification: failure + alive -> ERR_KILL_UNVERIFIED; taskkill fail + root-only exit -> ERR_KILL_TREE_UNVERIFIED
            const winStillAlive = lib.killProcessTreeByPid(91001, 'winft:555', {
              platform: 'win32',
              isPidAlive: () => true,
              getProcessStartTime: () => 'winft:555',
              spawnSync: () => ({ status: 1, error: null }),
              processKill: () => {},
              sleepSync: () => {},
              winWaitMs: 1,
              winFallbackWaitMs: 1,
            });
            assert.equal(winStillAlive.ok, false);
            assert.equal(winStillAlive.errorCode, 'ERR_KILL_UNVERIFIED');

            let rootAliveFlag = true;
            const winRootOnly = lib.killProcessTreeByPid(91002, 'winft:556', {
              platform: 'win32',
              isPidAlive: () => rootAliveFlag,
              getProcessStartTime: () => 'winft:556',
              spawnSync: () => ({ status: 1, error: new Error('access denied') }),
              processKill: () => {
                rootAliveFlag = false;
              },
              sleepSync: () => {},
              winWaitMs: 1,
              winFallbackWaitMs: 1,
            });
            assert.equal(winRootOnly.ok, false);
            assert.equal(winRootOnly.rootExitedOnly, true);
            assert.equal(winRootOnly.errorCode, 'ERR_KILL_TREE_UNVERIFIED');

            // (#9) POSIX killProcessTreeByPid checks whole process group (-pid), escalating SIGKILL when leader exited but descendant stayed alive
            let groupAlive = true;
            const posixSignals = [];
            const posixRes = lib.killProcessTreeByPid(91003, 'posix:Mon Dec  7 00:00:00 2026', {
              platform: 'linux',
              isPidAlive: () => posixSignals.length === 0, // leader exits immediately after SIGTERM
              isProcessGroupAlive: () => groupAlive,
              getProcessStartTime: () => 'posix:Mon Dec  7 00:00:00 2026',
              processKill: (target, sig) => {
                posixSignals.push(`${target}:${sig}`);
                if (target === -91003 && sig === 'SIGKILL') groupAlive = false;
              },
              sleepSync: () => {},
              posixTermWaitMs: 1,
              posixKillWaitMs: 1,
            });
            assert.equal(posixRes.ok, true);
            assert.ok(posixSignals.includes('-91003:SIGTERM'));
            assert.ok(posixSignals.includes('-91003:SIGKILL'), 'POSIX MUST escalate SIGKILL to -pid when descendant survives leader');

            // (#5) Remote cancel on starting job (pid: null) with live unresponsive owner -> records cancelRequestedAt, returns ERR_CANCEL_PENDING (does NOT release lock!)
            const jStartRemote = 'job_adv_remote_starting_1';
            const jStartRemotePath = path.join(jobsDir, `${jStartRemote}.json`);
            cleanupFiles.push(jStartRemotePath);
            fs.writeFileSync(
              jStartRemotePath,
              JSON.stringify({
                jobId: jStartRemote,
                status: 'starting',
                title: 'remote-starting',
                cwd: REPO_ROOT,
                worktreeRoot: REPO_ROOT,
                sandbox: 'workspace-write',
                isWriter: true,
                pid: null,
                pidStartTime: null,
                ownerPid: 77773,
                ownerStartTime: 'winft:777',
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                revision: 1,
              }),
              'utf8',
            );
            const pendingCancel = await lib.cancelCodexJob(jStartRemote, {
              isPidAlive: (p) => p === 77773,
              getProcessStartTimes: () => new Map([[77773, 'winft:777']]),
              remoteCancelWaitMs: 150,
            });
            assert.equal(pendingCancel.ok, false);
            assert.equal(pendingCancel.errorCode, 'ERR_CANCEL_PENDING');
            const afterPendingDisk = JSON.parse(fs.readFileSync(jStartRemotePath, 'utf8'));
            assert.equal(afterPendingDisk.status, 'starting', 'Remote cancel MUST NOT forge cancelled while owner is alive');
            assert.ok(afterPendingDisk.cancelRequestedAt, 'Remote cancel MUST persist cancelRequestedAt');
            fs.rmSync(jStartRemotePath, { force: true });

            // (#6) Strict ledger read refuses admission on corrupt job JSON
            const corruptPath = path.join(jobsDir, 'job_adv_corrupt_1.json');
            cleanupFiles.push(corruptPath);
            fs.writeFileSync(corruptPath, '{corrupt json', 'utf8');
            let threwStrict = false;
            try {
              lib.loadAllJobsStrict();
            } catch (e) {
              threwStrict = e?.code === 'ERR_LEDGER_UNREADABLE';
            }
            assert.equal(threwStrict, true, 'loadAllJobsStrict MUST throw ERR_LEDGER_UNREADABLE on corrupt job file');
            fs.rmSync(corruptPath, { force: true });

            // (#7) SQLite OS admission mutex works and initializes .admission.sqlite
            const mutexVal = lib.withAdmissionLock(() => 'os-mutex-ok');
            assert.equal(mutexVal, 'os-mutex-ok');
            assert.ok(fs.existsSync(lib.ADMISSION_DB_PATH), 'Expected OS-locked .admission.sqlite to exist');

            // (#8) Session maintenance marker blocks concurrent resume while archive/delete is active
            const maintSid = '01a24f09-0000-7000-8000-000000000009';
            const maintFile = path.join(jobsDir, `.maint-${maintSid}.json`);
            cleanupFiles.push(maintFile);
            lib.saveBindingAtomic({
              sessionId: maintSid,
              title: 'maint-guarded',
              cwd: REPO_ROOT,
              sandbox: 'read-only',
              running: false,
              archived: false,
              deleted: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              turns: [],
              filesTouched: [],
            });
            fs.writeFileSync(
              maintFile,
              JSON.stringify({
                maintId: 'maint_test_1',
                sessionId: maintSid,
                action: 'delete',
                ownerPid: process.pid,
                ownerStartTime: lib.getCurrentProcessStartTime(),
                startedAt: new Date().toISOString(),
              }),
              'utf8',
            );
            const blockedResume = await lib.dispatchCodexResume({
              sessionId: maintSid,
              prompt: 'should be blocked by delete maintenance',
            });
            assert.equal(blockedResume.ok, false);
            assert.equal(blockedResume.errorCode, 'ERR_SESSION_BUSY');
            fs.rmSync(maintFile, { force: true });
            lib.deleteBindingFile(maintSid);

            // (#10) Git root probe distinguishes confirmed non-git from probe failure
            const nonGitRes = lib.resolvePhysicalWorktreeRootDetailed(REPO_ROOT, {
              runGitSync: () => ({ ok: false, stdout: '', stderr: 'fatal: not a git repository', exitCode: 128, errorCode: null }),
            });
            assert.equal(nonGitRes.ok, true);
            assert.equal(nonGitRes.status, 'not-git');

            const probeErrRes = lib.resolvePhysicalWorktreeRootDetailed(REPO_ROOT, {
              runGitSync: () => ({ ok: false, stdout: '', stderr: 'ETIMEDOUT', exitCode: null, errorCode: 'ETIMEDOUT' }),
            });
            assert.equal(probeErrRes.ok, false);
            assert.equal(probeErrRes.errorCode, 'ERR_GIT_ROOT_PROBE_FAILED');

            // (#11 + #12) Slow async before-snapshot does NOT block waitSeconds:0, and terminal job evicted from memory once cleaned externally
            const slowRunStart = Date.now();
            const slowRes = await lib.dispatchCodexRun(
              {
                cwd: REPO_ROOT,
                sandbox: 'read-only',
                title: 'async-slow-snap-test',
                waitSeconds: 0,
                prompt: 'noop',
              },
              {
                captureBeforeSnapshot: async () => {
                  await new Promise((r) => setTimeout(r, 350));
                  throw new Error('intentional-post-snapshot-abort');
                },
              },
            );
            const slowElapsed = Date.now() - slowRunStart;
            assert.equal(slowRes.ok, true);
            assert.ok(slowRes.jobId);
            assert.ok(slowElapsed < 280, `waitSeconds:0 MUST return before slow 350ms snapshot finishes (took ${slowElapsed}ms)`);
            const slowWait = await lib.waitCodexJobs({ jobIds: [slowRes.jobId], waitSeconds: 5 });
            assert.equal(slowWait.jobs[0].status, 'failed');
            // Remove persisted terminal file externally (#12): waitCodexJobs MUST report ERR_JOB_NOT_FOUND (no ghost memory!)
            const slowJobPath = path.join(jobsDir, `${slowRes.jobId}.json`);
            fs.rmSync(slowJobPath, { force: true });
            const ghostCheck = await lib.waitCodexJobs({ jobIds: [slowRes.jobId], waitSeconds: 0 });
            assert.equal(ghostCheck.jobs[0].errorCode, 'ERR_JOB_NOT_FOUND');

            // (#14) No file_change event + empty snapshot changes -> attribution === 'snapshot' even when sawJsonlEvents is true
            const attrClean = lib.attributeTurnFileChanges({
              effectiveCwd: REPO_ROOT,
              gitRoot: REPO_ROOT,
              eventChanges: [],
              snapshotChanges: [],
              sawFileChangeEvent: false,
              sawJsonlEvents: true,
            });
            assert.equal(attrClean.attribution, 'snapshot');
          } finally {
            for (const p of cleanupFiles) {
              try { fs.rmSync(p, { force: true }); } catch {}
            }
          }
          return `all 14 adversarial hardening paths verified (3-state identity, Win+POSIX kill verify, remote cancel pending, strict ledger, SQLite mutex, maint guard, Git probe, non-blocking snap, mem GC & attribution)`;
        },
      );

      await runCheck(
        '14.V02Features',
        'v0.2: codex_review (native + structured schema + parallel RO), fork, images, ephemeral, unarchive, latestResumable & Dashboard UI',
        async () => {
          const v02Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hub-v02-'));
          tempDirsToClean.push(v02Tmp);
          const v02Repo = path.join(v02Tmp, 'git-repo');
          const nonGitDir = path.join(v02Tmp, 'non-git');
          fs.mkdirSync(v02Repo, { recursive: true });
          fs.mkdirSync(nonGitDir, { recursive: true });
          fs.writeFileSync(path.join(v02Repo, 'app.js'), 'export const x = 1;\n', 'utf8');
          execFileSync('git', ['init', '-q'], { cwd: v02Repo });
          execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: v02Repo });
          execFileSync('git', ['config', 'user.name', 'Test'], { cwd: v02Repo });
          execFileSync('git', ['add', '.'], { cwd: v02Repo });
          execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: v02Repo });

          const imgPath = path.join(v02Tmp, 'mockup.png');
          const badTxtPath = path.join(v02Tmp, 'not-image.txt');
          fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
          fs.writeFileSync(badTxtPath, 'hello', 'utf8');

          // 1. Parameter validation guards
          assert.throws(() => lib.validateRunParams({ cwd: v02Repo, prompt: 'hi', images: [badTxtPath] }), /Unsupported image extension/);
          assert.throws(() => lib.validateRunParams({ cwd: v02Repo, prompt: 'hi', images: ['relative.png'] }), /must be absolute/);
          assert.throws(() => lib.validateResumeParams({ sessionId: '019c8e10-0000-7000-8000-000000000001', prompt: 'hi', title: 'bad' }), /only supported when fork: true/);
          assert.throws(() => lib.validateReviewParams({ cwd: v02Repo, target: { base: '--evil' } }), /Invalid Git reference/);
          assert.throws(() => lib.validateReviewParams({ cwd: v02Repo, target: { base: 'main', commit: 'abc' } }), /exactly one/);
          assert.throws(() => lib.validateArchiveParams({ sessionId: '019c8e10-0000-7000-8000-000000000001', extra: 1 }), /Unknown parameter/);

          const v02ConvId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

          // 2. Non-Git repo rejected cleanly by codex_review
          const nonGitReview = await lib.dispatchCodexReview({ cwd: nonGitDir, target: 'uncommitted' });
          assert.equal(nonGitReview.ok, false);
          assert.equal(nonGitReview.errorCode, 'ERR_NOT_GIT_REPO');

          // 3. Standard native review (ephemeral: true leaves no binding)
          const revEph = await lib.dispatchCodexReview({
            cwd: v02Repo,
            target: { base: 'main' },
            ephemeral: true,
            agyConversationId: v02ConvId,
          });
          assert.equal(revEph.ok, true);
          assert.equal(revEph.mode, 'review');
          assert.equal(revEph.ephemeral, true);
          assert.ok(revEph.finalMessage.includes('MOCK_NATIVE_REVIEW:base:main:ephemeral'));
          if (revEph.sessionId) {
            assert.equal(lib.loadBinding(revEph.sessionId), null, 'ephemeral review must not persist binding');
          }

          // 4. Structured adversarial review (focus -> --output-schema, sorted findings, persisted in detail)
          const revStruct = await lib.dispatchCodexReview({
            cwd: v02Repo,
            target: 'uncommitted',
            focus: 'check locking and concurrency',
            agyConversationId: v02ConvId,
          });
          assert.equal(revStruct.ok, true);
          assert.equal(revStruct.structured, true);
          assert.equal(revStruct.review?.verdict, 'needs-attention');
          assert.equal(revStruct.review?.findings?.length, 2);
          // Sorted critical before low
          assert.equal(revStruct.review.findings[0].severity, 'critical');
          assert.equal(revStruct.review.findings[1].severity, 'low');
          const revDetail = lib.getSessionDetail(revStruct.sessionId);
          assert.equal(revDetail?.turns?.[0]?.mode, 'review');
          assert.equal(revDetail?.turns?.[0]?.review?.verdict, 'needs-attention');
          assert.equal(revDetail?.turns?.[0]?.review?.findings?.[0]?.severity, 'critical');

          // 5. Run with images + ephemeral=false, then fork into new child session + verify latestResumable
          const parentRun = await lib.dispatchCodexRun({
            cwd: v02Repo,
            prompt: 'Inspect screenshot',
            title: 'V02 Parent Session',
            images: [imgPath],
            agyConversationId: v02ConvId,
          });
          assert.equal(parentRun.ok, true);
          assert.ok(parentRun.finalMessage.includes(':IMG:1'), 'run must forward -i image path');
          const parentDetail = lib.getSessionDetail(parentRun.sessionId);
          assert.equal(parentDetail?.turns?.[0]?.imagesCount, 1);

          const stateBeforeArch = lib.getActiveDashboardState(v02ConvId);
          assert.equal(stateBeforeArch.latestResumable?.sessionId, parentRun.sessionId);

          const forkRes = await lib.dispatchCodexResume({
            sessionId: parentRun.sessionId,
            prompt: 'Explore option B',
            fork: true,
            title: 'V02 Forked Branch',
            images: [imgPath],
          });
          assert.equal(forkRes.ok, true);
          assert.equal(forkRes.mode, 'fork');
          assert.equal(forkRes.forkedFromSessionId, parentRun.sessionId);
          assert.ok(forkRes.sessionId && forkRes.sessionId !== parentRun.sessionId);
          assert.ok(forkRes.finalMessage.includes('MOCK_FORK:' + forkRes.sessionId + ':FROM:' + parentRun.sessionId + ':IMG:1'));
          const forkDetail = lib.getSessionDetail(forkRes.sessionId);
          assert.equal(forkDetail?.forkedFromSessionId, parentRun.sessionId);
          assert.equal(forkDetail?.turns?.[0]?.mode, 'fork');
          // Parent binding remains untouched (still 1 turn)
          assert.equal(lib.getSessionDetail(parentRun.sessionId)?.turns?.length, 1);

          // 6. Archive -> shows up in archivedSessions -> unarchive restores it -> delete blocks unarchive
          const archRes = await lib.archiveCodexSession(forkRes.sessionId);
          assert.equal(archRes.ok, true);
          const stateWhileArchived = lib.getActiveDashboardState(v02ConvId);
          assert.ok(!stateWhileArchived.currentSessions.some((s) => s.sessionId === forkRes.sessionId));
          assert.ok(stateWhileArchived.archivedSessions.some((s) => s.sessionId === forkRes.sessionId));

          const unarchRes = await lib.unarchiveCodexSession(forkRes.sessionId);
          assert.equal(unarchRes.ok, true);
          assert.equal(unarchRes.unarchived, true);
          const stateAfterUnarch = lib.getActiveDashboardState(v02ConvId);
          assert.ok(stateAfterUnarch.currentSessions.some((s) => s.sessionId === forkRes.sessionId));

          // 7. Read-only codex_review runs in parallel with active write job on same worktree (no ERR_WORKTREE_BUSY)
          const holdFile = path.join(v02Tmp, 'release-writer.flag');
          const readyFile = path.join(v02Tmp, 'writer-ready.json');
          const writerJob = await lib.dispatchCodexRun({
            cwd: v02Repo,
            prompt: `MOCK_SPEC:${JSON.stringify({ readyFile, waitForFile: holdFile, maxWaitMs: 10000 })}`,
            sandbox: 'workspace-write',
            waitSeconds: 0,
            agyConversationId: v02ConvId,
          });
          assert.equal(writerJob.ok, true);
          const deadline = Date.now() + 5000;
          while (!fs.existsSync(readyFile) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          const parallelReview = await lib.dispatchCodexReview({
            cwd: v02Repo,
            target: 'uncommitted',
            ephemeral: true,
          });
          assert.equal(parallelReview.ok, true, 'read-only codex_review must run in parallel with active write job');
          fs.writeFileSync(holdFile, 'go', 'utf8');
          const waitedWriter = await lib.waitCodexJobs({ jobIds: [writerJob.jobId], mode: 'all', waitSeconds: 15 });
          assert.equal(waitedWriter.jobs[0]?.status, 'completed');

          // 8. Dashboard standalone lockdown for unarchive & archivedSessions/latestResumable + host-authed unarchive 200
          const v02StandaloneSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: '' });
          const v02HostSrv = await dashMod.createDashboardServer({ port: 0, hostEnvToken: 'v02-host-tok' });
          try {
            const stResp = await fetch(`${v02StandaloneSrv.origin}/api/state?conversationId=${encodeURIComponent(v02ConvId)}`, {
              headers: { 'X-Sidecar-Token': v02StandaloneSrv.token },
            });
            const stJson = await stResp.json();
            assert.equal(stJson.latestResumable, null);
            assert.deepEqual(stJson.archivedSessions, []);

            const unarchDeny = await fetch(`${v02StandaloneSrv.origin}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': v02StandaloneSrv.token },
              body: JSON.stringify({ action: 'unarchive', sessionId: forkRes.sessionId }),
            });
            assert.equal(unarchDeny.status, 403);

            await lib.archiveCodexSession(forkRes.sessionId);
            const unarchAllow = await fetch(`${v02HostSrv.origin}/api/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'v02-host-tok' },
              body: JSON.stringify({ action: 'unarchive', sessionId: forkRes.sessionId, conversationId: v02ConvId }),
            });
            assert.equal(unarchAllow.status, 200);
            const unarchAllowJson = await unarchAllow.json();
            assert.equal(unarchAllowJson.ok, true);
            assert.equal(unarchAllowJson.action, 'unarchive');
          } finally {
            await v02StandaloneSrv.close();
            await v02HostSrv.close();
          }

          // 8b. Also verify codex_review and codex_archive(unarchive) through live MCP stdio round-trip!
          const mcpRevRes = await mcp.callTool('codex_review', {
            cwd: v02Repo,
            target: { commit: 'HEAD' },
            ephemeral: true,
          });
          assert.equal(mcpRevRes.raw.isError, undefined);
          assert.equal(mcpRevRes.data?.ok, true);
          assert.ok(mcpRevRes.data?.finalMessage?.includes('MOCK_NATIVE_REVIEW:commit:HEAD:ephemeral'));

          // 9. Deleted session rejects unarchive with ERR_SESSION_DELETED
          const delFork = await lib.deleteCodexSession(forkRes.sessionId);
          assert.equal(delFork.ok, true);
          tempTombstonesToClean.push(forkRes.sessionId);
          const unarchDeleted = await lib.unarchiveCodexSession(forkRes.sessionId);
          assert.equal(unarchDeleted.ok, false);
          assert.equal(unarchDeleted.errorCode, 'ERR_SESSION_DELETED');

          // 10. CLI codex-ctl review --ephemeral --json & Dashboard UI contracts
          const ctlRev = execFileSync(
            process.execPath,
            [path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs'), 'review', '--cwd', v02Repo, '--commit', 'HEAD', '--ephemeral', '--json'],
            { encoding: 'utf8', env: process.env },
          );
          const ctlRevJson = JSON.parse(ctlRev);
          assert.equal(ctlRevJson.ok, true);
          assert.ok(ctlRevJson.finalMessage.includes('MOCK_NATIVE_REVIEW:commit:HEAD:ephemeral'));

          const dashHtmlV02 = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'dashboard', 'index.html'), 'utf8');
          for (const tok of ['renderReviewFindingsHtml', 'archived-sessions-drawer', 'data-action="unarchive"', 'forkedFromSessionId']) {
            assert.ok(dashHtmlV02.includes(tok), `Dashboard index.html missing v0.2 token: ${tok}`);
          }

          // Cleanup temp sessions created in this isolated check
          for (const sid of [revStruct.sessionId, parentRun.sessionId, waitedWriter.jobs[0]?.sessionId].filter(Boolean)) {
            await lib.deleteCodexSession(sid);
            tempTombstonesToClean.push(sid);
          }

          return 'codex_review (native + structured schema + parallel RO), fork, images, ephemeral, unarchive, latestResumable, standalone 403 & CLI verified';
        },
      );

      // =========================================================================
      // 15. Progressive Disclosure for codex_list (MCP & CLI)
      // =========================================================================
      await runCheck(
        '15.ProgressiveList',
        'codex_list single-level flat progressive disclosure: smart scope default, archivedCount-only default, includeArchived, limit/truncated & zero bloat',
        async () => {
          const pConvA = 'aaaa1111-1111-4111-8111-111111111111';
          const pConvB = 'bbbb2222-2222-4222-8222-222222222222';
          const sA1 = '11110000-0000-4000-8000-000000000001';
          const sA2 = '11110000-0000-4000-8000-000000000002';
          const sAArch = '11110000-0000-4000-8000-000000000003';
          const sB1 = '22220000-0000-4000-8000-000000000001';
          const sBArch = '22220000-0000-4000-8000-000000000002';
          const allIds = [sA1, sA2, sAArch, sB1, sBArch];
          const nowIso = new Date().toISOString();
          const leaseEnd = Date.now() + 60000;

          // Validation checks for new params
          assert.equal(lib.validateListParams({}).scope, 'all');
          assert.equal(lib.validateListParams({ agyConversationId: pConvA }).scope, 'current');
          assert.equal(lib.validateListParams({ agyConversationId: pConvA }).includeArchived, false);
          assert.equal(lib.validateListParams({ agyConversationId: pConvA }).limit, 20);
          assert.throws(() => lib.validateListParams({ includeArchived: 'true' }), /boolean/i);
          assert.throws(() => lib.validateListParams({ limit: 0 }), /limit/i);
          assert.throws(() => lib.validateListParams({ limit: 51 }), /limit/i);
          assert.throws(() => lib.validateListParams({ limit: '5' }), /limit/i);

          try {
            const seed = (sid, conv, convTitle, title, archived) => {
              lib.saveBindingAtomic({
                sessionId: sid,
                title,
                cwd: REPO_ROOT,
                sandbox: 'read-only',
                agyConversationId: conv,
                agyRootConversationId: conv,
                agyConversationTitle: convTitle,
                running: !archived,
                runningPid: archived ? null : process.pid,
                leaseExpiresAtMs: archived ? null : leaseEnd,
                archived,
                state: archived ? 'archived' : 'active',
                createdAt: nowIso,
                updatedAt: nowIso,
                turns: [
                  {
                    turnIndex: 1,
                    mode: 'run',
                    prompt: 'LONG_PROMPT_PREVIEW_' + 'x'.repeat(200),
                    finalMessage: 'LONG_RESPONSE_PREVIEW_' + 'y'.repeat(250),
                    exitCode: 0,
                  },
                ],
                filesTouched: [],
              });
              // Also insert native sqlite row so archivedSessions recognizes archived entries authoritatively
              const dbPath = path.join(process.env.CODEX_HOME, 'state_5.sqlite');
              const db = new DatabaseSync(dbPath);
              try {
                const nowMs = Date.now();
                const nowSec = Math.floor(nowMs / 1000);
                db.prepare(
                  `INSERT OR REPLACE INTO threads (id, rollout_path, created_at, created_at_ms, updated_at, updated_at_ms, title, cwd, sandbox_policy, tokens_used, archived, model, reasoning_effort)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'read-only', 100, ?, 'gpt-mock', 'medium')`,
                ).run(sid, path.join(process.env.CODEX_HOME, 'sessions', `${sid}.jsonl`), nowSec, nowMs, nowSec, nowMs, title, REPO_ROOT, archived ? 1 : 0);
              } finally {
                db.close();
              }
            };

            seed(sA1, pConvA, 'Conv A', 'Active A1', false);
            seed(sA2, pConvA, 'Conv A', 'Active A2', false);
            seed(sAArch, pConvA, 'Conv A', 'Archived A', true);
            seed(sB1, pConvB, 'Conv B', 'Active B1', false);
            seed(sBArch, pConvB, 'Conv B', 'Archived B', true);

            // 1. Default MCP call with agyConversationId -> scope="current", compact, no setupStatus/codexStatus/agyGroups/archivedSessions
            const mcpCur = await mcp.callTool('codex_list', { agyConversationId: pConvA });
            assert.equal(mcpCur.raw.isError, undefined);
            const dCur = mcpCur.data;
            assert.equal(dCur.ok, true);
            assert.equal(dCur.scope, 'current');
            assert.equal(typeof dCur.ready, 'boolean');
            assert.equal('setupStatus' in dCur, false, 'MCP codex_list must omit bloated setupStatus');
            assert.equal('codexStatus' in dCur, false, 'MCP codex_list must omit verbose codexStatus');
            assert.equal('agyGroups' in dCur, false, 'scope=current must not return agyGroups');
            assert.equal('archivedSessions' in dCur, false, 'default includeArchived=false must omit archivedSessions');
            assert.equal(dCur.archivedCount, 1, 'scope=current archivedCount should count only convA archives');
            assert.equal(dCur.currentSessions.length, 2);
            assert.equal(dCur.truncated, false);
            assert.equal('lastPromptPreview' in dCur.currentSessions[0], false, 'compact card must omit lastPromptPreview');
            assert.equal('lastResponsePreview' in dCur.currentSessions[0], false, 'compact card must omit lastResponsePreview');

            // 2. includeArchived=true with scope="current" expands ONLY convA archives
            const mcpCurArch = await mcp.callTool('codex_list', { agyConversationId: pConvA, includeArchived: true });
            assert.equal(mcpCurArch.data.archivedSessions.length, 1);
            assert.equal(mcpCurArch.data.archivedSessions[0].sessionId, sAArch);
            assert.equal(mcpCurArch.data.archivedTruncated, false);

            // 3. scope="all" with limit=2 -> flat single-level sessions (no duplicate currentSessions/agyGroups), truncated=true
            const mcpAllLim = await mcp.callTool('codex_list', { agyConversationId: pConvA, scope: 'all', limit: 2 });
            assert.equal(mcpAllLim.data.scope, 'all');
            assert.equal('currentSessions' in mcpAllLim.data, false, 'scope=all flat payload must not duplicate currentSessions');
            assert.equal('agyGroups' in mcpAllLim.data, false, 'scope=all flat payload must not nest agyGroups');
            assert.equal(mcpAllLim.data.sessions.length, 2);
            assert.equal(mcpAllLim.data.truncated, true);
            assert.ok(mcpAllLim.data.sessions[0].agyConversationId, 'flat all-scope items carry agyConversationId');
            assert.equal('archivedSessions' in mcpAllLim.data, false);
            assert.ok(mcpAllLim.data.archivedCount >= 2);

            // 4. Dashboard getActiveDashboardState remains 100% full & untouched
            const dashFull = lib.getActiveDashboardState(pConvA);
            assert.ok(dashFull.setupStatus && dashFull.codexStatus && Array.isArray(dashFull.agyGroups) && Array.isArray(dashFull.archivedSessions));

            // 5. CLI --include-archived --limit 1 --json works cleanly
            const ctlOut = JSON.parse(
              execFileSync(
                process.execPath,
                [path.join(REPO_ROOT, 'scripts', 'codex-ctl.mjs'), 'list', '--agy-conv', pConvA, '--include-archived', '--limit', '1', '--json'],
                { encoding: 'utf8', windowsHide: true, timeout: 10000 },
              ),
            );
            assert.equal(ctlOut.scope, 'current');
            assert.equal(ctlOut.currentSessions.length, 1);
            assert.equal(ctlOut.truncated, true);
            assert.equal(ctlOut.archivedSessions.length, 1);

            const fullBytes = Buffer.byteLength(JSON.stringify(dashFull), 'utf8');
            const compactBytes = Buffer.byteLength(JSON.stringify(dCur), 'utf8');
            const pctSaved = Math.round((1 - compactBytes / fullBytes) * 100);
            assert.ok(compactBytes < fullBytes, `Expected compact (${compactBytes}B) < full (${fullBytes}B)`);

            return `flat progressive codex_list verified: ${fullBytes}B -> ${compactBytes}B (-${pctSaved}%), smart scope, includeArchived, limit/truncated & Dashboard intact`;
          } finally {
            const dbPath = path.join(process.env.CODEX_HOME, 'state_5.sqlite');
            const db = new DatabaseSync(dbPath);
            try {
              for (const sid of allIds) {
                db.prepare('DELETE FROM threads WHERE id = ?').run(sid);
              }
            } finally {
              db.close();
            }
            for (const sid of allIds) {
              lib.deleteBindingFile(sid);
            }
          }
        },
      );
    } finally {
      for (const c of asyncSpawnedClients) {
        try { await c.stop(); } catch {}
      }
      for (const pid of asyncSpawnedProcs) {
        forceKillPidBestEffort(pid);
      }
    }
  } finally {
    for (const srv of [dashboardSrv, hostGatedSrv, revealMockSrv, onboardingMockSrv]) {
      if (srv) {
        try {
          await srv.close();
        } catch {
          // ignore
        }
      }
    }
    if (createdSessionId && !sessionDeleted) {
      try {
        await lib.deleteCodexSession(createdSessionId);
        lib.clearSessionTombstone(createdSessionId);
      } catch {
        // ignore
      }
    }
    for (const tid of tempTombstonesToClean) {
      try {
        lib.clearSessionTombstone(tid);
      } catch {
        // ignore
      }
    }
    for (const client of [mcp, mcpFraming]) {
      if (client) {
        try {
          await client.stop();
        } catch {
          // ignore
        }
      }
    }
    if (fs.existsSync(SCRATCH_DIR)) {
      try {
        fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    for (const dir of [...tempDirsToClean, RUN_TMP_ROOT]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;

  console.log('\n=== Option A Final Verification Summary ===');
  console.log(`Passed: ${passed}/${results.length}, Failed: ${failed}`);
  console.log('Measured Metrics:', JSON.stringify(metrics, null, 2));

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal verifier error:', err?.stack || err);
  process.exit(1);
});
