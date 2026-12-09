import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

export const DATA_DIR =
  typeof process.env.CODEX_HUB_DATA_DIR === 'string' && process.env.CODEX_HUB_DATA_DIR.trim()
    ? path.resolve(process.env.CODEX_HUB_DATA_DIR.trim())
    : path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-hub');
export const BINDINGS_DIR = path.join(DATA_DIR, 'bindings');
export const LOCKS_DIR = path.join(BINDINGS_DIR, '.locks');
export const TOMBSTONES_DIR = path.join(BINDINGS_DIR, '.tombstones');
export const JOBS_DIR = path.join(DATA_DIR, 'jobs');
export const ADMISSION_LOCK_PATH = path.join(JOBS_DIR, '.admission.lock');
export const ADMISSION_DB_PATH = path.join(JOBS_DIR, '.admission.sqlite');
export const CODEX_HOME = process.env.CODEX_HOME
  ? path.resolve(process.env.CODEX_HOME)
  : path.join(os.homedir(), '.codex');

export const SESSION_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
export const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,80}$/;

export const ALLOWED_SANDBOXES = new Set([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
export const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
export const ALLOWED_LIST_SCOPES = new Set(['all', 'current']);
export const ALLOWED_WAIT_MODES = new Set(['any', 'all']);
export const MIN_TIMEOUT_MS = 5_000;
export const TIMEOUT_UNLIMITED_MS = 0;
export const MAX_TIMEOUT_MS = 1_200_000;
const BUILTIN_DEFAULT_TIMEOUT_MS = 1_200_000;
const DEFAULT_TIMEOUT_ENV = 'CODEX_HUB_DEFAULT_TIMEOUT_MS';

function resolveDefaultTimeoutMs() {
  const raw = process.env[DEFAULT_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return BUILTIN_DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (
    !Number.isInteger(parsed) ||
    parsed < TIMEOUT_UNLIMITED_MS ||
    parsed > MAX_TIMEOUT_MS ||
    (parsed !== TIMEOUT_UNLIMITED_MS && parsed < MIN_TIMEOUT_MS)
  ) {
    console.error(
      `[codex-hub] Ignoring invalid ${DEFAULT_TIMEOUT_ENV}="${raw}" ` +
        `(expected 0 for unlimited, or ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}); ` +
        `using ${BUILTIN_DEFAULT_TIMEOUT_MS}.`,
    );
    return BUILTIN_DEFAULT_TIMEOUT_MS;
  }
  return parsed;
}

export const DEFAULT_TIMEOUT_MS = resolveDefaultTimeoutMs();
export const MIN_WAIT_SECONDS = 0;
export const MAX_WAIT_SECONDS = 120;
export const DEFAULT_WAIT_SECONDS = 60;
export const MAX_CONCURRENT_JOBS = 3;
export const JOB_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;
export const ACTIVE_JOB_STATUSES = new Set(['starting', 'running', 'orphaned']);
export const TERMINAL_JOB_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'lost',
]);
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGES_PER_TURN = 8;
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
export const ALLOWED_REVIEW_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);

const REVIEW_SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

export const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'findings', 'next_steps'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'needs-attention'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'severity',
          'title',
          'body',
          'file',
          'line_start',
          'line_end',
          'confidence',
          'recommendation',
        ],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          title: { type: 'string' },
          body: { type: 'string' },
          file: { type: 'string' },
          line_start: { type: 'integer' },
          line_end: { type: 'integer' },
          confidence: { type: 'number' },
          recommendation: { type: 'string' },
        },
      },
    },
    next_steps: {
      type: 'array',
      items: { type: 'string' },
    },
  },
};

const EXCLUDED_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'target',
  '__pycache__',
  '.venv',
]);

const MAX_WALK_FILES = 5000;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_ROLLOUT_READ_BYTES = 32 * 1024 * 1024;
const ROLLOUT_TRUNCATED_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_ROLLOUT_MSG_CHARS = 16000;
const MAX_JSONL_LINE_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 32768;
const MAX_SHIM_BYTES = 16 * 1024;
const KILL_GRACE_MS = 3000;
const LEASE_GRACE_MS = 60_000;
const SQLITE_RETRY_DELAYS_MS = [25, 60, 120];
const MAX_ROLLOUT_CACHE_ENTRIES = 32;
const ENV_STATUS_CACHE_TTL_MS = 5000;
const OAUTH_LOGIN_TIMEOUT_MS = 300_000;
const MAX_CONFIG_TOML_BYTES = 512 * 1024;
const CONFIG_MODEL_RE = /^[a-zA-Z0-9._:-]{1,80}$/;

const INJECTED_USER_PREFIXES = [
  '# AGENTS.md',
  '<environment_context>',
  '<permissions',
  '<external_codex_apps',
  '<app-context>',
  '<INSTRUCTIONS>',
  '<collaboration_mode>',
  '<developer_instructions>',
  '<turn_aborted>',
];

let cachedResolvedBinary = null;
let cachedEnvCodexBin = undefined;
const lastKnownGoodNativeByPath = new Map();
const rolloutCache = new Map();
const activeProcesses = new Set();
const envStatusCache = new Map();
const inMemoryJobs = new Map();
const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(100);
const pidStartTimeCache = new Map();
const PID_START_TIME_CACHE_TTL_MS = 1000;
let cachedCurrentProcessStartTime = null;
let currentProcessStartTimePromise = null;
let activeOAuthLogin = null;

function getEffectiveCodexHome(override) {
  if (typeof override === 'string' && override.trim()) {
    return path.resolve(override.trim());
  }
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim()) {
    return path.resolve(process.env.CODEX_HOME.trim());
  }
  return path.join(os.homedir(), '.codex');
}

export function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId);
}

function assertValidSessionId(sessionId) {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid Codex sessionId: ${String(sessionId)}`);
  }
}

function stripWinLongPrefix(p) {
  if (typeof p !== 'string') return '';
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function normalizeDisplayPath(p) {
  const stripped = stripWinLongPrefix(p);
  return stripped ? path.resolve(stripped) : '';
}

function normalizePathForCompare(p) {
  const resolved = normalizeDisplayPath(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toPosixRel(rel) {
  return rel.split(path.sep).join('/');
}

function normalizeRelPathKey(rel) {
  let clean = String(rel || '').trim().replace(/\\/g, '/');
  while (clean.startsWith('./')) clean = clean.slice(2);
  clean = clean.replace(/\/+/g, '/');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

const SLEEP_WAIT_ARRAY =
  typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function'
    ? new Int32Array(new SharedArrayBuffer(4))
    : null;

function sleepSyncMs(ms) {
  const duration = Math.max(1, Math.trunc(Number(ms) || 1));
  if (SLEEP_WAIT_ARRAY) {
    try {
      Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, duration);
      return;
    } catch {
      // fallback below
    }
  }
  const until = Date.now() + duration;
  while (Date.now() < until) {
    // brief bounded sync backoff for lock contention
  }
}

export function atomicRenameWithRetry(srcPath, destPath, options = {}) {
  const maxAttempts = Math.max(1, Math.trunc(Number(options.maxAttempts) || 5));
  const delayMs =
    options.delayMs !== undefined ? Math.max(0, Number(options.delayMs) || 0) : 50;
  const renameFn = typeof options.renameSync === 'function' ? options.renameSync : fs.renameSync;
  const sleepFn = typeof options.sleepSync === 'function' ? options.sleepSync : sleepSyncMs;

  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameFn(srcPath, destPath);
      return { ok: true, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (
        attempt + 1 < maxAttempts &&
        (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ) {
        if (delayMs > 0) {
          sleepFn(delayMs);
        }
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export function writeJsonAtomic(targetPath, data, options = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const writeOpts = options.mode !== undefined ? { encoding: 'utf8', mode: options.mode } : 'utf8';
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), writeOpts);
  try {
    atomicRenameWithRetry(tmpPath, targetPath, options);
    return data;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function isGuiCodexExe(filePath) {
  if (!filePath) return false;
  return /[\\/]app[\\/]Codex\.exe$/.test(filePath);
}

function isBatchScript(filePath) {
  return Boolean(filePath && /\.(cmd|bat)$/i.test(filePath));
}

function isCmdExePath(filePath) {
  return Boolean(filePath && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(filePath));
}

function parseVersionTuple(name) {
  const m = String(name).match(/_(\d+(?:\.\d+)+)_/);
  if (!m) return [0];
  return m[1].split('.').map((n) => Number.parseInt(n, 10) || 0);
}

function compareVersionDesc(a, b) {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] || 0) - (va[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b).localeCompare(String(a));
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function safeFileExists(p) {
  const st = safeStat(p);
  return Boolean(st && st.isFile());
}

function isPathInsideOrEqual(rootDir, targetPath) {
  const normRoot = normalizePathForCompare(rootDir);
  const normTarget = normalizePathForCompare(targetPath);
  if (normTarget === normRoot) return true;
  const rel = path.relative(normRoot, normTarget);
  return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isPathInsideRoot(rootDir, targetPath) {
  const normRoot = normalizePathForCompare(rootDir);
  const normTarget = normalizePathForCompare(targetPath);
  if (normTarget === normRoot) return false;
  const rel = path.relative(normRoot, normTarget);
  if (!rel || rel === '..') return false;
  if (rel.startsWith('..' + path.sep) || rel.startsWith('../')) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

const HELPER_EXE_RE = /(?:^|[\\/])(?:node|npm|npx|bun|deno|pwsh|powershell|cmd|sh|bash)\.exe$/i;
const CODEX_EXE_BASENAME_RE = /^codex\.exe$/i;
const CODEX_JS_ENTRY_RE =
  /(?:[\\/](?:@openai[\\/])?codex[\\/]bin[\\/][^\\/]+\.(?:mjs|cjs|js)$|[\\/]codex\.(?:mjs|cjs|js)$)/i;

/**
 * Safely inspects a Windows npm `.cmd` shim WITHOUT ever executing cmd.exe.
 * Resolves only a verified Codex `.exe` (never bare `node.exe` or helper interpreters)
 * or a verified `@openai/codex` Node `.js` entrypoint inside the shim's own directory tree.
 * Returns null if the shim cannot be statically verified.
 */
function resolveSafeNpmCmdShim(cmdFilePath) {
  const st = safeStat(cmdFilePath);
  if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SHIM_BYTES) return null;

  let text;
  try {
    text = fs.readFileSync(cmdFilePath, 'utf8');
  } catch {
    return null;
  }

  const shimDir = path.dirname(path.resolve(cmdFilePath));
  let realShimDir;
  try {
    realShimDir = fs.realpathSync(shimDir);
  } catch {
    return null;
  }

  // Match npm/pnpm/yarn shim references using either %dp0%\... or %~dp0\... / %~dp0...
  const matches = [...text.matchAll(/(?:%dp0%\\|%~dp0\\?)([^\r\n"%&|<>^;]+?\.(?:exe|mjs|cjs|js))/gi)];
  let verifiedJsCandidate = null;

  for (const m of matches) {
    const relTarget = m[1].trim();
    if (!relTarget || relTarget.includes('..')) continue;
    const candidate = path.resolve(shimDir, relTarget);
    if (!safeFileExists(candidate)) continue;
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(realShimDir, realTarget)) continue;
    if (
      isGuiCodexExe(realTarget) ||
      isBatchScript(realTarget) ||
      isCmdExePath(realTarget) ||
      HELPER_EXE_RE.test(realTarget)
    ) {
      continue;
    }

    if (/\.exe$/i.test(realTarget)) {
      // ONLY accept an actual codex.exe binary, never a helper interpreter like node.exe
      if (!CODEX_EXE_BASENAME_RE.test(path.basename(realTarget))) {
        continue;
      }
      return {
        path: realTarget,
        launcherPath: realTarget,
        entryArgs: [],
        launchMode: 'exe',
        isCmd: false,
      };
    }

    if (/\.(?:mjs|cjs|js)$/i.test(realTarget)) {
      if (!CODEX_JS_ENTRY_RE.test(realTarget)) {
        continue;
      }
      // Prefer bundled native Windows codex.exe under vendor/ if present
      const pkgDir = path.dirname(path.dirname(realTarget));
      const vendorCandidates = [
        path.join(pkgDir, 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'),
        path.join(pkgDir, 'vendor', 'aarch64-pc-windows-msvc', 'codex', 'codex.exe'),
      ];
      for (const vc of vendorCandidates) {
        if (safeFileExists(vc)) {
          try {
            const realVc = fs.realpathSync(vc);
            if (
              !isGuiCodexExe(realVc) &&
              CODEX_EXE_BASENAME_RE.test(path.basename(realVc)) &&
              isPathInsideRoot(realShimDir, realVc)
            ) {
              return {
                path: realVc,
                launcherPath: realVc,
                entryArgs: [],
                launchMode: 'exe',
                isCmd: false,
              };
            }
          } catch {
            // ignore
          }
        }
      }

      if (!verifiedJsCandidate) {
        verifiedJsCandidate = {
          path: realTarget,
          launcherPath: process.execPath,
          entryArgs: [realTarget],
          launchMode: 'node',
          isCmd: false,
        };
      }
    }
  }

  return verifiedJsCandidate;
}

function validateDirectExecutable(candidate) {
  if (!candidate || isGuiCodexExe(candidate) || isBatchScript(candidate) || isCmdExePath(candidate)) {
    return null;
  }
  if (!safeFileExists(candidate)) return null;
  let realPath;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (isGuiCodexExe(realPath) || isBatchScript(realPath) || isCmdExePath(realPath)) {
    return null;
  }
  if (process.platform === 'win32') {
    if (!/\.exe$/i.test(realPath)) return null;
  } else {
    try {
      fs.accessSync(realPath, fs.constants.X_OK);
    } catch {
      return null;
    }
  }
  return {
    path: realPath,
    launcherPath: realPath,
    entryArgs: [],
    launchMode: 'exe',
    isCmd: false,
  };
}

function findInPath() {
  const rawPath = process.env.PATH || process.env.Path || '';
  if (!rawPath) return null;
  // P2 CLI scan hygiene: skip empty or relative PATH directories (prevents CWD hijacking)
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter((d) => Boolean(d) && path.isAbsolute(d));

  if (process.platform === 'win32') {
    // Pass 1: strongly prefer native codex.exe on PATH
    for (const dir of dirs) {
      try {
        const exeCandidate = path.join(dir, 'codex.exe');
        const verified = validateDirectExecutable(exeCandidate);
        if (verified) {
          return { ...verified, source: 'path' };
        }
      } catch {
        // continue scanning remaining PATH dirs
      }
    }
    // Pass 2: safely resolve verified npm codex.cmd shim without cmd.exe
    for (const dir of dirs) {
      try {
        const cmdCandidate = path.join(dir, 'codex.cmd');
        if (safeFileExists(cmdCandidate)) {
          const resolved = resolveSafeNpmCmdShim(cmdCandidate);
          if (resolved) {
            return { ...resolved, source: 'path-shim-resolved' };
          }
        }
      } catch {
        // continue scanning remaining PATH dirs
      }
    }
    return null;
  }

  for (const dir of dirs) {
    try {
      const candidate = path.join(dir, 'codex');
      const verified = validateDirectExecutable(candidate);
      if (verified) {
        return { ...verified, source: 'path' };
      }
    } catch {
      // continue scanning remaining PATH dirs
    }
  }
  return null;
}

function getTrustedWindowsSystemTool(relSegments) {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(sysRoot, ...relSegments);
}

function findInWindowsApps() {
  if (process.platform !== 'win32') return null;

  const winAppsRoot = path.join(
    process.env.ProgramFiles || 'C:\\Program Files',
    'WindowsApps',
  );
  const regExe = getTrustedWindowsSystemTool(['System32', 'reg.exe']);
  const psExe = getTrustedWindowsSystemTool([
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  ]);
  const candidates = [];

  try {
    const entries = fs.readdirSync(winAppsRoot);
    for (const entry of entries) {
      if (/^OpenAI\.Codex_/i.test(entry)) {
        candidates.push({
          pkgName: entry,
          exePath: path.join(winAppsRoot, entry, 'app', 'resources', 'codex.exe'),
        });
      }
    }
  } catch {
    // Expected EPERM on Windows 11 default WindowsApps ACL
  }

  if (candidates.length === 0 && safeFileExists(regExe)) {
    try {
      const out = execFileSync(
        regExe,
        [
          'query',
          'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages',
          '/f',
          'OpenAI.Codex_',
          '/k',
        ],
        {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('HKEY_')) continue;
        const pkgName = trimmed.slice(trimmed.lastIndexOf('\\') + 1);
        if (!/^OpenAI\.Codex_/i.test(pkgName)) continue;
        let exePath = path.join(winAppsRoot, pkgName, 'app', 'resources', 'codex.exe');
        if (!safeFileExists(exePath)) {
          try {
            const valOut = execFileSync(regExe, ['query', trimmed, '/v', 'PackageRootFolder'], {
              encoding: 'utf8',
              timeout: 2000,
              windowsHide: true,
              shell: false,
              stdio: ['ignore', 'pipe', 'ignore'],
            });
            const m = valOut.match(/PackageRootFolder\s+REG_\w+\s+(.+)/i);
            if (m && m[1]) {
              exePath = path.join(m[1].trim(), 'app', 'resources', 'codex.exe');
            }
          } catch {
            // ignore
          }
        }
        candidates.push({ pkgName, exePath });
      }
    } catch {
      // ignore
    }
  }

  if (candidates.length === 0 && safeFileExists(psExe)) {
    try {
      const out = execFileSync(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation)",
        ],
        {
          encoding: 'utf8',
          timeout: 6000,
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      for (const line of out.split(/\r?\n/)) {
        const loc = line.trim();
        if (!loc) continue;
        candidates.push({
          pkgName: path.basename(loc),
          exePath: path.join(loc, 'app', 'resources', 'codex.exe'),
        });
      }
    } catch {
      // ignore
    }
  }

  candidates.sort((a, b) => compareVersionDesc(a.pkgName, b.pkgName));
  for (const c of candidates) {
    const verified = validateDirectExecutable(c.exePath);
    if (verified) {
      return { ...verified, source: 'windowsapps' };
    }
  }
  return null;
}

function findInStandardUserDirs() {
  const home = os.homedir();
  const dirs = [];

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    dirs.push(
      path.join(appData, 'npm'),
      path.join(localAppData, 'Volta', 'bin'),
      path.join(home, '.bun', 'bin'),
    );
  } else if (process.platform === 'darwin') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else {
    dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'));
  }

  if (process.platform === 'win32') {
    // Pass 1: native codex.exe in standard user install dirs
    for (const dir of dirs) {
      const verified = validateDirectExecutable(path.join(dir, 'codex.exe'));
      if (verified) return { ...verified, source: 'user-install-dir' };
    }
    // Pass 2: verified npm/volta/bun .cmd shim resolved statically without cmd.exe
    for (const dir of dirs) {
      const cmdPath = path.join(dir, 'codex.cmd');
      if (safeFileExists(cmdPath)) {
        const resolved = resolveSafeNpmCmdShim(cmdPath);
        if (resolved) return { ...resolved, source: 'user-install-dir-shim' };
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const verified = validateDirectExecutable(path.join(dir, 'codex'));
    if (verified) return { ...verified, source: 'user-install-dir' };
  }
  return null;
}

export function resolveCodexCliBinary(options = {}) {
  const envBin = process.env.CODEX_BIN ? process.env.CODEX_BIN.trim() : '';
  if (
    !options.noCache &&
    cachedResolvedBinary &&
    cachedEnvCodexBin === envBin &&
    cachedResolvedBinary.path &&
    safeFileExists(cachedResolvedBinary.path)
  ) {
    return { ...cachedResolvedBinary, entryArgs: [...(cachedResolvedBinary.entryArgs || [])] };
  }

  cachedEnvCodexBin = envBin;

  if (envBin) {
    const resolvedEnv = path.resolve(envBin);
    if (isBatchScript(resolvedEnv)) {
      const shimResolved = resolveSafeNpmCmdShim(resolvedEnv);
      if (shimResolved) {
        cachedResolvedBinary = { ...shimResolved, source: 'env-shim-resolved' };
        return { ...cachedResolvedBinary, entryArgs: [...cachedResolvedBinary.entryArgs] };
      }
      // Explicitly refuse unverified batch scripts when CODEX_BIN points to .cmd/.bat
      cachedResolvedBinary = null;
      return {
        path: null,
        launcherPath: null,
        entryArgs: [],
        launchMode: null,
        source: 'rejected-batch-shim',
        isCmd: false,
        error: `Refusing to execute Windows batch script via cmd.exe: ${resolvedEnv}`,
      };
    }

    const verifiedEnv = validateDirectExecutable(resolvedEnv);
    if (verifiedEnv) {
      cachedResolvedBinary = { ...verifiedEnv, source: 'env' };
      return { ...cachedResolvedBinary, entryArgs: [] };
    }
  }

  const fromPath = findInPath();
  if (fromPath) {
    cachedResolvedBinary = fromPath;
    return { ...cachedResolvedBinary, entryArgs: [...(cachedResolvedBinary.entryArgs || [])] };
  }

  const fromWinApps = findInWindowsApps();
  if (fromWinApps) {
    cachedResolvedBinary = fromWinApps;
    return { ...cachedResolvedBinary, entryArgs: [] };
  }

  const fromUserDirs = findInStandardUserDirs();
  if (fromUserDirs) {
    cachedResolvedBinary = fromUserDirs;
    return { ...cachedResolvedBinary, entryArgs: [...(cachedResolvedBinary.entryArgs || [])] };
  }

  cachedResolvedBinary = null;
  return {
    path: null,
    launcherPath: null,
    entryArgs: [],
    launchMode: null,
    source: 'not-found',
    isCmd: false,
  };
}

function assertSafeLaunchBinary(bin) {
  if (!bin || !bin.path) {
    throw new Error(
      bin?.error ||
        'Unable to locate headless codex CLI binary. Set CODEX_BIN to a verified .exe, install codex on PATH, or install OpenAI Codex Windows app.',
    );
  }
  const launcher = bin.launcherPath || bin.path;
  if (
    bin.isCmd ||
    isBatchScript(bin.path) ||
    isBatchScript(launcher) ||
    isCmdExePath(launcher) ||
    isGuiCodexExe(bin.path) ||
    isGuiCodexExe(launcher)
  ) {
    throw new Error(`Refusing unsafe Codex launcher: ${launcher}`);
  }
  if (!path.isAbsolute(launcher) || !safeFileExists(launcher)) {
    throw new Error(`Codex launcher binary does not exist: ${launcher}`);
  }
  return {
    launcher,
    entryArgs: Array.isArray(bin.entryArgs) ? bin.entryArgs : [],
  };
}

function requireCodexCliBinary() {
  const bin = resolveCodexCliBinary();
  assertSafeLaunchBinary(bin);
  return bin;
}

function spawnCodexProcess(bin, args, options = {}) {
  const { launcher, entryArgs } = assertSafeLaunchBinary(bin);
  const spawnOpts = {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    windowsHide: true,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
  };
  return spawn(launcher, [...entryArgs, ...args], spawnOpts);
}

function execCodexSync(bin, args, timeoutMs = 15000, options = {}) {
  const { launcher, entryArgs } = assertSafeLaunchBinary(bin);
  const start = performance.now();
  const res = spawnSync(launcher, [...entryArgs, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
    env: options.env || process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const durationMs = Math.round(performance.now() - start);
  const stdout = String(res.stdout || '').trim();
  const stderr = String(res.stderr || (res.error ? res.error.message : '') || '').trim();
  const exitCode = typeof res.status === 'number' ? res.status : 1;
  return {
    ok: !res.error && exitCode === 0,
    exitCode,
    stdout,
    stderr,
    durationMs,
  };
}

/**
 * Kills the entire child process tree cleanly:
 * - Windows: invokes `taskkill.exe /F /T /PID <pid>` BEFORE killing parent so descendant processes
 *   cannot detach/orphan before the tree walk completes.
 * - POSIX: signals the detached process group `-pid` with SIGTERM, then SIGKILL.
 */
function killProcessTree(child) {
  if (!child) return;
  const pid = child.pid;

  if (process.platform === 'win32') {
    if (pid) {
      try {
        const taskkill = path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'taskkill.exe',
        );
        spawnSync(safeFileExists(taskkill) ? taskkill : 'taskkill.exe', ['/F', '/T', '/PID', String(pid)], {
          timeout: 2500,
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
        });
      } catch {
        // fallback below
      }
    }
    try {
      if (!child.killed) child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  if (pid) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 1500).unref();
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

function normalizeStartTimeToken(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/\s+/g, ' ');
}

function startTimesMatch(actual, expected) {
  const a = normalizeStartTimeToken(actual);
  const e = normalizeStartTimeToken(expected);
  return Boolean(a && e && a === e);
}

function parseStartTimeToEpochMs(startTimeStr) {
  const s = normalizeStartTimeToken(startTimeStr);
  if (!s) return null;
  if (s.startsWith('winft:')) {
    const raw = s.slice(6);
    if (!/^\d+$/.test(raw)) return null;
    try {
      const ft = BigInt(raw);
      const epochDiffTicks = 116444736000000000n;
      if (ft < epochDiffTicks) return null;
      return Number((ft - epochDiffTicks) / 10000n);
    } catch {
      return null;
    }
  }
  if (s.startsWith('posix:')) {
    const parsed = Date.parse(s.slice(6));
    return Number.isFinite(parsed) ? parsed : null;
  }
  const isoParsed = Date.parse(s);
  return Number.isFinite(isoParsed) ? isoParsed : null;
}

function parseWinStartTimeOutput(stdout) {
  const map = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const m = /^(\d+):(\d+)$/.exec(rawLine.trim());
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(pid) && pid > 0) {
      map.set(pid, `winft:${m[2]}`);
    }
  }
  return map;
}

function parsePosixPsOutput(stdout) {
  const map = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(rawLine);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(pid) && pid > 0 && m[2]) {
      map.set(pid, `posix:${m[2].replace(/\s+/g, ' ')}`);
    }
  }
  return map;
}

function buildWinStartTimePsArgs(pids) {
  const pidList = pids.join(',');
  const psCmd =
    `foreach ($p in @(Get-Process -Id ${pidList} -ErrorAction SilentlyContinue)) { ` +
    `try { Write-Output ($p.Id.ToString() + ':' + $p.StartTime.ToFileTimeUtc().ToString()) } catch {} }`;
  return ['-NoProfile', '-NonInteractive', '-Command', psCmd];
}

export function getProcessStartTimes(pids = [], options = {}) {
  const noCache = Boolean(options.noCache);
  const nowMs = Date.now();
  const uniquePids = [
    ...new Set(
      (Array.isArray(pids) ? pids : [pids]).filter(
        (p) => Number.isSafeInteger(p) && p > 0,
      ),
    ),
  ];
  const result = new Map();
  if (uniquePids.length === 0) return result;

  const toQuery = [];
  for (const pid of uniquePids) {
    if (!noCache && pid === process.pid && cachedCurrentProcessStartTime) {
      result.set(pid, cachedCurrentProcessStartTime);
      continue;
    }
    if (!isPidAlive(pid)) {
      pidStartTimeCache.delete(pid);
      continue;
    }
    if (!noCache) {
      const cached = pidStartTimeCache.get(pid);
      if (cached && nowMs - cached.cachedAtMs < PID_START_TIME_CACHE_TTL_MS) {
        result.set(pid, cached.startTime);
        continue;
      }
    }
    toQuery.push(pid);
  }
  if (toQuery.length === 0) return result;

  const recordStartTime = (pid, st) => {
    result.set(pid, st);
    pidStartTimeCache.set(pid, { startTime: st, cachedAtMs: Date.now() });
    if (pid === process.pid) cachedCurrentProcessStartTime = st;
    if (pidStartTimeCache.size > 128) {
      const oldest = pidStartTimeCache.keys().next().value;
      if (oldest !== undefined) pidStartTimeCache.delete(oldest);
    }
  };

  if (process.platform === 'linux') {
    for (const pid of toQuery) {
      try {
        const statText = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = statText.lastIndexOf(')');
        if (rparen !== -1) {
          const fields = statText.slice(rparen + 1).trim().split(/\s+/);
          if (fields[19] && /^\d+$/.test(fields[19])) {
            recordStartTime(pid, `linux:${fields[19]}`);
          }
        }
      } catch {
        // process exited or inaccessible
      }
    }
    return result;
  }

  if (process.platform === 'win32') {
    const psExe = getTrustedWindowsSystemTool([
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ]);
    if (!safeFileExists(psExe)) return result;
    try {
      const out = execFileSync(psExe, buildWinStartTimePsArgs(toQuery), {
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const [pid, st] of parseWinStartTimeOutput(out).entries()) {
        recordStartTime(pid, st);
      }
    } catch {
      // ignore lookup failure
    }
    return result;
  }

  try {
    const out = execFileSync('ps', ['-o', 'pid=,lstart=', '-p', toQuery.join(',')], {
      encoding: 'utf8',
      timeout: 4000,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const [pid, st] of parsePosixPsOutput(out).entries()) {
      recordStartTime(pid, st);
    }
  } catch {
    // ignore lookup failure
  }
  return result;
}

export function getProcessStartTimesAsync(pids = []) {
  const uniquePids = [
    ...new Set(
      (Array.isArray(pids) ? pids : [pids]).filter(
        (p) => Number.isSafeInteger(p) && p > 0,
      ),
    ),
  ];
  const result = new Map();
  if (uniquePids.length === 0) return Promise.resolve(result);

  const toQuery = [];
  for (const pid of uniquePids) {
    if (pid === process.pid && cachedCurrentProcessStartTime) {
      result.set(pid, cachedCurrentProcessStartTime);
      continue;
    }
    if (!isPidAlive(pid)) continue;
    toQuery.push(pid);
  }
  if (toQuery.length === 0) return Promise.resolve(result);

  if (process.platform === 'linux') {
    return Promise.resolve(getProcessStartTimes(uniquePids));
  }

  if (process.platform === 'win32') {
    const psExe = getTrustedWindowsSystemTool([
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ]);
    if (!safeFileExists(psExe)) return Promise.resolve(result);
    return new Promise((resolve) => {
      execFile(
        psExe,
        buildWinStartTimePsArgs(toQuery),
        {
          encoding: 'utf8',
          timeout: 6000,
          windowsHide: true,
          shell: false,
        },
        (err, stdout) => {
          if (!err && stdout) {
            for (const [pid, st] of parseWinStartTimeOutput(stdout).entries()) {
              result.set(pid, st);
              if (pid === process.pid) cachedCurrentProcessStartTime = st;
            }
          }
          resolve(result);
        },
      );
    });
  }

  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-o', 'pid=,lstart=', '-p', toQuery.join(',')],
      { encoding: 'utf8', timeout: 4000, shell: false },
      (err, stdout) => {
        if (!err && stdout) {
          for (const [pid, st] of parsePosixPsOutput(stdout).entries()) {
            result.set(pid, st);
            if (pid === process.pid) cachedCurrentProcessStartTime = st;
          }
        }
        resolve(result);
      },
    );
  });
}

export function getProcessStartTime(pid, options = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!options.noCache && pid === process.pid && cachedCurrentProcessStartTime) {
    return cachedCurrentProcessStartTime;
  }
  const map = getProcessStartTimes([pid], options);
  return map.get(pid) || null;
}

export async function getProcessStartTimeAsync(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid === process.pid && cachedCurrentProcessStartTime) {
    return cachedCurrentProcessStartTime;
  }
  const map = await getProcessStartTimesAsync([pid]);
  return map.get(pid) || null;
}

export function getCurrentProcessStartTime() {
  if (cachedCurrentProcessStartTime) return cachedCurrentProcessStartTime;
  const st = getProcessStartTime(process.pid);
  if (st) cachedCurrentProcessStartTime = st;
  return cachedCurrentProcessStartTime;
}

export function ensureCurrentProcessStartTimeAsync() {
  if (cachedCurrentProcessStartTime) {
    return Promise.resolve(cachedCurrentProcessStartTime);
  }
  if (!currentProcessStartTimePromise) {
    currentProcessStartTimePromise = getProcessStartTimeAsync(process.pid)
      .then((st) => {
        if (st) cachedCurrentProcessStartTime = st;
        return cachedCurrentProcessStartTime;
      })
      .finally(() => {
        currentProcessStartTimePromise = null;
      });
  }
  return currentProcessStartTimePromise;
}

export function warmCurrentProcessStartTime() {
  ensureCurrentProcessStartTimeAsync().catch(() => {});
}

function isProcessGroupAlive(pgid, killFn = process.kill) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  try {
    killFn(-pgid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

/**
 * Three-state OS process identity verification (never treats lookup failures as process exit!):
 * - 'dead': PID invalid or OS confirms PID is not alive (ESRCH).
 * - 'matched': PID is alive AND actual OS start time matches expectedStartTime.
 * - 'mismatched': PID is alive AND actual OS start time definitively differs (PID reused -> target exited).
 * - 'unverified': PID is alive, but expectedStartTime is missing or OS start-time lookup failed/timed out.
 */
export function evaluateProcessIdentity(pid, expectedStartTime, startTimesMap, options = {}) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return 'dead';
  const checkAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;
  if (!checkAlive(numericPid)) return 'dead';

  const normalizedExpected = normalizeStartTimeToken(expectedStartTime);
  if (!normalizedExpected) return 'unverified';

  const actual =
    startTimesMap && typeof startTimesMap.get === 'function'
      ? startTimesMap.get(numericPid) || null
      : null;
  if (!actual) {
    // Re-check liveness: if process exited right before lookup -> 'dead'; if STILL alive -> 'unverified'!
    return checkAlive(numericPid) ? 'unverified' : 'dead';
  }
  return startTimesMatch(actual, normalizedExpected) ? 'matched' : 'mismatched';
}

/**
 * Terminates a process tree by PID AFTER strictly verifying its OS start time
 * matches `expectedStartTime`, preventing accidental kills after PID reuse, AND
 * verifying that termination actually succeeded before reporting `killed: true`.
 */
export function killProcessTreeByPid(pid, expectedStartTime, options = {}) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) {
    return {
      ok: false,
      pid: numericPid,
      killed: false,
      alreadyExited: false,
      errorCode: 'ERR_INVALID_PID',
      error: `Invalid PID: ${String(pid)}`,
    };
  }

  const normalizedExpected = normalizeStartTimeToken(expectedStartTime);
  if (!normalizedExpected) {
    return {
      ok: false,
      pid: numericPid,
      killed: false,
      alreadyExited: false,
      errorCode: 'ERR_MISSING_START_TIME',
      error: `Refusing to terminate PID ${numericPid} without expectedStartTime verification.`,
    };
  }

  const targetPlatform = typeof options.platform === 'string' ? options.platform : process.platform;
  const checkAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;
  const killFn = typeof options.processKill === 'function' ? options.processKill : process.kill;
  const checkGroupAlive =
    typeof options.isProcessGroupAlive === 'function'
      ? options.isProcessGroupAlive
      : (pgid) => isProcessGroupAlive(pgid, killFn);
  const spawnSyncFn = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const sleepFn = typeof options.sleepSync === 'function' ? options.sleepSync : sleepSyncMs;
  const getStartTimeFn =
    typeof options.getProcessStartTime === 'function'
      ? options.getProcessStartTime
      : (p) => getProcessStartTime(p, { noCache: true });

  if (!checkAlive(numericPid)) {
    return {
      ok: true,
      pid: numericPid,
      killed: false,
      alreadyExited: true,
    };
  }

  const actualStartTime = getStartTimeFn(numericPid);
  if (!actualStartTime) {
    if (!checkAlive(numericPid)) {
      return {
        ok: true,
        pid: numericPid,
        killed: false,
        alreadyExited: true,
      };
    }
    return {
      ok: false,
      pid: numericPid,
      killed: false,
      alreadyExited: false,
      errorCode: 'ERR_START_TIME_UNAVAILABLE',
      error: `Unable to verify start time for PID ${numericPid}; refusing to terminate.`,
    };
  }

  if (!startTimesMatch(actualStartTime, normalizedExpected)) {
    return {
      ok: false,
      pid: numericPid,
      killed: false,
      alreadyExited: false,
      errorCode: 'ERR_PID_START_TIME_MISMATCH',
      error: `Refusing to terminate PID ${numericPid}: process start time mismatch (possible PID reuse).`,
      expectedStartTime: normalizedExpected,
      actualStartTime,
    };
  }

  if (targetPlatform === 'win32') {
    const taskkill = getTrustedWindowsSystemTool(['System32', 'taskkill.exe']);
    let tkRes = { status: null, error: null };
    try {
      tkRes = spawnSyncFn(
        safeFileExists(taskkill) ? taskkill : 'taskkill.exe',
        ['/F', '/T', '/PID', String(numericPid)],
        {
          timeout: 5000,
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
        },
      ) || { status: null, error: new Error('taskkill returned empty result') };
    } catch (err) {
      tkRes = { status: null, error: err };
    }

    // taskkill exit 0 = terminated tree; exit 128 = process not found (exited concurrently)
    const tkTreeConfirmed =
      !tkRes.error && (tkRes.status === 0 || tkRes.status === 128);

    const waitDeadline = Date.now() + (Number(options.winWaitMs) || 800);
    while (Date.now() < waitDeadline && checkAlive(numericPid)) {
      sleepFn(30);
    }

    let rootStillAlive = checkAlive(numericPid);
    if (rootStillAlive) {
      // Re-verify start time before attempting direct root fallback kill
      const recheck = getStartTimeFn(numericPid);
      if (recheck && startTimesMatch(recheck, normalizedExpected)) {
        try {
          killFn(numericPid, 'SIGKILL');
        } catch {
          // handled by post-check below
        }
        const fbDeadline = Date.now() + (Number(options.winFallbackWaitMs) || 400);
        while (Date.now() < fbDeadline && checkAlive(numericPid)) {
          sleepFn(30);
        }
        rootStillAlive = checkAlive(numericPid);
      } else if (recheck && !startTimesMatch(recheck, normalizedExpected)) {
        // PID was reused after original process exited
        rootStillAlive = false;
      }
    }

    if (rootStillAlive) {
      return {
        ok: false,
        pid: numericPid,
        killed: false,
        alreadyExited: false,
        errorCode: 'ERR_KILL_UNVERIFIED',
        error: `Failed to confirm termination of Windows PID ${numericPid} (taskkill status=${tkRes.status}, error=${tkRes.error?.message || 'none'}).`,
      };
    }

    if (!tkTreeConfirmed) {
      return {
        ok: false,
        pid: numericPid,
        killed: false,
        alreadyExited: false,
        rootExitedOnly: true,
        errorCode: 'ERR_KILL_TREE_UNVERIFIED',
        error: `Root PID ${numericPid} exited, but Windows taskkill /T did not confirm descendant termination (status=${tkRes.status}, error=${tkRes.error?.message || 'none'}).`,
      };
    }

    return {
      ok: true,
      pid: numericPid,
      killed: true,
      alreadyExited: false,
    };
  }

  // POSIX: mirror killProcessTree detached process-group signaling AND verify whole process group exits
  let usedProcessGroup = true;
  try {
    killFn(-numericPid, 'SIGTERM');
  } catch (err) {
    if (err && err.code === 'ESRCH') {
      usedProcessGroup = false;
      try {
        killFn(numericPid, 'SIGTERM');
      } catch (innerErr) {
        if (innerErr && innerErr.code !== 'ESRCH') {
          return {
            ok: false,
            pid: numericPid,
            killed: false,
            alreadyExited: false,
            errorCode: 'ERR_KILL_UNVERIFIED',
            error: `SIGTERM failed for PID ${numericPid}: ${innerErr.message || String(innerErr)}`,
          };
        }
      }
    } else {
      return {
        ok: false,
        pid: numericPid,
        killed: false,
        alreadyExited: false,
        errorCode: 'ERR_KILL_UNVERIFIED',
        error: `SIGTERM failed for process group -${numericPid}: ${err?.message || String(err)}`,
      };
    }
  }

  const isTargetStillAlive = () =>
    usedProcessGroup ? checkGroupAlive(numericPid) || checkAlive(numericPid) : checkAlive(numericPid);

  const termDeadline = Date.now() + (Number(options.posixTermWaitMs) || 1500);
  while (Date.now() < termDeadline && isTargetStillAlive()) {
    sleepFn(40);
  }

  if (isTargetStillAlive()) {
    // If root leader is still alive, re-verify its start time before SIGKILL
    const rootAliveNow = checkAlive(numericPid);
    let safeToKill = true;
    if (rootAliveNow) {
      const recheck = getStartTimeFn(numericPid);
      if (!recheck) {
        return {
          ok: false,
          pid: numericPid,
          killed: false,
          alreadyExited: false,
          errorCode: 'ERR_START_TIME_UNAVAILABLE',
          error: `Unable to re-verify start time for PID ${numericPid} before SIGKILL.`,
        };
      }
      if (!startTimesMatch(recheck, normalizedExpected)) {
        safeToKill = false;
      }
    }

    if (safeToKill) {
      try {
        killFn(usedProcessGroup ? -numericPid : numericPid, 'SIGKILL');
      } catch (err) {
        if (usedProcessGroup && err && err.code === 'ESRCH' && checkAlive(numericPid)) {
          try {
            killFn(numericPid, 'SIGKILL');
          } catch {
            // checked below
          }
        }
      }
      const killDeadline = Date.now() + (Number(options.posixKillWaitMs) || 500);
      while (Date.now() < killDeadline && isTargetStillAlive()) {
        sleepFn(30);
      }
    }
  }

  if (isTargetStillAlive()) {
    return {
      ok: false,
      pid: numericPid,
      killed: false,
      alreadyExited: false,
      errorCode: 'ERR_KILL_UNVERIFIED',
      error: `Failed to confirm process${usedProcessGroup ? ' group' : ''} exit for PID ${numericPid}.`,
    };
  }

  return {
    ok: true,
    pid: numericPid,
    killed: true,
    alreadyExited: false,
  };
}

function registerActiveProcess(entry) {
  activeProcesses.add(entry);
  return () => {
    activeProcesses.delete(entry);
  };
}

export function getActiveProcessCount() {
  return activeProcesses.size;
}

export function cancelAllActiveProcesses(reason = 'cancelled') {
  for (const entry of [...activeProcesses]) {
    try {
      if (typeof entry.cancel === 'function') {
        entry.cancel(reason);
      } else if (entry.child) {
        killProcessTree(entry.child);
      }
    } catch {
      // ignore
    }
  }
}

export async function cancelAllActiveProcessesAsync(reason = 'cancelled', waitMs = 2000) {
  cancelAllActiveProcesses(reason);
  if (activeProcesses.size === 0) return;
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  while (activeProcesses.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
}

function execCodexAsync(bin, args, { cwd, env, timeoutMs = 30000, signal } = {}) {
  return new Promise((resolve) => {
    const start = performance.now();
    if (signal?.aborted) {
      resolve({
        ok: false,
        exitCode: 130,
        stdout: '',
        stderr: 'Process cancelled',
        durationMs: 0,
        timedOut: false,
        cancelled: true,
      });
      return;
    }
    let child;
    try {
      child = spawnCodexProcess(bin, args, {
        cwd: cwd || process.cwd(),
        env: env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: err.message,
        durationMs: Math.round(performance.now() - start),
        timedOut: false,
        cancelled: false,
      });
      return;
    }

    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killGraceTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      unregister();
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const settleOnce = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const forceTerminate = (isTimeout) => {
      if (isTimeout) timedOut = true;
      else cancelled = true;
      killProcessTree(child);
      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // ignore
          }
          const finalOut = (stdout + stdoutDec.end()).trim();
          const finalErr = (stderr + stderrDec.end()).trim();
          settleOnce({
            ok: false,
            exitCode: timedOut ? 124 : 130,
            stdout: finalOut,
            stderr: timedOut
              ? `${finalErr}\nProcess timed out after ${timeoutMs}ms`.trim()
              : `${finalErr}\nProcess cancelled`.trim(),
            durationMs: Math.round(performance.now() - start),
            timedOut,
            cancelled,
          });
        }, KILL_GRACE_MS);
        killGraceTimer.unref();
      }
    };

    const onAbort = () => forceTerminate(false);
    const unregister = registerActiveProcess({
      child,
      cancel: () => forceTerminate(false),
    });

    if (signal) {
      if (signal.aborted) {
        forceTerminate(false);
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => forceTerminate(true), timeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_STDERR_CHARS) {
        stdout += stdoutDec.write(chunk);
      }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += stderrDec.write(chunk);
      }
    });
    child.on('error', (err) => {
      settleOnce({
        ok: false,
        exitCode: 1,
        stdout: (stdout + stdoutDec.end()).trim(),
        stderr: `${stderr}${stderrDec.end()}\n${err.message}`.trim(),
        durationMs: Math.round(performance.now() - start),
        timedOut,
        cancelled,
      });
    });
    child.on('close', (code) => {
      const finalOut = (stdout + stdoutDec.end()).trim();
      const finalErr = (stderr + stderrDec.end()).trim();
      const exitCode = timedOut ? 124 : cancelled ? 130 : (typeof code === 'number' ? code : 1);
      settleOnce({
        ok: !timedOut && !cancelled && exitCode === 0,
        exitCode,
        stdout: finalOut,
        stderr: timedOut
          ? `${finalErr}\nProcess timed out after ${timeoutMs}ms`.trim()
          : cancelled
            ? `${finalErr}\nProcess cancelled`.trim()
            : finalErr,
        durationMs: Math.round(performance.now() - start),
        timedOut,
        cancelled,
      });
    });
  });
}

// ============================================================================
// Shared Strict Input Validation (MCP + CLI + Direct Library Calls)
// ============================================================================

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

function assertNoUnknownKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj || {})) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown parameter "${key}" for ${label}`);
    }
  }
}

function validateTimeoutParam(rawTimeout) {
  if (rawTimeout === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout)) {
    throw new Error(`timeoutMs must be a finite number (got ${typeof rawTimeout})`);
  }
  const intVal = Math.trunc(rawTimeout);
  if (intVal !== rawTimeout) {
    throw new Error(`timeoutMs must be an integer (got ${rawTimeout})`);
  }
  if (intVal === TIMEOUT_UNLIMITED_MS) return intVal;
  if (intVal < MIN_TIMEOUT_MS || intVal > MAX_TIMEOUT_MS) {
    throw new Error(
      `timeoutMs must be 0 (unlimited) or an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (got ${rawTimeout})`,
    );
  }
  return intVal;
}

function validatePromptParam(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('prompt must be a non-empty string');
  }
  if (prompt.includes('\0')) {
    throw new Error('prompt must not contain NUL bytes');
  }
  if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error(`prompt exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes`);
  }
  return prompt;
}

function validateOptionalString(val, name, maxLen = 512) {
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new Error(`${name} must be a string`);
  }
  if (val.includes('\0')) {
    throw new Error(`${name} must not contain NUL bytes`);
  }
  if (val.length > maxLen) {
    throw new Error(`${name} exceeds max length (${maxLen})`);
  }
  return val;
}

function validateOptionalModel(model) {
  if (model === undefined) return undefined;
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('model must be a non-empty string when provided');
  }
  const trimmed = model.trim();
  if (!SAFE_MODEL_RE.test(trimmed)) {
    throw new Error(`Invalid model identifier: ${trimmed}`);
  }
  return trimmed;
}

function validateOptionalEffort(effort) {
  if (effort === undefined) return undefined;
  if (typeof effort !== 'string' || !ALLOWED_EFFORTS.has(effort)) {
    throw new Error(
      `Invalid effort "${String(effort)}". Allowed: ${[...ALLOWED_EFFORTS].join(', ')}`,
    );
  }
  return effort;
}

function validateOptionalWaitSeconds(rawWait, { defaultValue = undefined } = {}) {
  if (rawWait === undefined) return defaultValue;
  if (typeof rawWait !== 'number' || !Number.isFinite(rawWait)) {
    throw new Error(`waitSeconds must be a finite integer (got ${typeof rawWait})`);
  }
  const intVal = Math.trunc(rawWait);
  if (intVal !== rawWait || intVal < MIN_WAIT_SECONDS || intVal > MAX_WAIT_SECONDS) {
    throw new Error(
      `waitSeconds must be an integer between ${MIN_WAIT_SECONDS} and ${MAX_WAIT_SECONDS} (got ${rawWait})`,
    );
  }
  return intVal;
}

function validateOptionalBoolean(raw, name, defaultValue = false) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw new Error(`${name} must be a boolean (got ${typeof raw}: ${JSON.stringify(raw)})`);
  }
  return raw;
}

function validateOptionalImages(rawImages, label = 'images') {
  if (rawImages === undefined) return [];
  if (!Array.isArray(rawImages)) {
    throw new Error(`${label} must be an array of absolute image file paths`);
  }
  if (rawImages.length > MAX_IMAGES_PER_TURN) {
    throw new Error(`${label} cannot contain more than ${MAX_IMAGES_PER_TURN} image files`);
  }
  const seen = new Set();
  const resolvedList = [];
  for (const rawItem of rawImages) {
    if (typeof rawItem !== 'string' || !rawItem.trim() || rawItem.includes('\0') || rawItem.length > 1024) {
      throw new Error(`Every entry in ${label} must be a valid non-empty file path string`);
    }
    const trimmed = rawItem.trim();
    if (!path.isAbsolute(trimmed)) {
      throw new Error(`Image path must be absolute: ${trimmed}`);
    }
    const resolved = path.resolve(trimmed);
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      throw new Error(
        `Unsupported image extension "${ext || '(none)'}" for ${resolved}. Allowed: ${[...ALLOWED_IMAGE_EXTS].join(', ')}`,
      );
    }
    let st;
    try {
      st = fs.statSync(resolved);
    } catch {
      throw new Error(`Image file does not exist: ${resolved}`);
    }
    if (!st.isFile()) {
      throw new Error(`Image path is not a regular file: ${resolved}`);
    }
    if (st.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image file exceeds ${MAX_IMAGE_BYTES} byte limit: ${resolved}`);
    }
    const dedupKey = normalizePathForCompare(resolved);
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      resolvedList.push(resolved);
    }
  }
  return resolvedList;
}

const GIT_REF_RE = /^[A-Za-z0-9._/~^@+-]{1,200}$/;

function validateGitRefName(raw, label) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
    throw new Error(`${label} must be a valid non-empty Git reference`);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('-') || !GIT_REF_RE.test(trimmed)) {
    throw new Error(`Invalid Git reference for ${label}: ${trimmed}`);
  }
  return trimmed;
}

function validateReviewTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === 'uncommitted') {
    return { kind: 'uncommitted' };
  }
  if (typeof rawTarget === 'string') {
    const trimmed = rawTarget.trim();
    if (trimmed === 'uncommitted') return { kind: 'uncommitted' };
    throw new Error(
      `Invalid review target "${trimmed}". Use "uncommitted", { base: "<branch>" }, or { commit: "<sha>" }`,
    );
  }
  if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
    throw new Error(
      'target must be "uncommitted", { base: "<branch>" }, or { commit: "<sha>" }',
    );
  }
  const keys = Object.keys(rawTarget).filter((k) => rawTarget[k] !== undefined);
  if (keys.length === 1 && keys[0] === 'base') {
    return { kind: 'base', base: validateGitRefName(rawTarget.base, 'target.base') };
  }
  if (keys.length === 1 && keys[0] === 'commit') {
    return { kind: 'commit', commit: validateGitRefName(rawTarget.commit, 'target.commit') };
  }
  // Idempotent acceptance of already-normalized target objects passed through internal dispatchers
  if (keys.length === 1 && keys[0] === 'kind' && rawTarget.kind === 'uncommitted') {
    return { kind: 'uncommitted' };
  }
  if (keys.length === 2 && rawTarget.kind === 'base' && rawTarget.base !== undefined) {
    return { kind: 'base', base: validateGitRefName(rawTarget.base, 'target.base') };
  }
  if (keys.length === 2 && rawTarget.kind === 'commit' && rawTarget.commit !== undefined) {
    return { kind: 'commit', commit: validateGitRefName(rawTarget.commit, 'target.commit') };
  }
  throw new Error(
    'target object must specify exactly one of { base: "<branch>" } or { commit: "<sha>" }',
  );
}

export function parseStructuredReviewOutput(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let candidate = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(candidate);
  if (fenceMatch) candidate = fenceMatch[1].trim();
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const verdict =
    parsed.verdict === 'approve' || parsed.verdict === 'needs-attention'
      ? parsed.verdict
      : null;
  if (!verdict) return null;
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const findings = [];
  for (const item of rawFindings) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const sev =
      typeof item.severity === 'string' && ALLOWED_REVIEW_SEVERITIES.has(item.severity.toLowerCase())
        ? item.severity.toLowerCase()
        : 'medium';
    const rawConf = Number(item.confidence);
    const confidence = Number.isFinite(rawConf)
      ? Math.max(0, Math.min(1, Math.round(rawConf * 100) / 100))
      : 0.5;
    const lineStart =
      typeof item.line_start === 'number' && Number.isFinite(item.line_start)
        ? Math.max(0, Math.trunc(item.line_start))
        : 0;
    const lineEnd =
      typeof item.line_end === 'number' && Number.isFinite(item.line_end)
        ? Math.max(lineStart, Math.trunc(item.line_end))
        : lineStart;
    findings.push({
      severity: sev,
      title: typeof item.title === 'string' ? item.title.trim() : '',
      body: typeof item.body === 'string' ? item.body.trim() : '',
      file: typeof item.file === 'string' ? item.file.trim() : '',
      line_start: lineStart,
      line_end: lineEnd,
      confidence,
      recommendation: typeof item.recommendation === 'string' ? item.recommendation.trim() : '',
    });
  }
  findings.sort(
    (a, b) => (REVIEW_SEVERITY_RANK[a.severity] ?? 9) - (REVIEW_SEVERITY_RANK[b.severity] ?? 9),
  );
  const nextSteps = Array.isArray(parsed.next_steps)
    ? parsed.next_steps
        .filter((s) => typeof s === 'string' && s.trim())
        .map((s) => s.trim())
        .slice(0, 30)
    : [];
  return {
    verdict,
    summary,
    findings,
    next_steps: nextSteps,
  };
}

const RUN_ALLOWED_KEYS = new Set([
  'cwd',
  'prompt',
  'title',
  'agyConversationId',
  'agyConversationTitle',
  'sandbox',
  'model',
  'effort',
  'worktree',
  'images',
  'ephemeral',
  'timeoutMs',
  'waitSeconds',
  'signal',
  'waitSignal',
]);

export function validateRunParams(raw = {}, { allowSignal = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_run arguments must be an object');
  }
  const allowed = allowSignal
    ? RUN_ALLOWED_KEYS
    : new Set([...RUN_ALLOWED_KEYS].filter((k) => k !== 'signal' && k !== 'waitSignal'));
  assertNoUnknownKeys(raw, allowed, 'codex_run');

  if (typeof raw.cwd !== 'string' || !raw.cwd.trim() || raw.cwd.includes('\0')) {
    throw new Error('cwd must be a valid non-empty directory path string');
  }
  const prompt = validatePromptParam(raw.prompt);
  const title = validateOptionalString(raw.title, 'title', 200);
  const agyConversationId = validateOptionalString(
    raw.agyConversationId,
    'agyConversationId',
    128,
  );
  const agyConversationTitle = validateOptionalString(
    raw.agyConversationTitle,
    'agyConversationTitle',
    300,
  );

  const sandbox = raw.sandbox === undefined ? 'workspace-write' : raw.sandbox;
  if (typeof sandbox !== 'string' || !ALLOWED_SANDBOXES.has(sandbox)) {
    throw new Error(
      `Invalid sandbox "${String(sandbox)}". Allowed: ${[...ALLOWED_SANDBOXES].join(', ')}`,
    );
  }

  const worktree = validateOptionalBoolean(raw.worktree, 'worktree', false);
  const ephemeral = validateOptionalBoolean(raw.ephemeral, 'ephemeral', false);
  const images = validateOptionalImages(raw.images, 'images');
  const model = validateOptionalModel(raw.model);
  const effort = validateOptionalEffort(raw.effort);
  const timeoutMs = validateTimeoutParam(raw.timeoutMs);
  const requestedWaitSeconds = validateOptionalWaitSeconds(raw.waitSeconds, {
    defaultValue: undefined,
  });
  const waitSeconds =
    requestedWaitSeconds === undefined && timeoutMs === TIMEOUT_UNLIMITED_MS
      ? 0
      : requestedWaitSeconds;

  return {
    cwd: raw.cwd.trim(),
    prompt,
    title,
    agyConversationId,
    agyConversationTitle,
    sandbox,
    model,
    effort,
    worktree,
    images,
    ephemeral,
    timeoutMs,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    ...(allowSignal && raw.signal ? { signal: raw.signal } : {}),
    ...(allowSignal && raw.waitSignal ? { waitSignal: raw.waitSignal } : {}),
  };
}

const RESUME_ALLOWED_KEYS = new Set([
  'sessionId',
  'prompt',
  'model',
  'effort',
  'images',
  'fork',
  'title',
  'worktree',
  'ephemeral',
  'timeoutMs',
  'waitSeconds',
  'signal',
  'waitSignal',
]);

export function validateResumeParams(raw = {}, { allowSignal = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_resume arguments must be an object');
  }
  const allowed = allowSignal
    ? RESUME_ALLOWED_KEYS
    : new Set([...RESUME_ALLOWED_KEYS].filter((k) => k !== 'signal' && k !== 'waitSignal'));
  assertNoUnknownKeys(raw, allowed, 'codex_resume');

  assertValidSessionId(raw.sessionId);
  const prompt = validatePromptParam(raw.prompt);
  const model = validateOptionalModel(raw.model);
  const effort = validateOptionalEffort(raw.effort);
  const images = validateOptionalImages(raw.images, 'images');
  const fork = validateOptionalBoolean(raw.fork, 'fork', false);
  const title = validateOptionalString(raw.title, 'title', 200);
  const worktree = validateOptionalBoolean(raw.worktree, 'worktree', false);
  const ephemeral = validateOptionalBoolean(raw.ephemeral, 'ephemeral', false);
  if (!fork) {
    if (raw.title !== undefined) {
      throw new Error('title on codex_resume is only supported when fork: true');
    }
    if (raw.worktree !== undefined) {
      throw new Error('worktree on codex_resume is only supported when fork: true');
    }
    if (raw.ephemeral !== undefined) {
      throw new Error('ephemeral on codex_resume is only supported when fork: true');
    }
  }
  const timeoutMs = validateTimeoutParam(raw.timeoutMs);
  const requestedWaitSeconds = validateOptionalWaitSeconds(raw.waitSeconds, {
    defaultValue: undefined,
  });
  const waitSeconds =
    requestedWaitSeconds === undefined && timeoutMs === TIMEOUT_UNLIMITED_MS
      ? 0
      : requestedWaitSeconds;

  return {
    sessionId: raw.sessionId,
    prompt,
    model,
    effort,
    images,
    fork,
    ...(fork ? { title, worktree, ephemeral } : {}),
    timeoutMs,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    ...(allowSignal && raw.signal ? { signal: raw.signal } : {}),
    ...(allowSignal && raw.waitSignal ? { waitSignal: raw.waitSignal } : {}),
  };
}

const REVIEW_ALLOWED_KEYS = new Set([
  'cwd',
  'target',
  'focus',
  'structured',
  'title',
  'ephemeral',
  'agyConversationId',
  'agyConversationTitle',
  'model',
  'effort',
  'timeoutMs',
  'waitSeconds',
  'signal',
  'waitSignal',
]);

export function validateReviewParams(raw = {}, { allowSignal = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_review arguments must be an object');
  }
  const allowed = allowSignal
    ? REVIEW_ALLOWED_KEYS
    : new Set([...REVIEW_ALLOWED_KEYS].filter((k) => k !== 'signal' && k !== 'waitSignal'));
  assertNoUnknownKeys(raw, allowed, 'codex_review');

  if (typeof raw.cwd !== 'string' || !raw.cwd.trim() || raw.cwd.includes('\0')) {
    throw new Error('cwd must be a valid non-empty directory path string');
  }
  const target = validateReviewTarget(raw.target);
  const focus = validateOptionalString(raw.focus, 'focus', 4000);
  const structured = validateOptionalBoolean(raw.structured, 'structured', Boolean(focus));
  const title = validateOptionalString(raw.title, 'title', 200);
  const ephemeral = validateOptionalBoolean(raw.ephemeral, 'ephemeral', false);
  const agyConversationId = validateOptionalString(
    raw.agyConversationId,
    'agyConversationId',
    128,
  );
  const agyConversationTitle = validateOptionalString(
    raw.agyConversationTitle,
    'agyConversationTitle',
    300,
  );
  const model = validateOptionalModel(raw.model);
  const effort = validateOptionalEffort(raw.effort);
  const timeoutMs = validateTimeoutParam(raw.timeoutMs);
  const requestedWaitSeconds = validateOptionalWaitSeconds(raw.waitSeconds, {
    defaultValue: undefined,
  });
  const waitSeconds =
    requestedWaitSeconds === undefined && timeoutMs === TIMEOUT_UNLIMITED_MS
      ? 0
      : requestedWaitSeconds;

  return {
    cwd: raw.cwd.trim(),
    target,
    focus,
    structured,
    title,
    ephemeral,
    agyConversationId,
    agyConversationTitle,
    model,
    effort,
    timeoutMs,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    ...(allowSignal && raw.signal ? { signal: raw.signal } : {}),
    ...(allowSignal && raw.waitSignal ? { waitSignal: raw.waitSignal } : {}),
  };
}

export function validateArchiveParams(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_archive arguments must be an object');
  }
  assertNoUnknownKeys(raw, new Set(['sessionId', 'unarchive']), 'codex_archive');
  assertValidSessionId(raw.sessionId);
  const unarchive = validateOptionalBoolean(raw.unarchive, 'unarchive', false);
  return { sessionId: raw.sessionId, unarchive };
}

const WAIT_ALLOWED_KEYS = new Set(['jobIds', 'mode', 'waitSeconds', 'signal']);

export function validateWaitParams(raw = {}, { allowSignal = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_wait arguments must be an object');
  }
  const allowed = allowSignal
    ? WAIT_ALLOWED_KEYS
    : new Set([...WAIT_ALLOWED_KEYS].filter((k) => k !== 'signal'));
  assertNoUnknownKeys(raw, allowed, 'codex_wait');

  if (!Array.isArray(raw.jobIds) || raw.jobIds.length === 0) {
    throw new Error('jobIds must be a non-empty array of job ID strings');
  }
  const jobIds = [];
  for (const item of raw.jobIds) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0') || item.length > 128) {
      throw new Error('Every element of jobIds must be a non-empty string');
    }
    jobIds.push(item.trim());
  }

  const mode = raw.mode === undefined ? 'any' : raw.mode;
  if (typeof mode !== 'string' || !ALLOWED_WAIT_MODES.has(mode)) {
    throw new Error(
      `Invalid mode "${String(mode)}". Allowed: ${[...ALLOWED_WAIT_MODES].join(', ')}`,
    );
  }

  const waitSeconds = validateOptionalWaitSeconds(raw.waitSeconds, {
    defaultValue: DEFAULT_WAIT_SECONDS,
  });

  return {
    jobIds,
    mode,
    waitSeconds,
    ...(allowSignal && raw.signal ? { signal: raw.signal } : {}),
  };
}

export function validateCancelParams(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_cancel arguments must be an object');
  }
  assertNoUnknownKeys(raw, new Set(['jobId']), 'codex_cancel');
  if (typeof raw.jobId !== 'string' || !raw.jobId.trim() || raw.jobId.includes('\0')) {
    throw new Error('jobId must be a non-empty string');
  }
  const jobId = raw.jobId.trim();
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid Codex jobId: ${jobId}`);
  }
  return { jobId };
}

const LIST_ALLOWED_KEYS = new Set(['agyConversationId', 'scope', 'includeArchived', 'limit']);
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;

export function validateListParams(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('codex_list arguments must be an object');
  }
  assertNoUnknownKeys(raw, LIST_ALLOWED_KEYS, 'codex_list');

  const agyConversationId = validateOptionalString(
    raw.agyConversationId,
    'agyConversationId',
    128,
  );
  const scope =
    raw.scope === undefined ? (agyConversationId ? 'current' : 'all') : raw.scope;
  if (typeof scope !== 'string' || !ALLOWED_LIST_SCOPES.has(scope)) {
    throw new Error(
      `Invalid scope "${String(scope)}". Allowed: ${[...ALLOWED_LIST_SCOPES].join(', ')}`,
    );
  }
  const includeArchived = validateOptionalBoolean(
    raw.includeArchived,
    'includeArchived',
    false,
  );
  let limit = DEFAULT_LIST_LIMIT;
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== 'number' ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > MAX_LIST_LIMIT
    ) {
      throw new Error(
        `Invalid limit "${String(raw.limit)}". Must be an integer between 1 and ${MAX_LIST_LIMIT}`,
      );
    }
    limit = raw.limit;
  }
  return { agyConversationId, scope, includeArchived, limit };
}

export function validateSessionIdOnlyParams(raw = {}, label = 'session') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} arguments must be an object`);
  }
  assertNoUnknownKeys(raw, new Set(['sessionId']), label);
  assertValidSessionId(raw.sessionId);
  return { sessionId: raw.sessionId };
}

// ============================================================================
// Doctor & Native SQLite State (Tri-State + Retry + Last-Known-Good)
// ============================================================================

function resolveStateDbPath(codexHomeOverride) {
  const effectiveHome = getEffectiveCodexHome(codexHomeOverride);
  const defaultPath = path.join(effectiveHome, 'state_5.sqlite');
  try {
    const entries = fs.readdirSync(effectiveHome);
    const matches = entries
      .map((name) => {
        const m = /^state_(\d+)\.sqlite$/i.exec(name);
        return m ? { name, ver: Number.parseInt(m[1], 10) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.ver - a.ver);
    for (const candidate of matches) {
      const full = path.join(effectiveHome, candidate.name);
      if (safeFileExists(full)) return full;
    }
  } catch {
    // ignore
  }
  return defaultPath;
}

function getLastKnownGoodNative(dbPath) {
  if (!dbPath) return null;
  return lastKnownGoodNativeByPath.get(normalizePathForCompare(dbPath)) || null;
}

const DESIRED_THREAD_COLUMNS = [
  'id',
  'rollout_path',
  'cwd',
  'title',
  'name',
  'first_user_message',
  'preview',
  'model',
  'reasoning_effort',
  'sandbox_policy',
  'tokens_used',
  'archived',
  'archived_at',
  'git_branch',
  'created_at',
  'updated_at',
  'created_at_ms',
  'updated_at_ms',
];

function isTransientSqliteLockError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('locked') ||
    msg.includes('busy') ||
    msg.includes('sqlite_busy') ||
    msg.includes('sqlite_locked') ||
    err?.code === 'EBUSY'
  );
}

/**
 * Tri-state reader for native Codex SQLite thread table:
 * Returns `{ status: 'ok' | 'unavailable' | 'incompatible', threads: Map, error: string | null, dbPath }`.
 * Opens strictly read-only with bounded lock retries and caches last-known-good snapshot.
 */
export function readNativeThreadsMap() {
  const dbPath = resolveStateDbPath();
  if (typeof DatabaseSync !== 'function') {
    return {
      status: 'unavailable',
      threads: new Map(),
      error: `node:sqlite is unavailable on Node ${process.version} (requires Node.js >= 22.13; verified on v24)`,
      dbPath,
    };
  }
  if (!safeFileExists(dbPath)) {
    return {
      status: 'unavailable',
      threads: new Map(),
      error: `Native Codex SQLite database not found: ${dbPath}`,
      dbPath,
    };
  }

  let lastErr = null;
  for (let attempt = 0; attempt <= SQLITE_RETRY_DELAYS_MS.length; attempt++) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads'")
        .get();
      if (!tableRow) {
        return {
          status: 'incompatible',
          threads: new Map(),
          error: 'Native Codex SQLite schema missing "threads" table',
          dbPath,
        };
      }

      const tableCols = new Set(
        db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name),
      );
      if (!tableCols.has('id') || !tableCols.has('archived')) {
        return {
          status: 'incompatible',
          threads: new Map(),
          error: 'Native Codex SQLite "threads" table missing required id/archived columns',
          dbPath,
        };
      }

      const selectCols = DESIRED_THREAD_COLUMNS.filter((c) => tableCols.has(c));
      const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads`).all();
      const result = new Map();
      for (const row of rows) {
        if (!row || !row.id) continue;
        const normalized = { ...row };
        if (typeof normalized.cwd === 'string') {
          normalized.cwd = stripWinLongPrefix(normalized.cwd);
        }
        if (typeof normalized.rollout_path === 'string') {
          normalized.rollout_path = stripWinLongPrefix(normalized.rollout_path);
        }
        result.set(String(row.id), normalized);
      }

      lastKnownGoodNativeByPath.set(normalizePathForCompare(dbPath), {
        threads: new Map(result),
        fetchedAtMs: Date.now(),
        dbPath,
      });
      return {
        status: 'ok',
        threads: result,
        error: null,
        dbPath,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < SQLITE_RETRY_DELAYS_MS.length && isTransientSqliteLockError(err)) {
        sleepSyncMs(SQLITE_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      break;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    status: 'unavailable',
    threads: new Map(),
    error: lastErr?.message || 'Unable to read native Codex SQLite database',
    dbPath,
  };
}

// ============================================================================
// Phase 2: Zero-Secret Config Inspection, Environment Readiness & Onboarding
// ============================================================================

function stripTomlInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#') return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseTomlScalar(rawVal) {
  const v = stripTomlInlineComment(rawVal);
  if (!v) return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
    return v.slice(1, -1);
  }
  return v;
}

export const ALLOWED_AUTH_STATUS_ENUMS = new Set([
  'logged-in-chatgpt',
  'logged-in-api-key',
  'logged-in',
  'not-logged-in',
  'unknown',
]);

function classifyLoginStatusEnum(ok, rawCombined) {
  const text = String(rawCombined || '');
  if (ok) {
    if (/chatgpt/i.test(text)) return 'logged-in-chatgpt';
    if (/api[\s_-]*key/i.test(text)) return 'logged-in-api-key';
    return 'logged-in';
  }
  if (/not\s+logged\s+in|logged\s+out|unauthenticated/i.test(text)) {
    return 'not-logged-in';
  }
  return 'unknown';
}

/**
 * Safely parses non-secret metadata from `<codexHome>/config.toml`.
 * Uses null-prototype maps (immune to __proto__/constructor pollution) and
 * NEVER returns secret tokens, bearer tokens, API keys, or raw URLs.
 */
function parseCodexConfigMetadata(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  const authFilePath = path.join(codexHome, 'auth.json');
  const hasAuthFile = safeFileExists(authFilePath);
  const emptyProviders = Object.create(null);
  const empty = {
    exists: false,
    path: configPath,
    hasAuthFile,
    model: null,
    reasoningEffort: null,
    modelProvider: null,
    activeProvider: null,
    providers: emptyProviders,
  };

  const st = safeStat(configPath);
  if (!st || !st.isFile() || st.size > MAX_CONFIG_TOML_BYTES) {
    return empty;
  }

  let content;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return empty;
  }

  let section = 'top';
  let currentProviderId = null;
  let model = null;
  let reasoningEffort = null;
  let modelProvider = null;
  const providers = Object.create(null);

  const ensureProvider = (id) => {
    if (!Object.prototype.hasOwnProperty.call(providers, id)) {
      providers[id] = {
        id,
        hasBaseUrl: false,
        requiresOpenaiAuth: null,
        hasBearerToken: false,
        envKeyName: null,
      };
    }
    return providers[id];
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      const cleanedHeader = stripTomlInlineComment(line);
      const secMatch = /^\[\s*([^\]]+?)\s*\]$/.exec(cleanedHeader);
      if (secMatch) {
        const secName = secMatch[1].trim();
        const provMatch = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9._-]+))$/.exec(
          secName,
        );
        if (provMatch) {
          section = 'provider';
          currentProviderId = provMatch[1] || provMatch[2] || provMatch[3];
          ensureProvider(currentProviderId);
        } else {
          section = 'other';
          currentProviderId = null;
        }
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = parseTomlScalar(line.slice(eqIdx + 1));

    if (section === 'top') {
      if (key === 'model' && typeof val === 'string' && val.trim()) {
        model = val.trim();
      } else if (key === 'model_reasoning_effort' && typeof val === 'string' && val.trim()) {
        reasoningEffort = val.trim();
      } else if (key === 'model_provider' && typeof val === 'string' && val.trim()) {
        modelProvider = val.trim();
      }
    } else if (section === 'provider' && currentProviderId) {
      const p = ensureProvider(currentProviderId);
      if (key === 'base_url') {
        p.hasBaseUrl = typeof val === 'string' && val.trim().length > 0;
      } else if (key === 'requires_openai_auth' && typeof val === 'boolean') {
        p.requiresOpenaiAuth = val;
      } else if (
        key === 'experimental_bearer_token' ||
        key === 'bearer_token' ||
        key === 'api_key'
      ) {
        // Boolean presence ONLY — never store the secret value
        if (typeof val === 'string' && val.trim().length > 0) {
          p.hasBearerToken = true;
        }
      } else if (key === 'env_key' && typeof val === 'string' && val.trim()) {
        // Store the environment variable NAME only — never its value
        p.envKeyName = val.trim();
      }
    }
  }

  const activeProvider =
    modelProvider && Object.prototype.hasOwnProperty.call(providers, modelProvider)
      ? { ...providers[modelProvider] }
      : null;

  return {
    exists: true,
    path: configPath,
    hasAuthFile,
    model,
    reasoningEffort,
    modelProvider,
    activeProvider,
    providers,
  };
}

function buildEnvCacheKey(codexHome, binPath, configMeta) {
  const cfgSt = safeStat(path.join(codexHome, 'config.toml'));
  const authSt = safeStat(path.join(codexHome, 'auth.json'));
  const cfgSig = cfgSt ? `${cfgSt.size}:${cfgSt.mtimeMs}` : 'none';
  const authSig = authSt ? `${authSt.size}:${authSt.mtimeMs}` : 'none';
  const hasOpenAi =
    typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim().length > 0
      ? '1'
      : '0';
  const provEnvName = configMeta?.activeProvider?.envKeyName || '';
  const hasProvEnv =
    provEnvName &&
    typeof process.env[provEnvName] === 'string' &&
    process.env[provEnvName].trim().length > 0
      ? '1'
      : '0';
  return `${normalizePathForCompare(codexHome)}|${binPath || 'none'}|${hasOpenAi}|${provEnvName}:${hasProvEnv}|${cfgSig}|${authSig}`;
}

export function inspectCodexEnvironment(options = {}) {
  const effectiveCodexHome = getEffectiveCodexHome(options.codexHome);
  const force = Boolean(options.force);
  const bin = resolveCodexCliBinary({ noCache: force });
  const configMeta = parseCodexConfigMetadata(effectiveCodexHome);
  const cacheKey = buildEnvCacheKey(effectiveCodexHome, bin.path, configMeta);

  if (!force) {
    const cached = envStatusCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAtMs < ENV_STATUS_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const checkedAt = new Date().toISOString();

  if (!bin.path) {
    const missingResult = {
      ready: false,
      reasonCode: 'CODEX_CLI_MISSING',
      authMethod: null,
      codexHome: effectiveCodexHome,
      cli: {
        found: false,
        path: null,
        source: bin.source || 'not-found',
        launchMode: null,
      },
      config: configMeta,
      auth: {
        checked: false,
        loggedIn: false,
        method: null,
        status: 'unknown',
      },
      remediation:
        'Headless codex-cli was not found. Install it via `npm install -g @openai/codex` (or install OpenAI Codex) and re-check.',
      checkedAt,
    };
    envStatusCache.set(cacheKey, { cachedAtMs: Date.now(), value: missingResult });
    return missingResult;
  }

  const cliInfo = {
    found: true,
    path: bin.path,
    source: bin.source,
    launchMode: bin.launchMode || 'exe',
  };

  let ready = false;
  let authMethod = null;
  let authStatusEnum = 'unknown';

  // 1. Custom provider in config.toml (P1-4: never mark ready if declared env_key is missing!)
  const activeProv = configMeta.activeProvider;
  const provEnvReady = Boolean(
    activeProv?.envKeyName &&
      typeof process.env[activeProv.envKeyName] === 'string' &&
      process.env[activeProv.envKeyName].trim().length > 0,
  );
  const customProviderBlocksOpenAiFallback = Boolean(
    activeProv &&
      activeProv.requiresOpenaiAuth === false &&
      activeProv.envKeyName &&
      !provEnvReady &&
      !activeProv.hasBearerToken,
  );

  if (activeProv) {
    if (activeProv.hasBearerToken === true || provEnvReady) {
      ready = true;
      authMethod = 'config-toml';
      authStatusEnum = 'logged-in-api-key';
    } else if (activeProv.requiresOpenaiAuth === false && !activeProv.envKeyName) {
      ready = true;
      authMethod = 'config-toml';
      authStatusEnum = 'logged-in';
    } else if (customProviderBlocksOpenAiFallback) {
      ready = false;
      authMethod = null;
      authStatusEnum = 'not-logged-in';
    }
  }

  // 2. OPENAI_API_KEY in environment (skipped if custom provider explicitly requires a different missing env_key)
  if (
    !ready &&
    !customProviderBlocksOpenAiFallback &&
    typeof process.env.OPENAI_API_KEY === 'string' &&
    process.env.OPENAI_API_KEY.trim().length > 0
  ) {
    ready = true;
    authMethod = 'env-api-key';
    authStatusEnum = 'logged-in-api-key';
  }

  // 3. Native `codex login status` scoped to effectiveCodexHome (P1-2: map strictly to fixed enum!)
  if (!ready && !customProviderBlocksOpenAiFallback) {
    const lRes = execCodexSync(bin, ['login', 'status'], 8000, {
      env: { ...process.env, CODEX_HOME: effectiveCodexHome },
    });
    authStatusEnum = classifyLoginStatusEnum(lRes.ok, `${lRes.stdout}\n${lRes.stderr}`);
    if (lRes.ok) {
      ready = true;
      authMethod = 'codex-login';
    }
  }

  const result = {
    ready,
    reasonCode: ready ? null : 'CODEX_AUTH_REQUIRED',
    authMethod,
    codexHome: effectiveCodexHome,
    cli: cliInfo,
    config: configMeta,
    auth: {
      checked: true,
      loggedIn: ready,
      method: authMethod,
      status: authStatusEnum,
    },
    remediation: ready
      ? null
      : customProviderBlocksOpenAiFallback
        ? `Set the configured provider environment variable (${activeProv.envKeyName}) or update config.toml.`
        : 'Run `codex login` (ChatGPT OAuth) or configure an API key via Codex Hub.',
    checkedAt,
  };

  if (envStatusCache.size >= 16) {
    const oldest = envStatusCache.keys().next().value;
    if (oldest !== undefined) envStatusCache.delete(oldest);
  }
  envStatusCache.set(cacheKey, { cachedAtMs: Date.now(), value: result });
  return result;
}

function extractValidatedHttpsUrlFromLine(line) {
  if (!line || typeof line !== 'string') return null;
  const matches = line.matchAll(/https:\/\/[^\s"'<>)\]]+/gi);
  for (const m of matches) {
    const cleaned = m[0].replace(/[.,;]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        return parsed.href;
      }
    } catch {
      // skip invalid URL token
    }
  }
  return null;
}

const onboardingQueues = new Map();

function onboardingLockPath(codexHome) {
  return path.join(path.resolve(codexHome), '.codex-hub-onboarding.lock');
}

async function acquireOnboardingFileLock(
  lockPath,
  { timeoutMs = 15000, lockTtlMs = 45000, mode = 'onboarding', failFastOnBusy = false } = {},
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const owner = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const meta = JSON.stringify({
          pid: process.pid,
          owner,
          mode,
          acquiredAtMs: Date.now(),
          expiresAtMs: Date.now() + lockTtlMs,
        });
        fs.writeFileSync(fd, meta, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      let transferred = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed?.owner === owner) {
            tryAtomicReclaimStaleLock(lockPath, owner);
          }
        } catch {
          // already removed
        }
      };
      return {
        owner,
        lockPath,
        release,
        transfer: () => {
          transferred = true;
          return { owner, lockPath, release };
        },
        isTransferred: () => transferred,
      };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        let holder = null;
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          holder = JSON.parse(raw);
          if (isLockMetadataStale(holder)) {
            tryAtomicReclaimStaleLock(lockPath, holder.owner || null);
            continue;
          }
        } catch {
          const lst = safeStat(lockPath);
          if (lst && Date.now() - lst.mtimeMs > 5000) {
            tryAtomicReclaimStaleLock(lockPath, null);
            continue;
          }
        }
        if (failFastOnBusy || holder?.mode === 'oauth') {
          const busyErr = new Error(
            holder?.mode === 'oauth'
              ? 'An OAuth login flow is currently active for this CODEX_HOME.'
              : 'Another onboarding credential operation is currently active for this CODEX_HOME.',
          );
          busyErr.code = 'ERR_ONBOARDING_BUSY';
          busyErr.holderMode = holder?.mode || 'onboarding';
          busyErr.holderPid = holder?.pid || null;
          throw busyErr;
        }
        await new Promise((r) => setTimeout(r, 35));
        continue;
      }
      throw err;
    }
  }
  const timeoutErr = new Error('Timed out waiting for Codex onboarding lock');
  timeoutErr.code = 'ERR_ONBOARDING_BUSY';
  throw timeoutErr;
}

async function withOnboardingLock(codexHome, asyncFn, opts = {}) {
  const key = normalizePathForCompare(codexHome);
  const prev = onboardingQueues.get(key) || Promise.resolve();
  let releaseQueue;
  const current = new Promise((resolve) => {
    releaseQueue = resolve;
  });
  const chained = prev.catch(() => {}).then(() => current);
  onboardingQueues.set(key, chained);

  await prev.catch(() => {});
  let fileLock = null;
  try {
    fileLock = await acquireOnboardingFileLock(onboardingLockPath(codexHome), opts);
    return await asyncFn(fileLock);
  } finally {
    if (fileLock && !fileLock.isTransferred()) fileLock.release();
    releaseQueue();
    if (onboardingQueues.get(key) === chained) {
      onboardingQueues.delete(key);
    }
  }
}

export function isOAuthLoginRunning() {
  return Boolean(activeOAuthLogin && !activeOAuthLogin.exited);
}

export async function cancelOAuthLoginAsync(timeoutMs = 2000) {
  const state = activeOAuthLogin;
  if (!state || state.exited) {
    return { cancelled: false, running: false };
  }
  try {
    killProcessTree(state.child);
  } catch {
    // ignore
  }
  const waitMs = Math.max(0, Number(timeoutMs) || 0);
  if (!state.exited && waitMs > 0 && state.exitPromise) {
    await Promise.race([
      state.exitPromise,
      new Promise((resolve) => setTimeout(resolve, waitMs)),
    ]);
  }
  if (state.exited) {
    state.releaseLeaseLock?.();
    if (activeOAuthLogin === state) {
      activeOAuthLogin = null;
    }
  }
  return { cancelled: true, exited: Boolean(state.exited) };
}

export async function startCodexOAuthLogin(options = {}) {
  const effectiveCodexHome = getEffectiveCodexHome(options.codexHome);

  if (
    activeOAuthLogin &&
    !activeOAuthLogin.exited &&
    normalizePathForCompare(activeOAuthLogin.codexHome) ===
      normalizePathForCompare(effectiveCodexHome)
  ) {
    return {
      ok: true,
      status: 'already-running',
      authUrl: activeOAuthLogin.authUrl || null,
    };
  }

  let spawnedState = null;
  let earlyResult = null;
  try {
    earlyResult = await withOnboardingLock(
      effectiveCodexHome,
      async (fileLock) => {
        if (
          activeOAuthLogin &&
          !activeOAuthLogin.exited &&
          normalizePathForCompare(activeOAuthLogin.codexHome) ===
            normalizePathForCompare(effectiveCodexHome)
        ) {
          return {
            ok: true,
            status: 'already-running',
            authUrl: activeOAuthLogin.authUrl || null,
          };
        }

        const bin = resolveCodexCliBinary();
        if (!bin.path) {
          return {
            ok: false,
            status: 400,
            errorCode: 'CODEX_CLI_MISSING',
            error: 'Headless codex-cli was not found.',
            authUrl: null,
          };
        }

        fs.mkdirSync(effectiveCodexHome, { recursive: true });

        let child;
        try {
          child = spawnCodexProcess(bin, ['login'], {
            cwd: effectiveCodexHome,
            env: { ...process.env, CODEX_HOME: effectiveCodexHome },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          return {
            ok: false,
            status: 500,
            error: `Failed to launch codex login: ${err?.message || String(err)}`,
            authUrl: null,
          };
        }

        // P1-3: Transfer per-CODEX_HOME cross-process lease lock for the entire OAuth lifecycle
        const leaseLock = fileLock.transfer();
        const onProcessExit = () => leaseLock.release();
        process.once('exit', onProcessExit);
        const releaseLeaseLock = () => {
          process.removeListener('exit', onProcessExit);
          leaseLock.release();
        };

        let resolveExit;
        const exitPromise = new Promise((resolve) => {
          resolveExit = resolve;
        });

        const state = {
          child,
          codexHome: effectiveCodexHome,
          authUrl: null,
          exited: false,
          exitCode: null,
          timer: null,
          exitPromise,
          resolveExit,
          notifyWaiter: null,
          releaseLeaseLock,
        };
        activeOAuthLogin = state;
        spawnedState = state;

        const MAX_OAUTH_LINE = 65536;
        const stdoutDec = new StringDecoder('utf8');
        const stderrDec = new StringDecoder('utf8');
        let stdoutLineBuf = '';
        let stderrLineBuf = '';

        const processCompleteLine = (line) => {
          if (state.authUrl) return;
          const url = extractValidatedHttpsUrlFromLine(line);
          if (url) {
            state.authUrl = url;
            if (typeof state.notifyWaiter === 'function') state.notifyWaiter();
          }
        };

        const feedStreamText = (streamName, text) => {
          if (!text) return;
          let buf = (streamName === 'stdout' ? stdoutLineBuf : stderrLineBuf) + text;
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const completeLine = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            processCompleteLine(completeLine);
          }
          if (buf.length > MAX_OAUTH_LINE) {
            buf = buf.slice(-4096);
          }
          if (streamName === 'stdout') stdoutLineBuf = buf;
          else stderrLineBuf = buf;
        };

        const unregister = registerActiveProcess({
          child,
          cancel: () => killProcessTree(child),
        });

        state.timer = setTimeout(() => {
          if (!state.exited) {
            killProcessTree(child);
          }
        }, OAUTH_LOGIN_TIMEOUT_MS);
        state.timer.unref();

        child.stdout?.on('data', (chunk) => feedStreamText('stdout', stdoutDec.write(chunk)));
        child.stderr?.on('data', (chunk) => feedStreamText('stderr', stderrDec.write(chunk)));

        const finishState = (code) => {
          if (state.exited) return;
          // Flush remaining decoder bytes and inspect any final line on stream close
          feedStreamText('stdout', stdoutDec.end());
          feedStreamText('stderr', stderrDec.end());
          if (stdoutLineBuf) processCompleteLine(stdoutLineBuf.replace(/\r$/, ''));
          if (stderrLineBuf) processCompleteLine(stderrLineBuf.replace(/\r$/, ''));
          state.exited = true;
          state.exitCode = typeof code === 'number' ? code : 1;
          clearTimeout(state.timer);
          unregister();
          releaseLeaseLock();
          if (activeOAuthLogin === state) activeOAuthLogin = null;
          envStatusCache.clear();
          if (typeof state.notifyWaiter === 'function') state.notifyWaiter();
          state.resolveExit();
        };

        child.on('error', () => finishState(1));
        child.on('close', (code) => finishState(code));

        return null;
      },
      {
        mode: 'oauth',
        lockTtlMs: OAUTH_LOGIN_TIMEOUT_MS + 30_000,
        failFastOnBusy: true,
      },
    );
  } catch (err) {
    if (err && err.code === 'ERR_ONBOARDING_BUSY') {
      return {
        ok: false,
        status: 409,
        errorCode: 'ERR_ONBOARDING_BUSY',
        error: err.message || 'An OAuth login or credential update is already active for this CODEX_HOME.',
        authUrl: null,
      };
    }
    throw err;
  }

  if (earlyResult) return earlyResult;
  const state = spawnedState;

  const waitMs = Math.min(1500, Math.max(50, Number(options.waitMs ?? 1500)));
  if (!state.authUrl && !state.exited) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        state.notifyWaiter = null;
        resolve();
      };
      state.notifyWaiter = finish;
      const t = setTimeout(finish, waitMs);
      t.unref();
    });
  }

  if (state.exited) {
    if (state.exitCode === 0) {
      return {
        ok: true,
        status: 'completed',
        authUrl: state.authUrl || null,
      };
    }
    return {
      ok: false,
      status: 'failed',
      exitCode: state.exitCode,
      error: `codex login exited with code ${state.exitCode}`,
      authUrl: state.authUrl || null,
    };
  }

  return {
    ok: true,
    status: 'started',
    authUrl: state.authUrl || null,
  };
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function validateOnboardingApiKey(apiKey) {
  if (typeof apiKey !== 'string') {
    return { ok: false, error: 'API key must be a non-empty string.' };
  }
  const trimmed = apiKey.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, error: 'API key must be between 1 and 512 characters.' };
  }
  if (/[\x00-\x1f\x7f]/.test(apiKey)) {
    return { ok: false, error: 'API key must not contain newlines or control characters.' };
  }
  return { ok: true, value: trimmed };
}

function validateOnboardingModel(model) {
  if (model === undefined || model === null || model === '') {
    return { ok: true, value: null };
  }
  if (typeof model !== 'string') {
    return { ok: false, error: 'Model must be a string.' };
  }
  const trimmed = model.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!CONFIG_MODEL_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'Model must match /^[a-zA-Z0-9._:-]{1,80}$/ with no whitespace or control characters.',
    };
  }
  return { ok: true, value: trimmed };
}

function validateOnboardingBaseUrl(baseUrl) {
  if (baseUrl === undefined || baseUrl === null || baseUrl === '') {
    return { ok: true, value: null };
  }
  if (typeof baseUrl !== 'string') {
    return { ok: false, error: 'Base URL must be a string.' };
  }
  if (/[\s"'\\\x00-\x1f\x7f]/.test(baseUrl)) {
    return {
      ok: false,
      error: 'Base URL must not contain whitespace, quotes, backslashes, or control characters.',
    };
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, error: 'Base URL must be a valid https:// (or loopback http://) URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Base URL protocol must be https: (or http: for loopback only).' };
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return { ok: false, error: 'Base URL must have a valid host and no embedded credentials.' };
  }
  // P1-3: Enforce HTTPS for all non-loopback hosts
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    return {
      ok: false,
      error:
        'Non-loopback Base URL must use https:// (http:// is permitted only for localhost, 127.0.0.1, or [::1]).',
    };
  }
  return { ok: true, value: baseUrl };
}

function snapshotFileFingerprint(filePath) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) {
    return { exists: false, sha256: null, size: 0, mtimeMs: 0 };
  }
  try {
    const buf = fs.readFileSync(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return { exists: true, sha256, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: true, sha256: null, size: st.size, mtimeMs: st.mtimeMs };
  }
}

function writeFileExclusiveRestricted(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    if (process.platform !== 'win32') fs.chmodSync(targetPath, 0o600);
  } catch {
    // best-effort on POSIX
  }
}

function writeFileAtomicRestricted(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      try {
        if (process.platform !== 'win32') fs.chmodSync(targetPath, 0o600);
      } catch {
        // best-effort on POSIX
      }
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  throw lastErr;
}

function runCodexLoginWithApiKey(bin, apiKey, effectiveCodexHome, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnCodexProcess(bin, ['login', '--with-api-key'], {
        cwd: effectiveCodexHome,
        env: { ...process.env, CODEX_HOME: effectiveCodexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, exitCode: 1, timedOut: false, error: err?.message || 'spawn failed' });
      return;
    }

    let timedOut = false;
    let settled = false;
    let killGraceTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      unregister();
    };

    const settleOnce = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const unregister = registerActiveProcess({
      child,
      cancel: () => killProcessTree(child),
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      killGraceTimer = setTimeout(() => {
        try {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        settleOnce({ ok: false, exitCode: 124, timedOut: true, error: 'codex login timed out' });
      }, KILL_GRACE_MS);
      killGraceTimer.unref();
    }, timeoutMs);

    // Drain stdout/stderr without retaining raw output that could ever echo sensitive data
    child.stdout?.resume();
    child.stderr?.resume();

    child.on('error', () => {
      settleOnce({ ok: false, exitCode: 1, timedOut, error: 'Failed to execute codex login' });
    });

    child.on('close', (code) => {
      const exitCode = timedOut ? 124 : (typeof code === 'number' ? code : 1);
      settleOnce({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        error: exitCode === 0 ? null : `codex login --with-api-key exited with code ${exitCode}`,
      });
    });

    try {
      child.stdin?.on('error', () => {
        // ignore EPIPE
      });
      child.stdin?.end(`${apiKey}\n`, 'utf8');
    } catch {
      // ignore
    }
  });
}

export async function configureCodexApiKey({
  apiKey,
  baseUrl,
  model,
  overwriteConfig = false,
  codexHome,
} = {}) {
  // Strict validation — NEVER echo apiKey in errors, logs, or return payloads!
  const keyCheck = validateOnboardingApiKey(apiKey);
  if (!keyCheck.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: 'ERR_INVALID_API_KEY',
      error: keyCheck.error,
      credentialsUpdated: false,
      configUpdated: false,
    };
  }
  const modelCheck = validateOnboardingModel(model);
  if (!modelCheck.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: 'ERR_INVALID_MODEL',
      error: modelCheck.error,
      credentialsUpdated: false,
      configUpdated: false,
    };
  }
  const urlCheck = validateOnboardingBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 400,
      errorCode: 'ERR_INVALID_BASE_URL',
      error: urlCheck.error,
      credentialsUpdated: false,
      configUpdated: false,
    };
  }

  const effectiveCodexHome = getEffectiveCodexHome(codexHome);
  const configPath = path.join(effectiveCodexHome, 'config.toml');

  try {
    return await withOnboardingLock(
      effectiveCodexHome,
      async () => {
        if (
          activeOAuthLogin &&
          !activeOAuthLogin.exited &&
          normalizePathForCompare(activeOAuthLogin.codexHome) ===
            normalizePathForCompare(effectiveCodexHome)
        ) {
          return {
            ok: false,
            status: 409,
            errorCode: 'ERR_ONBOARDING_BUSY',
            error: 'An OAuth login flow is currently active for this CODEX_HOME.',
            credentialsUpdated: false,
            configUpdated: false,
          };
        }

    const preFingerprint = snapshotFileFingerprint(configPath);

    // Refuse overwriting an existing config.toml when baseUrl is given and overwriteConfig !== true,
    // BEFORE running `codex login` or writing anything!
    if (urlCheck.value && preFingerprint.exists && overwriteConfig !== true) {
      return {
        ok: false,
        status: 409,
        errorCode: 'ERR_CONFIG_EXISTS',
        error: 'config.toml already exists; confirm overwrite or edit manually.',
        credentialsUpdated: false,
        configUpdated: false,
      };
    }

    const bin = resolveCodexCliBinary();
    if (!bin.path) {
      return {
        ok: false,
        status: 400,
        errorCode: 'CODEX_CLI_MISSING',
        error: 'Headless codex-cli was not found.',
        credentialsUpdated: false,
        configUpdated: false,
      };
    }

    fs.mkdirSync(effectiveCodexHome, { recursive: true });

    const loginRes = await runCodexLoginWithApiKey(bin, keyCheck.value, effectiveCodexHome, 15000);
    if (!loginRes.ok) {
      return {
        ok: false,
        status: 400,
        errorCode: 'ERR_API_KEY_LOGIN_FAILED',
        error: loginRes.error || 'codex login --with-api-key failed.',
        credentialsUpdated: false,
        configUpdated: false,
      };
    }

    // Credentials succeeded; now apply config.toml atomically under the onboarding lock
    let configUpdated = false;

    if (urlCheck.value || (modelCheck.value && !preFingerprint.exists)) {
      let tomlContent;
      if (urlCheck.value) {
        const tomlLines = ['# Configured by Codex Hub onboarding'];
        if (modelCheck.value) {
          tomlLines.push(`model = ${JSON.stringify(modelCheck.value)}`);
        }
        tomlLines.push('model_provider = "custom"');
        tomlLines.push('');
        tomlLines.push('[model_providers.custom]');
        tomlLines.push('name = "Custom OpenAI Compatible"');
        tomlLines.push(`base_url = ${JSON.stringify(urlCheck.value)}`);
        tomlLines.push('wire_api = "responses"');
        tomlLines.push('requires_openai_auth = true');
        tomlLines.push('');
        tomlContent = tomlLines.join('\n');
      } else {
        tomlContent = [
          '# Configured by Codex Hub onboarding',
          `model = ${JSON.stringify(modelCheck.value)}`,
          '',
        ].join('\n');
      }

      if (overwriteConfig !== true) {
        // Atomic kernel create-if-not-exists (flag: 'wx') — prevents TOCTOU overwrite!
        try {
          writeFileExclusiveRestricted(configPath, tomlContent);
          configUpdated = true;
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            envStatusCache.clear();
            return {
              ok: false,
              status: 409,
              errorCode: 'ERR_CONFIG_EXISTS',
              error: 'config.toml was created concurrently before write completed.',
              credentialsUpdated: true,
              configUpdated: false,
            };
          }
          throw err;
        }
      } else {
        // Compare-and-swap check against pre-login fingerprint before replacing existing config.toml
        const curFingerprint = snapshotFileFingerprint(configPath);
        const changedMidLogin =
          preFingerprint.exists !== curFingerprint.exists ||
          preFingerprint.sha256 !== curFingerprint.sha256 ||
          preFingerprint.mtimeMs !== curFingerprint.mtimeMs;
        if (changedMidLogin) {
          envStatusCache.clear();
          return {
            ok: false,
            status: 409,
            errorCode: 'ERR_CONFIG_CONCURRENT_MODIFY',
            error: 'config.toml changed concurrently during login; retry with fresh confirmation.',
            credentialsUpdated: true,
            configUpdated: false,
          };
        }
        writeFileAtomicRestricted(configPath, tomlContent);
        configUpdated = true;
      }
    }

    envStatusCache.clear();
    const setupStatus = inspectCodexEnvironment({ force: true, codexHome: effectiveCodexHome });
      return {
        ok: true,
        credentialsUpdated: true,
        configUpdated,
        setupStatus,
      };
    },
    { mode: 'api-key', timeoutMs: 15000 },
  );
  } catch (err) {
    if (err && err.code === 'ERR_ONBOARDING_BUSY') {
      return {
        ok: false,
        status: 409,
        errorCode: 'ERR_ONBOARDING_BUSY',
        error: err.message || 'An OAuth login or credential update is currently active for this CODEX_HOME.',
        credentialsUpdated: false,
        configUpdated: false,
      };
    }
    throw err;
  }
}

function checkDirectoryWritableReadOnly(targetDir) {
  let cur = path.resolve(targetDir);
  while (true) {
    const st = safeStat(cur);
    if (st) {
      if (!st.isDirectory()) {
        return { ok: false, checkedPath: cur, exists: cur === path.resolve(targetDir), error: `Not a directory: ${cur}` };
      }
      try {
        fs.accessSync(cur, fs.constants.W_OK);
        return {
          ok: true,
          checkedPath: cur,
          exists: normalizePathForCompare(cur) === normalizePathForCompare(targetDir),
          error: null,
        };
      } catch (err) {
        return {
          ok: false,
          checkedPath: cur,
          exists: normalizePathForCompare(cur) === normalizePathForCompare(targetDir),
          error: err?.message || 'Directory is not writable',
        };
      }
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      return { ok: false, checkedPath: cur, exists: false, error: 'No existing ancestor directory' };
    }
    cur = parent;
  }
}

export async function runCodexDoctor() {
  const effectiveCodexHome = getEffectiveCodexHome();
  const bin = resolveCodexCliBinary({ noCache: true });
  let version = '';
  let startupMs = null;
  let versionOk = false;
  let loginStatus = 'unknown';
  let loggedIn = false;

  if (bin.path) {
    const vRes = execCodexSync(bin, ['--version'], 10000);
    versionOk = vRes.ok;
    version = vRes.stdout || vRes.stderr;
    startupMs = vRes.durationMs;

    const lRes = execCodexSync(bin, ['login', 'status'], 10000, {
      env: { ...process.env, CODEX_HOME: effectiveCodexHome },
    });
    // P1-2: Strictly map to fixed allowlisted enum — NEVER forward raw CLI auth text!
    loginStatus = classifyLoginStatusEnum(lRes.ok, `${lRes.stdout}\n${lRes.stderr}`);
    loggedIn = lRes.ok;
  }

  const setupStatus = inspectCodexEnvironment({ force: true, codexHome: effectiveCodexHome });
  const nativeRes = readNativeThreadsMap();
  let activeThreadCount = 0;
  if (nativeRes.status === 'ok') {
    for (const row of nativeRes.threads.values()) {
      if (Number(row.archived) === 0) activeThreadCount++;
    }
  }
  const sqlite = {
    ok: nativeRes.status === 'ok',
    status: nativeRes.status,
    path: nativeRes.dbPath,
    threadCount: nativeRes.threads.size,
    activeThreadCount,
    error: nativeRes.error,
  };

  // P1-6: Strictly read-only writability check via fs.accessSync — ZERO probe file creation/deletion!
  const writeCheck = checkDirectoryWritableReadOnly(BINDINGS_DIR);
  const bindingsDir = {
    ok: writeCheck.ok,
    path: BINDINGS_DIR,
    exists: writeCheck.exists,
    checkedPath: writeCheck.checkedPath,
    error: writeCheck.error,
  };

  const ok = Boolean(
    bin.path && versionOk && (loggedIn || setupStatus.ready) && sqlite.ok && bindingsDir.ok,
  );
  return {
    ok,
    nodeVersion: process.version,
    nodeSqliteAvailable: typeof DatabaseSync === 'function',
    codex: {
      path: bin.path,
      launcherPath: bin.launcherPath,
      launchMode: bin.launchMode,
      source: bin.source,
      isCmd: false,
      version,
      startupMs,
      loginStatus,
      loggedIn,
      ...(bin.error ? { error: bin.error } : {}),
    },
    setupStatus,
    sqlite,
    bindingsDir,
    dataDir: DATA_DIR,
    codexHome: effectiveCodexHome,
  };
}

// ============================================================================
// Rollout JSONL Parsing (Bounded, Honest Truncation, mtime+size Cache)
// ============================================================================

function truncateText(text, maxChars = MAX_ROLLOUT_MSG_CHARS) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + '\n...[truncated]';
}

function computeCacheHitRate(inputTokens, cachedInputTokens) {
  const inp = Number(inputTokens) || 0;
  const cached = Number(cachedInputTokens) || 0;
  if (inp <= 0 || cached <= 0) return 0;
  return Math.min(100, Math.round((cached / inp) * 1000) / 10);
}

function makeUsageObj(inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, extra = {}) {
  const inp = Math.max(0, Number(inputTokens) || 0);
  const cached = Math.max(0, Number(cachedInputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  return {
    inputTokens: inp,
    cachedInputTokens: cached,
    outputTokens: out,
    cacheHitRate: computeCacheHitRate(inp, cached),
    ...extra,
  };
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item) continue;
    if (typeof item === 'string') parts.push(item);
    else if (typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n').trim();
}

function isInjectedUserMessage(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  return INJECTED_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function toIsoFromTimestamp(ts) {
  if (!ts) return null;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    return new Date(ms).toISOString();
  }
  return null;
}

export function parseRolloutDetails(rolloutPath) {
  const emptyUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
  };
  if (!rolloutPath || typeof rolloutPath !== 'string') {
    return {
      exists: false,
      truncated: false,
      fileSizeBytes: 0,
      turns: [],
      usage: emptyUsage,
      lastUsage: null,
      totalLines: 0,
    };
  }

  let actualPath = stripWinLongPrefix(rolloutPath);
  if (!safeFileExists(actualPath)) {
    if (safeFileExists(rolloutPath)) actualPath = rolloutPath;
    else {
      return {
        exists: false,
        truncated: false,
        fileSizeBytes: 0,
        turns: [],
        usage: emptyUsage,
        lastUsage: null,
        totalLines: 0,
      };
    }
  }

  const st = safeStat(actualPath);
  if (!st || !st.isFile()) {
    return {
      exists: false,
      truncated: false,
      fileSizeBytes: 0,
      turns: [],
      usage: emptyUsage,
      lastUsage: null,
      totalLines: 0,
    };
  }

  const cacheKey = `${actualPath}:${st.size}:${st.mtimeMs}`;
  const cached = rolloutCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  // For >32 MiB rollouts: NEVER stitch head + tail into fake contiguous turns!
  // Read ONLY the tail window to extract latest cumulative token_count and report truncated: true honestly.
  if (st.size > MAX_ROLLOUT_READ_BYTES) {
    let tailText = '';
    try {
      const fd = fs.openSync(actualPath, 'r');
      try {
        const readLen = Math.min(st.size, ROLLOUT_TRUNCATED_TAIL_BYTES);
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, st.size - readLen);
        tailText = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return {
        exists: false,
        truncated: true,
        fileSizeBytes: st.size,
        turns: [],
        usage: emptyUsage,
        lastUsage: null,
        totalLines: 0,
      };
    }

    const firstNl = tailText.indexOf('\n');
    const cleanTail = firstNl !== -1 ? tailText.slice(firstNl + 1) : '';
    let lastTotalTokenUsage = null;
    let lastSingleTokenUsage = null;
    let parsedTailLines = 0;

    for (const rawLine of cleanTail.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line[0] !== '{') continue;
      let obj;
      try {
        obj = JSON.parse(line);
        parsedTailLines++;
      } catch {
        continue;
      }
      if (obj.type === 'event_msg' && obj.payload?.type === 'token_count' && obj.payload.info) {
        if (obj.payload.info.total_token_usage) {
          lastTotalTokenUsage = obj.payload.info.total_token_usage;
        }
        if (obj.payload.info.last_token_usage) {
          lastSingleTokenUsage = obj.payload.info.last_token_usage;
        }
      }
    }

    const usage = lastTotalTokenUsage
      ? makeUsageObj(
          lastTotalTokenUsage.input_tokens,
          lastTotalTokenUsage.cached_input_tokens,
          lastTotalTokenUsage.output_tokens,
          {
            reasoningOutputTokens: Number(lastTotalTokenUsage.reasoning_output_tokens) || 0,
            totalTokens:
              Number(lastTotalTokenUsage.total_tokens) ||
              (Number(lastTotalTokenUsage.input_tokens) || 0) +
                (Number(lastTotalTokenUsage.output_tokens) || 0),
          },
        )
      : emptyUsage;

    const lastUsage = lastSingleTokenUsage
      ? makeUsageObj(
          lastSingleTokenUsage.input_tokens,
          lastSingleTokenUsage.cached_input_tokens,
          lastSingleTokenUsage.output_tokens,
        )
      : null;

    const truncResult = {
      exists: true,
      truncated: true,
      fileSizeBytes: st.size,
      turns: [],
      usage,
      lastUsage,
      totalLines: parsedTailLines,
    };
    storeRolloutCache(cacheKey, truncResult);
    return truncResult;
  }

  let content = '';
  try {
    content = fs.readFileSync(actualPath, 'utf8');
  } catch {
    return {
      exists: false,
      truncated: false,
      fileSizeBytes: st.size,
      turns: [],
      usage: emptyUsage,
      lastUsage: null,
      totalLines: 0,
    };
  }

  const lines = content.split(/\r?\n/);
  const turns = [];
  let currentTurn = null;
  let lastTotalTokenUsage = null;
  let lastSingleTokenUsage = null;
  let prevTurnTotals = { input: 0, cached: 0, output: 0 };
  let recordSum = { input: 0, cached: 0, output: 0, reasoning: 0, total: 0 };

  const ensureTurn = (ts, turnId = null) => {
    if (!currentTurn) {
      currentTurn = {
        turnIndex: turns.length + 1,
        turnId,
        prompt: '',
        response: '',
        startedAt: toIsoFromTimestamp(ts),
        completedAt: null,
        durationMs: null,
        usage: null,
        _recUsage: { input: 0, cached: 0, output: 0 },
      };
    } else if (turnId && !currentTurn.turnId) {
      currentTurn.turnId = turnId;
    }
    return currentTurn;
  };

  const finalizeTurn = (ts, durationMs) => {
    if (!currentTurn) return;
    if (ts && !currentTurn.completedAt) currentTurn.completedAt = toIsoFromTimestamp(ts);
    if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
      currentTurn.durationMs = durationMs;
    }

    if (lastTotalTokenUsage) {
      const dIn = Math.max(0, (Number(lastTotalTokenUsage.input_tokens) || 0) - prevTurnTotals.input);
      const dCached = Math.max(
        0,
        (Number(lastTotalTokenUsage.cached_input_tokens) || 0) - prevTurnTotals.cached,
      );
      const dOut = Math.max(
        0,
        (Number(lastTotalTokenUsage.output_tokens) || 0) - prevTurnTotals.output,
      );
      if (dIn > 0 || dOut > 0) {
        currentTurn.usage = makeUsageObj(dIn, dCached, dOut);
      } else if (currentTurn._recUsage.input > 0 || currentTurn._recUsage.output > 0) {
        currentTurn.usage = makeUsageObj(
          currentTurn._recUsage.input,
          currentTurn._recUsage.cached,
          currentTurn._recUsage.output,
        );
      }
      prevTurnTotals = {
        input: Number(lastTotalTokenUsage.input_tokens) || prevTurnTotals.input,
        cached: Number(lastTotalTokenUsage.cached_input_tokens) || prevTurnTotals.cached,
        output: Number(lastTotalTokenUsage.output_tokens) || prevTurnTotals.output,
      };
    } else if (currentTurn._recUsage.input > 0 || currentTurn._recUsage.output > 0) {
      currentTurn.usage = makeUsageObj(
        currentTurn._recUsage.input,
        currentTurn._recUsage.cached,
        currentTurn._recUsage.output,
      );
    }

    if (currentTurn.prompt || currentTurn.response) {
      turns.push({
        turnIndex: turns.length + 1,
        turnId: currentTurn.turnId || null,
        prompt: truncateText(currentTurn.prompt),
        response: truncateText(currentTurn.response),
        startedAt: currentTurn.startedAt,
        completedAt: currentTurn.completedAt,
        durationMs: currentTurn.durationMs,
        usage: currentTurn.usage,
      });
    }
    currentTurn = null;
  };

  let parsedCount = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
      parsedCount++;
    } catch {
      continue;
    }

    const type = obj.type;
    const payload = obj.payload || {};

    if (type === 'event_msg') {
      if (payload.type === 'task_started') {
        if (currentTurn && (currentTurn.prompt || currentTurn.response)) {
          finalizeTurn(obj.timestamp, null);
        }
        currentTurn = {
          turnIndex: turns.length + 1,
          turnId: payload.turn_id || payload.root_turn_id || null,
          prompt: '',
          response: '',
          startedAt: toIsoFromTimestamp(payload.started_at || obj.timestamp),
          completedAt: null,
          durationMs: null,
          usage: null,
          _recUsage: { input: 0, cached: 0, output: 0 },
        };
      } else if (payload.type === 'user_message') {
        const txt = String(payload.message || payload.text || '').trim();
        if (txt && !isInjectedUserMessage(txt)) {
          const t = ensureTurn(obj.timestamp);
          t.prompt = txt;
        }
      } else if (payload.type === 'agent_message') {
        const txt = String(payload.message || payload.text || '').trim();
        if (txt) {
          const t = ensureTurn(obj.timestamp);
          t.response = txt;
        }
      } else if (payload.type === 'token_count' && payload.info) {
        if (payload.info.total_token_usage) {
          lastTotalTokenUsage = payload.info.total_token_usage;
        }
        if (payload.info.last_token_usage) {
          lastSingleTokenUsage = payload.info.last_token_usage;
        }
      } else if (payload.type === 'task_complete') {
        const t = ensureTurn(obj.timestamp, payload.turn_id || payload.root_turn_id || null);
        if (typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) {
          t.response = payload.last_agent_message.trim();
        }
        if (payload.started_at && !t.startedAt) {
          t.startedAt = toIsoFromTimestamp(payload.started_at);
        }
        const completed = toIsoFromTimestamp(payload.completed_at || obj.timestamp);
        finalizeTurn(
          completed,
          typeof payload.duration_ms === 'number' ? payload.duration_ms : null,
        );
      }
    } else if (type === 'token_usage_record' && payload.usage) {
      const u = payload.usage;
      const inp = Number(u.input_tokens) || 0;
      const cached = Number(u.cached_input_tokens) || 0;
      const out = Number(u.output_tokens) || 0;
      const reas = Number(u.reasoning_output_tokens) || 0;
      const tot = Number(u.total_tokens) || inp + out;
      recordSum.input += inp;
      recordSum.cached += cached;
      recordSum.output += out;
      recordSum.reasoning += reas;
      recordSum.total += tot;
      if (currentTurn) {
        currentTurn._recUsage.input += inp;
        currentTurn._recUsage.cached += cached;
        currentTurn._recUsage.output += out;
      }
    } else if (type === 'response_item' && payload.type === 'message') {
      const txt = extractMessageText(payload.content);
      if (!txt) continue;
      if (payload.role === 'user') {
        if (!isInjectedUserMessage(txt)) {
          const t = ensureTurn(obj.timestamp);
          if (!t.prompt) t.prompt = txt;
        }
      } else if (payload.role === 'assistant') {
        const t = ensureTurn(obj.timestamp);
        t.response = txt;
      }
    }
  }

  if (currentTurn && (currentTurn.prompt || currentTurn.response)) {
    finalizeTurn(null, null);
  }

  let usage;
  if (lastTotalTokenUsage) {
    const inp = Number(lastTotalTokenUsage.input_tokens) || 0;
    const cached = Number(lastTotalTokenUsage.cached_input_tokens) || 0;
    const out = Number(lastTotalTokenUsage.output_tokens) || 0;
    const reas = Number(lastTotalTokenUsage.reasoning_output_tokens) || 0;
    const tot = Number(lastTotalTokenUsage.total_tokens) || inp + out;
    usage = makeUsageObj(inp, cached, out, {
      reasoningOutputTokens: reas,
      totalTokens: tot,
    });
  } else {
    usage = makeUsageObj(recordSum.input, recordSum.cached, recordSum.output, {
      reasoningOutputTokens: recordSum.reasoning,
      totalTokens: recordSum.total,
    });
  }

  const lastUsage = lastSingleTokenUsage
    ? makeUsageObj(
        lastSingleTokenUsage.input_tokens,
        lastSingleTokenUsage.cached_input_tokens,
        lastSingleTokenUsage.output_tokens,
      )
    : null;

  const parsed = {
    exists: true,
    truncated: false,
    fileSizeBytes: st.size,
    turns,
    usage,
    lastUsage,
    totalLines: parsedCount,
  };
  storeRolloutCache(cacheKey, parsed);
  return parsed;
}

function storeRolloutCache(key, value) {
  if (rolloutCache.size >= MAX_ROLLOUT_CACHE_ENTRIES) {
    const oldestKey = rolloutCache.keys().next().value;
    if (oldestKey !== undefined) rolloutCache.delete(oldestKey);
  }
  rolloutCache.set(key, value);
}

// ============================================================================
// Antigravity Conversation Metadata Resolution (P2-16: NO ListConversations Guessing)
// ============================================================================

async function callConversationService(method, body, timeoutMs = 1500) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  if (!addr) return null;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
  };
  if (csrf) {
    headers['x-antigravity-csrf-token'] = csrf;
    headers['x-codeium-csrf-token'] = csrf;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function pickConversationTitle(conv) {
  if (!conv) return '';
  return String(conv.annotations?.title || conv.state?.summary || '').trim();
}

const AGY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const AGY_CONV_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_CALLER_KINDS = new Set(['main', 'swarm', 'subagent', 'unknown', 'unbound']);
const AGY_SUMMARIES_CACHE_TTL_MS = 2000;
const AGY_BRAIN_INDEX_CACHE_TTL_MS = 3000;
const MAX_PBTXT_READ_BYTES = 64 * 1024;
const MAX_AGY_TRANSCRIPT_READ_BYTES = 2 * 1024 * 1024;
const MAX_AGY_TRANSCRIPT_ENTRY_CHARS = 8000;
const agySummariesCache = new Map();
const agyBrainReverseCache = new Map();

export function getAgyDataDir(override) {
  if (typeof override === 'string' && override.trim()) {
    return path.resolve(override.trim());
  }
  if (typeof process.env.CODEX_HUB_AGY_DATA_DIR === 'string' && process.env.CODEX_HUB_AGY_DATA_DIR.trim()) {
    return path.resolve(process.env.CODEX_HUB_AGY_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function clearAgyLocalMetadataCache() {
  agySummariesCache.clear();
  agyBrainReverseCache.clear();
}

function sanitizeCallerRole(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48);
}

function sanitizeAgyTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 160);
}

function readJsonFileBounded(filePath, maxBytes = 256 * 1024) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function decodePbtxtString(escaped) {
  const bytes = [];
  for (let i = 0; i < escaped.length; i++) {
    const ch = escaped[i];
    if (ch !== '\\' || i + 1 >= escaped.length) {
      const buf = Buffer.from(ch, 'utf8');
      for (const b of buf) bytes.push(b);
      continue;
    }
    const next = escaped[i + 1];
    if (next >= '0' && next <= '7') {
      let oct = next;
      let j = i + 2;
      while (j < escaped.length && oct.length < 3 && escaped[j] >= '0' && escaped[j] <= '7') {
        oct += escaped[j];
        j++;
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i = j - 1;
      continue;
    }
    if (next === 'x' && i + 3 < escaped.length && /^[0-9a-fA-F]{2}$/.test(escaped.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(escaped.slice(i + 2, i + 4), 16) & 0xff);
      i += 3;
      continue;
    }
    if (next === 'u' && i + 5 < escaped.length && /^[0-9a-fA-F]{4}$/.test(escaped.slice(i + 2, i + 6))) {
      const codeUnit = Number.parseInt(escaped.slice(i + 2, i + 6), 16);
      const buf = Buffer.from(String.fromCharCode(codeUnit), 'utf8');
      for (const b of buf) bytes.push(b);
      i += 5;
      continue;
    }
    let decodedChar = next;
    if (next === 'n') decodedChar = '\n';
    else if (next === 'r') decodedChar = '\r';
    else if (next === 't') decodedChar = '\t';
    else if (next === '"') decodedChar = '"';
    else if (next === "'") decodedChar = "'";
    else if (next === '\\') decodedChar = '\\';
    const buf = Buffer.from(decodedChar, 'utf8');
    for (const b of buf) bytes.push(b);
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function readAgyAnnotationTitle(convId, agyDataDir) {
  if (!AGY_CONV_UUID_RE.test(String(convId || ''))) return { found: false, title: '' };
  const filePath = path.join(agyDataDir, 'annotations', `${convId}.pbtxt`);
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size < 0 || st.size > MAX_PBTXT_READ_BYTES) {
      return { found: false, title: '' };
    }
    const text = fs.readFileSync(filePath, 'utf8');
    const match = text.match(/(?:^|[\s\r\n])title\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!match) return { found: true, title: '' };
    return { found: true, title: sanitizeAgyTitle(decodePbtxtString(match[1])) };
  } catch {
    return { found: false, title: '' };
  }
}

function readAgySummariesSnapshot(agyDataDir) {
  const cacheKey = normalizePathForCompare(agyDataDir);
  const now = Date.now();
  const cached = agySummariesCache.get(cacheKey);
  if (cached && now - cached.fetchedAtMs < AGY_SUMMARIES_CACHE_TTL_MS) {
    return cached;
  }

  const empty = { fetchedAtMs: now, ok: false, byId: new Map(), parentsById: new Map() };
  if (!DatabaseSync) {
    agySummariesCache.set(cacheKey, empty);
    return empty;
  }
  const dbPath = path.join(agyDataDir, 'conversation_summaries.db');
  if (!safeFileExists(dbPath)) {
    agySummariesCache.set(cacheKey, empty);
    return empty;
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const byId = new Map();
    const parentsById = new Map();
    const rows = db
      .prepare(
        `SELECT conversation_id, title, parent_conversation_id, nesting_depth, agent_name, status, killed, last_modified_time
         FROM conversation_summaries`,
      )
      .all();
    for (const row of rows) {
      const id = String(row?.conversation_id || '').trim();
      if (!id) continue;
      const parentId = String(row?.parent_conversation_id || '').trim();
      const entry = {
        conversationId: id,
        title: sanitizeAgyTitle(String(row?.title || '')),
        parentConversationId: parentId,
        nestingDepth: Number(row?.nesting_depth) || 0,
        agentName: sanitizeCallerRole(String(row?.agent_name || '')),
        status: String(row?.status || '').trim(),
        killed: Boolean(row?.killed),
        lastModifiedTime: String(row?.last_modified_time || '').trim(),
      };
      byId.set(id.toLowerCase(), entry);
      if (parentId) {
        parentsById.set(id.toLowerCase(), parentId);
      }
    }
    try {
      const parentRows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all();
      for (const prow of parentRows) {
        const cid = String(prow?.conversation_id || '').trim();
        const pid = String(prow?.parent_id || '').trim();
        if (cid && pid && !parentsById.has(cid.toLowerCase())) {
          parentsById.set(cid.toLowerCase(), pid);
        }
      }
    } catch {
      // Optional table across Antigravity versions
    }
    const snap = { fetchedAtMs: now, ok: true, byId, parentsById };
    agySummariesCache.set(cacheKey, snap);
    return snap;
  } catch {
    if (cached && cached.ok) return cached;
    agySummariesCache.set(cacheKey, empty);
    return empty;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

function readBrainReverseIndex(brainDir) {
  const cacheKey = normalizePathForCompare(brainDir);
  const now = Date.now();
  const cached = agyBrainReverseCache.get(cacheKey);
  if (cached && now - cached.fetchedAtMs < AGY_BRAIN_INDEX_CACHE_TTL_MS) {
    return cached;
  }

  const byChildId = new Map();
  const childrenByRoot = new Map();
  const addChildToRoot = (rootId, item) => {
    const key = rootId.toLowerCase();
    let list = childrenByRoot.get(key);
    if (!list) {
      list = [];
      childrenByRoot.set(key, list);
    }
    const exists = list.findIndex(
      (x) => x.conversationId.toLowerCase() === item.conversationId.toLowerCase(),
    );
    if (exists >= 0) {
      // Prefer swarm classification over generic subagent descriptor
      if (item.callerKind === 'swarm' && list[exists].callerKind !== 'swarm') {
        list[exists] = item;
      }
    } else {
      list.push(item);
    }
  };

  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || !AGY_CONV_UUID_RE.test(ent.name)) continue;
      const parentDirId = ent.name;
      const sysDir = path.join(brainDir, parentDirId, '.system_generated');

      // 1. Swarm roster
      const membersDoc = readJsonFileBounded(path.join(sysDir, 'swarm', 'members.json'));
      if (membersDoc && membersDoc.members && typeof membersDoc.members === 'object') {
        for (const [memberName, memberInfo] of Object.entries(membersDoc.members)) {
          const cid = String(memberInfo?.conversation_id || '').trim();
          if (!cid || !AGY_CONV_UUID_RE.test(cid)) continue;
          if (cid.toLowerCase() === parentDirId.toLowerCase()) continue;
          const info = {
            conversationId: cid,
            parentConversationId: parentDirId,
            rootConversationId: parentDirId,
            callerKind: 'swarm',
            callerRole: sanitizeCallerRole(memberName),
            state: String(memberInfo?.phase || memberInfo?.desired_state || '').trim(),
            killed: Boolean(memberInfo?.killed),
          };
          byChildId.set(cid.toLowerCase(), info);
          addChildToRoot(parentDirId, info);
        }
      }

      // 2. Subagent descriptors
      const subDir = path.join(sysDir, 'subagents');
      let subFiles = [];
      try {
        subFiles = fs.readdirSync(subDir);
      } catch {
        subFiles = [];
      }
      for (const sf of subFiles) {
        if (!sf.endsWith('.json')) continue;
        const cidFromName = sf.slice(0, -5);
        if (!AGY_CONV_UUID_RE.test(cidFromName)) continue;
        const subDoc = readJsonFileBounded(path.join(subDir, sf));
        const cid = String(subDoc?.conversationId || cidFromName).trim();
        if (!AGY_CONV_UUID_RE.test(cid) || cid.toLowerCase() === parentDirId.toLowerCase()) continue;
        const desc = subDoc?.subagentDescriptor;
        const rawRole = sanitizeCallerRole(desc?.role || '');
        const rawType = sanitizeCallerRole(desc?.typeName || '');
        const swarmRoleMatch = rawRole.match(/^Swarm Worker\s*\(([^)]+)\)$/i);
        let callerKind = 'subagent';
        let callerRole = rawRole || rawType;
        if (swarmRoleMatch) {
          callerKind = 'swarm';
          callerRole = sanitizeCallerRole(swarmRoleMatch[1]);
        } else if (rawType.toLowerCase() === 'worker' && /^swarm\b/i.test(rawRole)) {
          callerKind = 'swarm';
          callerRole = rawRole;
        }
        const info = {
          conversationId: cid,
          parentConversationId: parentDirId,
          rootConversationId: parentDirId,
          callerKind,
          callerRole,
          state: String(subDoc?.state || '').trim(),
          killed: false,
        };
        const existing = byChildId.get(cid.toLowerCase());
        if (!existing || (callerKind === 'swarm' && existing.callerKind !== 'swarm')) {
          byChildId.set(cid.toLowerCase(), info);
        }
        addChildToRoot(parentDirId, info);
      }
    }
  } catch {
    // brain directory unreadable or absent
  }

  const idx = { fetchedAtMs: now, byChildId, childrenByRoot };
  agyBrainReverseCache.set(cacheKey, idx);
  return idx;
}

export function resolveAgyCallerInfo({
  agyConversationId,
  agyRootConversationId,
  parentConversationId = '',
  brainDir = AGY_BRAIN_DIR,
} = {}) {
  const convId = typeof agyConversationId === 'string' ? agyConversationId.trim() : '';
  const rootId = typeof agyRootConversationId === 'string' ? agyRootConversationId.trim() : '';
  const parentId = typeof parentConversationId === 'string' ? parentConversationId.trim() : '';

  if (!convId || convId === 'unbound') {
    return { callerKind: 'unbound', callerRole: '' };
  }

  const isChild =
    Boolean(parentId && parentId !== convId) ||
    Boolean(rootId && rootId !== 'unbound' && rootId !== convId);

  if (!isChild) {
    return { callerKind: 'main', callerRole: '' };
  }

  const effectiveRoot = rootId && rootId !== 'unbound' ? rootId : parentId;
  if (AGY_CONV_UUID_RE.test(convId) && AGY_CONV_UUID_RE.test(effectiveRoot)) {
    const rootSysDir = path.join(brainDir, effectiveRoot, '.system_generated');

    // 1. Check /swarm roster (members.json) first
    const membersDoc = readJsonFileBounded(path.join(rootSysDir, 'swarm', 'members.json'));
    if (membersDoc && membersDoc.members && typeof membersDoc.members === 'object') {
      for (const [memberName, memberInfo] of Object.entries(membersDoc.members)) {
        if (
          memberInfo &&
          typeof memberInfo === 'object' &&
          String(memberInfo.conversation_id || '').trim().toLowerCase() === convId.toLowerCase()
        ) {
          return { callerKind: 'swarm', callerRole: sanitizeCallerRole(memberName) };
        }
      }
    }

    // 2. Check subagent descriptor JSON under parent (if nested) then root
    const candidateSubPaths = [path.join(rootSysDir, 'subagents', `${convId}.json`)];
    if (parentId && parentId !== effectiveRoot && AGY_CONV_UUID_RE.test(parentId)) {
      candidateSubPaths.unshift(
        path.join(brainDir, parentId, '.system_generated', 'subagents', `${convId}.json`),
      );
    }
    for (const subPath of candidateSubPaths) {
      const subDoc = readJsonFileBounded(subPath);
      const desc = subDoc?.subagentDescriptor;
      if (desc && typeof desc === 'object') {
        const rawRole = sanitizeCallerRole(desc.role || '');
        const rawType = sanitizeCallerRole(desc.typeName || '');
        const swarmRoleMatch = rawRole.match(/^Swarm Worker\s*\(([^)]+)\)$/i);
        if (swarmRoleMatch) {
          return { callerKind: 'swarm', callerRole: sanitizeCallerRole(swarmRoleMatch[1]) };
        }
        if (rawType.toLowerCase() === 'worker' && /^swarm\b/i.test(rawRole)) {
          return { callerKind: 'swarm', callerRole: rawRole };
        }
        return { callerKind: 'subagent', callerRole: rawRole || rawType };
      }
    }
  }

  return { callerKind: 'subagent', callerRole: '' };
}

export function resolveAgyLocalMetadata(
  convId,
  { hintRootId = '', hintTitle = '', agyDataDir } = {},
) {
  const id = typeof convId === 'string' ? convId.trim() : '';
  const cleanHintRoot = typeof hintRootId === 'string' ? hintRootId.trim() : '';
  const cleanHintTitle = sanitizeAgyTitle(hintTitle);

  if (!id || id === 'unbound') {
    return {
      foundOnDisk: false,
      liveTitleFound: false,
      conversationId: 'unbound',
      rootConversationId: 'unbound',
      parentConversationId: '',
      title: '',
      callerKind: 'unbound',
      callerRole: '',
      status: '',
    };
  }

  const effectiveAgyDir = getAgyDataDir(agyDataDir);
  const brainDir = path.join(effectiveAgyDir, 'brain');
  const summaries = readAgySummariesSnapshot(effectiveAgyDir);
  const brainIdx = readBrainReverseIndex(brainDir);

  const lowerId = id.toLowerCase();
  const summaryRow = summaries.byId.get(lowerId) || null;
  const brainChild = brainIdx.byChildId.get(lowerId) || null;
  const selfAnnotation = readAgyAnnotationTitle(id, effectiveAgyDir);
  const selfBrainExists =
    AGY_CONV_UUID_RE.test(id) && Boolean(safeStat(path.join(brainDir, id))?.isDirectory());

  const foundOnDisk = Boolean(summaryRow || brainChild || selfAnnotation.found || selfBrainExists);

  // Walk up parent chain (max 8 hops) across SQLite summaries + brain reverse index
  let parentId =
    summaryRow?.parentConversationId ||
    summaries.parentsById.get(lowerId) ||
    brainChild?.parentConversationId ||
    '';
  let rootId = id;
  if (parentId) {
    const visited = new Set([lowerId]);
    let cur = parentId;
    rootId = cur;
    for (let depth = 0; depth < 8; depth++) {
      const curLower = cur.toLowerCase();
      if (visited.has(curLower)) break;
      visited.add(curLower);
      const nextParent =
        summaries.byId.get(curLower)?.parentConversationId ||
        summaries.parentsById.get(curLower) ||
        brainIdx.byChildId.get(curLower)?.parentConversationId ||
        '';
      if (!nextParent || nextParent.toLowerCase() === curLower) {
        rootId = cur;
        break;
      }
      cur = nextParent;
      rootId = cur;
    }
  } else if (cleanHintRoot && cleanHintRoot !== 'unbound' && cleanHintRoot !== id) {
    rootId = cleanHintRoot;
  }

  // Live authoritative title for root conversation: SQLite summary title -> annotations/<rootId>.pbtxt
  const rootSummary = summaries.byId.get(rootId.toLowerCase()) || null;
  const rootAnnotation =
    rootId.toLowerCase() === lowerId ? selfAnnotation : readAgyAnnotationTitle(rootId, effectiveAgyDir);
  const liveTitle = rootSummary?.title || rootAnnotation.title || '';
  const liveTitleFound = Boolean(liveTitle);
  const resolvedTitle = liveTitle || cleanHintTitle || '';

  let callerKind = 'unknown';
  let callerRole = '';

  if (parentId || (rootId && rootId !== 'unbound' && rootId !== id)) {
    const resolved = resolveAgyCallerInfo({
      agyConversationId: id,
      agyRootConversationId: rootId,
      parentConversationId: parentId,
      brainDir,
    });
    callerKind = resolved.callerKind;
    callerRole = resolved.callerRole;
    if (callerKind === 'subagent' && !callerRole) {
      if (brainChild?.callerKind === 'swarm') {
        callerKind = 'swarm';
        callerRole = brainChild.callerRole;
      } else if (brainChild?.callerRole) {
        callerRole = brainChild.callerRole;
      } else if (summaryRow?.agentName && summaryRow.agentName.toLowerCase() !== 'coordinator') {
        callerRole = summaryRow.agentName;
      }
    }
  } else if (foundOnDisk) {
    callerKind = 'main';
    callerRole = '';
  } else {
    callerKind = 'unknown';
    callerRole = '';
  }

  return {
    foundOnDisk,
    liveTitleFound,
    conversationId: id,
    rootConversationId: rootId,
    parentConversationId: parentId,
    title: resolvedTitle,
    callerKind,
    callerRole,
    status: summaryRow?.status || brainChild?.state || '',
  };
}

export async function resolveAgyConversationMeta(explicitConvId, options = {}) {
  const explicit =
    typeof explicitConvId === 'string' && explicitConvId.trim() ? explicitConvId.trim() : '';
  const envConv =
    typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      : '';
  const candidateId = explicit || envConv;

  // P2-16: Never guess another active conversation via ListConversations when ID is absent.
  if (!candidateId) {
    return {
      conversationId: 'unbound',
      rootConversationId: 'unbound',
      parentConversationId: '',
      title: '',
      callerKind: 'unbound',
      callerRole: '',
    };
  }

  const effectiveAgyDir = getAgyDataDir(options.agyDataDir);
  const brainDir = path.join(effectiveAgyDir, 'brain');
  const localMeta = resolveAgyLocalMetadata(candidateId, { agyDataDir: effectiveAgyDir });

  if (!process.env.ANTIGRAVITY_LS_ADDRESS) {
    return {
      conversationId: candidateId,
      rootConversationId: localMeta.rootConversationId || candidateId,
      parentConversationId: localMeta.parentConversationId || '',
      title: localMeta.title || '',
      callerKind: localMeta.foundOnDisk ? localMeta.callerKind : 'unknown',
      callerRole: localMeta.foundOnDisk ? localMeta.callerRole : '',
    };
  }

  const conv = await callConversationService('GetConversation', {
    conversationId: candidateId,
  });
  if (!conv) {
    return {
      conversationId: candidateId,
      rootConversationId: localMeta.rootConversationId || candidateId,
      parentConversationId: localMeta.parentConversationId || '',
      title: localMeta.title || '',
      callerKind: localMeta.foundOnDisk ? localMeta.callerKind : 'unknown',
      callerRole: localMeta.foundOnDisk ? localMeta.callerRole : '',
    };
  }
  const rootId =
    conv.metadata?.rootConversationId || localMeta.rootConversationId || conv.id || candidateId;
  const parentId =
    String(conv.metadata?.parentConversationId || '').trim() || localMeta.parentConversationId || '';
  const caller = resolveAgyCallerInfo({
    agyConversationId: candidateId,
    agyRootConversationId: rootId,
    parentConversationId: parentId,
    brainDir,
  });
  let title = pickConversationTitle(conv);
  if (rootId && rootId !== candidateId) {
    const rootConv = await callConversationService('GetConversation', {
      conversationId: rootId,
    });
    if (rootConv) {
      title = pickConversationTitle(rootConv) || title;
    }
  }
  if (!title) {
    const rootLocal = resolveAgyLocalMetadata(rootId, { agyDataDir: effectiveAgyDir });
    title = rootLocal.title || localMeta.title || '';
  }
  return {
    conversationId: candidateId,
    rootConversationId: rootId,
    parentConversationId: parentId,
    title,
    callerKind: caller.callerKind,
    callerRole: caller.callerRole || localMeta.callerRole || '',
  };
}

function stripUserRequestTags(raw) {
  let text = String(raw || '');
  const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) return m[1].trim();
  text = text.replace(/<\/?ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
  return text.trim();
}

function summarizeTranscriptToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  const parts = [];
  for (const tc of toolCalls.slice(0, 8)) {
    const name = String(tc?.name || tc?.tool_name || 'tool').trim();
    const args = tc?.arguments || tc?.args;
    let hint = '';
    if (args && typeof args === 'object') {
      const candidate =
        args.ToolName ||
        args.toolName ||
        args.title ||
        args.Role ||
        args.name ||
        args.Path ||
        args.CommandLine;
      if (typeof candidate === 'string' && candidate.trim()) {
        hint = `(${candidate.trim().slice(0, 48)})`;
      }
    }
    parts.push(`${name}${hint}`);
  }
  if (toolCalls.length > 8) parts.push(`+${toolCalls.length - 8}`);
  return parts.join(', ');
}

function parseAgyTranscriptText(rawText, limit) {
  const lines = rawText.split(/\r?\n/);
  const entries = [];
  let totalSteps = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    totalSteps++;
    const stepIndex = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : totalSteps - 1;
    const type = String(obj.type || '').trim();
    const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
    const status = String(obj.status || '').trim();

    if (type === 'USER_INPUT') {
      const clean = stripUserRequestTags(obj.content || '');
      if (!clean) continue;
      entries.push({
        stepIndex,
        role: 'user',
        label: '用户',
        text: clean.slice(0, MAX_AGY_TRANSCRIPT_ENTRY_CHARS),
        truncated: clean.length > MAX_AGY_TRANSCRIPT_ENTRY_CHARS,
        timestamp: createdAt,
      });
    } else if (type === 'PLANNER_RESPONSE') {
      const content = typeof obj.content === 'string' ? obj.content.trim() : '';
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const model = typeof obj.model === 'string' ? obj.model : '';
      if (content) {
        entries.push({
          stepIndex,
          role: 'assistant',
          label: 'Agent 回复',
          model,
          text: content.slice(0, MAX_AGY_TRANSCRIPT_ENTRY_CHARS),
          truncated: content.length > MAX_AGY_TRANSCRIPT_ENTRY_CHARS,
          toolSummary: toolCalls.length > 0 ? summarizeTranscriptToolCalls(toolCalls) : '',
          timestamp: createdAt,
        });
      } else if (toolCalls.length > 0) {
        const toolSummary = summarizeTranscriptToolCalls(toolCalls);
        entries.push({
          stepIndex,
          role: 'tool',
          label: '工具调用',
          model,
          text: toolSummary,
          truncated: false,
          timestamp: createdAt,
        });
      }
    } else if (type === 'SYSTEM_MESSAGE') {
      const raw = String(obj.content || '').trim();
      if (!raw) continue;
      const msgMatch = raw.match(/\[Message\][^\n]*?content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/i);
      const body = (msgMatch ? msgMatch[1] : raw.replace(/^The following is a <SYSTEM_MESSAGE>[\s\S]*?<SYSTEM_MESSAGE>\s*/i, '').replace(/<\/SYSTEM_MESSAGE>\s*$/i, '')).trim();
      if (!body) continue;
      const capped = body.slice(0, 1200);
      entries.push({
        stepIndex,
        role: 'system',
        label: '系统 / 协作消息',
        text: capped,
        truncated: body.length > 1200,
        timestamp: createdAt,
      });
    } else if (status === 'ERROR' && typeof obj.error === 'string' && obj.error.trim()) {
      entries.push({
        stepIndex,
        role: 'error',
        label: '执行错误',
        text: obj.error.trim().slice(0, 1200),
        truncated: obj.error.trim().length > 1200,
        timestamp: createdAt,
      });
    }
  }

  return {
    totalSteps,
    entries: entries.slice(-limit),
  };
}

export function getAgyConversationTranscript(convId, options = {}) {
  const id = typeof convId === 'string' ? convId.trim() : '';
  if (!AGY_CONV_UUID_RE.test(id)) {
    return { ok: false, status: 400, error: 'Invalid Antigravity conversation ID' };
  }

  const limit = Math.max(1, Math.min(Number.parseInt(String(options.limit || '60'), 10) || 60, 120));
  const effectiveAgyDir = getAgyDataDir(options.agyDataDir);
  const brainDir = path.join(effectiveAgyDir, 'brain');
  const summaries = readAgySummariesSnapshot(effectiveAgyDir);
  const brainIdx = readBrainReverseIndex(brainDir);

  const meta = resolveAgyLocalMetadata(id, { agyDataDir: effectiveAgyDir });
  const rootId = meta.rootConversationId && AGY_CONV_UUID_RE.test(meta.rootConversationId)
    ? meta.rootConversationId
    : id;
  const rootMeta =
    rootId.toLowerCase() === id.toLowerCase()
      ? meta
      : resolveAgyLocalMetadata(rootId, { agyDataDir: effectiveAgyDir });

  // Build related conversations under the same root (main + swarm workers + subagents)
  const relatedMap = new Map();
  const pushRelated = (cid, kind, role, statusOverride = '') => {
    if (!AGY_CONV_UUID_RE.test(cid)) return;
    const key = cid.toLowerCase();
    const sRow = summaries.byId.get(key);
    const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    const hasTranscript = Boolean(safeLstat(tPath)?.isFile());
    const existing = relatedMap.get(key);
    if (existing) {
      if (kind === 'swarm' && existing.callerKind !== 'swarm') {
        existing.callerKind = 'swarm';
        existing.callerRole = role || existing.callerRole;
      }
      return;
    }
    relatedMap.set(key, {
      conversationId: cid,
      callerKind: kind,
      callerRole: role || '',
      title:
        kind === 'main'
          ? rootMeta.title || sRow?.title || `对话 ${cid.slice(0, 8)}`
          : kind === 'swarm'
            ? (role ? `Swarm · ${role}` : 'Swarm')
            : (role ? `Subagent · ${role}` : 'Subagent'),
      status: statusOverride || sRow?.status || '',
      killed: Boolean(sRow?.killed),
      hasTranscript,
      lastModifiedTime: sRow?.lastModifiedTime || '',
    });
  };

  pushRelated(rootId, 'main', '');
  const brainChildren = brainIdx.childrenByRoot.get(rootId.toLowerCase()) || [];
  for (const child of brainChildren) {
    pushRelated(child.conversationId, child.callerKind, child.callerRole, child.state || '');
  }
  // Also include any children found via SQLite summaries under this root
  for (const row of summaries.byId.values()) {
    if (!row.parentConversationId) continue;
    if (row.parentConversationId.toLowerCase() === rootId.toLowerCase()) {
      const childMeta = resolveAgyLocalMetadata(row.conversationId, { agyDataDir: effectiveAgyDir });
      pushRelated(row.conversationId, childMeta.callerKind, childMeta.callerRole, row.status);
    }
  }
  if (!relatedMap.has(id.toLowerCase())) {
    pushRelated(id, meta.callerKind, meta.callerRole, meta.status);
  }

  const kindOrder = { main: 0, swarm: 1, subagent: 2, unknown: 3, unbound: 4 };
  const relatedConversations = [...relatedMap.values()]
    .sort((a, b) => {
      const ka = kindOrder[a.callerKind] ?? 9;
      const kb = kindOrder[b.callerKind] ?? 9;
      if (ka !== kb) return ka - kb;
      return String(b.lastModifiedTime || '').localeCompare(String(a.lastModifiedTime || ''));
    })
    .slice(0, 40);

  // Read transcript.jsonl safely (bounded tail read, no symlink escape)
  const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
  let hasTranscript = false;
  let transcriptTruncated = false;
  let totalSteps = 0;
  let entries = [];

  try {
    const lst = fs.lstatSync(transcriptPath);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      const realBrain = fs.realpathSync(brainDir);
      const realFile = fs.realpathSync(transcriptPath);
      if (isPathInsideRoot(realBrain, realFile)) {
        hasTranscript = true;
        let rawText = '';
        if (lst.size > MAX_AGY_TRANSCRIPT_READ_BYTES) {
          transcriptTruncated = true;
          const fd = fs.openSync(realFile, 'r');
          try {
            const buf = Buffer.allocUnsafe(MAX_AGY_TRANSCRIPT_READ_BYTES);
            const startOffset = lst.size - MAX_AGY_TRANSCRIPT_READ_BYTES;
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, startOffset);
            rawText = buf.subarray(0, bytesRead).toString('utf8');
            const firstNl = rawText.indexOf('\n');
            if (firstNl >= 0) rawText = rawText.slice(firstNl + 1);
          } finally {
            fs.closeSync(fd);
          }
        } else if (lst.size > 0) {
          rawText = fs.readFileSync(realFile, 'utf8');
        }
        const parsed = parseAgyTranscriptText(rawText, limit);
        totalSteps = parsed.totalSteps;
        entries = parsed.entries;
      }
    }
  } catch {
    // transcript missing or unreadable
  }

  return {
    ok: true,
    conversationId: id,
    rootConversationId: rootId,
    parentConversationId: meta.parentConversationId || '',
    title:
      meta.callerKind === 'main'
        ? meta.title || `对话 ${id.slice(0, 8)}`
        : meta.callerKind === 'swarm'
          ? (meta.callerRole ? `Swarm · ${meta.callerRole}` : 'Swarm')
          : meta.callerKind === 'subagent'
            ? (meta.callerRole ? `Subagent · ${meta.callerRole}` : 'Subagent')
            : meta.title || `对话 ${id.slice(0, 8)}`,
    rootTitle: rootMeta.title || '',
    callerKind: meta.callerKind,
    callerRole: meta.callerRole,
    status: meta.status || '',
    conversationUri: `conversation://${id}`,
    hasTranscript,
    transcriptTruncated,
    totalSteps,
    entries,
    relatedConversations,
  };
}

// ============================================================================
// Cross-Process Per-Session Lock + Atomic Revisioned Bindings (P1-5)
// ============================================================================

function bindingFilePath(sessionId) {
  assertValidSessionId(sessionId);
  return path.join(BINDINGS_DIR, `${sessionId}.json`);
}

function sessionLockPath(sessionId) {
  assertValidSessionId(sessionId);
  return path.join(LOCKS_DIR, `${sessionId}.lock`);
}

function sessionTombstonePath(sessionId) {
  assertValidSessionId(sessionId);
  return path.join(TOMBSTONES_DIR, `${sessionId}.json`);
}

export function hasSessionTombstone(sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const p = path.join(TOMBSTONES_DIR, `${sessionId}.json`);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.state === 'deleted') {
      return parsed;
    }
    return { sessionId, state: 'deleted' };
  } catch {
    return fs.existsSync(p) ? { sessionId, state: 'deleted' } : null;
  }
}

function writeSessionTombstone(sessionId, meta = {}) {
  const target = sessionTombstonePath(sessionId);
  fs.mkdirSync(TOMBSTONES_DIR, { recursive: true });
  const payload = {
    sessionId,
    state: 'deleted',
    deletedAt: new Date().toISOString(),
    ...meta,
  };
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, target);
      return payload;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  throw lastErr;
}

export function clearSessionTombstone(sessionId) {
  if (!isValidSessionId(sessionId)) return false;
  const p = path.join(TOMBSTONES_DIR, `${sessionId}.json`);
  const existed = fs.existsSync(p);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    return false;
  }
  return existed;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function isLockMetadataStale(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  // Turn-3 polish: NEVER treat a lock as stale solely on TTL if ownerPid is a valid live PID!
  if (Number.isInteger(parsed.pid) && parsed.pid > 0) {
    return !isPidAlive(parsed.pid);
  }
  // Malformed lock missing valid positive PID: allow reclaim only after TTL expiry
  return typeof parsed.expiresAtMs === 'number' && parsed.expiresAtMs < Date.now();
}

function tryAtomicReclaimStaleLock(lockPath, expectedOwner) {
  const reclaimPath = `${lockPath}.reclaiming.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
  } catch {
    // Another process already moved or released it
    return false;
  }

  // Re-verify the renamed file is indeed the stale lock (never unlink a newly acquired live lock)
  try {
    const movedRaw = fs.readFileSync(reclaimPath, 'utf8');
    const moved = JSON.parse(movedRaw);
    const matchesTarget = expectedOwner ? moved?.owner === expectedOwner : true;
    if (!matchesTarget && !isLockMetadataStale(moved)) {
      // Restore live lock if lockPath is still free
      try {
        if (!fs.existsSync(lockPath)) {
          fs.renameSync(reclaimPath, lockPath);
        }
      } catch {
        // ignore
      }
      return false;
    }
  } catch {
    // Corrupt lockfile: safe to unlink
  }

  try {
    fs.unlinkSync(reclaimPath);
  } catch {
    // ignore
  }
  return true;
}

function withFileLock(lockPath, fn, { timeoutMs = 10000, lockTtlMs = 30000, label = lockPath } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const owner = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const meta = JSON.stringify({
          pid: process.pid,
          owner,
          acquiredAtMs: Date.now(),
          expiresAtMs: Date.now() + lockTtlMs,
        });
        fs.writeFileSync(fd, meta, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        // Race-free stale lock recovery via atomic rename + verify + unlink
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (isLockMetadataStale(parsed)) {
            tryAtomicReclaimStaleLock(lockPath, parsed.owner || null);
            continue;
          }
        } catch {
          // Corrupt or half-written lockfile: atomically reclaim if older than 5s
          const lst = safeStat(lockPath);
          if (lst && Date.now() - lst.mtimeMs > 5000) {
            tryAtomicReclaimStaleLock(lockPath, null);
            continue;
          }
        }
        sleepSyncMs(25);
        continue;
      }
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25);
        continue;
      }
      throw err;
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for ${label}`);
  }

  try {
    return fn();
  } finally {
    try {
      const currentRaw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(currentRaw);
      if (parsed?.owner === owner) {
        tryAtomicReclaimStaleLock(lockPath, owner);
      }
    } catch {
      // Lock already removed or replaced
    }
  }
}

export function withSessionLock(sessionId, fn, { timeoutMs = 10000, lockTtlMs = 30000 } = {}) {
  const lockPath = sessionLockPath(sessionId);
  return withFileLock(lockPath, fn, {
    timeoutMs,
    lockTtlMs,
    label: `session lock: ${sessionId}`,
  });
}

let admissionLockDepth = 0;

function withSqliteMutex(dbPath, fn, { timeoutMs = 10000, label = 'admission lock' } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const db = new DatabaseSync(dbPath, { timeout: Math.min(timeoutMs, 1500) });
  let inTx = false;
  try {
    while (true) {
      try {
        db.exec('BEGIN IMMEDIATE');
        inTx = true;
        break;
      } catch (err) {
        const msg = String(err?.message || '');
        const isBusy =
          err?.code === 'ERR_SQLITE_ERROR' ||
          /locked|busy/i.test(msg);
        if (isBusy && Date.now() <= deadline) {
          sleepSyncMs(20);
          continue;
        }
        if (isBusy) {
          throw new Error(`Timed out waiting for ${label}`);
        }
        throw err;
      }
    }

    // Ensure the database file is initialized under the OS write lock
    db.exec('CREATE TABLE IF NOT EXISTS _admission_mutex (id INTEGER PRIMARY KEY CHECK (id = 1))');
    db.exec('INSERT OR IGNORE INTO _admission_mutex (id) VALUES (1)');

    const result = fn();
    db.exec('COMMIT');
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
    }
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

export function withAdmissionLock(fn, { timeoutMs = 10000, lockTtlMs = 30000 } = {}) {
  if (admissionLockDepth > 0) {
    return fn();
  }
  admissionLockDepth += 1;
  try {
    if (DatabaseSync) {
      return withSqliteMutex(ADMISSION_DB_PATH, fn, {
        timeoutMs,
        label: 'admission lock',
      });
    }
    return withFileLock(ADMISSION_LOCK_PATH, fn, {
      timeoutMs,
      lockTtlMs,
      label: 'admission lock',
    });
  } finally {
    admissionLockDepth -= 1;
  }
}

export function loadBinding(sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const p = path.join(BINDINGS_DIR, `${sessionId}.json`);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.sessionId) parsed.sessionId = sessionId;
    return parsed;
  } catch {
    return null;
  }
}

export function loadAllBindings() {
  if (!fs.existsSync(BINDINGS_DIR)) return [];
  let entries;
  try {
    entries = fs.readdirSync(BINDINGS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const id = ent.name.slice(0, -5);
    if (!isValidSessionId(id)) continue;
    const binding = loadBinding(id);
    if (binding) results.push(binding);
  }
  return results;
}

export function saveBindingAtomic(binding) {
  if (!binding || typeof binding !== 'object') {
    throw new Error('Binding must be an object');
  }
  const target = bindingFilePath(binding.sessionId);
  fs.mkdirSync(BINDINGS_DIR, { recursive: true });
  const toSave = {
    ...binding,
    revision:
      typeof binding.revision === 'number' && Number.isFinite(binding.revision)
        ? binding.revision
        : 1,
  };
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(toSave, null, 2), 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, target);
      return toSave;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore
  }
  throw lastErr;
}

function removeBindingFileStrict(sessionId) {
  if (!isValidSessionId(sessionId)) {
    return { ok: false, existed: false, error: 'Invalid sessionId' };
  }
  const p = path.join(BINDINGS_DIR, `${sessionId}.json`);
  const existed = fs.existsSync(p);
  if (!existed) {
    return { ok: true, existed: false, error: null };
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.unlinkSync(p);
      return { ok: true, existed: true, error: null };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, existed: true, error: null };
      }
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  return { ok: false, existed: true, error: lastErr?.message || 'Unable to unlink binding file' };
}

export function deleteBindingFile(sessionId) {
  const res = removeBindingFileStrict(sessionId);
  return Boolean(res.ok && res.existed);
}

function isBindingTerminal(binding) {
  if (!binding) return false;
  return (
    binding.archived === true ||
    binding.deleted === true ||
    binding.state === 'archived' ||
    binding.state === 'deleted'
  );
}

/**
 * Strict running-state lease check (P1-5):
 * A binding is running ONLY if it is non-terminal, has `running === true`,
 * holds a live `runningPid`, AND either has an unbounded lease (`timeoutMs: 0`)
 * or an unexpired `leaseExpiresAtMs > Date.now()`.
 * Dead or PID-less `running: true` states can NEVER bypass the native `archived === 0` filter.
 */
function resolveEffectiveRunning(binding) {
  if (!binding || binding.running !== true || isBindingTerminal(binding)) return false;
  if (!Number.isInteger(binding.runningPid) || binding.runningPid <= 0) return false;
  if (binding.leaseUnbounded === true) return isPidAlive(binding.runningPid);
  if (typeof binding.leaseExpiresAtMs !== 'number' || binding.leaseExpiresAtMs <= Date.now()) {
    return false;
  }
  return isPidAlive(binding.runningPid);
}

function computeLeaseExpiresAtMs(timeoutMs) {
  return timeoutMs === TIMEOUT_UNLIMITED_MS ? null : Date.now() + timeoutMs + LEASE_GRACE_MS;
}

// ============================================================================
// Async Job Ledger, Liveness Reconciliation, Cross-Process Admission & Cancel
// ============================================================================

export function isValidJobId(jobId) {
  return typeof jobId === 'string' && JOB_ID_RE.test(jobId);
}

export function isJobActive(status) {
  return typeof status === 'string' && ACTIVE_JOB_STATUSES.has(status);
}

export function isJobTerminal(status) {
  return typeof status === 'string' && TERMINAL_JOB_STATUSES.has(status);
}

function generateJobId() {
  return `job_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function jobFilePath(jobId) {
  if (!isValidJobId(jobId)) {
    throw new Error(`Invalid Codex jobId: ${String(jobId)}`);
  }
  return path.join(JOBS_DIR, `${jobId}.json`);
}

export function normalizeSandboxMode(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (s === 'read-only' || s === 'readonly') return 'read-only';
  if (s === 'danger-full-access') return 'danger-full-access';
  return 'workspace-write';
}

function canonicalizeWorktreeRootKey(p) {
  const resolved = normalizeDisplayPath(p);
  if (!resolved) return '';
  try {
    const real =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
    return normalizePathForCompare(real);
  } catch {
    return normalizePathForCompare(resolved);
  }
}

export function resolvePhysicalWorktreeRootDetailed(cwd, options = {}) {
  const resolved = normalizeDisplayPath(cwd);
  if (!resolved) {
    return { ok: true, status: 'not-git', root: '', isGit: false, gitRoot: null, error: null };
  }
  const gitRes = detectGitRootDetailed(resolved, options);
  if (gitRes.status === 'error') {
    return {
      ok: false,
      status: 'error',
      root: null,
      isGit: false,
      gitRoot: null,
      errorCode: 'ERR_GIT_ROOT_PROBE_FAILED',
      error: gitRes.error || `Failed to probe Git root for ${resolved}`,
    };
  }
  const base = gitRes.root || resolved;
  try {
    const real =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(base)
        : fs.realpathSync(base);
    return {
      ok: true,
      status: gitRes.status,
      root: normalizeDisplayPath(real),
      isGit: gitRes.status === 'git',
      gitRoot: gitRes.root,
      error: null,
    };
  } catch {
    return {
      ok: true,
      status: gitRes.status,
      root: base,
      isGit: gitRes.status === 'git',
      gitRoot: gitRes.root,
      error: null,
    };
  }
}

export function resolvePhysicalWorktreeRoot(cwd) {
  const res = resolvePhysicalWorktreeRootDetailed(cwd);
  if (res.ok) return res.root || '';
  return normalizeDisplayPath(cwd) || '';
}

function makeLedgerUnreadableError(message) {
  const err = new Error(message);
  err.code = 'ERR_LEDGER_UNREADABLE';
  return err;
}

export function loadJobStrict(jobId) {
  if (!isValidJobId(jobId)) return null;
  const p = path.join(JOBS_DIR, `${jobId}.json`);
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (parseErr) {
        if (attempt < 3) {
          sleepSyncMs(25);
          continue;
        }
        throw makeLedgerUnreadableError(
          `Corrupt job ledger file ${jobId}.json: ${parseErr?.message || 'invalid JSON'}`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw makeLedgerUnreadableError(`Invalid job ledger structure in ${jobId}.json`);
      }
      if (!parsed.jobId) parsed.jobId = jobId;
      return parsed;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return null;
      }
      if (err && err.code === 'ERR_LEDGER_UNREADABLE') {
        throw err;
      }
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  throw makeLedgerUnreadableError(
    `Unable to read job ledger file ${jobId}.json: ${lastErr?.message || String(lastErr)}`,
  );
}

export function loadAllJobsStrict() {
  if (!fs.existsSync(JOBS_DIR)) return [];
  let entries;
  try {
    entries = fs.readdirSync(JOBS_DIR, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw makeLedgerUnreadableError(
      `Unable to enumerate jobs directory: ${err?.message || String(err)}`,
    );
  }
  const results = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    if (ent.name.startsWith('.')) continue;
    const id = ent.name.slice(0, -5);
    if (!isValidJobId(id)) continue;
    const job = loadJobStrict(id);
    if (job) results.push(job);
  }
  return results;
}

export function loadJob(jobId) {
  if (!isValidJobId(jobId)) return null;
  const p = path.join(JOBS_DIR, `${jobId}.json`);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!parsed.jobId) parsed.jobId = jobId;
    return parsed;
  } catch {
    return null;
  }
}

export function loadAllJobs() {
  if (!fs.existsSync(JOBS_DIR)) return [];
  let entries;
  try {
    entries = fs.readdirSync(JOBS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    if (ent.name.startsWith('.')) continue;
    const id = ent.name.slice(0, -5);
    if (!isValidJobId(id)) continue;
    const job = loadJob(id);
    if (job) results.push(job);
  }
  return results;
}

function sessionMaintenancePath(sessionId) {
  assertValidSessionId(sessionId);
  return path.join(JOBS_DIR, `.maint-${sessionId}.json`);
}

function readActiveSessionMaintenance(sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const p = sessionMaintenancePath(sessionId);
  let doc = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      doc = JSON.parse(raw);
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 2) {
        sleepSyncMs(25);
        continue;
      }
      // Unreadable maintenance file: fail closed rather than allowing concurrent resume
      return { sessionId, action: 'maintenance', unreadable: true };
    }
  }
  if (!doc || typeof doc !== 'object') return null;

  let ident = 'dead';
  if (Number.isSafeInteger(doc.ownerPid) && doc.ownerPid > 0) {
    if (doc.ownerPid === process.pid) {
      ident = 'matched';
    } else if (isPidAlive(doc.ownerPid)) {
      const map = doc.ownerStartTime ? getProcessStartTimes([doc.ownerPid]) : new Map();
      ident = evaluateProcessIdentity(doc.ownerPid, doc.ownerStartTime, map);
    }
  }
  if (ident === 'matched' || ident === 'unverified') {
    return doc;
  }
  // Definitively dead owner left stale maintenance marker: clean up safely
  try {
    fs.rmSync(p, { force: true });
  } catch {
    // ignore
  }
  return null;
}

function acquireSessionMaintenance(sessionId, action, ownerStartTime) {
  return withAdmissionLock(() => {
    let activeJobs;
    try {
      ({ activeJobs } = reconcileActiveJobs({ cleanupExpired: false, strict: true }));
    } catch (err) {
      if (err && err.code === 'ERR_LEDGER_UNREADABLE') {
        return { ok: false, errorCode: 'ERR_LEDGER_UNREADABLE', error: err.message };
      }
      throw err;
    }
    const activeForSession = activeJobs.filter((j) => j.sessionId && j.sessionId === sessionId);
    if (activeForSession.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_SESSION_HAS_ACTIVE_JOB',
        error: `Session ${sessionId} has an active job (${activeForSession[0].jobId}); wait for completion or cancel it with codex_cancel before ${action}ing.`,
        conflictingJobs: activeForSession.map(toConflictingJobSummary),
      };
    }

    const existingMaint = readActiveSessionMaintenance(sessionId);
    if (existingMaint) {
      return {
        ok: false,
        errorCode: 'ERR_SESSION_BUSY',
        error: `Session ${sessionId} already has a ${existingMaint.action || 'maintenance'} operation in progress.`,
      };
    }

    const maintId = `maint_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const record = {
      maintId,
      sessionId,
      action,
      ownerPid: process.pid,
      ownerStartTime: ownerStartTime || getCurrentProcessStartTime() || null,
      startedAt: new Date().toISOString(),
    };
    writeJsonAtomic(sessionMaintenancePath(sessionId), record);
    return { ok: true, maintId };
  });
}

function releaseSessionMaintenance(sessionId, maintId) {
  if (!isValidSessionId(sessionId) || !maintId) return;
  try {
    withAdmissionLock(() => {
      const p = sessionMaintenancePath(sessionId);
      try {
        const raw = fs.readFileSync(p, 'utf8');
        const doc = JSON.parse(raw);
        if (doc?.maintId === maintId) {
          fs.rmSync(p, { force: true });
        }
      } catch {
        // already removed
      }
    });
  } catch {
    // best-effort release
  }
}

export function saveJobAtomic(job, options = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new Error('Job must be an object');
  }
  const target = jobFilePath(job.jobId);
  const toSave = {
    ...job,
    revision:
      typeof job.revision === 'number' && Number.isFinite(job.revision) ? job.revision : 1,
  };
  writeJsonAtomic(target, toSave, options);
  return toSave;
}

function getJobReferenceTimeMs(job, filePath = null) {
  for (const iso of [job?.completedAt, job?.updatedAt, job?.startedAt]) {
    if (typeof iso === 'string' && iso) {
      const parsed = Date.parse(iso);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  if (filePath) {
    const st = safeStat(filePath);
    if (st && Number.isFinite(st.mtimeMs)) return st.mtimeMs;
  }
  return Date.now();
}

export function cleanupExpiredTerminalJobs({
  retentionMs = JOB_TERMINAL_RETENTION_MS,
  nowMs = Date.now(),
} = {}) {
  if (!fs.existsSync(JOBS_DIR)) return { cleaned: 0, removedJobIds: [] };
  let entries;
  try {
    entries = fs.readdirSync(JOBS_DIR, { withFileTypes: true });
  } catch {
    return { cleaned: 0, removedJobIds: [] };
  }
  const removedJobIds = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
    const id = ent.name.slice(0, -5);
    if (!isValidJobId(id)) continue;
    const fullPath = path.join(JOBS_DIR, ent.name);
    const job = loadJob(id);
    if (!job || !isJobTerminal(job.status)) continue;
    const refMs = getJobReferenceTimeMs(job, fullPath);
    if (nowMs - refMs > retentionMs) {
      try {
        fs.rmSync(fullPath, { force: true });
        removedJobIds.push(id);
        inMemoryJobs.delete(id);
      } catch {
        // ignore transient removal failure
      }
    }
  }
  return { cleaned: removedJobIds.length, removedJobIds };
}

function clearBindingRunningIfMatchingPid(sessionId, targetPid) {
  if (!isValidSessionId(sessionId)) return;
  try {
    withSessionLock(sessionId, () => {
      if (hasSessionTombstone(sessionId)) return;
      const cur = loadBinding(sessionId);
      if (!cur || isBindingTerminal(cur) || cur.running !== true) return;
      if (targetPid && cur.runningPid && cur.runningPid !== targetPid) return;
      cur.state = 'idle';
      cur.running = false;
      cur.activeRunId = null;
      cur.runningPid = null;
      cur.leaseExpiresAtMs = null;
      cur.leaseUnbounded = false;
      cur.revision = (cur.revision || 0) + 1;
      cur.updatedAt = new Date().toISOString();
      saveBindingAtomic(cur);
    });
  } catch {
    // best-effort cleanup
  }
}

function computeJobElapsedMs(job, nowMs = Date.now()) {
  if (!job) return 0;
  if (typeof job.durationMs === 'number' && Number.isFinite(job.durationMs) && isJobTerminal(job.status)) {
    return Math.max(0, Math.round(job.durationMs));
  }
  const startedMs = Date.parse(job.startedAt || '');
  if (!Number.isFinite(startedMs)) return 0;
  const endMs = isJobTerminal(job.status)
    ? Date.parse(job.completedAt || job.updatedAt || '') || nowMs
    : nowMs;
  return Math.max(0, Math.round(endMs - startedMs));
}

function toConflictingJobSummary(job) {
  return {
    jobId: job.jobId,
    sessionId: job.sessionId || null,
    title: job.title || job.jobId,
    status: job.status,
    sandbox: job.sandbox || 'workspace-write',
    cwd: job.cwd || '',
    worktreeRoot: job.worktreeRoot || null,
    worktree: Boolean(job.worktree),
    startedAt: job.startedAt || null,
  };
}

function toDashboardJobSummary(job, nowMs = Date.now()) {
  const rawConvId = job.agyConversationId || job.agyRootConversationId || 'unbound';
  const rawRootId = job.agyRootConversationId || rawConvId;
  const rawTitle = job.agyConversationTitle || '';
  const localMeta = resolveAgyLocalMetadata(rawConvId, {
    hintRootId: rawRootId,
    hintTitle: rawTitle,
  });
  const agyRootConversationId =
    localMeta.foundOnDisk && localMeta.rootConversationId
      ? localMeta.rootConversationId
      : rawRootId;
  const agyConversationTitle = localMeta.liveTitleFound
    ? localMeta.title
    : rawTitle || localMeta.title || '';
  const agyCallerKind = localMeta.foundOnDisk
    ? localMeta.callerKind
    : job.agyCallerKind || 'unbound';
  const agyCallerRole = localMeta.foundOnDisk
    ? localMeta.callerRole
    : sanitizeCallerRole(job.agyCallerRole || '');
  return {
    jobId: job.jobId,
    sessionId: job.sessionId || null,
    title: job.title || job.jobId,
    status: job.status,
    mode: job.mode || 'run',
    cwd: job.cwd || '',
    worktreeRoot: job.worktreeRoot || null,
    worktree: Boolean(job.worktree),
    sandbox: job.sandbox || 'workspace-write',
    isWriter: job.isWriter !== false && job.sandbox !== 'read-only',
    pid: Number.isSafeInteger(job.pid) ? job.pid : null,
    ownerPid: Number.isSafeInteger(job.ownerPid) ? job.ownerPid : null,
    startedAt: job.startedAt || null,
    updatedAt: job.updatedAt || null,
    completedAt: job.completedAt || null,
    elapsedMs: computeJobElapsedMs(job, nowMs),
    durationMs: typeof job.durationMs === 'number' ? job.durationMs : null,
    lastEvent: job.lastEvent || null,
    agyConversationId: rawConvId,
    agyRootConversationId,
    agyConversationTitle,
    agyCallerKind,
    agyCallerRole,
    error: job.error || null,
    errorCode: job.errorCode || null,
  };
}

function toListActiveJobSummary(job, nowMs = Date.now()) {
  return {
    jobId: job.jobId,
    sessionId: job.sessionId || null,
    title: job.title || job.jobId,
    status: job.status,
    sandbox: job.sandbox || 'workspace-write',
    cwd: job.cwd || '',
    worktreeRoot: job.worktreeRoot || null,
    worktree: Boolean(job.worktree),
    agyConversationId: job.agyConversationId || job.agyRootConversationId || 'unbound',
    agyRootConversationId: job.agyRootConversationId || job.agyConversationId || 'unbound',
    startedAt: job.startedAt || null,
    elapsedMs: computeJobElapsedMs(job, nowMs),
    lastEvent: job.lastEvent || null,
  };
}

function formatWaitJobEntry(job, nowMs = Date.now()) {
  if (isJobTerminal(job.status)) {
    return {
      jobId: job.jobId,
      sessionId: job.sessionId || null,
      status: job.status,
      ...(job.mode ? { mode: job.mode } : {}),
      title: job.title || job.jobId,
      cwd: job.cwd || '',
      worktreeRoot: job.worktreeRoot || null,
      ...(job.forkedFromSessionId ? { forkedFromSessionId: job.forkedFromSessionId } : {}),
      ...(job.ephemeral !== undefined ? { ephemeral: Boolean(job.ephemeral) } : {}),
      ...(job.reviewTarget !== undefined ? { reviewTarget: job.reviewTarget } : {}),
      ...(job.review !== undefined ? { review: job.review } : {}),
      finalMessage: typeof job.finalMessage === 'string' ? job.finalMessage : '',
      filesChanged: Array.isArray(job.filesChanged) ? job.filesChanged : [],
      unattributedChanges: Array.isArray(job.unattributedChanges) ? job.unattributedChanges : [],
      attribution: job.attribution || null,
      snapshotComplete: job.snapshotComplete ?? null,
      usage: job.usage ?? null,
      ...(job.cumulativeUsage !== undefined ? { cumulativeUsage: job.cumulativeUsage } : {}),
      durationMs:
        typeof job.durationMs === 'number' ? job.durationMs : computeJobElapsedMs(job, nowMs),
      exitCode: typeof job.exitCode === 'number' ? job.exitCode : null,
      startedAt: job.startedAt || null,
      completedAt: job.completedAt || null,
      ...(job.error ? { error: job.error } : {}),
      ...(job.errorCode ? { errorCode: job.errorCode } : {}),
    };
  }
  return {
    jobId: job.jobId,
    sessionId: job.sessionId || null,
    status: job.status,
    title: job.title || job.jobId,
    cwd: job.cwd || '',
    worktreeRoot: job.worktreeRoot || null,
    worktree: Boolean(job.worktree),
    sandbox: job.sandbox || 'workspace-write',
    startedAt: job.startedAt || null,
    elapsedMs: computeJobElapsedMs(job, nowMs),
    lastEvent: job.lastEvent || null,
  };
}

/**
 * Refreshes liveness of non-terminal jobs on disk using strict 3-state identity:
 * - Strictly NEVER modifies any job whose owner is 'matched' OR 'unverified' (lookup failure != exit!).
 * - If owner definitively exited ('dead' | 'mismatched'):
 *     - child 'matched' OR 'unverified' -> `orphaned` (retains slot & write lock; NEVER backfills pidStartTime via heuristics).
 *     - child 'dead' OR 'mismatched' -> `lost` (releases slot & write lock; never transitions to `completed`).
 * - Optionally cleans up terminal job files older than 24h (never deletes non-terminal files).
 */
export function reconcileActiveJobs({
  cleanupExpired = true,
  onlyJobIds = null,
  strict = false,
  getProcessStartTimes: getStartTimesFn = getProcessStartTimes,
  isPidAlive: checkAliveFn = isPidAlive,
} = {}) {
  let cleaned = 0;
  if (cleanupExpired && !onlyJobIds) {
    cleaned = cleanupExpiredTerminalJobs().cleaned;
  }

  let jobs;
  if (Array.isArray(onlyJobIds)) {
    const uniq = [...new Set(onlyJobIds.filter((id) => isValidJobId(id)))];
    jobs = uniq
      .map((id) => (strict ? loadJobStrict(id) : loadJob(id)))
      .filter(Boolean);
  } else {
    jobs = strict ? loadAllJobsStrict() : loadAllJobs();
  }

  const activeCandidates = jobs.filter((j) => isJobActive(j.status));
  if (activeCandidates.length === 0) {
    return { jobs, activeJobs: [], transitioned: [], cleaned };
  }

  // Step 1: Verify owner liveness for `starting` / `running` jobs in ONE batched OS query
  const remoteOwnerPidsToQuery = [];
  for (const job of activeCandidates) {
    if (job.status === 'orphaned') continue;
    if (!Number.isSafeInteger(job.ownerPid) || job.ownerPid <= 0) continue;
    if (job.ownerPid === process.pid) continue;
    if (!checkAliveFn(job.ownerPid)) continue;
    if (job.ownerStartTime) {
      remoteOwnerPidsToQuery.push(job.ownerPid);
    }
  }
  const remoteOwnerStartTimes =
    remoteOwnerPidsToQuery.length > 0 ? getStartTimesFn(remoteOwnerPidsToQuery) : new Map();

  const needsChildCheck = [];
  for (const job of activeCandidates) {
    if (job.status === 'orphaned') {
      needsChildCheck.push(job);
      continue;
    }

    let ownerIdentity = 'dead';
    if (Number.isSafeInteger(job.ownerPid) && job.ownerPid > 0) {
      if (job.ownerPid === process.pid) {
        if (job.ownerStartTime) {
          const selfStart = getCurrentProcessStartTime();
          ownerIdentity = !selfStart
            ? 'unverified'
            : startTimesMatch(selfStart, job.ownerStartTime)
              ? 'matched'
              : 'mismatched';
        } else {
          ownerIdentity = 'matched';
        }
      } else {
        ownerIdentity = evaluateProcessIdentity(
          job.ownerPid,
          job.ownerStartTime,
          remoteOwnerStartTimes,
          { isPidAlive: checkAliveFn },
        );
      }
    }

    // Strict fail-safe invariant: NEVER modify a job while its owner is alive OR unverified!
    if (ownerIdentity === 'matched' || ownerIdentity === 'unverified') continue;
    needsChildCheck.push(job);
  }

  if (needsChildCheck.length === 0) {
    return { jobs, activeJobs: activeCandidates, transitioned: [], cleaned };
  }

  // Step 2: Check child liveness for definitively dead-owner and already-orphaned jobs
  const childPidsToQuery = [];
  for (const job of needsChildCheck) {
    if (Number.isSafeInteger(job.pid) && job.pid > 0 && checkAliveFn(job.pid) && job.pidStartTime) {
      childPidsToQuery.push(job.pid);
    }
  }
  const childStartTimes =
    childPidsToQuery.length > 0 ? getStartTimesFn(childPidsToQuery) : new Map();

  const transitioned = [];
  const nowIso = new Date().toISOString();
  const updatedById = new Map();

  for (const job of needsChildCheck) {
    // Three-state child identity: 'matched' OR 'unverified' (live PID with missing/unreadable startTime)
    // MUST stay 'orphaned' and retain slot/write lock; NEVER fabricate pidStartTime via time proximity!
    const childIdentity = evaluateProcessIdentity(job.pid, job.pidStartTime, childStartTimes, {
      isPidAlive: checkAliveFn,
    });
    const retainOrphan = childIdentity === 'matched' || childIdentity === 'unverified';
    const desiredStatus = retainOrphan ? 'orphaned' : 'lost';
    const identityUnverifiedFlag = retainOrphan && childIdentity === 'unverified';
    const needsWrite =
      job.status !== desiredStatus ||
      Boolean(job.identityUnverified) !== identityUnverifiedFlag;
    if (!needsWrite) continue;

    // Re-read from disk immediately before writing so we never clobber concurrent terminal transitions
    const latestDisk = loadJob(job.jobId);
    if (!latestDisk || isJobTerminal(latestDisk.status)) {
      if (latestDisk) updatedById.set(job.jobId, latestDisk);
      continue;
    }

    const nextJob = {
      ...latestDisk,
      status: desiredStatus,
      ...(retainOrphan
        ? { identityUnverified: identityUnverifiedFlag }
        : { identityUnverified: false }),
      updatedAt: nowIso,
      revision: (latestDisk.revision || 0) + 1,
      ...(desiredStatus === 'lost'
        ? {
            completedAt: latestDisk.completedAt || nowIso,
            durationMs: computeJobElapsedMs(latestDisk),
            error:
              latestDisk.error ||
              (latestDisk.status === 'orphaned'
                ? 'Orphaned Codex process exited'
                : 'Owner MCP process exited and Codex child process is no longer running'),
          }
        : {}),
    };

    try {
      saveJobAtomic(nextJob);
      updatedById.set(job.jobId, nextJob);
      transitioned.push({ jobId: job.jobId, from: latestDisk.status, to: desiredStatus });
      if (desiredStatus === 'lost' && latestDisk.sessionId) {
        clearBindingRunningIfMatchingPid(latestDisk.sessionId, latestDisk.pid);
      }
    } catch {
      // ignore transient write error during reconciliation
    }
  }

  const finalJobs = jobs.map((j) => updatedById.get(j.jobId) || j);
  const finalActive = finalJobs.filter((j) => isJobActive(j.status));
  return { jobs: finalJobs, activeJobs: finalActive, transitioned, cleaned };
}

function getLatestJobSnapshot(jobId) {
  const mem = inMemoryJobs.get(jobId)?.job || null;
  const disk = loadJob(jobId);
  if (mem && disk) {
    if (isJobTerminal(disk.status) && !isJobTerminal(mem.status)) return disk;
    if ((disk.revision || 0) > (mem.revision || 0)) return disk;
    return mem;
  }
  // #12: If another process cleaned up an expired terminal disk file, evict stale in-memory record too
  if (mem && !disk && isJobTerminal(mem.status)) {
    inMemoryJobs.delete(jobId);
    return null;
  }
  return disk || mem || null;
}

function checkAdmissionRules(activeJobs, { sessionId = null, sandbox, worktree, worktreeRoot }) {
  const effectiveSandbox = normalizeSandboxMode(sandbox);
  const isWriter = effectiveSandbox !== 'read-only';

  // #13: Per docs/async-orchestration-plan.md §4.3, check global 3-slot cap BEFORE same-session check!
  // 1. Global execution slot limit (< 3 per DATA_DIR; starting, running, orphaned, read-only all count)
  if (activeJobs.length >= MAX_CONCURRENT_JOBS) {
    return {
      ok: false,
      errorCode: 'ERR_SLOTS_FULL',
      error: `All ${MAX_CONCURRENT_JOBS} Codex execution slots are currently in use.`,
      conflictingJobs: activeJobs.map(toConflictingJobSummary),
    };
  }

  // 2. Same session cannot have multiple non-terminal jobs
  if (sessionId) {
    const sameSession = activeJobs.filter((j) => j.sessionId && j.sessionId === sessionId);
    if (sameSession.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_SESSION_BUSY',
        error: `Session ${sessionId} already has an active job (${sameSession[0].jobId}).`,
        conflictingJobs: sameSession.map(toConflictingJobSummary),
      };
    }
  }

  // 3. Write exclusivity checks (read-only jobs bypass write locks)
  if (isWriter) {
    const activeWriters = activeJobs.filter(
      (j) => j.isWriter !== false && normalizeSandboxMode(j.sandbox) !== 'read-only',
    );

    // 3a. Incoming danger-full-access requires global write exclusivity
    if (effectiveSandbox === 'danger-full-access' && activeWriters.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_WORKTREE_BUSY',
        error:
          'danger-full-access requires global write exclusivity; wait for active write jobs to finish.',
        conflictingJobs: activeWriters.map(toConflictingJobSummary),
      };
    }

    // 3b. Active danger-full-access blocks ALL new write jobs (including worktree: true)
    const dangerWriters = activeWriters.filter(
      (j) => normalizeSandboxMode(j.sandbox) === 'danger-full-access',
    );
    if (dangerWriters.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_WORKTREE_BUSY',
        error: 'A danger-full-access job holds global write exclusivity.',
        conflictingJobs: dangerWriters.map(toConflictingJobSummary),
      };
    }

    // 3c. Normal write job (not worktree: true) requires exclusive write on the same physical worktree
    if (!worktree && worktreeRoot) {
      const targetRootKey = canonicalizeWorktreeRootKey(worktreeRoot);
      const sameTreeWriters = activeWriters.filter(
        (j) => j.worktreeRoot && canonicalizeWorktreeRootKey(j.worktreeRoot) === targetRootKey,
      );
      if (sameTreeWriters.length > 0) {
        return {
          ok: false,
          errorCode: 'ERR_WORKTREE_BUSY',
          error: `Worktree "${worktreeRoot}" already has an active write job (${sameTreeWriters[0].jobId}). Wait for it, cancel it, use sandbox: "read-only", or pass worktree: true.`,
          conflictingJobs: sameTreeWriters.map(toConflictingJobSummary),
        };
      }
    }
  }

  return { ok: true };
}

function admitStartingJob({
  mode,
  sessionId = null,
  sourceSessionId = null,
  title,
  cwd,
  worktreeRoot,
  worktree = false,
  sandbox = 'workspace-write',
  ephemeral = false,
  reviewTarget = undefined,
  agyConversationId = 'unbound',
  agyRootConversationId = 'unbound',
  agyConversationTitle = '',
  agyCallerKind = 'unbound',
  agyCallerRole = '',
  ownerStartTime = null,
}) {
  const effectiveSandbox = normalizeSandboxMode(sandbox);
  const isWriter = effectiveSandbox !== 'read-only';

  return withAdmissionLock(() => {
    let activeJobs;
    try {
      ({ activeJobs } = reconcileActiveJobs({ cleanupExpired: true, strict: true }));
    } catch (err) {
      if (err && err.code === 'ERR_LEDGER_UNREADABLE') {
        return {
          ok: false,
          errorCode: 'ERR_LEDGER_UNREADABLE',
          error: err.message,
        };
      }
      throw err;
    }
    const check = checkAdmissionRules(activeJobs, {
      sessionId: sessionId || sourceSessionId,
      sandbox: effectiveSandbox,
      worktree: Boolean(worktree),
      worktreeRoot: worktree ? null : worktreeRoot,
    });
    if (!check.ok) {
      return check;
    }

    // #8: Block resume/fork while archive/unarchive/delete maintenance is in progress for this session
    const guardedSessionId = sessionId || sourceSessionId;
    if (guardedSessionId) {
      const maint = readActiveSessionMaintenance(guardedSessionId);
      if (maint) {
        return {
          ok: false,
          errorCode: 'ERR_SESSION_BUSY',
          error: `Session ${guardedSessionId} is currently being ${maint.action || 'maintained'}; wait until it finishes.`,
        };
      }
    }

    const nowIso = new Date().toISOString();
    const jobId = generateJobId();
    const job = {
      jobId,
      mode,
      sessionId: sessionId || null,
      ...(sourceSessionId ? { forkedFromSessionId: sourceSessionId } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
      ...(reviewTarget !== undefined ? { reviewTarget } : {}),
      title: title || jobId,
      agyConversationId: agyConversationId || agyRootConversationId || 'unbound',
      agyRootConversationId: agyRootConversationId || agyConversationId || 'unbound',
      agyConversationTitle: agyConversationTitle || '',
      agyCallerKind: agyCallerKind || 'unbound',
      agyCallerRole: agyCallerRole || '',
      cwd,
      worktreeRoot: worktree ? null : worktreeRoot,
      worktree: Boolean(worktree),
      sandbox: effectiveSandbox,
      isWriter,
      pid: null,
      pidStartTime: null,
      ownerPid: process.pid,
      ownerStartTime: ownerStartTime || getCurrentProcessStartTime() || null,
      startedAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
      status: 'starting',
      exitCode: null,
      finalMessage: '',
      filesChanged: [],
      unattributedChanges: [],
      attribution: null,
      snapshotComplete: null,
      usage: null,
      durationMs: null,
      lastEvent: null,
      error: null,
      errorCode: null,
      revision: 1,
    };

    saveJobAtomic(job);
    const entry = {
      job,
      child: null,
      cancel: null,
      spawned: false,
      settled: false,
      cancelRequested: false,
      result: null,
      error: null,
      donePromise: null,
      lastDiskWriteMs: Date.now(),
    };
    inMemoryJobs.set(jobId, entry);
    return { ok: true, jobId, job, entry };
  });
}

function persistJobEntry(entry, { allowOverwriteCancelled = false } = {}) {
  const job = entry.job;
  if (!allowOverwriteCancelled) {
    const disk = loadJob(job.jobId);
    if (disk && disk.status === 'cancelled' && job.status !== 'cancelled') {
      job.status = 'cancelled';
      job.completedAt = disk.completedAt || job.completedAt || new Date().toISOString();
      job.error = disk.error || job.error || 'Cancelled via codex_cancel';
    }
  }
  job.updatedAt = new Date().toISOString();
  job.revision = (job.revision || 0) + 1;
  saveJobAtomic(job);
  entry.lastDiskWriteMs = Date.now();
  // #12: Once terminal state is safely persisted to disk, release runtime references & evict from inMemoryJobs
  if (isJobTerminal(job.status)) {
    entry.child = null;
    entry.cancel = null;
    inMemoryJobs.delete(job.jobId);
  }
  jobEvents.emit('change', job.jobId, job);
}

export function listActiveJobs({ agyConversationId = null, skipReconcile = false } = {}) {
  const normalizedConvId =
    typeof agyConversationId === 'string' && agyConversationId.trim()
      ? agyConversationId.trim()
      : null;
  const activeJobs = skipReconcile
    ? loadAllJobs().filter((j) => isJobActive(j.status))
    : reconcileActiveJobs({ cleanupExpired: true }).activeJobs;
  const nowMs = Date.now();
  let filtered = activeJobs;
  if (normalizedConvId) {
    filtered = activeJobs.filter(
      (j) =>
        j.agyRootConversationId === normalizedConvId ||
        j.agyConversationId === normalizedConvId,
    );
  }
  return filtered
    .sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0))
    .map((j) => toListActiveJobSummary(j, nowMs));
}

export function listDashboardJobs({ agyConversationId = null, skipReconcile = false } = {}) {
  const normalizedConvId =
    typeof agyConversationId === 'string' && agyConversationId.trim()
      ? agyConversationId.trim()
      : null;
  const allJobs = skipReconcile
    ? loadAllJobs()
    : reconcileActiveJobs({ cleanupExpired: true }).jobs;
  const nowMs = Date.now();
  const visible = allJobs.filter((j) => {
    if (!isJobActive(j.status) && j.status !== 'lost' && j.status !== 'failed') {
      return false;
    }
    if (normalizedConvId) {
      return (
        j.agyRootConversationId === normalizedConvId ||
        j.agyConversationId === normalizedConvId
      );
    }
    return true;
  });

  const statusOrder = {
    orphaned: 0,
    running: 1,
    starting: 2,
    failed: 3,
    lost: 4,
  };
  visible.sort((a, b) => {
    const oa = statusOrder[a.status] ?? 9;
    const ob = statusOrder[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    return (
      (Date.parse(b.updatedAt || b.startedAt || 0) || 0) -
      (Date.parse(a.updatedAt || a.startedAt || 0) || 0)
    );
  });

  return visible.map((j) => toDashboardJobSummary(j, nowMs));
}

export async function waitCodexJobs(rawParams = {}) {
  const { jobIds, mode, waitSeconds, signal } = validateWaitParams(rawParams, {
    allowSignal: true,
  });

  const validWatchedIds = jobIds.filter((id) => isValidJobId(id));
  const watchedSet = new Set(validWatchedIds);

  const evaluate = () => {
    if (validWatchedIds.length > 0) {
      reconcileActiveJobs({ cleanupExpired: false, onlyJobIds: validWatchedIds });
    }
    const nowMs = Date.now();
    const entries = jobIds.map((id) => {
      if (!isValidJobId(id)) {
        return {
          known: false,
          terminal: true,
          payload: {
            jobId: id,
            ok: false,
            status: 'error',
            errorCode: 'ERR_JOB_NOT_FOUND',
            error: `Job not found: ${id}`,
          },
        };
      }
      const job = getLatestJobSnapshot(id);
      if (!job) {
        return {
          known: false,
          terminal: true,
          payload: {
            jobId: id,
            ok: false,
            status: 'error',
            errorCode: 'ERR_JOB_NOT_FOUND',
            error: `Job not found: ${id}`,
          },
        };
      }
      return {
        known: true,
        terminal: isJobTerminal(job.status),
        payload: formatWaitJobEntry(job, nowMs),
      };
    });

    const knownEntries = entries.filter((e) => e.known);
    let satisfied;
    if (knownEntries.length === 0) {
      satisfied = true;
    } else if (mode === 'all') {
      satisfied = knownEntries.every((e) => e.terminal);
    } else {
      satisfied = knownEntries.some((e) => e.terminal);
    }
    return { satisfied, jobs: entries.map((e) => e.payload) };
  };

  const initial = evaluate();
  if (initial.satisfied || waitSeconds === 0 || signal?.aborted) {
    return {
      ok: true,
      jobs: initial.jobs,
      timedOut: false,
      ...(signal?.aborted ? { waitCancelled: true } : {}),
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let deadlineTimer = null;

    const cleanup = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (pollTimer) clearInterval(pollTimer);
      jobEvents.off('change', onJobChange);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const checkNow = () => {
      if (settled) return;
      const snap = evaluate();
      if (snap.satisfied) {
        finish({ ok: true, jobs: snap.jobs, timedOut: false });
      }
    };

    const onJobChange = (changedJobId) => {
      if (watchedSet.has(changedJobId)) {
        checkNow();
      }
    };

    const onAbort = () => {
      // IMPORTANT: Aborting codex_wait NEVER cancels any background Codex job!
      const snap = evaluate();
      finish({ ok: true, jobs: snap.jobs, timedOut: false, waitCancelled: true });
    };

    jobEvents.on('change', onJobChange);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Periodic disk poll catches cross-process job completions, cancellations, and orphan exits
    pollTimer = setInterval(checkNow, 200);
    pollTimer.unref?.();

    deadlineTimer = setTimeout(() => {
      const snap = evaluate();
      finish({ ok: true, jobs: snap.jobs, timedOut: !snap.satisfied });
    }, waitSeconds * 1000);
    deadlineTimer.unref?.();
  });
}

export async function cancelCodexJob(rawJobId, options = {}) {
  const { jobId } = validateCancelParams({ jobId: rawJobId });
  const checkAliveFn = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;
  const getStartTimesFn =
    typeof options.getProcessStartTimes === 'function'
      ? options.getProcessStartTimes
      : getProcessStartTimes;

  // 1. In-process owned active job: cancel verified child handle directly; active owner is sole terminal writer
  const memEntry = inMemoryJobs.get(jobId);
  if (memEntry && isJobActive(memEntry.job.status)) {
    memEntry.cancelRequested = true;
    if (typeof memEntry.cancel === 'function') {
      try {
        memEntry.cancel('codex_cancel');
      } catch {
        // ignore
      }
    }
    if (memEntry.donePromise) {
      await Promise.race([
        memEntry.donePromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }

    const latest = getLatestJobSnapshot(jobId) || memEntry.job;
    if (isJobTerminal(latest.status)) {
      if (latest.status === 'cancelled') {
        return {
          ok: true,
          jobId,
          sessionId: latest.sessionId || null,
          status: 'cancelled',
          pid: latest.pid || null,
        };
      }
      return {
        ok: false,
        jobId,
        sessionId: latest.sessionId || null,
        status: latest.status,
        alreadyTerminal: true,
        errorCode: 'ERR_JOB_ALREADY_TERMINAL',
        error: `Job ${jobId} already settled in terminal state: ${latest.status}`,
      };
    }

    // Never falsely mark cancelled or release write lock if child process is still alive!
    const targetPid = memEntry.job.pid;
    const childExited = typeof memEntry.isChildExited === 'function' ? memEntry.isChildExited() : false;
    if (targetPid && (!childExited || checkAliveFn(targetPid))) {
      const startMap = memEntry.job.pidStartTime ? getStartTimesFn([targetPid]) : new Map();
      const ident = evaluateProcessIdentity(targetPid, memEntry.job.pidStartTime, startMap, {
        isPidAlive: checkAliveFn,
      });
      if (ident === 'matched' || ident === 'unverified') {
        return {
          ok: false,
          jobId,
          sessionId: memEntry.job.sessionId || null,
          status: memEntry.job.status,
          pid: targetPid,
          errorCode: 'ERR_KILL_UNVERIFIED',
          error: `Unable to confirm termination of active child PID ${targetPid}; slot and write lock retained.`,
        };
      }
    }

    // Confirmed child is not running (e.g. cancelled before spawn and donePromise slow): owner settles cleanly
    const nowIso = new Date().toISOString();
    memEntry.job.status = 'cancelled';
    memEntry.job.completedAt = nowIso;
    memEntry.job.durationMs = computeJobElapsedMs(memEntry.job);
    memEntry.job.error = 'Cancelled via codex_cancel';
    persistJobEntry(memEntry, { allowOverwriteCancelled: true });
    if (memEntry.job.sessionId) {
      clearBindingRunningIfMatchingPid(memEntry.job.sessionId, memEntry.job.pid);
    }
    return {
      ok: true,
      jobId,
      sessionId: memEntry.job.sessionId || null,
      status: 'cancelled',
      pid: memEntry.job.pid || null,
    };
  }

  // 2. Cross-process or orphaned job on disk
  let diskJob = loadJob(jobId);
  if (!diskJob) {
    return {
      ok: false,
      status: 404,
      jobId,
      errorCode: 'ERR_JOB_NOT_FOUND',
      error: `Job not found: ${jobId}`,
    };
  }

  const formatAlreadyTerminal = (j) => {
    if (j.status === 'cancelled') {
      return {
        ok: true,
        jobId,
        sessionId: j.sessionId || null,
        status: 'cancelled',
        pid: j.pid || null,
        alreadyTerminal: true,
      };
    }
    return {
      ok: false,
      jobId,
      sessionId: j.sessionId || null,
      status: j.status,
      pid: j.pid || null,
      alreadyTerminal: true,
      errorCode: 'ERR_JOB_ALREADY_TERMINAL',
      error: `Job ${jobId} is already in terminal state: ${j.status}`,
    };
  };

  if (isJobTerminal(diskJob.status)) {
    return formatAlreadyTerminal(diskJob);
  }

  // Evaluate whether the owning MCP/CLI process is alive (or unverified).
  // Strict single-writer invariant: while owner is alive/unverified, remote caller ONLY records
  // `cancelRequestedAt` and awaits owner settlement; remote caller ONLY takes over terminal write
  // after confirming owner is definitively 'dead' or 'mismatched'!
  const probeOwnerIdentity = (jobObj) => {
    if (!jobObj || jobObj.status === 'orphaned') return 'dead';
    if (!Number.isSafeInteger(jobObj.ownerPid) || jobObj.ownerPid <= 0) return 'dead';
    if (!checkAliveFn(jobObj.ownerPid)) return 'dead';
    const map = jobObj.ownerStartTime ? getStartTimesFn([jobObj.ownerPid]) : new Map();
    return evaluateProcessIdentity(jobObj.ownerPid, jobObj.ownerStartTime, map, {
      isPidAlive: checkAliveFn,
    });
  };

  let ownerIdentity = probeOwnerIdentity(diskJob);
  if (ownerIdentity === 'matched' || ownerIdentity === 'unverified') {
    const reqResult = withAdmissionLock(() => {
      const latest = loadJob(jobId);
      if (!latest) return { missing: true };
      if (isJobTerminal(latest.status)) return { terminal: latest };
      if (!latest.cancelRequestedAt) {
        const nowIso = new Date().toISOString();
        const marked = {
          ...latest,
          cancelRequestedAt: nowIso,
          updatedAt: nowIso,
          revision: (latest.revision || 0) + 1,
        };
        saveJobAtomic(marked);
        return { marked };
      }
      return { marked: latest };
    });
    if (reqResult.missing) {
      return {
        ok: false,
        status: 404,
        jobId,
        errorCode: 'ERR_JOB_NOT_FOUND',
        error: `Job not found: ${jobId}`,
      };
    }
    if (reqResult.terminal) {
      return formatAlreadyTerminal(reqResult.terminal);
    }
    diskJob = reqResult.marked;

    // Wait for the live owner to observe cancelRequestedAt, terminate its child, and write terminal state
    const waitMs = Number(options.remoteCancelWaitMs) || 4500;
    const waitUntil = Date.now() + waitMs;
    let lastOwnerCheckMs = Date.now();
    while (Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 60));
      const latest = loadJob(jobId);
      if (!latest) break;
      diskJob = latest;
      if (isJobTerminal(diskJob.status)) {
        if (diskJob.status === 'cancelled') {
          return {
            ok: true,
            jobId,
            sessionId: diskJob.sessionId || null,
            status: 'cancelled',
            pid: diskJob.pid || null,
          };
        }
        return formatAlreadyTerminal(diskJob);
      }
      if (Date.now() - lastOwnerCheckMs >= 300) {
        lastOwnerCheckMs = Date.now();
        ownerIdentity = probeOwnerIdentity(diskJob);
        if (ownerIdentity === 'dead' || ownerIdentity === 'mismatched') {
          break;
        }
      }
    }

    // Re-check owner one final time before deciding whether to take over or report pending
    ownerIdentity = probeOwnerIdentity(diskJob);
    if (ownerIdentity === 'matched' || ownerIdentity === 'unverified') {
      return {
        ok: false,
        jobId,
        sessionId: diskJob.sessionId || null,
        status: diskJob.status,
        pid: diskJob.pid || null,
        cancelRequested: true,
        errorCode: 'ERR_CANCEL_PENDING',
        error: `Cancel request recorded for ${jobId}; active owner PID ${diskJob.ownerPid} has not yet settled the job (write lock retained).`,
      };
    }
  }

  // Dead/mismatched owner takeover path (orphaned job or owner crashed):
  // Refresh latest disk snapshot first so we never miss a pid written just before owner exit
  diskJob = loadJob(jobId) || diskJob;
  if (isJobTerminal(diskJob.status)) {
    return formatAlreadyTerminal(diskJob);
  }

  let killResult = { ok: true, pid: diskJob.pid || null, killed: false, alreadyExited: true };
  if (Number.isSafeInteger(diskJob.pid) && diskJob.pid > 0) {
    killResult = killProcessTreeByPid(diskJob.pid, diskJob.pidStartTime);
    if (!killResult.ok) {
      return {
        ok: false,
        jobId,
        sessionId: diskJob.sessionId || null,
        status: diskJob.status,
        pid: diskJob.pid,
        errorCode: killResult.errorCode || 'ERR_CANCEL_FAILED',
        error: killResult.error || `Failed to terminate PID ${diskJob.pid}`,
      };
    }
  }

  const finalJob = withAdmissionLock(() => {
    const latest = loadJob(jobId) || diskJob;
    if (isJobTerminal(latest.status)) return latest;
    const nowIso = new Date().toISOString();
    const updated = {
      ...latest,
      status: 'cancelled',
      completedAt: latest.completedAt || nowIso,
      updatedAt: nowIso,
      durationMs: computeJobElapsedMs(latest),
      error: 'Cancelled via codex_cancel',
      revision: (latest.revision || 0) + 1,
    };
    saveJobAtomic(updated);
    return updated;
  });

  if (finalJob.status !== 'cancelled') {
    return formatAlreadyTerminal(finalJob);
  }

  if (finalJob.sessionId) {
    clearBindingRunningIfMatchingPid(finalJob.sessionId, finalJob.pid);
  }
  jobEvents.emit('change', jobId, finalJob);

  return {
    ok: true,
    jobId,
    sessionId: finalJob.sessionId || null,
    status: finalJob.status,
    pid: finalJob.pid || null,
    alreadyExited: Boolean(killResult.alreadyExited),
  };
}

// ============================================================================
// Workspace Snapshots & Honest Diffing (P1-10)
// ============================================================================

function runGitSync(cwd, args, timeoutMs = 8000) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: out, stderr: '', exitCode: 0, errorCode: null };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || err.message || ''),
      exitCode: typeof err.status === 'number' ? err.status : null,
      errorCode: err.code || null,
    };
  }
}

function runGitAsync(cwd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout || ''), stderr: '', exitCode: 0, errorCode: null });
          return;
        }
        resolve({
          ok: false,
          stdout: String(stdout || ''),
          stderr: String(stderr || err.message || ''),
          exitCode: typeof err.code === 'number' ? err.code : null,
          errorCode: typeof err.code === 'string' ? err.code : null,
        });
      },
    );
  });
}

export function detectGitRootDetailed(cwd, options = {}) {
  const runner = typeof options.runGitSync === 'function' ? options.runGitSync : runGitSync;
  let lastRes = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = runner(cwd, ['rev-parse', '--show-toplevel'], 4000);
    if (res.ok) {
      const root = String(res.stdout || '').trim();
      return root
        ? { status: 'git', root: path.resolve(root), error: null }
        : { status: 'not-git', root: null, error: null };
    }
    if (/not a git repository/i.test(res.stderr || '')) {
      return { status: 'not-git', root: null, error: null };
    }
    if (res.errorCode === 'ENOENT') {
      // git binary not installed on host -> treat as non-git
      return { status: 'not-git', root: null, error: null };
    }
    lastRes = res;
    if (attempt === 0) sleepSyncMs(40);
  }
  return {
    status: 'error',
    root: null,
    error: lastRes?.stderr || 'git rev-parse --show-toplevel failed',
  };
}

function detectGitRoot(cwd) {
  const res = detectGitRootDetailed(cwd);
  return res.status === 'git' ? res.root : null;
}

function hashFileQuick(absPath, size) {
  if (size > MAX_HASH_BYTES) return null;
  try {
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return null;
  }
}

function countTextLinesQuick(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const buf = fs.readFileSync(absPath);
    if (buf.length === 0) return 0;
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return null;
    }
    let lines = 1;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) lines++;
    }
    if (buf[buf.length - 1] === 10) lines--;
    return lines;
  } catch {
    return null;
  }
}

function parseGitNumstatMap(cwd, gitRoot, extraArgs = []) {
  const map = new Map();
  const res = runGitSync(cwd, ['diff', '--numstat', '-z', ...extraArgs], 8000);
  if (!res.ok || !res.stdout) return { ok: res.ok, map, error: res.ok ? null : res.stderr };
  const tokens = res.stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i++];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0];
    const delRaw = parts[1];
    let fileRel = parts.slice(2).join('\t');
    if (fileRel === '' && i + 1 < tokens.length) {
      i++;
      fileRel = tokens[i++] || '';
    }
    if (!fileRel) continue;
    const abs = path.resolve(gitRoot, fileRel);
    const relToCwd = toPosixRel(path.relative(cwd, abs));
    if (!relToCwd || relToCwd.startsWith('../')) continue;
    const additions = addRaw === '-' ? null : Number.parseInt(addRaw, 10);
    const deletions = delRaw === '-' ? null : Number.parseInt(delRaw, 10);
    const prev = map.get(relToCwd);
    if (prev) {
      map.set(relToCwd, {
        additions:
          prev.additions === null || additions === null ? null : prev.additions + additions,
        deletions:
          prev.deletions === null || deletions === null ? null : prev.deletions + deletions,
      });
    } else {
      map.set(relToCwd, {
        additions: Number.isFinite(additions) ? additions : null,
        deletions: Number.isFinite(deletions) ? deletions : null,
      });
    }
  }
  return { ok: true, map, error: null };
}

function parseGitStatusMap(cwd, gitRoot) {
  const statusMap = new Map();
  const res = runGitSync(cwd, ['status', '--porcelain=v1', '-uall', '-z'], 8000);
  if (!res.ok) {
    return {
      ok: false,
      statusMap,
      truncated: false,
      error: res.stderr || 'git status failed',
    };
  }
  if (!res.stdout) {
    return { ok: true, statusMap, truncated: false, error: null };
  }
  const tokens = res.stdout.split('\0');
  let i = 0;
  let count = 0;
  let truncated = false;
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    if (count >= MAX_WALK_FILES) {
      truncated = true;
      break;
    }
    const code = entry.slice(0, 2);
    const relFromGitRoot = entry.slice(3);
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      i++;
    }
    const abs = path.resolve(gitRoot, relFromGitRoot);
    const relToCwd = toPosixRel(path.relative(cwd, abs));
    if (!relToCwd || relToCwd.startsWith('../')) continue;
    const st = safeStat(abs);
    const exists = Boolean(st && st.isFile());
    statusMap.set(relToCwd, {
      code,
      exists,
      size: exists ? st.size : 0,
      mtimeMs: exists ? st.mtimeMs : 0,
      sha1: exists ? hashFileQuick(abs, st.size) : null,
    });
    count++;
  }
  return { ok: true, statusMap, truncated, error: null };
}

export function captureWorkspaceSnapshot(cwd) {
  const resolvedCwd = normalizeDisplayPath(cwd);
  if (!resolvedCwd || !fs.existsSync(resolvedCwd)) {
    return {
      mode: 'error',
      root: resolvedCwd,
      cwd: resolvedCwd,
      isGit: false,
      gitRoot: null,
      head: null,
      complete: false,
      truncated: false,
      error: `Directory does not exist: ${resolvedCwd}`,
      statusMap: new Map(),
      numstatMap: new Map(),
      files: new Map(),
    };
  }

  const gitRoot = detectGitRoot(resolvedCwd);
  if (gitRoot) {
    const headRes = runGitSync(resolvedCwd, ['rev-parse', 'HEAD'], 4000);
    const head = headRes.ok ? headRes.stdout.trim() : null;
    const stRes = parseGitStatusMap(resolvedCwd, gitRoot);
    const nsRes = head
      ? parseGitNumstatMap(resolvedCwd, gitRoot, ['HEAD'])
      : parseGitNumstatMap(resolvedCwd, gitRoot, []);
    const complete = Boolean(stRes.ok && !stRes.truncated);
    return {
      mode: 'git',
      root: resolvedCwd,
      cwd: resolvedCwd,
      isGit: true,
      gitRoot,
      head,
      complete,
      truncated: stRes.truncated,
      error: stRes.error || (nsRes.ok ? null : nsRes.error),
      statusMap: stRes.statusMap,
      numstatMap: nsRes.map,
      files: new Map(),
    };
  }

  const files = new Map();
  let truncated = false;
  let readError = null;
  const stack = [resolvedCwd];

  while (stack.length > 0 && !truncated) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      readError = readError || err.message;
      continue;
    }
    for (const ent of entries) {
      if (files.size >= MAX_WALK_FILES) {
        truncated = true;
        break;
      }
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!EXCLUDED_WALK_DIRS.has(ent.name)) {
          stack.push(fullPath);
        }
      } else if (ent.isFile()) {
        const st = safeStat(fullPath);
        if (!st) {
          readError = readError || `Unable to stat ${fullPath}`;
          continue;
        }
        const rel = toPosixRel(path.relative(resolvedCwd, fullPath));
        files.set(rel, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha1: hashFileQuick(fullPath, st.size),
        });
      }
    }
  }

  return {
    mode: 'fs',
    root: resolvedCwd,
    cwd: resolvedCwd,
    isGit: false,
    gitRoot: null,
    head: null,
    complete: !truncated && !readError,
    truncated,
    error: readError,
    statusMap: new Map(),
    numstatMap: new Map(),
    files,
  };
}

async function hashFileQuickAsync(absPath, size) {
  if (size > MAX_HASH_BYTES) return null;
  try {
    const buf = await fs.promises.readFile(absPath);
    return crypto.createHash('sha1').update(buf).digest('hex');
  } catch {
    return null;
  }
}

async function parseGitNumstatMapAsync(cwd, gitRoot, extraArgs = []) {
  const map = new Map();
  const res = await runGitAsync(cwd, ['diff', '--numstat', '-z', ...extraArgs], 8000);
  if (!res.ok || !res.stdout) return { ok: res.ok, map, error: res.ok ? null : res.stderr };
  const tokens = res.stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i++];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0];
    const delRaw = parts[1];
    let fileRel = parts.slice(2).join('\t');
    if (fileRel === '' && i + 1 < tokens.length) {
      i++;
      fileRel = tokens[i++] || '';
    }
    if (!fileRel) continue;
    const abs = path.resolve(gitRoot, fileRel);
    const relToCwd = toPosixRel(path.relative(cwd, abs));
    if (!relToCwd || relToCwd.startsWith('../')) continue;
    const additions = addRaw === '-' ? null : Number.parseInt(addRaw, 10);
    const deletions = delRaw === '-' ? null : Number.parseInt(delRaw, 10);
    const prev = map.get(relToCwd);
    if (prev) {
      map.set(relToCwd, {
        additions:
          prev.additions === null || additions === null ? null : prev.additions + additions,
        deletions:
          prev.deletions === null || deletions === null ? null : prev.deletions + deletions,
      });
    } else {
      map.set(relToCwd, {
        additions: Number.isFinite(additions) ? additions : null,
        deletions: Number.isFinite(deletions) ? deletions : null,
      });
    }
  }
  return { ok: true, map, error: null };
}

async function parseGitStatusMapAsync(cwd, gitRoot) {
  const statusMap = new Map();
  const res = await runGitAsync(cwd, ['status', '--porcelain=v1', '-uall', '-z'], 8000);
  if (!res.ok) {
    return {
      ok: false,
      statusMap,
      truncated: false,
      error: res.stderr || 'git status failed',
    };
  }
  if (!res.stdout) {
    return { ok: true, statusMap, truncated: false, error: null };
  }
  const tokens = res.stdout.split('\0');
  let i = 0;
  let count = 0;
  let truncated = false;
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry || entry.length < 4) continue;
    if (count >= MAX_WALK_FILES) {
      truncated = true;
      break;
    }
    const code = entry.slice(0, 2);
    const relFromGitRoot = entry.slice(3);
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      i++;
    }
    const abs = path.resolve(gitRoot, relFromGitRoot);
    const relToCwd = toPosixRel(path.relative(cwd, abs));
    if (!relToCwd || relToCwd.startsWith('../')) continue;
    let st = null;
    try {
      st = await fs.promises.stat(abs);
    } catch {
      st = null;
    }
    const exists = Boolean(st && st.isFile());
    statusMap.set(relToCwd, {
      code,
      exists,
      size: exists ? st.size : 0,
      mtimeMs: exists ? st.mtimeMs : 0,
      sha1: exists ? await hashFileQuickAsync(abs, st.size) : null,
    });
    count++;
    if (count % 64 === 0) {
      await new Promise((r) => setImmediate(r));
    }
  }
  return { ok: true, statusMap, truncated, error: null };
}

export async function captureWorkspaceSnapshotAsync(cwd, { knownGitRoot = undefined } = {}) {
  const resolvedCwd = normalizeDisplayPath(cwd);
  if (!resolvedCwd || !fs.existsSync(resolvedCwd)) {
    return {
      mode: 'error',
      root: resolvedCwd,
      cwd: resolvedCwd,
      isGit: false,
      gitRoot: null,
      head: null,
      complete: false,
      truncated: false,
      error: `Directory does not exist: ${resolvedCwd}`,
      statusMap: new Map(),
      numstatMap: new Map(),
      files: new Map(),
    };
  }

  let gitRoot = knownGitRoot;
  if (gitRoot === undefined) {
    const probe = await runGitAsync(resolvedCwd, ['rev-parse', '--show-toplevel'], 4000);
    gitRoot = probe.ok && probe.stdout.trim() ? path.resolve(probe.stdout.trim()) : null;
  }

  if (gitRoot) {
    const headRes = await runGitAsync(resolvedCwd, ['rev-parse', 'HEAD'], 4000);
    const head = headRes.ok ? headRes.stdout.trim() : null;
    const [stRes, nsRes] = await Promise.all([
      parseGitStatusMapAsync(resolvedCwd, gitRoot),
      head
        ? parseGitNumstatMapAsync(resolvedCwd, gitRoot, ['HEAD'])
        : parseGitNumstatMapAsync(resolvedCwd, gitRoot, []),
    ]);
    const complete = Boolean(stRes.ok && !stRes.truncated);
    return {
      mode: 'git',
      root: resolvedCwd,
      cwd: resolvedCwd,
      isGit: true,
      gitRoot,
      head,
      complete,
      truncated: stRes.truncated,
      error: stRes.error || (nsRes.ok ? null : nsRes.error),
      statusMap: stRes.statusMap,
      numstatMap: nsRes.map,
      files: new Map(),
    };
  }

  const files = new Map();
  let truncated = false;
  let readError = null;
  const stack = [resolvedCwd];
  let visitedCount = 0;

  while (stack.length > 0 && !truncated) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      readError = readError || err.message;
      continue;
    }
    for (const ent of entries) {
      if (files.size >= MAX_WALK_FILES) {
        truncated = true;
        break;
      }
      if (ent.isSymbolicLink()) continue;
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!EXCLUDED_WALK_DIRS.has(ent.name)) {
          stack.push(fullPath);
        }
      } else if (ent.isFile()) {
        let st = null;
        try {
          st = await fs.promises.stat(fullPath);
        } catch {
          st = null;
        }
        if (!st) {
          readError = readError || `Unable to stat ${fullPath}`;
          continue;
        }
        const rel = toPosixRel(path.relative(resolvedCwd, fullPath));
        files.set(rel, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha1: await hashFileQuickAsync(fullPath, st.size),
        });
      }
      visitedCount++;
      if (visitedCount % 64 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
  }

  return {
    mode: 'fs',
    root: resolvedCwd,
    cwd: resolvedCwd,
    isGit: false,
    gitRoot: null,
    head: null,
    complete: !truncated && !readError,
    truncated,
    error: readError,
    statusMap: new Map(),
    numstatMap: new Map(),
    files,
  };
}

function didFileEntryChange(beforeEntry, afterEntry) {
  if (beforeEntry.exists !== afterEntry.exists) return true;
  if (beforeEntry.sha1 && afterEntry.sha1) {
    return beforeEntry.sha1 !== afterEntry.sha1;
  }
  return beforeEntry.size !== afterEntry.size || beforeEntry.mtimeMs !== afterEntry.mtimeMs;
}

export function compareWorkspaceSnapshots(cwd, before, after, options = {}) {
  const resolvedCwd = normalizeDisplayPath(cwd);
  const lineCountPaths =
    options && options.lineCountPaths instanceof Set ? options.lineCountPaths : null;
  const shouldCountLines = (rel) =>
    !lineCountPaths || lineCountPaths.has(normalizeRelPathKey(rel));
  if (!before || !after) {
    return { comparable: false, complete: false, reason: 'missing-snapshot', filesChanged: [] };
  }

  // Guard against mode mismatch, root mismatch, or errored snapshots
  const beforeMode = before.mode || (before.isGit ? 'git' : 'fs');
  const afterMode = after.mode || (after.isGit ? 'git' : 'fs');
  const beforeRoot = normalizePathForCompare(before.root || before.cwd || resolvedCwd);
  const afterRoot = normalizePathForCompare(after.root || after.cwd || resolvedCwd);
  if (beforeMode === 'error' || afterMode === 'error') {
    return { comparable: false, complete: false, reason: 'snapshot-error', filesChanged: [] };
  }
  if (beforeMode !== afterMode) {
    return { comparable: false, complete: false, reason: 'mode-mismatch', filesChanged: [] };
  }
  if (beforeRoot !== afterRoot) {
    return { comparable: false, complete: false, reason: 'root-mismatch', filesChanged: [] };
  }

  const bothComplete = Boolean(
    before.complete !== false &&
      after.complete !== false &&
      !before.truncated &&
      !after.truncated &&
      !before.error &&
      !after.error,
  );

  if (beforeMode === 'git') {
    if (!bothComplete && (before.error || after.error)) {
      return { comparable: false, complete: false, reason: 'git-status-error', filesChanged: [] };
    }
    const changed = new Map();

    // 1. Committed changes if HEAD moved
    if (before.head && after.head && before.head !== after.head) {
      const ns = runGitSync(
        resolvedCwd,
        ['diff', '--name-status', '-z', before.head, after.head],
        8000,
      );
      const commitNumstat = parseGitNumstatMap(resolvedCwd, after.gitRoot, [
        before.head,
        after.head,
      ]);
      if (ns.ok && ns.stdout) {
        const tokens = ns.stdout.split('\0');
        let i = 0;
        while (i < tokens.length) {
          const stCode = tokens[i++];
          if (!stCode) continue;
          let relFromGit;
          if (stCode.startsWith('R') || stCode.startsWith('C')) {
            i++;
            relFromGit = tokens[i++] || '';
          } else {
            relFromGit = tokens[i++] || '';
          }
          if (!relFromGit) continue;
          const abs = path.resolve(after.gitRoot, relFromGit);
          const relToCwd = toPosixRel(path.relative(resolvedCwd, abs));
          if (!relToCwd || relToCwd.startsWith('../')) continue;
          let action = 'modified';
          if (stCode.startsWith('A')) action = 'created';
          else if (stCode.startsWith('D')) action = 'deleted';
          const stats = shouldCountLines(relToCwd) ? commitNumstat.map.get(relToCwd) : null;
          changed.set(relToCwd, {
            path: relToCwd,
            action,
            additions: stats ? stats.additions : null,
            deletions: stats ? stats.deletions : null,
          });
        }
      }
    }

    // 2. Working tree & untracked changes
    const allPaths = new Set([...before.statusMap.keys(), ...after.statusMap.keys()]);
    for (const rel of allPaths) {
      const b = before.statusMap.get(rel);
      const a = after.statusMap.get(rel);

      if (!b && a) {
        let action = 'modified';
        if (!a.exists || a.code.includes('D')) action = 'deleted';
        else if (a.code === '??' || a.code[0] === 'A') action = 'created';
        if (action === 'deleted' && !bothComplete) continue;
        const countAllowed = shouldCountLines(rel);
        const ns = countAllowed ? after.numstatMap.get(rel) : null;
        let additions = ns ? ns.additions : null;
        let deletions = ns ? ns.deletions : null;
        if (countAllowed && action === 'created' && additions === null && a.exists) {
          const lines = countTextLinesQuick(path.join(resolvedCwd, rel));
          if (lines !== null) {
            additions = lines;
            deletions = 0;
          }
        }
        changed.set(rel, { path: rel, action, additions, deletions });
      } else if (b && !a) {
        if (!bothComplete) continue;
        const abs = path.join(resolvedCwd, rel);
        const existsNow = safeFileExists(abs);
        if (!existsNow && b.exists) {
          changed.set(rel, { path: rel, action: 'deleted', additions: null, deletions: null });
        } else if (existsNow && !changed.has(rel)) {
          const st = safeStat(abs);
          const curSha = st ? hashFileQuick(abs, st.size) : null;
          if (curSha && b.sha1 && curSha !== b.sha1) {
            changed.set(rel, { path: rel, action: 'modified', additions: null, deletions: null });
          }
        }
      } else if (b && a && didFileEntryChange(b, a)) {
        let action = 'modified';
        if (!a.exists) action = 'deleted';
        else if (!b.exists) action = 'created';
        if (action === 'deleted' && !bothComplete) continue;
        const countAllowed = shouldCountLines(rel);
        const nsAfter = countAllowed ? after.numstatMap.get(rel) : null;
        const nsBefore = countAllowed ? before.numstatMap.get(rel) : null;
        let additions = nsAfter ? nsAfter.additions : null;
        let deletions = nsAfter ? nsAfter.deletions : null;
        if (
          nsAfter &&
          nsBefore &&
          nsAfter.additions !== null &&
          nsBefore.additions !== null &&
          nsAfter.deletions !== null &&
          nsBefore.deletions !== null
        ) {
          const dAdd = nsAfter.additions - nsBefore.additions;
          const dDel = nsAfter.deletions - nsBefore.deletions;
          if (dAdd >= 0 && dDel >= 0 && (dAdd > 0 || dDel > 0)) {
            additions = dAdd;
            deletions = dDel;
          }
        }
        changed.set(rel, { path: rel, action, additions, deletions });
      }
    }

    return {
      comparable: true,
      complete: bothComplete,
      reason: bothComplete ? null : 'incomplete-snapshot',
      filesChanged: [...changed.values()].sort((x, y) => x.path.localeCompare(y.path)),
    };
  }

  // Non-Git directory diff
  const changes = [];
  for (const [rel, afterMeta] of after.files.entries()) {
    const beforeMeta = before.files.get(rel);
    if (!beforeMeta) {
      // On truncated/incomplete scans, a file newly inside the 5000 cap may just be a boundary shift
      if (!bothComplete) continue;
      const lines = shouldCountLines(rel)
        ? countTextLinesQuick(path.join(resolvedCwd, rel))
        : null;
      changes.push({
        path: rel,
        action: 'created',
        additions: lines,
        deletions: lines !== null ? 0 : null,
      });
    } else {
      const modified =
        beforeMeta.sha1 && afterMeta.sha1
          ? beforeMeta.sha1 !== afterMeta.sha1
          : beforeMeta.size !== afterMeta.size || beforeMeta.mtimeMs !== afterMeta.mtimeMs;
      if (modified) {
        changes.push({
          path: rel,
          action: 'modified',
          additions: null,
          deletions: null,
        });
      }
    }
  }
  // NEVER report `deleted` on incomplete/truncated/errored scans
  if (bothComplete) {
    for (const rel of before.files.keys()) {
      if (!after.files.has(rel)) {
        changes.push({
          path: rel,
          action: 'deleted',
          additions: null,
          deletions: null,
        });
      }
    }
  }
  return {
    comparable: true,
    complete: bothComplete,
    reason: bothComplete ? null : 'incomplete-snapshot',
    filesChanged: changes.sort((x, y) => x.path.localeCompare(y.path)),
  };
}

export function diffWorkspaceSnapshots(cwd, before, after) {
  const cmp = compareWorkspaceSnapshots(cwd, before, after);
  const arr = cmp.filesChanged;
  Object.defineProperty(arr, 'comparable', { value: cmp.comparable, enumerable: false });
  Object.defineProperty(arr, 'complete', { value: cmp.complete, enumerable: false });
  Object.defineProperty(arr, 'reason', { value: cmp.reason, enumerable: false });
  return arr;
}

function diffWorktreeChanges(worktreeCwd, baseHead, options = {}) {
  const afterSnap = captureWorkspaceSnapshot(worktreeCwd);
  if (afterSnap.mode !== 'git' || !afterSnap.complete) {
    return { filesChanged: [], complete: false, comparable: false };
  }
  const syntheticBefore = {
    mode: 'git',
    root: afterSnap.root,
    cwd: afterSnap.cwd,
    isGit: true,
    gitRoot: afterSnap.gitRoot,
    head: baseHead || afterSnap.head,
    complete: true,
    truncated: false,
    error: null,
    statusMap: new Map(),
    numstatMap: new Map(),
    files: new Map(),
  };
  const cmp = compareWorkspaceSnapshots(worktreeCwd, syntheticBefore, afterSnap, options);
  return {
    filesChanged: cmp.filesChanged,
    complete: cmp.comparable && cmp.complete,
    comparable: cmp.comparable,
  };
}

function normalizeEventChangeAction(rawKind) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k === 'add' || k === 'added' || k === 'create' || k === 'created') return 'created';
  if (k === 'delete' || k === 'deleted' || k === 'remove' || k === 'removed') return 'deleted';
  if (k === 'update' || k === 'updated' || k === 'modify' || k === 'modified' || k === 'edit') {
    return 'modified';
  }
  return 'modified';
}

function mergeEventChangeAction(prevAction, nextAction) {
  if (!prevAction) return nextAction;
  if (prevAction === 'created' && nextAction === 'modified') return 'created';
  if (prevAction === 'deleted' && nextAction === 'created') return 'modified';
  return nextAction;
}

function normalizeEventChangePath(rawPath, effectiveCwd, gitRoot = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const cleaned = stripWinLongPrefix(rawPath.trim());
  const baseCwd = normalizeDisplayPath(effectiveCwd);
  let abs;
  if (path.isAbsolute(cleaned) || /^[a-zA-Z]:[\\/]/.test(cleaned)) {
    abs = path.resolve(cleaned);
  } else {
    abs = path.resolve(baseCwd, cleaned);
    if (gitRoot && !safeLstat(abs)) {
      const viaGit = path.resolve(gitRoot, cleaned);
      if (safeLstat(viaGit)) abs = viaGit;
    }
  }
  let rel = toPosixRel(path.relative(baseCwd, abs));
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    try {
      const realCwd = fs.realpathSync(baseCwd);
      const realAbs = safeLstat(abs) ? fs.realpathSync(abs) : abs;
      const realRel = toPosixRel(path.relative(realCwd, realAbs));
      if (realRel && realRel !== '..' && !realRel.startsWith('../') && !path.isAbsolute(realRel)) {
        rel = realRel;
      }
    } catch {
      // keep rel
    }
  }
  while (rel.startsWith('./')) rel = rel.slice(2);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return toPosixRel(cleaned);
  }
  return rel;
}

function buildEventChangeMap(eventChanges, effectiveCwd, gitRoot = null) {
  const map = new Map();
  for (const ch of eventChanges || []) {
    if (!ch || typeof ch.path !== 'string' || !ch.path.trim()) continue;
    const relPath = normalizeEventChangePath(ch.path, effectiveCwd, gitRoot);
    if (!relPath) continue;
    const key = normalizeRelPathKey(relPath);
    const act = normalizeEventChangeAction(ch.kind ?? ch.action);
    const prev = map.get(key);
    if (prev) {
      prev.action = mergeEventChangeAction(prev.action, act);
    } else {
      map.set(key, { path: relPath, action: act });
    }
  }
  return map;
}

export function attributeTurnFileChanges({
  effectiveCwd,
  gitRoot = null,
  eventChanges = [],
  snapshotChanges = [],
  sawFileChangeEvent = false,
  sawJsonlEvents = false,
} = {}) {
  const eventMap = buildEventChangeMap(eventChanges, effectiveCwd, gitRoot);
  const snapMap = new Map();
  for (const sc of snapshotChanges || []) {
    if (!sc || typeof sc.path !== 'string' || !sc.path.trim()) continue;
    snapMap.set(normalizeRelPathKey(sc.path), sc);
  }

  if (sawFileChangeEvent) {
    const filesChanged = [];
    for (const [key, evEntry] of eventMap.entries()) {
      const snap = snapMap.get(key) || null;
      let additions = snap && typeof snap.additions === 'number' ? snap.additions : null;
      let deletions = snap && typeof snap.deletions === 'number' ? snap.deletions : null;
      if (additions === null && evEntry.action === 'created' && effectiveCwd) {
        const abs = path.isAbsolute(evEntry.path)
          ? evEntry.path
          : path.resolve(effectiveCwd, evEntry.path);
        const lines = countTextLinesQuick(abs);
        if (lines !== null) {
          additions = lines;
          deletions = 0;
        }
      }
      filesChanged.push({
        path: snap ? snap.path : evEntry.path,
        action: evEntry.action,
        additions,
        deletions,
      });
    }

    const unattributedChanges = [];
    for (const sc of snapshotChanges || []) {
      if (!sc || typeof sc.path !== 'string' || !sc.path.trim()) continue;
      if (!eventMap.has(normalizeRelPathKey(sc.path))) {
        unattributedChanges.push({
          path: sc.path,
          action: sc.action || 'modified',
        });
      }
    }

    filesChanged.sort((a, b) => a.path.localeCompare(b.path));
    unattributedChanges.sort((a, b) => a.path.localeCompare(b.path));
    return {
      filesChanged,
      unattributedChanges,
      attribution: 'events+snapshot',
    };
  }

  const unattributedChanges = (snapshotChanges || [])
    .filter((sc) => sc && typeof sc.path === 'string' && sc.path.trim())
    .map((sc) => ({
      path: sc.path,
      action: sc.action || 'modified',
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  if (unattributedChanges.length > 0) {
    return {
      filesChanged: [],
      unattributedChanges,
      attribution: 'snapshot',
    };
  }

  // #14: Only report 'events+snapshot' when actual file_change events were observed;
  // ordinary JSONL messages (thread.started / agent_message) are not file-change evidence.
  return {
    filesChanged: [],
    unattributedChanges: [],
    attribution: 'snapshot',
  };
}

function aggregateSessionUnattributedChanges(turns) {
  const map = new Map();
  for (const t of turns || []) {
    const turnIdx = t?.turnIndex || 1;
    if (!Array.isArray(t?.unattributedChanges)) continue;
    for (const ch of t.unattributedChanges) {
      if (!ch || typeof ch.path !== 'string' || !ch.path.trim()) continue;
      const key = normalizeRelPathKey(ch.path);
      const prev = map.get(key);
      if (prev) {
        prev.lastAction = ch.action || prev.lastAction;
        if (!prev.turns.includes(turnIdx)) prev.turns.push(turnIdx);
      } else {
        map.set(key, {
          path: ch.path,
          lastAction: ch.action || 'modified',
          turns: [turnIdx],
        });
      }
    }
  }
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// ============================================================================
// Dashboard State & Session Details (P1-8, P1-9, P1-12)
// ============================================================================

function parseSandboxPolicy(raw) {
  if (!raw) return '';
  if (typeof raw === 'object' && raw.type) return String(raw.type);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.type) return String(parsed.type);
      } catch {
        // ignore
      }
    }
    return trimmed;
  }
  return '';
}

function toEpochMs(msVal, secVal, isoVal) {
  if (typeof msVal === 'number' && Number.isFinite(msVal) && msVal > 0) return msVal;
  if (typeof secVal === 'number' && Number.isFinite(secVal) && secVal > 0) return secVal * 1000;
  if (typeof isoVal === 'string' && isoVal) {
    const parsed = Date.parse(isoVal);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function aggregateTurnsUsage(turns) {
  let inp = 0;
  let cached = 0;
  let out = 0;
  let hasKnown = false;
  for (const t of turns || []) {
    if (!t?.usage || typeof t.usage !== 'object') continue;
    const tIn = Number(t.usage.inputTokens);
    const tCached = Number(t.usage.cachedInputTokens);
    const tOut = Number(t.usage.outputTokens);
    if (
      (Number.isFinite(tIn) && tIn > 0) ||
      (Number.isFinite(tOut) && tOut > 0)
    ) {
      hasKnown = true;
      inp += Math.max(0, tIn || 0);
      cached += Math.max(0, tCached || 0);
      out += Math.max(0, tOut || 0);
    }
  }
  return hasKnown ? makeUsageObj(inp, cached, out) : null;
}

function buildSessionSummary(binding, nativeRow) {
  const sessionId = binding?.sessionId || nativeRow?.id;
  const running = resolveEffectiveRunning(binding);
  const archived = running
    ? false
    : Boolean(isBindingTerminal(binding) || (nativeRow && Number(nativeRow.archived) !== 0));

  const turns = Array.isArray(binding?.turns) ? binding.turns : [];
  const filesTouched = Array.isArray(binding?.filesTouched) ? binding.filesTouched : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;

  const createdMs = Math.min(
    ...[
      toEpochMs(nativeRow?.created_at_ms, nativeRow?.created_at, null),
      toEpochMs(null, null, binding?.createdAt),
    ].filter((v) => v > 0),
    Date.now(),
  );
  const updatedMs = Math.max(
    toEpochMs(nativeRow?.updated_at_ms, nativeRow?.updated_at, null),
    toEpochMs(null, null, binding?.updatedAt),
    createdMs,
  );

  const usage = aggregateTurnsUsage(turns);

  const rawRootId = binding?.agyRootConversationId || binding?.agyConversationId || 'unbound';
  const rawConvId = binding?.agyConversationId || rawRootId;
  const rawTitle = binding?.agyConversationTitle || '';
  const localMeta = resolveAgyLocalMetadata(rawConvId, {
    hintRootId: rawRootId,
    hintTitle: rawTitle,
  });

  const agyConversationId = rawConvId;
  const agyRootConversationId =
    localMeta.foundOnDisk && localMeta.rootConversationId
      ? localMeta.rootConversationId
      : rawRootId;
  const agyConversationTitle = localMeta.liveTitleFound
    ? localMeta.title
    : rawTitle || localMeta.title || '';

  const hasValidBindingCaller =
    typeof binding?.agyCallerKind === 'string' && ALLOWED_CALLER_KINDS.has(binding.agyCallerKind);
  let agyCallerKind;
  let agyCallerRole;
  if (localMeta.foundOnDisk) {
    agyCallerKind = localMeta.callerKind;
    agyCallerRole = localMeta.callerRole;
  } else if (hasValidBindingCaller) {
    agyCallerKind = binding.agyCallerKind;
    agyCallerRole = sanitizeCallerRole(binding.agyCallerRole || '');
  } else {
    const resolvedCaller = resolveAgyCallerInfo({ agyConversationId, agyRootConversationId });
    agyCallerKind = resolvedCaller.callerKind;
    agyCallerRole = resolvedCaller.callerRole;
  }

  const title =
    (binding?.title && String(binding.title).trim()) ||
    (nativeRow?.title && String(nativeRow.title).trim()) ||
    (nativeRow?.name && String(nativeRow.name).trim()) ||
    (nativeRow?.first_user_message && String(nativeRow.first_user_message).trim().slice(0, 80)) ||
    sessionId;

  const cwd = normalizeDisplayPath(binding?.cwd || nativeRow?.cwd || '');
  const model = nativeRow?.model || binding?.model || '';
  const reasoningEffort = nativeRow?.reasoning_effort || binding?.effort || '';
  const sandbox =
    binding?.sandbox || parseSandboxPolicy(nativeRow?.sandbox_policy) || 'workspace-write';

  const lastReview =
    lastTurn && lastTurn.review && typeof lastTurn.review === 'object' ? lastTurn.review : null;

  return {
    sessionId,
    title,
    cwd,
    model,
    reasoningEffort,
    sandbox,
    running,
    archived,
    forkedFromSessionId: binding?.forkedFromSessionId || null,
    revision: typeof binding?.revision === 'number' ? binding.revision : 1,
    agyConversationId,
    agyRootConversationId,
    agyConversationTitle,
    agyCallerKind,
    agyCallerRole,
    gitBranch: nativeRow?.git_branch || binding?.gitBranch || null,
    turnCount: turns.length,
    filesTouchedCount: filesTouched.length,
    lastTurnMode: lastTurn?.mode || null,
    lastReviewVerdict: lastReview?.verdict || null,
    lastReviewFindingsCount: Array.isArray(lastReview?.findings) ? lastReview.findings.length : 0,
    lastPromptPreview: lastTurn?.prompt
      ? String(lastTurn.prompt).slice(0, 160)
      : String(nativeRow?.first_user_message || '').slice(0, 160),
    lastResponsePreview: lastTurn?.finalMessage
      ? String(lastTurn.finalMessage).slice(0, 200)
      : '',
    usage,
    tokensUsed:
      Number(nativeRow?.tokens_used) || (usage ? usage.inputTokens + usage.outputTokens : 0),
    createdAt: new Date(createdMs).toISOString(),
    updatedAt: new Date(updatedMs).toISOString(),
    updatedAtMs: updatedMs,
  };
}

function formatCompactCallerTag(kind, role) {
  if (kind === 'swarm') return role ? `swarm:${role}` : 'swarm';
  if (kind === 'subagent') return role ? `subagent:${role}` : 'subagent';
  if (kind === 'main') return 'main';
  if (kind === 'unknown') return 'unknown';
  return 'unbound';
}

export function getCallerActiveSessionsSnapshot(agyConversationId, { limit = 20 } = {}) {
  const convId =
    typeof agyConversationId === 'string' && agyConversationId.trim()
      ? agyConversationId.trim()
      : '';
  if (!convId || convId === 'unbound') {
    return { activeSessionCount: 0, activeSessions: [] };
  }

  const bindings = loadAllBindings();
  const nativeRes = readNativeThreadsMap();
  const isAuthoritative = nativeRes.status === 'ok';
  const cachedNative = getLastKnownGoodNative(nativeRes.dbPath);
  const nativeMap = isAuthoritative ? nativeRes.threads : (cachedNative?.threads || null);

  const matched = [];
  for (const binding of bindings) {
    if (!binding || !isValidSessionId(binding.sessionId)) continue;
    if (binding.deleted === true || binding.state === 'deleted') continue;
    if (hasSessionTombstone(binding.sessionId)) continue;

    const bConv = binding.agyConversationId || binding.agyRootConversationId || 'unbound';
    const bRoot = binding.agyRootConversationId || bConv;
    if (bRoot !== convId && bConv !== convId) continue;

    const nativeRow = nativeMap ? nativeMap.get(binding.sessionId) || null : null;
    const isRunning = resolveEffectiveRunning(binding);
    if (nativeMap) {
      const isNativeAlive = Boolean(nativeRow) && Number(nativeRow.archived) === 0;
      if (!isRunning && (!isNativeAlive || isBindingTerminal(binding))) continue;
    } else if (!isRunning && isBindingTerminal(binding)) {
      continue;
    }

    matched.push(buildSessionSummary(binding, nativeRow));
  }

  matched.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const capped = Math.max(1, Math.min(Number(limit) || 20, 50));
  return {
    activeSessionCount: matched.length,
    activeSessions: matched.slice(0, capped).map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      sandbox: s.sandbox,
      caller: formatCompactCallerTag(s.agyCallerKind, s.agyCallerRole),
      turns: s.turnCount,
      running: s.running,
    })),
  };
}

export function getActiveDashboardState(currentConversationId) {
  const normalizedCurrentId =
    typeof currentConversationId === 'string' && currentConversationId.trim()
      ? currentConversationId.trim()
      : null;
  const currentMeta = normalizedCurrentId
    ? resolveAgyLocalMetadata(normalizedCurrentId)
    : null;
  const normalizedCurrentRootId =
    currentMeta?.foundOnDisk && currentMeta.rootConversationId
      ? currentMeta.rootConversationId
      : normalizedCurrentId;

  const bindings = loadAllBindings();
  const nativeRes = readNativeThreadsMap();
  const isAuthoritative = nativeRes.status === 'ok';
  const stale = !isAuthoritative;

  const cachedNative = getLastKnownGoodNative(nativeRes.dbPath);
  let nativeMap;
  if (isAuthoritative) {
    nativeMap = nativeRes.threads;
  } else if (cachedNative?.threads) {
    nativeMap = cachedNative.threads;
  } else {
    nativeMap = null;
  }

  const aliveSessions = [];
  const archivedSessionsRaw = [];

  for (const binding of bindings) {
    if (!binding || !isValidSessionId(binding.sessionId)) continue;
    if (binding.deleted === true || binding.state === 'deleted') continue;
    if (hasSessionTombstone(binding.sessionId)) continue;

    const nativeRow = nativeMap ? nativeMap.get(binding.sessionId) || null : null;
    const isRunning = resolveEffectiveRunning(binding);
    const isLocallyArchived = binding.archived === true || binding.state === 'archived';
    const isNativelyArchived = Boolean(nativeRow) && Number(nativeRow.archived) !== 0;

    if (isAuthoritative) {
      const isNativeAlive = Boolean(nativeRow) && Number(nativeRow.archived) === 0;
      if (!isRunning && (!isNativeAlive || isBindingTerminal(binding))) {
        if ((isLocallyArchived || isNativelyArchived) && Boolean(nativeRow)) {
          archivedSessionsRaw.push(buildSessionSummary(binding, nativeRow));
        }
        continue;
      }
    } else if (nativeMap) {
      // Transient SQLite failure with last-known-good snapshot
      const isLastKnownAlive = Boolean(nativeRow) && Number(nativeRow.archived) === 0;
      if (!isRunning && (!isLastKnownAlive || isBindingTerminal(binding))) {
        if ((isLocallyArchived || isNativelyArchived) && Boolean(nativeRow)) {
          archivedSessionsRaw.push(buildSessionSummary(binding, nativeRow));
        }
        continue;
      }
    } else {
      // Transient SQLite failure before any good snapshot: don't falsely empty non-terminal bindings
      if (!isRunning && isBindingTerminal(binding)) {
        if (isLocallyArchived) {
          archivedSessionsRaw.push(buildSessionSummary(binding, nativeRow));
        }
        continue;
      }
    }

    aliveSessions.push(buildSessionSummary(binding, nativeRow));
  }

  aliveSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  archivedSessionsRaw.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const archivedSessions = archivedSessionsRaw.slice(0, 50).map((s) => ({
    sessionId: s.sessionId,
    title: s.title,
    cwd: s.cwd,
    sandbox: s.sandbox,
    agyConversationId: s.agyConversationId,
    agyRootConversationId: s.agyRootConversationId,
    agyConversationTitle: s.agyConversationTitle,
    agyCallerKind: s.agyCallerKind,
    agyCallerRole: s.agyCallerRole,
    turnCount: s.turnCount,
    updatedAt: s.updatedAt,
  }));

  const currentSessions = normalizedCurrentId
    ? aliveSessions.filter(
        (s) =>
          s.agyRootConversationId === normalizedCurrentId ||
          s.agyConversationId === normalizedCurrentId ||
          (normalizedCurrentRootId && s.agyRootConversationId === normalizedCurrentRootId),
      )
    : [];

  const latestResumableCandidate =
    currentSessions.find((s) => !s.running && !s.archived) || null;
  const latestResumable = latestResumableCandidate
    ? {
        sessionId: latestResumableCandidate.sessionId,
        title: latestResumableCandidate.title,
        cwd: latestResumableCandidate.cwd,
        sandbox: latestResumableCandidate.sandbox,
        agyCallerKind: latestResumableCandidate.agyCallerKind,
        turnCount: latestResumableCandidate.turnCount,
        updatedAt: latestResumableCandidate.updatedAt,
      }
    : null;

  const groupMap = new Map();
  let totalFilesTouched = 0;
  let runningCount = 0;

  for (const s of aliveSessions) {
    if (s.running) runningCount++;
    totalFilesTouched += s.filesTouchedCount || 0;

    const groupId = s.agyRootConversationId || 'unbound';
    let group = groupMap.get(groupId);
    if (!group) {
      const groupMeta =
        groupId && groupId !== 'unbound' ? resolveAgyLocalMetadata(groupId) : null;
      const liveGroupTitle = groupMeta?.liveTitleFound ? groupMeta.title : '';
      group = {
        agyConversationId: groupId,
        agyConversationTitle:
          liveGroupTitle ||
          s.agyConversationTitle ||
          (groupId === 'unbound' ? '未绑定对话' : groupId),
        count: 0,
        runningCount: 0,
        mainCount: 0,
        subagentCount: 0,
        swarmCount: 0,
        updatedAt: s.updatedAt,
        updatedAtMs: s.updatedAtMs,
        sessions: [],
      };
      groupMap.set(groupId, group);
    }
    if (!group.agyConversationTitle || group.agyConversationTitle === groupId) {
      if (s.agyConversationTitle) group.agyConversationTitle = s.agyConversationTitle;
    }
    group.sessions.push(s);
    group.count = group.sessions.length;
    if (s.agyCallerKind === 'swarm') group.swarmCount++;
    else if (s.agyCallerKind === 'subagent') group.subagentCount++;
    else if (s.agyCallerKind === 'main') group.mainCount++;
    if (s.running) group.runningCount++;
    if (s.updatedAtMs > group.updatedAtMs) {
      group.updatedAtMs = s.updatedAtMs;
      group.updatedAt = s.updatedAt;
    }
  }

  const agyGroups = [...groupMap.values()]
    .filter((g) => g.sessions.length > 0)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const bin = resolveCodexCliBinary();
  const setupStatus = inspectCodexEnvironment();

  return {
    currentConversationId: normalizedCurrentId,
    stale,
    sqliteStatus: nativeRes.status,
    sqliteError: nativeRes.error,
    setupStatus,
    currentSessions,
    latestResumable,
    archivedSessions,
    agyGroups,
    stats: {
      totalAlive: aliveSessions.length,
      runningCount,
      currentCount: currentSessions.length,
      archivedCount: archivedSessionsRaw.length,
      agyGroupCount: agyGroups.length,
      totalFilesTouched,
    },
    codexStatus: {
      available: Boolean(bin.path),
      path: bin.path,
      source: bin.source,
      sqliteAvailable: nativeRes.status === 'ok',
      sqliteStatus: nativeRes.status,
      sqliteError: nativeRes.error,
    },
  };
}

function toCompactListSession(s, { includeGroup = false } = {}) {
  const item = {
    sessionId: s.sessionId,
    title: s.title,
    cwd: s.cwd,
    sandbox: s.sandbox,
    caller: formatCompactCallerTag(s.agyCallerKind, s.agyCallerRole),
    turns: s.turnCount,
    running: Boolean(s.running),
    ...(s.forkedFromSessionId ? { forkedFrom: s.forkedFromSessionId } : {}),
    ...(s.lastReviewVerdict ? { reviewVerdict: s.lastReviewVerdict } : {}),
    updatedAt: s.updatedAt,
  };
  if (includeGroup) {
    item.agyConversationId = s.agyRootConversationId || s.agyConversationId || 'unbound';
    if (s.agyConversationTitle) item.agyConversationTitle = s.agyConversationTitle;
  }
  return item;
}

function toCompactArchivedSession(s, { includeGroup = false } = {}) {
  const item = {
    sessionId: s.sessionId,
    title: s.title,
    cwd: s.cwd,
    sandbox: s.sandbox,
    caller: formatCompactCallerTag(s.agyCallerKind, s.agyCallerRole),
    turns: s.turnCount,
    updatedAt: s.updatedAt,
  };
  if (includeGroup) {
    item.agyConversationId = s.agyRootConversationId || s.agyConversationId || 'unbound';
    if (s.agyConversationTitle) item.agyConversationTitle = s.agyConversationTitle;
  }
  return item;
}

export function shapeCompactListPayload(state, jobs, validated) {
  const scope = validated?.scope === 'current' ? 'current' : 'all';
  const includeArchived = Boolean(validated?.includeArchived);
  const limit = Math.max(1, Math.min(Number(validated?.limit) || DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT));
  const convId = state.currentConversationId || null;

  const ready = Boolean(state.setupStatus?.ready);
  const latestResumable = state.latestResumable
    ? {
        sessionId: state.latestResumable.sessionId,
        title: state.latestResumable.title,
        cwd: state.latestResumable.cwd,
        sandbox: state.latestResumable.sandbox,
        turns: state.latestResumable.turnCount,
      }
    : null;

  const allArchived = Array.isArray(state.archivedSessions) ? state.archivedSessions : [];
  const resolvedRootId =
    convId
      ? resolveAgyLocalMetadata(convId)?.rootConversationId || convId
      : null;
  const scopedArchived =
    scope === 'current' && convId
      ? allArchived.filter(
          (s) =>
            s.agyRootConversationId === convId ||
            s.agyConversationId === convId ||
            (resolvedRootId && s.agyRootConversationId === resolvedRootId),
        )
      : scope === 'current'
        ? []
        : allArchived;
  const archivedCount =
    scope === 'current'
      ? scopedArchived.length
      : Number(state.stats?.archivedCount ?? allArchived.length);

  const base = {
    ok: true,
    scope,
    ready,
    ...(!ready && state.setupStatus?.reasonCode ? { reasonCode: state.setupStatus.reasonCode } : {}),
    currentConversationId: convId,
    stale: Boolean(state.stale),
    sqliteStatus: state.sqliteStatus,
    ...(state.sqliteError ? { sqliteError: state.sqliteError } : {}),
    latestResumable,
  };

  if (scope === 'current') {
    const rawCurrent = Array.isArray(state.currentSessions) ? state.currentSessions : [];
    const currentSessions = rawCurrent.slice(0, limit).map((s) => toCompactListSession(s));
    base.currentSessions = currentSessions;
    base.truncated = rawCurrent.length > currentSessions.length;
  } else {
    const seen = new Set();
    const flatAlive = [];
    for (const g of Array.isArray(state.agyGroups) ? state.agyGroups : []) {
      for (const s of Array.isArray(g.sessions) ? g.sessions : []) {
        if (!seen.has(s.sessionId)) {
          seen.add(s.sessionId);
          flatAlive.push(s);
        }
      }
    }
    flatAlive.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    const sessions = flatAlive
      .slice(0, limit)
      .map((s) => toCompactListSession(s, { includeGroup: true }));
    base.sessions = sessions;
    base.truncated = flatAlive.length > sessions.length;
  }

  base.archivedCount = archivedCount;
  if (includeArchived) {
    const archivedSlice = scopedArchived
      .slice(0, limit)
      .map((s) => toCompactArchivedSession(s, { includeGroup: scope === 'all' }));
    base.archivedSessions = archivedSlice;
    base.archivedTruncated = archivedCount > archivedSlice.length;
  }

  base.jobs = Array.isArray(jobs) ? jobs : [];
  base.stats = {
    currentCount: Number(state.stats?.currentCount || 0),
    totalAlive: Number(state.stats?.totalAlive || 0),
    runningCount: Number(state.stats?.runningCount || 0),
    archivedCount: Number(state.stats?.archivedCount || 0),
    agyGroupCount: Number(state.stats?.agyGroupCount || 0),
  };

  return base;
}

export function getSessionDetail(sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const binding = loadBinding(sessionId);
  const nativeRes = readNativeThreadsMap();
  const cachedNative = getLastKnownGoodNative(nativeRes.dbPath);
  const nativeMap =
    nativeRes.status === 'ok'
      ? nativeRes.threads
      : (cachedNative?.threads || new Map());
  const nativeRow = nativeMap.get(sessionId) || null;
  if (!binding && !nativeRow) return null;

  const summary = buildSessionSummary(binding, nativeRow);
  const rollout = parseRolloutDetails(nativeRow?.rollout_path);

  let turns = [];
  if (Array.isArray(binding?.turns) && binding.turns.length > 0) {
    turns = binding.turns.map((t, idx) => {
      // Never backfill unknown turn usage by array index from rollout (prevents cross-turn misattribution)
      let turnUsage = null;
      if (
        t.usage &&
        typeof t.usage === 'object' &&
        ((Number(t.usage.inputTokens) || 0) > 0 || (Number(t.usage.outputTokens) || 0) > 0)
      ) {
        turnUsage = makeUsageObj(
          t.usage.inputTokens,
          t.usage.cachedInputTokens,
          t.usage.outputTokens,
        );
      }
      return {
        turnIndex: t.turnIndex || idx + 1,
        mode: t.mode || (idx === 0 ? 'run' : 'resume'),
        prompt: t.prompt || '',
        finalMessage: t.finalMessage || '',
        exitCode: typeof t.exitCode === 'number' ? t.exitCode : 0,
        durationMs: typeof t.durationMs === 'number' ? t.durationMs : null,
        startedAt: t.startedAt || null,
        completedAt: t.completedAt || null,
        usage: turnUsage,
        filesChanged: Array.isArray(t.filesChanged) ? t.filesChanged : [],
        unattributedChanges: Array.isArray(t.unattributedChanges) ? t.unattributedChanges : [],
        attribution: t.attribution || null,
        ...(t.imagesCount > 0 ? { imagesCount: t.imagesCount } : {}),
        ...(t.reviewTarget ? { reviewTarget: t.reviewTarget } : {}),
        ...(t.reviewFocus ? { reviewFocus: t.reviewFocus } : {}),
        ...(t.review ? { review: t.review } : {}),
      };
    });
  } else if (!rollout.truncated && rollout.turns.length > 0) {
    turns = rollout.turns.map((rt, idx) => ({
      turnIndex: rt.turnIndex || idx + 1,
      mode: idx === 0 ? 'run' : 'resume',
      prompt: rt.prompt,
      finalMessage: rt.response,
      exitCode: 0,
      durationMs: rt.durationMs,
      startedAt: rt.startedAt,
      completedAt: rt.completedAt,
      usage: rt.usage,
      filesChanged: [],
      unattributedChanges: [],
      attribution: null,
    }));
  }

  const filesTouched = Array.isArray(binding?.filesTouched) ? binding.filesTouched : [];
  const unattributedChanges = aggregateSessionUnattributedChanges(turns);
  const effectiveUsage =
    rollout.usage.inputTokens > 0
      ? makeUsageObj(
          rollout.usage.inputTokens,
          rollout.usage.cachedInputTokens,
          rollout.usage.outputTokens,
        )
      : summary.usage;

  return {
    ...summary,
    stale: nativeRes.status !== 'ok',
    sqliteStatus: nativeRes.status,
    turnCount: turns.length,
    filesTouchedCount: filesTouched.length,
    unattributedChangesCount: unattributedChanges.length,
    usage: effectiveUsage,
    turns,
    filesTouched,
    unattributedChanges,
    rolloutUsage: rollout.usage.inputTokens > 0 ? rollout.usage : null,
    rolloutTruncated: rollout.truncated,
    native: nativeRow,
  };
}

// ============================================================================
// File Preview / Diff Boundary (P1-6)
// ============================================================================

function collectAuthorizedSessionFiles(binding) {
  const allowed = new Set();
  if (!binding) return allowed;
  if (Array.isArray(binding.filesTouched)) {
    for (const item of binding.filesTouched) {
      if (item && typeof item.path === 'string' && item.path.trim()) {
        allowed.add(normalizeRelPathKey(item.path));
      }
    }
  }
  if (Array.isArray(binding.turns)) {
    for (const turn of binding.turns) {
      if (!Array.isArray(turn?.filesChanged)) continue;
      for (const ch of turn.filesChanged) {
        if (ch && typeof ch.path === 'string' && ch.path.trim()) {
          allowed.add(normalizeRelPathKey(ch.path));
        }
      }
    }
  }
  return allowed;
}

function findNearestExistingAncestor(targetPath, rootDir) {
  let cur = targetPath;
  while (true) {
    if (safeLstat(cur)) return cur;
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return null;
    if (!isPathInsideOrEqual(rootDir, parent)) return rootDir;
    cur = parent;
  }
}

export function getFilePreviewOrDiff(sessionId, relPath) {
  if (!isValidSessionId(sessionId)) {
    return { ok: false, status: 400, error: 'Invalid sessionId' };
  }
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    return { ok: false, status: 400, error: 'Invalid file path' };
  }

  const binding = loadBinding(sessionId);
  const nativeRes = binding ? null : readNativeThreadsMap();
  const nativeRow = binding ? null : nativeRes?.threads?.get(sessionId) || null;
  const rawCwd = binding?.cwd || nativeRow?.cwd;
  if (!rawCwd) {
    return { ok: false, status: 404, error: 'Session or workspace not found' };
  }

  const cleaned = relPath.trim();
  if (
    path.isAbsolute(cleaned) ||
    /^[a-zA-Z]:/.test(cleaned) ||
    cleaned.startsWith('\\\\') ||
    cleaned.startsWith('/')
  ) {
    return { ok: false, status: 403, error: 'Path traversal rejected' };
  }

  const rootDir = normalizeDisplayPath(rawCwd);
  const absPath = path.resolve(rootDir, cleaned);
  if (!isPathInsideRoot(rootDir, absPath)) {
    return { ok: false, status: 403, error: 'Path traversal rejected' };
  }

  // P1-6: Authorize strictly against session's filesTouched
  const posixRel = toPosixRel(path.relative(rootDir, absPath));
  const authorizedFiles = collectAuthorizedSessionFiles(binding);
  if (!binding || !authorizedFiles.has(normalizeRelPathKey(posixRel))) {
    return { ok: false, status: 403, error: 'File is not in session filesTouched' };
  }

  if (!fs.existsSync(rootDir)) {
    return { ok: false, status: 404, error: 'Session workspace no longer exists' };
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return { ok: false, status: 403, error: 'Unable to verify workspace root' };
  }

  // P1-6: Reject any symlink/junction along the relative path below rootDir (blocks both
  // workspace-escaping symlinks and intra-workspace symlink swaps like calc.js -> .env).
  const relSegments = posixRel.split('/').filter(Boolean);
  let walkCur = rootDir;
  for (const seg of relSegments) {
    walkCur = path.join(walkCur, seg);
    const segLst = safeLstat(walkCur);
    if (!segLst) break;
    if (segLst.isSymbolicLink()) {
      return { ok: false, status: 403, error: 'Symlink path traversal rejected' };
    }
  }

  // P1-6: Verify realpath of nearest existing ancestor even when target does not exist
  const nearestExisting = findNearestExistingAncestor(absPath, rootDir);
  if (!nearestExisting) {
    return { ok: false, status: 403, error: 'Unable to verify file path ancestry' };
  }
  let realNearest;
  try {
    realNearest = fs.realpathSync(nearestExisting);
  } catch {
    return { ok: false, status: 403, error: 'Unable to verify ancestor realpath' };
  }
  if (!isPathInsideOrEqual(realRoot, realNearest)) {
    return { ok: false, status: 403, error: 'Symlink path traversal rejected' };
  }

  const targetLstat = safeLstat(absPath);
  const isGit = Boolean(detectGitRoot(realRoot));
  const literalPathspec = `:(literal)${posixRel}`;

  if (!targetLstat) {
    if (isGit) {
      const diffRes = runGitSync(realRoot, ['diff', '--', literalPathspec], 5000);
      if (diffRes.ok && diffRes.stdout.trim()) {
        const buf = Buffer.from(diffRes.stdout, 'utf8');
        const truncated = buf.length > MAX_PREVIEW_BYTES;
        const text = truncated ? buf.subarray(0, MAX_PREVIEW_BYTES).toString('utf8') : diffRes.stdout;
        return { ok: true, mode: 'deleted', text, truncated, absPath };
      }
    }
    return {
      ok: true,
      mode: 'deleted',
      text: '(File deleted or no longer exists on disk)',
      truncated: false,
      absPath,
    };
  }

  // Target exists: verify realpath stays inside realRoot (blocks direct symlink & parent symlink)
  let realTarget;
  try {
    realTarget = fs.realpathSync(absPath);
  } catch {
    return { ok: false, status: 403, error: 'Unable to verify target realpath' };
  }
  if (!isPathInsideRoot(realRoot, realTarget)) {
    return { ok: false, status: 403, error: 'Symlink path traversal rejected' };
  }

  if (isGit) {
    const diffRes = runGitSync(realRoot, ['diff', '--', literalPathspec], 5000);
    if (diffRes.ok && diffRes.stdout.trim()) {
      const buf = Buffer.from(diffRes.stdout, 'utf8');
      const truncated = buf.length > MAX_PREVIEW_BYTES;
      const text = truncated ? buf.subarray(0, MAX_PREVIEW_BYTES).toString('utf8') : diffRes.stdout;
      return { ok: true, mode: 'diff', text, truncated, absPath: realTarget };
    }
  }

  let fd;
  try {
    fd = fs.openSync(realTarget, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, status: 400, error: 'Target is not a regular file' };
    }
    const readLen = Math.min(st.size, MAX_PREVIEW_BYTES + 1);
    const buf = Buffer.alloc(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const probeLen = Math.min(slice.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        return {
          ok: true,
          mode: 'content',
          text: `[Binary file: ${st.size} bytes]`,
          truncated: false,
          absPath: realTarget,
        };
      }
    }
    const truncated = st.size > MAX_PREVIEW_BYTES || bytesRead > MAX_PREVIEW_BYTES;
    const text = slice.subarray(0, Math.min(slice.length, MAX_PREVIEW_BYTES)).toString('utf8');
    return { ok: true, mode: 'content', text, truncated, absPath: realTarget };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

// ============================================================================
// Codex Execution, Resume, Archive, Delete
// ============================================================================

function mergeFilesTouched(existingList, filesChanged, turnIndex) {
  const map = new Map();
  for (const item of existingList || []) {
    if (!item?.path) continue;
    map.set(item.path, {
      path: item.path,
      lastAction: item.lastAction || 'modified',
      turns: Array.isArray(item.turns) ? [...item.turns] : [],
      additions: typeof item.additions === 'number' ? item.additions : null,
      deletions: typeof item.deletions === 'number' ? item.deletions : null,
    });
  }
  for (const ch of filesChanged || []) {
    if (!ch?.path) continue;
    const prev = map.get(ch.path);
    if (prev) {
      prev.lastAction = ch.action;
      if (!prev.turns.includes(turnIndex)) prev.turns.push(turnIndex);
      if (typeof ch.additions === 'number') prev.additions = ch.additions;
      if (typeof ch.deletions === 'number') prev.deletions = ch.deletions;
    } else {
      map.set(ch.path, {
        path: ch.path,
        lastAction: ch.action,
        turns: [turnIndex],
        additions: typeof ch.additions === 'number' ? ch.additions : null,
        deletions: typeof ch.deletions === 'number' ? ch.deletions : null,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function isFileChangeItem(item) {
  if (!item || typeof item !== 'object') return false;
  const t = String(item.type || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  if (t !== 'filechange' && t !== 'filechanges' && t !== 'filechangeitem') return false;
  const st = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  if (st === 'failed' || st === 'declined' || st === 'rejected' || st === 'cancelled') {
    return false;
  }
  return Array.isArray(item.changes);
}

function formatJsonlEventLabel(ev) {
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return null;
  if (
    (ev.type === 'item.completed' || ev.type === 'item.started' || ev.type === 'item.updated') &&
    ev.item?.type
  ) {
    return `${ev.type}: ${String(ev.item.type)}`;
  }
  if (ev.type === 'event_msg' && ev.payload?.type) {
    return `${ev.type}: ${String(ev.payload.type)}`;
  }
  return ev.type;
}

function runCodexJsonlProcess({
  bin,
  args,
  cwd,
  prompt,
  timeoutMs,
  signal,
  onSpawn,
  onSessionId,
  onCwd,
  onEvent,
}) {
  return new Promise((resolve) => {
    const startMs = performance.now();
    let child;
    try {
      child = spawnCodexProcess(bin, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        exitCode: 1,
        sessionId: null,
        discoveredCwd: null,
        lastAgentMessage: '',
        usage: null,
        sawTurnCompletedUsage: false,
        sawRecordUsage: false,
        eventChanges: [],
        sawFileChangeEvent: false,
        sawJsonlEvents: false,
        lastEvent: null,
        durationMs: Math.round(performance.now() - startMs),
        errorMessage: err.message,
        stderr: '',
        timedOut: false,
        cancelled: false,
      });
      return;
    }

    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');

    let discoveredSessionId = null;
    let discoveredCwd = null;
    let lastAgentMessage = '';
    let errorMessage = '';
    let stderr = '';
    let stdoutBuf = '';
    let skippingOversizedLine = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let childExited = false;
    let knownPidStartTime = null;
    let killGraceTimer = null;
    let lastEvent = null;
    let sawJsonlEvents = false;
    let sawFileChangeEvent = false;
    const eventChanges = [];

    child.once('exit', () => {
      childExited = true;
    });

    const usageTotals = { input: 0, cached: 0, output: 0 };
    let sawTurnCompletedUsage = false;
    let sawRecordUsage = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      unregister();
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const buildUsageResult = () => {
      if (sawTurnCompletedUsage || sawRecordUsage) {
        if (usageTotals.input > 0 || usageTotals.output > 0) {
          return makeUsageObj(usageTotals.input, usageTotals.cached, usageTotals.output);
        }
      }
      return null;
    };

    const settleOnce = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(payload);
    };

    const forceTerminate = (isTimeout) => {
      if (isTimeout) timedOut = true;
      else cancelled = true;

      if (process.platform === 'win32') {
        // #4: Never invoke numeric-PID taskkill after root child already exited (PID reuse guard!).
        // While child handle has not exited, OS holds the PID; still prefer startTime-verified kill when known.
        if (!childExited && child.pid) {
          if (knownPidStartTime) {
            killProcessTreeByPid(child.pid, knownPidStartTime);
          } else {
            killProcessTree(child);
          }
        }
      } else {
        if (!childExited || isProcessGroupAlive(child.pid)) {
          if (knownPidStartTime && child.pid && !childExited) {
            killProcessTreeByPid(child.pid, knownPidStartTime);
          } else {
            killProcessTree(child);
          }
        }
      }

      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.stdin?.destroy();
          } catch {
            // ignore
          }
          const finalErr = (stderr + stderrDec.end()).trim();
          settleOnce({
            exitCode: timedOut ? 124 : 130,
            sessionId: discoveredSessionId,
            discoveredCwd,
            lastAgentMessage,
            usage: buildUsageResult(),
            sawTurnCompletedUsage,
            sawRecordUsage,
            eventChanges,
            sawFileChangeEvent,
            sawJsonlEvents,
            lastEvent,
            durationMs: Math.round(performance.now() - startMs),
            errorMessage:
              errorMessage ||
              (timedOut
                ? `Codex execution timed out after ${timeoutMs}ms`
                : 'Codex execution cancelled'),
            stderr: finalErr,
            timedOut,
            cancelled,
          });
        }, KILL_GRACE_MS);
        killGraceTimer.unref();
      }
    };

    const onAbort = () => forceTerminate(false);
    const unregister = registerActiveProcess({
      child,
      cancel: () => forceTerminate(false),
    });

    if (typeof onSpawn === 'function' && child.pid) {
      try {
        onSpawn(child.pid, {
          child,
          cancel: () => forceTerminate(false),
          setPidStartTime: (st) => {
            if (st) knownPidStartTime = st;
          },
          isChildExited: () => childExited,
        });
      } catch {
        // ignore
      }
    }

    if (signal) {
      if (signal.aborted) {
        forceTerminate(false);
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer =
      timeoutMs === TIMEOUT_UNLIMITED_MS
        ? null
        : setTimeout(() => forceTerminate(true), timeoutMs);

    const handleJsonLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || line[0] !== '{') return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }

      sawJsonlEvents = true;
      const evLabel = formatJsonlEventLabel(ev);
      if (evLabel) {
        lastEvent = evLabel;
        if (typeof onEvent === 'function') {
          try {
            onEvent(evLabel, ev);
          } catch {
            // ignore
          }
        }
      }

      const maybeId =
        (ev.type === 'thread.started' && (ev.thread_id || ev.session_id)) ||
        ev.thread_id ||
        ev.session_id ||
        (ev.type === 'session_meta' && ev.payload?.id) ||
        null;
      if (!discoveredSessionId && isValidSessionId(maybeId)) {
        discoveredSessionId = maybeId;
        if (typeof onSessionId === 'function') {
          try {
            onSessionId(discoveredSessionId, child.pid);
          } catch {
            // ignore
          }
        }
      }

      const maybeCwd =
        (ev.type === 'session_meta' && ev.payload?.cwd) ||
        (ev.type === 'turn_context' && ev.payload?.cwd) ||
        (ev.type === 'thread.started' && ev.cwd) ||
        null;
      if (typeof maybeCwd === 'string' && maybeCwd.trim()) {
        const nextCwd = normalizeDisplayPath(maybeCwd);
        if (nextCwd && nextCwd !== discoveredCwd) {
          discoveredCwd = nextCwd;
          if (typeof onCwd === 'function') {
            try {
              onCwd(discoveredCwd);
            } catch {
              // ignore
            }
          }
        }
      }

      if (ev.type === 'item.completed' && ev.item) {
        if (
          (ev.item.type === 'agent_message' || ev.item.type === 'message') &&
          typeof ev.item.text === 'string' &&
          ev.item.text.trim()
        ) {
          lastAgentMessage = ev.item.text.trim();
        } else if (isFileChangeItem(ev.item)) {
          sawFileChangeEvent = true;
          for (const ch of ev.item.changes) {
            if (ch && typeof ch.path === 'string' && ch.path.trim()) {
              eventChanges.push({
                path: ch.path.trim(),
                kind: ch.kind ?? ch.action ?? 'update',
              });
            }
          }
        }
      } else if (ev.type === 'event_msg' && ev.payload) {
        if (
          ev.payload.type === 'task_complete' &&
          typeof ev.payload.last_agent_message === 'string' &&
          ev.payload.last_agent_message.trim()
        ) {
          lastAgentMessage = ev.payload.last_agent_message.trim();
        } else if (
          ev.payload.type === 'agent_message' &&
          typeof ev.payload.message === 'string' &&
          ev.payload.message.trim()
        ) {
          lastAgentMessage = ev.payload.message.trim();
        }
      }

      // codex-cli 0.173+ emits session-cumulative usage on turn.completed
      if (ev.type === 'turn.completed' && ev.usage) {
        sawTurnCompletedUsage = true;
        usageTotals.input = Number(ev.usage.input_tokens) || 0;
        usageTotals.cached = Number(ev.usage.cached_input_tokens) || 0;
        usageTotals.output = Number(ev.usage.output_tokens) || 0;
      } else if (ev.type === 'token_usage_record' && ev.payload?.usage && !sawTurnCompletedUsage) {
        sawRecordUsage = true;
        usageTotals.input += Number(ev.payload.usage.input_tokens) || 0;
        usageTotals.cached += Number(ev.payload.usage.cached_input_tokens) || 0;
        usageTotals.output += Number(ev.payload.usage.output_tokens) || 0;
      }

      if (ev.type === 'error' && ev.message) {
        errorMessage = String(ev.message);
      } else if (ev.type === 'turn.failed' && ev.error?.message) {
        errorMessage = String(ev.error.message);
      }
    };

    const feedDecodedStdout = (text) => {
      if (!text) return;
      let chunk = text;
      while (chunk.length > 0) {
        if (skippingOversizedLine) {
          const nl = chunk.indexOf('\n');
          if (nl === -1) return;
          skippingOversizedLine = false;
          chunk = chunk.slice(nl + 1);
          continue;
        }
        const nl = chunk.indexOf('\n');
        if (nl === -1) {
          if (stdoutBuf.length + chunk.length > MAX_JSONL_LINE_CHARS) {
            stdoutBuf = '';
            skippingOversizedLine = true;
            return;
          }
          stdoutBuf += chunk;
          return;
        }
        const linePart = chunk.slice(0, nl);
        chunk = chunk.slice(nl + 1);
        if (stdoutBuf.length + linePart.length <= MAX_JSONL_LINE_CHARS) {
          handleJsonLine(stdoutBuf + linePart);
        }
        stdoutBuf = '';
      }
    };

    child.stdout?.on('data', (chunk) => {
      feedDecodedStdout(stdoutDec.write(chunk));
    });

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += stderrDec.write(chunk);
      }
    });

    child.on('error', (err) => {
      settleOnce({
        exitCode: 1,
        sessionId: discoveredSessionId,
        discoveredCwd,
        lastAgentMessage,
        usage: buildUsageResult(),
        sawTurnCompletedUsage,
        sawRecordUsage,
        eventChanges,
        sawFileChangeEvent,
        sawJsonlEvents,
        lastEvent,
        durationMs: Math.round(performance.now() - startMs),
        errorMessage: err.message,
        stderr: (stderr + stderrDec.end()).trim(),
        timedOut,
        cancelled,
      });
    });

    child.on('close', (code) => {
      const tailOut = stdoutDec.end();
      if (tailOut) feedDecodedStdout(tailOut);
      if (!skippingOversizedLine && stdoutBuf.trim()) {
        handleJsonLine(stdoutBuf);
      }
      const finalStderr = (stderr + stderrDec.end()).trim();
      const exitCode = timedOut ? 124 : cancelled ? 130 : (typeof code === 'number' ? code : 1);
      if (timedOut && !errorMessage) {
        errorMessage = `Codex execution timed out after ${timeoutMs}ms`;
      } else if (cancelled && !errorMessage) {
        errorMessage = 'Codex execution cancelled';
      }
      settleOnce({
        exitCode,
        sessionId: discoveredSessionId,
        discoveredCwd,
        lastAgentMessage,
        usage: buildUsageResult(),
        sawTurnCompletedUsage,
        sawRecordUsage,
        eventChanges,
        sawFileChangeEvent,
        sawJsonlEvents,
        lastEvent,
        durationMs: Math.round(performance.now() - startMs),
        errorMessage,
        stderr: finalStderr,
        timedOut,
        cancelled,
      });
    });

    try {
      child.stdin?.on('error', () => {
        // ignore EPIPE if process exits early
      });
      if (prompt !== null && prompt !== undefined && String(prompt).length > 0) {
        child.stdin?.end(String(prompt), 'utf8');
      } else {
        child.stdin?.end();
      }
    } catch {
      // ignore
    }
  });
}

function readTmpLastMessage(tmpPath, fallbackText) {
  try {
    if (fs.existsSync(tmpPath)) {
      const txt = fs.readFileSync(tmpPath, 'utf8').trim();
      if (txt) return txt;
    }
  } catch {
    // ignore
  }
  return fallbackText || '';
}

function attachJobPidStartTimeLookup(entry, pid, attempt = 0) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  getProcessStartTimeAsync(pid)
    .then((startTime) => {
      if (startTime) {
        entry.setPidStartTime?.(startTime);
      }
      if (
        startTime &&
        !entry.settled &&
        entry.job.status === 'running' &&
        entry.job.pid === pid &&
        !entry.job.pidStartTime
      ) {
        entry.job.pidStartTime = startTime;
        try {
          persistJobEntry(entry);
        } catch {
          // ignore transient write error
        }
      } else if (
        !startTime &&
        attempt === 0 &&
        !entry.settled &&
        entry.job.pid === pid &&
        isPidAlive(pid)
      ) {
        const retryTimer = setTimeout(() => attachJobPidStartTimeLookup(entry, pid, 1), 150);
        retryTimer.unref?.();
      }
    })
    .catch(() => {});
}

function startOwnerRemoteCancelWatcher(entry) {
  const jobId = entry?.job?.jobId;
  if (!jobId) return () => {};
  const timer = setInterval(() => {
    if (entry.settled || entry.cancelRequested) {
      clearInterval(timer);
      return;
    }
    const disk = loadJob(jobId);
    if (disk?.cancelRequestedAt || disk?.status === 'cancelled') {
      entry.cancelRequested = true;
      clearInterval(timer);
      if (typeof entry.cancel === 'function') {
        try {
          entry.cancel('remote-codex-cancel');
        } catch {
          // ignore
        }
      }
    }
  }, 100);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function waitForJobOrTimeoutMs(entry, waitMs, waitSignal) {
  if (entry.settled) return true;
  const budgetMs = Math.max(0, Math.round(Number(waitMs) || 0));
  if (budgetMs <= 0 || waitSignal?.aborted) return false;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (waitSignal) waitSignal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, budgetMs);
    timer.unref?.();
    if (waitSignal) waitSignal.addEventListener('abort', onAbort, { once: true });
    entry.donePromise.finally(finish);
  });
  return entry.settled;
}

export async function dispatchCodexRun(rawParams = {}, internalOptions = {}) {
  const params = validateRunParams(rawParams, { allowSignal: true });
  const {
    cwd,
    prompt,
    title,
    agyConversationId,
    agyConversationTitle,
    sandbox,
    model,
    effort,
    worktree,
    images,
    ephemeral,
    timeoutMs,
    waitSeconds,
    signal,
    waitSignal,
  } = params;

  const resolvedCwd = normalizeDisplayPath(cwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${resolvedCwd}`);
  }

  // Phase 2 pre-flight readiness check: fail fast with structured errorCode before spawning codex exec
  const envStatus = inspectCodexEnvironment();
  if (!envStatus.ready) {
    return {
      ok: false,
      errorCode: envStatus.reasonCode,
      error: envStatus.remediation || 'Codex environment is not ready.',
      setupStatus: envStatus,
    };
  }

  const bin = requireCodexCliBinary();
  const agyMeta = await resolveAgyConversationMeta(agyConversationId);
  const effectiveAgyConversationId =
    agyMeta.conversationId && agyMeta.conversationId !== 'unbound'
      ? agyMeta.conversationId
      : agyConversationId || agyMeta.rootConversationId || 'unbound';
  const agyRootConversationId = agyMeta.rootConversationId || 'unbound';
  const agyCallerKind = agyMeta.callerKind || 'unbound';
  const agyCallerRole = agyMeta.callerRole || '';
  // Prefer authoritative live Antigravity title over caller-supplied override so dashboard matches host sidebar
  const resolvedAgyTitle =
    agyMeta.title ||
    (typeof agyConversationTitle === 'string' && agyConversationTitle.trim()) ||
    '';

  const effectiveTitle =
    (typeof title === 'string' && title.trim()) ||
    prompt.trim().split(/\r?\n/)[0].slice(0, 72);

  // #10: Distinguish confirmed non-git directory from Git probe errors for write admission!
  const worktreeProbe = resolvePhysicalWorktreeRootDetailed(resolvedCwd, {
    runGitSync: internalOptions.runGitSync,
  });
  const isWriter = normalizeSandboxMode(sandbox) !== 'read-only';
  if (!worktreeProbe.ok && isWriter && !worktree) {
    return {
      ok: false,
      errorCode: worktreeProbe.errorCode || 'ERR_GIT_ROOT_PROBE_FAILED',
      error:
        worktreeProbe.error ||
        `Unable to verify Git repository root for ${resolvedCwd}; refusing write admission to avoid splitting worktree lock.`,
    };
  }
  const initialGitRoot = worktreeProbe.ok ? worktreeProbe.gitRoot : null;
  const isGit = Boolean(initialGitRoot);
  const physicalWorktreeRoot = worktree
    ? null
    : worktreeProbe.ok
      ? worktreeProbe.root
      : resolvedCwd;

  // Warm owner start time outside admission lock
  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();

  // Unified cross-process admission check (sync & async share the exact same path)
  const admission = admitStartingJob({
    mode: 'run',
    sessionId: null,
    title: effectiveTitle,
    cwd: resolvedCwd,
    worktreeRoot: physicalWorktreeRoot,
    worktree,
    sandbox,
    ephemeral,
    agyConversationId: effectiveAgyConversationId,
    agyRootConversationId,
    agyConversationTitle: resolvedAgyTitle,
    agyCallerKind,
    agyCallerRole,
    ownerStartTime,
  });
  if (!admission.ok) {
    return admission;
  }

  const { jobId, entry } = admission;
  const startedAt = entry.job.startedAt;
  const runId = crypto.randomUUID();
  const leaseUnbounded = timeoutMs === TIMEOUT_UNLIMITED_MS;
  const leaseExpiresAtMs = computeLeaseExpiresAtMs(timeoutMs);
  const isAsyncMode = waitSeconds !== undefined;
  // #11: Account for snapshot + spawn time inside waitSeconds deadline budget
  const waitDeadlineMs = isAsyncMode && waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;

  const tmpLastMsg = path.join(
    os.tmpdir(),
    `codex-hub-lastmsg-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`,
  );

  const args = ['exec', '-C', resolvedCwd, '-s', sandbox, '--json', '-o', tmpLastMsg];
  if (ephemeral) args.push('--ephemeral');
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  if (worktree) args.push('--worktree');
  if (!isGit) args.push('--skip-git-repo-check');
  for (const imgPath of images || []) {
    args.push('-i', imgPath);
  }
  args.push('-');

  let lockedSessionId = null;
  let initialBindingCreated = false;
  const captureBeforeSnapshotFn =
    typeof internalOptions.captureBeforeSnapshot === 'function'
      ? internalOptions.captureBeforeSnapshot
      : (dir) => captureWorkspaceSnapshotAsync(dir, { knownGitRoot: initialGitRoot });

  const runPromise = (async () => {
    const stopCancelWatcher = startOwnerRemoteCancelWatcher(entry);
    try {
      // #11: Run before-snapshot asynchronously BEFORE spawning codex so MCP event loop never blocks!
      const beforeSnap = await captureBeforeSnapshotFn(resolvedCwd);

      // #5: Check if cancelled (in-process or remote cancelRequestedAt) before spawning child
      const preSpawnDisk = loadJob(jobId);
      if (
        entry.cancelRequested ||
        preSpawnDisk?.cancelRequestedAt ||
        preSpawnDisk?.status === 'cancelled' ||
        (!isAsyncMode && signal?.aborted)
      ) {
        entry.cancelRequested = true;
        const nowIso = new Date().toISOString();
        entry.job.status = 'cancelled';
        entry.job.completedAt = nowIso;
        entry.job.durationMs = computeJobElapsedMs(entry.job);
        entry.job.error = preSpawnDisk?.error || 'Cancelled before process spawn';
        entry.settled = true;
        persistJobEntry(entry, { allowOverwriteCancelled: true });
        entry.result = {
          ok: false,
          jobId,
          status: 'cancelled',
          sessionId: null,
          title: effectiveTitle,
          cwd: resolvedCwd,
          worktreeRoot: entry.job.worktreeRoot || null,
          finalMessage: '',
          filesChanged: [],
          unattributedChanges: [],
          attribution: 'snapshot',
          snapshotComplete: false,
          usage: null,
          durationMs: entry.job.durationMs,
          exitCode: 130,
          error: entry.job.error,
        };
        return entry.result;
      }

      const runRes = await runCodexJsonlProcess({
        bin,
        args,
        cwd: resolvedCwd,
        prompt,
        timeoutMs,
        signal: isAsyncMode ? undefined : signal,
        onSpawn: (pid, handle) => {
          entry.spawned = true;
          entry.child = handle?.child || null;
          entry.cancel = handle?.cancel || null;
          entry.setPidStartTime = handle?.setPidStartTime || null;
          entry.isChildExited = handle?.isChildExited || null;
          const disk = loadJob(jobId);
          if (entry.cancelRequested || disk?.cancelRequestedAt || disk?.status === 'cancelled') {
            entry.cancelRequested = true;
            entry.job.pid = pid;
            try {
              entry.cancel?.('pre-spawn-cancel');
            } catch {
              // ignore
            }
            return;
          }
          entry.job.status = 'running';
          entry.job.pid = pid;
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          attachJobPidStartTimeLookup(entry, pid);
        },
        onSessionId: (sid, pid) => {
          lockedSessionId = sid;
          entry.job.sessionId = sid;
          if (!entry.job.lastEvent) entry.job.lastEvent = 'thread.started';
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          if (ephemeral) return;
          withSessionLock(sid, () => {
            if (hasSessionTombstone(sid)) return;
            const existing = loadBinding(sid);
            if (isBindingTerminal(existing)) return;
            if (existing?.activeRunId && existing.activeRunId !== runId) return;
            const nextBinding = {
              ...(existing || {}),
              sessionId: sid,
              title: effectiveTitle,
              cwd: resolvedCwd,
              sandbox,
              model: model || '',
              effort: effort || '',
              worktree,
              agyConversationId: effectiveAgyConversationId,
              agyRootConversationId,
              agyConversationTitle: resolvedAgyTitle,
              agyCallerKind,
              agyCallerRole,
              state: 'running',
              running: true,
              activeRunId: runId,
              runningPid: pid || null,
              leaseExpiresAtMs,
              leaseUnbounded,
              archived: false,
              deleted: false,
              revision: (existing?.revision || 0) + 1,
              createdAt: existing?.createdAt || startedAt,
              updatedAt: startedAt,
              turns: Array.isArray(existing?.turns) ? existing.turns : [],
              filesTouched: Array.isArray(existing?.filesTouched) ? existing.filesTouched : [],
            };
            saveBindingAtomic(nextBinding);
            initialBindingCreated = true;
          });
        },
        onCwd: (newCwd) => {
          if (
            worktree &&
            newCwd &&
            normalizePathForCompare(newCwd) !== normalizePathForCompare(resolvedCwd) &&
            fs.existsSync(newCwd)
          ) {
            entry.job.cwd = newCwd;
            entry.job.worktreeRoot = resolvePhysicalWorktreeRoot(newCwd);
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
        onEvent: (evLabel) => {
          entry.job.lastEvent = evLabel;
          if (Date.now() - entry.lastDiskWriteMs >= 300) {
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
      });

      const completedAt = new Date().toISOString();
      const finalMessage = readTmpLastMessage(tmpLastMsg, runRes.lastAgentMessage);
      const sessionId = runRes.sessionId;
      const nativeRes = sessionId ? readNativeThreadsMap() : null;
      const nativeRow =
        sessionId && nativeRes?.status === 'ok' ? nativeRes.threads.get(sessionId) || null : null;

      // Resolve actual execution directory (important for --worktree!)
      let effectiveCwd = resolvedCwd;
      let effectiveGitRoot = initialGitRoot;
      let rawSnapshotChanges = [];
      let snapshotComplete = true;

      if (worktree) {
        const candidateWorktreeCwd =
          (nativeRow?.cwd && normalizeDisplayPath(nativeRow.cwd)) || runRes.discoveredCwd || null;
        if (
          candidateWorktreeCwd &&
          normalizePathForCompare(candidateWorktreeCwd) !== normalizePathForCompare(resolvedCwd) &&
          fs.existsSync(candidateWorktreeCwd)
        ) {
          effectiveCwd = candidateWorktreeCwd;
          effectiveGitRoot = detectGitRoot(effectiveCwd);
          entry.job.cwd = effectiveCwd;
          entry.job.worktreeRoot = resolvePhysicalWorktreeRoot(effectiveCwd);
          const eventMapForLineCounts = buildEventChangeMap(
            runRes.eventChanges,
            effectiveCwd,
            effectiveGitRoot,
          );
          const wtDiff = diffWorktreeChanges(effectiveCwd, beforeSnap.head, {
            lineCountPaths: new Set(eventMapForLineCounts.keys()),
          });
          rawSnapshotChanges = wtDiff.filesChanged;
          snapshotComplete = Boolean(wtDiff.comparable && wtDiff.complete);
        } else {
          // Honest reporting when worktree path cannot be resolved separately from original cwd
          snapshotComplete = false;
          rawSnapshotChanges = [];
        }
      } else {
        const eventMapForLineCounts = buildEventChangeMap(
          runRes.eventChanges,
          resolvedCwd,
          effectiveGitRoot,
        );
        const afterSnap = captureWorkspaceSnapshot(resolvedCwd);
        const cmp = compareWorkspaceSnapshots(resolvedCwd, beforeSnap, afterSnap, {
          lineCountPaths: new Set(eventMapForLineCounts.keys()),
        });
        snapshotComplete = Boolean(cmp.comparable && cmp.complete);
        rawSnapshotChanges = cmp.filesChanged;
      }

      const { filesChanged, unattributedChanges, attribution } = attributeTurnFileChanges({
        effectiveCwd,
        gitRoot: effectiveGitRoot,
        eventChanges: runRes.eventChanges,
        snapshotChanges: rawSnapshotChanges,
        sawFileChangeEvent: runRes.sawFileChangeEvent,
        sawJsonlEvents: runRes.sawJsonlEvents,
      });

      let usage = runRes.usage;
      if (sessionId && nativeRow?.rollout_path) {
        const rollout = parseRolloutDetails(nativeRow.rollout_path);
        if (rollout.usage.inputTokens > 0) {
          usage = makeUsageObj(
            rollout.usage.inputTokens,
            rollout.usage.cachedInputTokens,
            rollout.usage.outputTokens,
            { source: 'rollout-total' },
          );
        }
      }

      if (sessionId && !ephemeral) {
        withSessionLock(sessionId, () => {
          // Blocker #5: Never resurrect a tombstoned/deleted session or recreate a binding removed mid-run!
          if (hasSessionTombstone(sessionId)) return;
          const current = loadBinding(sessionId);
          if (initialBindingCreated && !current) return;
          if (current) {
            if (isBindingTerminal(current)) return;
            if (current.activeRunId !== runId) return;
          } else {
            // Only permit first creation at completion if onSessionId never fired AND native session is alive
            if (nativeRes?.status === 'ok' && (!nativeRow || Number(nativeRow.archived) !== 0)) {
              return;
            }
          }

          const existingTurns = Array.isArray(current?.turns) ? current.turns : [];
          const turnIndex = existingTurns.length + 1;
          const turn = {
            turnIndex,
            mode: 'run',
            runId,
            prompt,
            finalMessage,
            exitCode: runRes.exitCode,
            durationMs: runRes.durationMs,
            startedAt,
            completedAt,
            usage,
            filesChanged,
            unattributedChanges,
            attribution,
            snapshotComplete,
            ...(images && images.length > 0 ? { imagesCount: images.length } : {}),
          };

          const finalBinding = {
            ...(current || {
              sessionId,
              title: effectiveTitle,
              sandbox,
              agyConversationId: effectiveAgyConversationId,
              agyRootConversationId,
              agyConversationTitle: resolvedAgyTitle,
              agyCallerKind,
              agyCallerRole,
              createdAt: startedAt,
            }),
            cwd: effectiveCwd,
            worktree,
            model: nativeRow?.model || model || current?.model || '',
            effort: nativeRow?.reasoning_effort || effort || current?.effort || '',
            gitBranch: nativeRow?.git_branch || current?.gitBranch || null,
            state: 'idle',
            running: false,
            activeRunId: null,
            runningPid: null,
            leaseExpiresAtMs: null,
            leaseUnbounded: false,
            archived: false,
            deleted: false,
            revision: (current?.revision || 0) + 1,
            updatedAt: completedAt,
            turns: [...existingTurns, turn],
            // Strictly merge ONLY attributed filesChanged into filesTouched (never unattributedChanges)
            filesTouched: mergeFilesTouched(current?.filesTouched, filesChanged, turnIndex),
          };
          saveBindingAtomic(finalBinding);
        });
      }

      const diskBeforeFinish = loadJob(jobId);
      let finalStatus;
      if (runRes.timedOut) {
        finalStatus = 'timed_out';
      } else if (
        runRes.cancelled ||
        entry.cancelRequested ||
        diskBeforeFinish?.status === 'cancelled'
      ) {
        finalStatus = 'cancelled';
      } else if (runRes.exitCode === 0 && (ephemeral || Boolean(sessionId))) {
        finalStatus = 'completed';
      } else {
        finalStatus = 'failed';
      }

      const ok = finalStatus === 'completed';
      const errorText = ok
        ? null
        : finalStatus === 'cancelled'
          ? diskBeforeFinish?.error || runRes.errorMessage || 'Codex execution cancelled'
          : runRes.errorMessage || runRes.stderr || `codex exec exited with ${runRes.exitCode}`;

      entry.job.sessionId = sessionId || entry.job.sessionId || null;
      entry.job.cwd = effectiveCwd;
      entry.job.status = finalStatus;
      entry.job.exitCode = runRes.exitCode;
      entry.job.finalMessage = finalMessage;
      entry.job.filesChanged = filesChanged;
      entry.job.unattributedChanges = unattributedChanges;
      entry.job.attribution = attribution;
      entry.job.snapshotComplete = snapshotComplete;
      entry.job.usage = usage;
      entry.job.durationMs = runRes.durationMs;
      entry.job.completedAt = completedAt;
      entry.job.lastEvent = runRes.lastEvent || entry.job.lastEvent;
      entry.job.error = errorText;
      entry.settled = true;
      persistJobEntry(entry, { allowOverwriteCancelled: finalStatus === 'cancelled' });

      const callerSnapshot = getCallerActiveSessionsSnapshot(
        effectiveAgyConversationId,
      );
      const result = {
        ok,
        jobId,
        status: finalStatus,
        sessionId: sessionId || null,
        ...(ephemeral ? { ephemeral: true } : {}),
        agyRootConversationId,
        agyConversationTitle: resolvedAgyTitle,
        agyCallerKind,
        agyCallerRole,
        title: effectiveTitle,
        cwd: effectiveCwd,
        worktreeRoot: entry.job.worktreeRoot || null,
        finalMessage,
        filesChanged,
        unattributedChanges,
        attribution,
        snapshotComplete,
        usage,
        durationMs: runRes.durationMs,
        exitCode: runRes.exitCode,
        activeSessionCount: callerSnapshot.activeSessionCount,
        activeSessions: callerSnapshot.activeSessions,
      };
      if (!ok) {
        result.error = errorText;
      }
      entry.result = result;
      return result;
    } catch (err) {
      if (lockedSessionId) {
        try {
          withSessionLock(lockedSessionId, () => {
            const current = loadBinding(lockedSessionId);
            if (!current || isBindingTerminal(current) || current.activeRunId !== runId) return;
            current.state = 'idle';
            current.running = false;
            current.activeRunId = null;
            current.runningPid = null;
            current.leaseExpiresAtMs = null;
            current.leaseUnbounded = false;
            current.revision = (current.revision || 0) + 1;
            current.updatedAt = new Date().toISOString();
            saveBindingAtomic(current);
          });
        } catch {
          // ignore
        }
      }
      const errMsg = err?.message || String(err);
      entry.job.status = 'failed';
      entry.job.completedAt = new Date().toISOString();
      entry.job.durationMs = computeJobElapsedMs(entry.job);
      entry.job.error = errMsg;
      entry.error = err;
      entry.result = {
        ok: false,
        jobId,
        status: 'failed',
        sessionId: lockedSessionId || null,
        title: effectiveTitle,
        error: errMsg,
      };
      entry.settled = true;
      try {
        persistJobEntry(entry);
      } catch {
        // ignore
      }
      return entry.result;
    } finally {
      stopCancelWatcher();
      entry.settled = true;
      try {
        fs.rmSync(tmpLastMsg, { force: true });
      } catch {
        // ignore
      }
    }
  })();

  entry.donePromise = runPromise;
  runPromise.catch(() => {});

  // Synchronous mode (waitSeconds omitted): await completion identically to legacy behavior
  if (!isAsyncMode) {
    await runPromise;
    if (entry.error) throw entry.error;
    return entry.result;
  }

  // #11: Return immediately on waitSeconds === 0 without blocking on async beforeSnap or spawn!
  if (waitSeconds === 0) {
    if (entry.settled) {
      if (entry.error) throw entry.error;
      return entry.result;
    }
    return {
      ok: true,
      status: entry.job.status === 'starting' ? 'running' : entry.job.status,
      jobId,
      sessionId: entry.job.sessionId || null,
      title: effectiveTitle,
    };
  }

  // waitSeconds in 1..120: wait up to remaining budget from admission; if not finished, detach to background without killing
  const finishedInWindow = await waitForJobOrTimeoutMs(
    entry,
    Math.max(0, waitDeadlineMs - Date.now()),
    waitSignal,
  );
  if (finishedInWindow) {
    if (entry.error) throw entry.error;
    return entry.result;
  }

  return {
    ok: true,
    status: entry.job.status === 'starting' ? 'running' : entry.job.status,
    jobId,
    sessionId: entry.job.sessionId || null,
    title: effectiveTitle,
  };
}

export async function dispatchCodexResume(rawParams = {}, internalOptions = {}) {
  const params = validateResumeParams(rawParams, { allowSignal: true });
  if (params.fork) {
    return dispatchCodexFork(params, internalOptions);
  }
  const { sessionId, prompt, model, effort, images, timeoutMs, waitSeconds, signal, waitSignal } =
    params;

  // Phase 2 pre-flight readiness check: fail fast with structured errorCode before spawning codex exec resume
  const envStatus = inspectCodexEnvironment();
  if (!envStatus.ready) {
    return {
      ok: false,
      sessionId,
      errorCode: envStatus.reasonCode,
      error: envStatus.remediation || 'Codex environment is not ready.',
      setupStatus: envStatus,
    };
  }

  const bin = requireCodexCliBinary();
  const nativeRes = readNativeThreadsMap();
  const nativeRow = nativeRes.status === 'ok' ? nativeRes.threads.get(sessionId) || null : null;

  if (hasSessionTombstone(sessionId)) {
    throw new Error(`Cannot resume deleted session: ${sessionId}`);
  }

  const existingPreview = loadBinding(sessionId);
  if (isBindingTerminal(existingPreview)) {
    throw new Error(`Cannot resume archived or deleted session: ${sessionId}`);
  }
  if (nativeRow && Number(nativeRow.archived) !== 0) {
    throw new Error(`Cannot resume natively archived session: ${sessionId}`);
  }

  const rawCwd = existingPreview?.cwd || nativeRow?.cwd;
  if (!rawCwd) {
    throw new Error(`Codex session not found: ${sessionId}`);
  }

  const resolvedCwd = normalizeDisplayPath(rawCwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Session working directory does not exist: ${resolvedCwd}`);
  }

  const effectiveSandbox = normalizeSandboxMode(
    existingPreview?.sandbox || parseSandboxPolicy(nativeRow?.sandbox_policy),
  );
  const effectiveTitle =
    (existingPreview?.title && String(existingPreview.title).trim()) ||
    (nativeRow?.title && String(nativeRow.title).trim()) ||
    (nativeRow?.name && String(nativeRow.name).trim()) ||
    sessionId;

  // Resolve fallback AGY meta only if binding doesn't exist yet
  const fallbackAgyMeta = existingPreview ? null : await resolveAgyConversationMeta();
  const effectiveAgyConvId =
    existingPreview?.agyConversationId ||
    existingPreview?.agyRootConversationId ||
    fallbackAgyMeta?.rootConversationId ||
    'unbound';
  const effectiveAgyRootId =
    existingPreview?.agyRootConversationId ||
    existingPreview?.agyConversationId ||
    fallbackAgyMeta?.rootConversationId ||
    'unbound';
  const effectiveAgyTitle = existingPreview?.agyConversationTitle || fallbackAgyMeta?.title || '';
  const effectiveCallerKind =
    existingPreview?.agyCallerKind || fallbackAgyMeta?.callerKind || 'unbound';
  const effectiveCallerRole = existingPreview?.agyCallerRole || fallbackAgyMeta?.callerRole || '';

  // #10: Distinguish confirmed non-git directory from Git probe errors for write resume admission
  const worktreeProbe = resolvePhysicalWorktreeRootDetailed(resolvedCwd, {
    runGitSync: internalOptions.runGitSync,
  });
  const isWriter = effectiveSandbox !== 'read-only';
  if (!worktreeProbe.ok && isWriter) {
    return {
      ok: false,
      sessionId,
      errorCode: worktreeProbe.errorCode || 'ERR_GIT_ROOT_PROBE_FAILED',
      error:
        worktreeProbe.error ||
        `Unable to verify Git repository root for ${resolvedCwd}; refusing write resume admission.`,
    };
  }
  const initialGitRoot = worktreeProbe.ok ? worktreeProbe.gitRoot : null;
  const isGit = Boolean(initialGitRoot);
  const physicalWorktreeRoot = worktreeProbe.ok ? worktreeProbe.root : resolvedCwd;

  // Warm owner start time outside admission lock
  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();

  // Unified cross-process admission check (checks ERR_SLOTS_FULL, ERR_SESSION_BUSY, ERR_WORKTREE_BUSY)
  const admission = admitStartingJob({
    mode: 'resume',
    sessionId,
    title: effectiveTitle,
    cwd: resolvedCwd,
    worktreeRoot: physicalWorktreeRoot,
    worktree: false,
    sandbox: effectiveSandbox,
    agyConversationId: effectiveAgyConvId,
    agyRootConversationId: effectiveAgyRootId,
    agyConversationTitle: effectiveAgyTitle,
    agyCallerKind: effectiveCallerKind,
    agyCallerRole: effectiveCallerRole,
    ownerStartTime,
  });
  if (!admission.ok) {
    return { ...admission, sessionId };
  }

  const { jobId, entry } = admission;
  const startedAt = entry.job.startedAt;
  const runId = crypto.randomUUID();
  const leaseUnbounded = timeoutMs === TIMEOUT_UNLIMITED_MS;
  const leaseExpiresAtMs = computeLeaseExpiresAtMs(timeoutMs);
  const isAsyncMode = waitSeconds !== undefined;
  const waitDeadlineMs = isAsyncMode && waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;

  // Acquire per-session lock to validate state machine and claim run lease atomically
  let priorTotals = null;
  let priorRolloutTurnCount = null;

  try {
    withSessionLock(sessionId, () => {
      if (hasSessionTombstone(sessionId)) {
        throw new Error(`Cannot resume deleted session: ${sessionId}`);
      }
      let binding = loadBinding(sessionId);
      if (isBindingTerminal(binding)) {
        throw new Error(`Cannot resume archived or deleted session: ${sessionId}`);
      }
      if (nativeRow && Number(nativeRow.archived) !== 0) {
        throw new Error(`Cannot resume natively archived session: ${sessionId}`);
      }
      if (resolveEffectiveRunning(binding)) {
        throw new Error(
          `Session ${sessionId} already has an active run (pid=${binding.runningPid}, runId=${binding.activeRunId})`,
        );
      }

      const beforeRollout = nativeRow?.rollout_path
        ? parseRolloutDetails(nativeRow.rollout_path)
        : null;
      if (beforeRollout?.exists && beforeRollout.usage.inputTokens > 0) {
        priorTotals = {
          input: beforeRollout.usage.inputTokens,
          cached: beforeRollout.usage.cachedInputTokens,
          output: beforeRollout.usage.outputTokens,
        };
        priorRolloutTurnCount = beforeRollout.truncated ? null : beforeRollout.turns.length;
      } else if (Array.isArray(binding?.turns) && binding.turns.length > 0) {
        // #8: Only derive fallback cumulative baseline if EVERY prior turn has known positive usage
        const allPriorKnown = binding.turns.every(
          (t) =>
            t?.usage &&
            typeof t.usage === 'object' &&
            ((Number(t.usage.inputTokens) || 0) > 0 || (Number(t.usage.outputTokens) || 0) > 0),
        );
        if (allPriorKnown) {
          const existingTurnsUsage = aggregateTurnsUsage(binding.turns);
          if (existingTurnsUsage) {
            priorTotals = {
              input: existingTurnsUsage.inputTokens,
              cached: existingTurnsUsage.cachedInputTokens,
              output: existingTurnsUsage.outputTokens,
            };
          }
        }
      }

      if (!binding) {
        binding = {
          sessionId,
          title: nativeRow?.title || nativeRow?.name || sessionId,
          cwd: resolvedCwd,
          sandbox: effectiveSandbox,
          model: nativeRow?.model || '',
          effort: nativeRow?.reasoning_effort || '',
          agyConversationId: fallbackAgyMeta?.rootConversationId || 'unbound',
          agyRootConversationId: fallbackAgyMeta?.rootConversationId || 'unbound',
          agyConversationTitle: fallbackAgyMeta?.title || '',
          agyCallerKind: fallbackAgyMeta?.callerKind || 'unbound',
          agyCallerRole: fallbackAgyMeta?.callerRole || '',
          createdAt:
            toIsoFromTimestamp(nativeRow?.created_at_ms || nativeRow?.created_at) || startedAt,
          turns: [],
          filesTouched: [],
        };
      }

      binding.state = 'running';
      binding.running = true;
      binding.activeRunId = runId;
      binding.runningPid = process.pid; // replaced with child.pid immediately on spawn
      binding.leaseExpiresAtMs = leaseExpiresAtMs;
      binding.leaseUnbounded = leaseUnbounded;
      binding.archived = false;
      binding.deleted = false;
      binding.revision = (binding.revision || 0) + 1;
      binding.updatedAt = startedAt;
      saveBindingAtomic(binding);
    });
  } catch (err) {
    // Release starting job slot if pre-spawn session validation fails
    entry.job.status = 'failed';
    entry.job.completedAt = new Date().toISOString();
    entry.job.durationMs = computeJobElapsedMs(entry.job);
    entry.job.error = err?.message || String(err);
    entry.settled = true;
    try {
      persistJobEntry(entry);
    } catch {
      // ignore
    }
    throw err;
  }

  const tmpLastMsg = path.join(
    os.tmpdir(),
    `codex-hub-resume-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`,
  );

  // ZERO-PREFIX-CLOBBER PROMPT CACHE GUARD:
  // NEVER pass -C, -s, or -c sandbox_mode overrides on resume!
  // ONLY pass -m or -c model_reasoning_effort when caller explicitly requested them.
  const args = ['exec', 'resume', '--json', '-o', tmpLastMsg];
  if (!isGit) args.push('--skip-git-repo-check');
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  for (const imgPath of images || []) {
    args.push('-i', imgPath);
  }
  args.push(sessionId, '-');

  const captureBeforeSnapshotFn =
    typeof internalOptions.captureBeforeSnapshot === 'function'
      ? internalOptions.captureBeforeSnapshot
      : (dir) => captureWorkspaceSnapshotAsync(dir, { knownGitRoot: initialGitRoot });

  const runPromise = (async () => {
    const stopCancelWatcher = startOwnerRemoteCancelWatcher(entry);
    try {
      const beforeSnap = await captureBeforeSnapshotFn(resolvedCwd);

      const preSpawnDisk = loadJob(jobId);
      if (
        entry.cancelRequested ||
        preSpawnDisk?.cancelRequestedAt ||
        preSpawnDisk?.status === 'cancelled' ||
        (!isAsyncMode && signal?.aborted)
      ) {
        entry.cancelRequested = true;
        clearBindingRunningIfMatchingPid(sessionId, process.pid);
        const nowIso = new Date().toISOString();
        entry.job.status = 'cancelled';
        entry.job.completedAt = nowIso;
        entry.job.durationMs = computeJobElapsedMs(entry.job);
        entry.job.error = preSpawnDisk?.error || 'Cancelled before process spawn';
        entry.settled = true;
        persistJobEntry(entry, { allowOverwriteCancelled: true });
        entry.result = {
          ok: false,
          jobId,
          status: 'cancelled',
          sessionId,
          title: effectiveTitle,
          cwd: resolvedCwd,
          worktreeRoot: entry.job.worktreeRoot || null,
          finalMessage: '',
          filesChanged: [],
          unattributedChanges: [],
          attribution: 'snapshot',
          snapshotComplete: false,
          usage: null,
          cumulativeUsage: null,
          durationMs: entry.job.durationMs,
          exitCode: 130,
          error: entry.job.error,
        };
        return entry.result;
      }

      const runRes = await runCodexJsonlProcess({
        bin,
        args,
        cwd: resolvedCwd,
        prompt,
        timeoutMs,
        signal: isAsyncMode ? undefined : signal,
        onSpawn: (pid, handle) => {
          entry.spawned = true;
          entry.child = handle?.child || null;
          entry.cancel = handle?.cancel || null;
          entry.setPidStartTime = handle?.setPidStartTime || null;
          entry.isChildExited = handle?.isChildExited || null;
          const disk = loadJob(jobId);
          if (entry.cancelRequested || disk?.cancelRequestedAt || disk?.status === 'cancelled') {
            entry.cancelRequested = true;
            entry.job.pid = pid;
            try {
              entry.cancel?.('pre-spawn-cancel');
            } catch {
              // ignore
            }
            return;
          }
          entry.job.status = 'running';
          entry.job.pid = pid;
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          attachJobPidStartTimeLookup(entry, pid);
          withSessionLock(sessionId, () => {
            const cur = loadBinding(sessionId);
            if (!cur || isBindingTerminal(cur) || cur.activeRunId !== runId) return;
            cur.runningPid = pid;
            cur.revision = (cur.revision || 0) + 1;
            saveBindingAtomic(cur);
          });
        },
        onEvent: (evLabel) => {
          entry.job.lastEvent = evLabel;
          if (Date.now() - entry.lastDiskWriteMs >= 300) {
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
      });

      const completedAt = new Date().toISOString();
      const finalMessage = readTmpLastMessage(tmpLastMsg, runRes.lastAgentMessage);
      const eventMapForLineCounts = buildEventChangeMap(
        runRes.eventChanges,
        resolvedCwd,
        initialGitRoot,
      );
      const afterSnap = captureWorkspaceSnapshot(resolvedCwd);
      const cmp = compareWorkspaceSnapshots(resolvedCwd, beforeSnap, afterSnap, {
        lineCountPaths: new Set(eventMapForLineCounts.keys()),
      });
      const snapshotComplete = Boolean(cmp.comparable && cmp.complete);
      const { filesChanged, unattributedChanges, attribution } = attributeTurnFileChanges({
        effectiveCwd: resolvedCwd,
        gitRoot: initialGitRoot,
        eventChanges: runRes.eventChanges,
        snapshotChanges: cmp.filesChanged,
        sawFileChangeEvent: runRes.sawFileChangeEvent,
        sawJsonlEvents: runRes.sawJsonlEvents,
      });

      const updatedNativeRes = readNativeThreadsMap();
      const updatedNative =
        updatedNativeRes.status === 'ok'
          ? updatedNativeRes.threads.get(sessionId) || nativeRow
          : nativeRow;
      const afterRollout = updatedNative?.rollout_path
        ? parseRolloutDetails(updatedNative.rollout_path)
        : null;

      // P1-8: Strict single-turn delta accounting.
      // Never backfill prior turn's lastUsage; never diff against an unreliable/partial baseline!
      let usage = null;
      let cumulativeUsage =
        afterRollout?.exists && afterRollout.usage.inputTokens > 0
          ? makeUsageObj(
              afterRollout.usage.inputTokens,
              afterRollout.usage.cachedInputTokens,
              afterRollout.usage.outputTokens,
            )
          : null;

      if (
        priorTotals &&
        afterRollout?.exists &&
        afterRollout.usage.inputTokens > priorTotals.input &&
        afterRollout.usage.cachedInputTokens >= priorTotals.cached &&
        afterRollout.usage.outputTokens >= priorTotals.output
      ) {
        const dIn = afterRollout.usage.inputTokens - priorTotals.input;
        const dCached = afterRollout.usage.cachedInputTokens - priorTotals.cached;
        const dOut = afterRollout.usage.outputTokens - priorTotals.output;
        usage = makeUsageObj(dIn, dCached, dOut, { source: 'rollout-delta' });
      } else if (
        typeof priorRolloutTurnCount === 'number' &&
        afterRollout?.exists &&
        !afterRollout.truncated &&
        afterRollout.turns.length > priorRolloutTurnCount &&
        afterRollout.turns[afterRollout.turns.length - 1]?.usage?.inputTokens > 0
      ) {
        const tUsage = afterRollout.turns[afterRollout.turns.length - 1].usage;
        usage = makeUsageObj(tUsage.inputTokens, tUsage.cachedInputTokens, tUsage.outputTokens, {
          source: 'rollout-turn',
        });
      } else if (
        priorTotals &&
        runRes.sawTurnCompletedUsage &&
        runRes.usage &&
        runRes.usage.inputTokens > priorTotals.input &&
        runRes.usage.cachedInputTokens >= priorTotals.cached &&
        runRes.usage.outputTokens >= priorTotals.output &&
        (!afterRollout?.exists ||
          afterRollout.usage.inputTokens === 0 ||
          afterRollout.usage.inputTokens === priorTotals.input ||
          runRes.usage.inputTokens === afterRollout.usage.inputTokens)
      ) {
        cumulativeUsage = runRes.usage;
        usage = makeUsageObj(
          runRes.usage.inputTokens - priorTotals.input,
          runRes.usage.cachedInputTokens - priorTotals.cached,
          runRes.usage.outputTokens - priorTotals.output,
          { source: 'stdout-cumulative-delta' },
        );
      } else if (!runRes.sawTurnCompletedUsage && runRes.sawRecordUsage && runRes.usage) {
        usage = makeUsageObj(
          runRes.usage.inputTokens,
          runRes.usage.cachedInputTokens,
          runRes.usage.outputTokens,
          { source: 'stdout-record-sum' },
        );
      }
      // Otherwise usage stays `null` (unknown) — never copies previous turn's lastUsage.

      let committedCumulative = cumulativeUsage;
      withSessionLock(sessionId, () => {
        // Terminal state / ownership guard: NEVER resurrect tombstoned, deleted, or archived sessions!
        if (hasSessionTombstone(sessionId)) return;
        const current = loadBinding(sessionId);
        if (!current || isBindingTerminal(current)) return;
        if (current.activeRunId !== runId) return;

        const existingTurns = Array.isArray(current.turns) ? current.turns : [];
        const turnIndex = existingTurns.length + 1;
        const turn = {
          turnIndex,
          mode: 'resume',
          runId,
          prompt,
          finalMessage,
          exitCode: runRes.exitCode,
          durationMs: runRes.durationMs,
          startedAt,
          completedAt,
          usage,
          filesChanged,
          unattributedChanges,
          attribution,
          snapshotComplete,
          ...(images && images.length > 0 ? { imagesCount: images.length } : {}),
        };
        const allTurns = [...existingTurns, turn];
        if (!committedCumulative) {
          committedCumulative = aggregateTurnsUsage(allTurns);
        }

        const finalBinding = {
          ...current,
          model: updatedNative?.model || model || current.model || '',
          effort: updatedNative?.reasoning_effort || effort || current.effort || '',
          gitBranch: updatedNative?.git_branch || current.gitBranch || null,
          state: 'idle',
          running: false,
          activeRunId: null,
          runningPid: null,
          leaseExpiresAtMs: null,
          leaseUnbounded: false,
          archived: false,
          deleted: false,
          revision: (current.revision || 0) + 1,
          updatedAt: completedAt,
          turns: allTurns,
          // Strictly merge ONLY attributed filesChanged into filesTouched (never unattributedChanges)
          filesTouched: mergeFilesTouched(current.filesTouched, filesChanged, turnIndex),
        };
        saveBindingAtomic(finalBinding);
      });

      const diskBeforeFinish = loadJob(jobId);
      let finalStatus;
      if (runRes.timedOut) {
        finalStatus = 'timed_out';
      } else if (
        runRes.cancelled ||
        entry.cancelRequested ||
        diskBeforeFinish?.status === 'cancelled'
      ) {
        finalStatus = 'cancelled';
      } else if (runRes.exitCode === 0) {
        finalStatus = 'completed';
      } else {
        finalStatus = 'failed';
      }

      const ok = finalStatus === 'completed';
      const errorText = ok
        ? null
        : finalStatus === 'cancelled'
          ? diskBeforeFinish?.error || runRes.errorMessage || 'Codex execution cancelled'
          : runRes.errorMessage ||
            runRes.stderr ||
            `codex exec resume exited with ${runRes.exitCode}`;

      entry.job.status = finalStatus;
      entry.job.exitCode = runRes.exitCode;
      entry.job.finalMessage = finalMessage;
      entry.job.filesChanged = filesChanged;
      entry.job.unattributedChanges = unattributedChanges;
      entry.job.attribution = attribution;
      entry.job.snapshotComplete = snapshotComplete;
      entry.job.usage = usage;
      entry.job.cumulativeUsage = committedCumulative;
      entry.job.durationMs = runRes.durationMs;
      entry.job.completedAt = completedAt;
      entry.job.lastEvent = runRes.lastEvent || entry.job.lastEvent;
      entry.job.error = errorText;
      entry.settled = true;
      persistJobEntry(entry, { allowOverwriteCancelled: finalStatus === 'cancelled' });

      const latestBinding = loadBinding(sessionId);
      const callerSnapshot = getCallerActiveSessionsSnapshot(
        latestBinding?.agyConversationId || latestBinding?.agyRootConversationId || '',
      );
      const result = {
        ok,
        jobId,
        status: finalStatus,
        sessionId,
        finalMessage,
        filesChanged,
        unattributedChanges,
        attribution,
        snapshotComplete,
        usage,
        cumulativeUsage: committedCumulative,
        durationMs: runRes.durationMs,
        exitCode: runRes.exitCode,
        activeSessionCount: callerSnapshot.activeSessionCount,
        activeSessions: callerSnapshot.activeSessions,
      };
      if (!ok) {
        result.error = errorText;
      }
      entry.result = result;
      return result;
    } catch (err) {
      try {
        withSessionLock(sessionId, () => {
          const cur = loadBinding(sessionId);
          if (!cur || isBindingTerminal(cur) || cur.activeRunId !== runId) return;
          cur.state = 'idle';
          cur.running = false;
          cur.activeRunId = null;
          cur.runningPid = null;
          cur.leaseExpiresAtMs = null;
          cur.leaseUnbounded = false;
          cur.revision = (cur.revision || 0) + 1;
          cur.updatedAt = new Date().toISOString();
          saveBindingAtomic(cur);
        });
      } catch {
        // ignore
      }
      const errMsg = err?.message || String(err);
      entry.job.status = 'failed';
      entry.job.completedAt = new Date().toISOString();
      entry.job.durationMs = computeJobElapsedMs(entry.job);
      entry.job.error = errMsg;
      entry.error = err;
      entry.result = {
        ok: false,
        jobId,
        status: 'failed',
        sessionId,
        title: effectiveTitle,
        error: errMsg,
      };
      entry.settled = true;
      try {
        persistJobEntry(entry);
      } catch {
        // ignore
      }
      return entry.result;
    } finally {
      stopCancelWatcher();
      entry.settled = true;
      try {
        fs.rmSync(tmpLastMsg, { force: true });
      } catch {
        // ignore
      }
    }
  })();

  entry.donePromise = runPromise;
  runPromise.catch(() => {});

  if (!isAsyncMode) {
    await runPromise;
    if (entry.error) throw entry.error;
    return entry.result;
  }

  if (waitSeconds === 0) {
    if (entry.settled) {
      if (entry.error) throw entry.error;
      return entry.result;
    }
    return {
      ok: true,
      status: entry.job.status === 'starting' ? 'running' : entry.job.status,
      jobId,
      sessionId,
      title: effectiveTitle,
    };
  }

  const finishedInWindow = await waitForJobOrTimeoutMs(
    entry,
    Math.max(0, waitDeadlineMs - Date.now()),
    waitSignal,
  );
  if (finishedInWindow) {
    if (entry.error) throw entry.error;
    return entry.result;
  }

  return {
    ok: true,
    status: entry.job.status === 'starting' ? 'running' : entry.job.status,
    jobId,
    sessionId,
    title: effectiveTitle,
  };
}

function buildReviewPromptForTarget(target, focus) {
  let scopeInstruction;
  if (target.kind === 'base') {
    scopeInstruction = `Review the Git diff between base branch "${target.base}" and HEAD (e.g. via \`git diff ${target.base}...HEAD\`).`;
  } else if (target.kind === 'commit') {
    scopeInstruction = `Review the changes introduced by Git commit "${target.commit}" (e.g. via \`git show ${target.commit}\`).`;
  } else {
    scopeInstruction =
      'Review all uncommitted changes in the repository (staged, unstaged, and untracked files via `git status` and `git diff`).';
  }
  const focusBlock = focus
    ? `\nAdditional review focus / adversarial instructions:\n${focus}\n`
    : '';
  return [
    'Perform a strict READ-ONLY code review. Do NOT modify any files.',
    scopeInstruction,
    focusBlock,
    'Return ONLY a valid JSON object matching the provided output schema with fields:',
    '- verdict: "approve" or "needs-attention"',
    '- summary: concise overall assessment',
    '- findings: array of concrete issues (severity: critical|high|medium|low, title, body, file, line_start, line_end, confidence 0..1, recommendation)',
    '- next_steps: array of concrete actionable next steps',
    'Only report real, evidence-backed issues directly supported by the code you inspect.',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatDefaultReviewTitle(target, isAdversarial) {
  const prefix = isAdversarial ? '对抗审查' : '代码审查';
  if (target.kind === 'base') return `${prefix} · 对比 ${target.base}`;
  if (target.kind === 'commit') return `${prefix} · 提交 ${target.commit.slice(0, 12)}`;
  return `${prefix} · 未提交改动`;
}

export async function dispatchCodexFork(rawParams = {}, internalOptions = {}) {
  const params = validateResumeParams({ ...rawParams, fork: true }, { allowSignal: true });
  const {
    sessionId: parentSessionId,
    prompt,
    model,
    effort,
    images,
    title,
    worktree,
    ephemeral,
    timeoutMs,
    waitSeconds,
    signal,
    waitSignal,
  } = params;

  const envStatus = inspectCodexEnvironment();
  if (!envStatus.ready) {
    return {
      ok: false,
      forkedFromSessionId: parentSessionId,
      errorCode: envStatus.reasonCode,
      error: envStatus.remediation || 'Codex environment is not ready.',
      setupStatus: envStatus,
    };
  }

  const bin = requireCodexCliBinary();
  const nativeRes = readNativeThreadsMap();
  const nativeRow = nativeRes.status === 'ok' ? nativeRes.threads.get(parentSessionId) || null : null;

  if (hasSessionTombstone(parentSessionId)) {
    throw new Error(`Cannot fork deleted session: ${parentSessionId}`);
  }
  const parentBinding = loadBinding(parentSessionId);
  if (isBindingTerminal(parentBinding)) {
    throw new Error(`Cannot fork archived or deleted session: ${parentSessionId}`);
  }
  if (nativeRow && Number(nativeRow.archived) !== 0) {
    throw new Error(`Cannot fork natively archived session: ${parentSessionId}`);
  }

  const rawCwd = parentBinding?.cwd || nativeRow?.cwd;
  if (!rawCwd) {
    throw new Error(`Codex session not found: ${parentSessionId}`);
  }
  const resolvedCwd = normalizeDisplayPath(rawCwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Session working directory does not exist: ${resolvedCwd}`);
  }

  const effectiveSandbox = normalizeSandboxMode(
    parentBinding?.sandbox || parseSandboxPolicy(nativeRow?.sandbox_policy),
  );
  const parentTitle =
    (parentBinding?.title && String(parentBinding.title).trim()) ||
    (nativeRow?.title && String(nativeRow.title).trim()) ||
    parentSessionId.slice(0, 8);
  const effectiveTitle =
    (typeof title === 'string' && title.trim()) || `分叉 · ${parentTitle}`.slice(0, 120);

  const fallbackAgyMeta = parentBinding ? null : await resolveAgyConversationMeta();
  const effectiveAgyConvId =
    parentBinding?.agyConversationId ||
    parentBinding?.agyRootConversationId ||
    fallbackAgyMeta?.rootConversationId ||
    'unbound';
  const effectiveAgyRootId =
    parentBinding?.agyRootConversationId ||
    parentBinding?.agyConversationId ||
    fallbackAgyMeta?.rootConversationId ||
    'unbound';
  const effectiveAgyTitle = parentBinding?.agyConversationTitle || fallbackAgyMeta?.title || '';
  const effectiveCallerKind =
    parentBinding?.agyCallerKind || fallbackAgyMeta?.callerKind || 'unbound';
  const effectiveCallerRole = parentBinding?.agyCallerRole || fallbackAgyMeta?.callerRole || '';

  const worktreeProbe = resolvePhysicalWorktreeRootDetailed(resolvedCwd, {
    runGitSync: internalOptions.runGitSync,
  });
  const isWriter = effectiveSandbox !== 'read-only';
  if (!worktreeProbe.ok && isWriter && !worktree) {
    return {
      ok: false,
      forkedFromSessionId: parentSessionId,
      errorCode: worktreeProbe.errorCode || 'ERR_GIT_ROOT_PROBE_FAILED',
      error:
        worktreeProbe.error ||
        `Unable to verify Git repository root for ${resolvedCwd}; refusing write fork admission.`,
    };
  }
  const initialGitRoot = worktreeProbe.ok ? worktreeProbe.gitRoot : null;
  const isGit = Boolean(initialGitRoot);
  const physicalWorktreeRoot = worktree
    ? null
    : worktreeProbe.ok
      ? worktreeProbe.root
      : resolvedCwd;

  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();
  const admission = admitStartingJob({
    mode: 'fork',
    sessionId: null,
    sourceSessionId: parentSessionId,
    title: effectiveTitle,
    cwd: resolvedCwd,
    worktreeRoot: physicalWorktreeRoot,
    worktree,
    sandbox: effectiveSandbox,
    ephemeral,
    agyConversationId: effectiveAgyConvId,
    agyRootConversationId: effectiveAgyRootId,
    agyConversationTitle: effectiveAgyTitle,
    agyCallerKind: effectiveCallerKind,
    agyCallerRole: effectiveCallerRole,
    ownerStartTime,
  });
  if (!admission.ok) {
    return { ...admission, forkedFromSessionId: parentSessionId };
  }

  const { jobId, entry } = admission;
  const startedAt = entry.job.startedAt;
  const runId = crypto.randomUUID();
  const leaseUnbounded = timeoutMs === TIMEOUT_UNLIMITED_MS;
  const leaseExpiresAtMs = computeLeaseExpiresAtMs(timeoutMs);
  const isAsyncMode = waitSeconds !== undefined;
  const waitDeadlineMs = isAsyncMode && waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;

  const tmpLastMsg = path.join(
    os.tmpdir(),
    `codex-hub-fork-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`,
  );

  const args = ['exec', '-C', resolvedCwd, 'fork', '--json', '-o', tmpLastMsg];
  if (worktree) args.push('--worktree');
  if (ephemeral) args.push('--ephemeral');
  if (!isGit) args.push('--skip-git-repo-check');
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  for (const imgPath of images || []) {
    args.push('-i', imgPath);
  }
  args.push(parentSessionId, '-');

  let lockedSessionId = null;
  let initialBindingCreated = false;
  const captureBeforeSnapshotFn =
    typeof internalOptions.captureBeforeSnapshot === 'function'
      ? internalOptions.captureBeforeSnapshot
      : (dir) => captureWorkspaceSnapshotAsync(dir, { knownGitRoot: initialGitRoot });

  const runPromise = (async () => {
    const stopCancelWatcher = startOwnerRemoteCancelWatcher(entry);
    try {
      const beforeSnap = await captureBeforeSnapshotFn(resolvedCwd);
      const preSpawnDisk = loadJob(jobId);
      if (
        entry.cancelRequested ||
        preSpawnDisk?.cancelRequestedAt ||
        preSpawnDisk?.status === 'cancelled' ||
        (!isAsyncMode && signal?.aborted)
      ) {
        entry.cancelRequested = true;
        const nowIso = new Date().toISOString();
        entry.job.status = 'cancelled';
        entry.job.completedAt = nowIso;
        entry.job.durationMs = computeJobElapsedMs(entry.job);
        entry.job.error = preSpawnDisk?.error || 'Cancelled before process spawn';
        entry.settled = true;
        persistJobEntry(entry, { allowOverwriteCancelled: true });
        entry.result = {
          ok: false,
          jobId,
          status: 'cancelled',
          mode: 'fork',
          sessionId: null,
          forkedFromSessionId: parentSessionId,
          title: effectiveTitle,
          cwd: resolvedCwd,
          worktreeRoot: entry.job.worktreeRoot || null,
          finalMessage: '',
          filesChanged: [],
          unattributedChanges: [],
          attribution: 'snapshot',
          snapshotComplete: false,
          usage: null,
          durationMs: entry.job.durationMs,
          exitCode: 130,
          error: entry.job.error,
        };
        return entry.result;
      }

      const runRes = await runCodexJsonlProcess({
        bin,
        args,
        cwd: resolvedCwd,
        prompt,
        timeoutMs,
        signal: isAsyncMode ? undefined : signal,
        onSpawn: (pid, handle) => {
          entry.spawned = true;
          entry.child = handle?.child || null;
          entry.cancel = handle?.cancel || null;
          entry.setPidStartTime = handle?.setPidStartTime || null;
          entry.isChildExited = handle?.isChildExited || null;
          const disk = loadJob(jobId);
          if (entry.cancelRequested || disk?.cancelRequestedAt || disk?.status === 'cancelled') {
            entry.cancelRequested = true;
            entry.job.pid = pid;
            try {
              entry.cancel?.('pre-spawn-cancel');
            } catch {
              // ignore
            }
            return;
          }
          entry.job.status = 'running';
          entry.job.pid = pid;
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          attachJobPidStartTimeLookup(entry, pid);
        },
        onSessionId: (sid, pid) => {
          lockedSessionId = sid;
          entry.job.sessionId = sid;
          if (!entry.job.lastEvent) entry.job.lastEvent = 'thread.started';
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          if (ephemeral || sid === parentSessionId) return;
          withSessionLock(sid, () => {
            if (hasSessionTombstone(sid)) return;
            const existing = loadBinding(sid);
            if (isBindingTerminal(existing)) return;
            if (existing?.activeRunId && existing.activeRunId !== runId) return;
            saveBindingAtomic({
              ...(existing || {}),
              sessionId: sid,
              forkedFromSessionId: parentSessionId,
              title: effectiveTitle,
              cwd: resolvedCwd,
              sandbox: effectiveSandbox,
              model: model || parentBinding?.model || '',
              effort: effort || parentBinding?.effort || '',
              worktree,
              agyConversationId: effectiveAgyConvId,
              agyRootConversationId: effectiveAgyRootId,
              agyConversationTitle: effectiveAgyTitle,
              agyCallerKind: effectiveCallerKind,
              agyCallerRole: effectiveCallerRole,
              state: 'running',
              running: true,
              activeRunId: runId,
              runningPid: pid || null,
              leaseExpiresAtMs,
              leaseUnbounded,
              archived: false,
              deleted: false,
              revision: (existing?.revision || 0) + 1,
              createdAt: existing?.createdAt || startedAt,
              updatedAt: startedAt,
              turns: Array.isArray(existing?.turns) ? existing.turns : [],
              filesTouched: Array.isArray(existing?.filesTouched) ? existing.filesTouched : [],
            });
            initialBindingCreated = true;
          });
        },
        onCwd: (newCwd) => {
          if (
            worktree &&
            newCwd &&
            normalizePathForCompare(newCwd) !== normalizePathForCompare(resolvedCwd) &&
            fs.existsSync(newCwd)
          ) {
            entry.job.cwd = newCwd;
            entry.job.worktreeRoot = resolvePhysicalWorktreeRoot(newCwd);
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
        onEvent: (evLabel) => {
          entry.job.lastEvent = evLabel;
          if (Date.now() - entry.lastDiskWriteMs >= 300) {
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
      });

      const completedAt = new Date().toISOString();
      const finalMessage = readTmpLastMessage(tmpLastMsg, runRes.lastAgentMessage);
      const childSessionId = runRes.sessionId;
      const updatedNativeRes = childSessionId ? readNativeThreadsMap() : null;
      const childNativeRow =
        childSessionId && updatedNativeRes?.status === 'ok'
          ? updatedNativeRes.threads.get(childSessionId) || null
          : null;

      let effectiveCwd = resolvedCwd;
      let effectiveGitRoot = initialGitRoot;
      let rawSnapshotChanges = [];
      let snapshotComplete = true;

      if (worktree) {
        const candidateWorktreeCwd =
          (childNativeRow?.cwd && normalizeDisplayPath(childNativeRow.cwd)) ||
          runRes.discoveredCwd ||
          null;
        if (
          candidateWorktreeCwd &&
          normalizePathForCompare(candidateWorktreeCwd) !== normalizePathForCompare(resolvedCwd) &&
          fs.existsSync(candidateWorktreeCwd)
        ) {
          effectiveCwd = candidateWorktreeCwd;
          effectiveGitRoot = detectGitRoot(effectiveCwd);
          entry.job.cwd = effectiveCwd;
          entry.job.worktreeRoot = resolvePhysicalWorktreeRoot(effectiveCwd);
          const eventMapForLineCounts = buildEventChangeMap(
            runRes.eventChanges,
            effectiveCwd,
            effectiveGitRoot,
          );
          const wtDiff = diffWorktreeChanges(effectiveCwd, beforeSnap.head, {
            lineCountPaths: new Set(eventMapForLineCounts.keys()),
          });
          rawSnapshotChanges = wtDiff.filesChanged;
          snapshotComplete = Boolean(wtDiff.comparable && wtDiff.complete);
        } else {
          snapshotComplete = false;
          rawSnapshotChanges = [];
        }
      } else {
        const eventMapForLineCounts = buildEventChangeMap(
          runRes.eventChanges,
          resolvedCwd,
          effectiveGitRoot,
        );
        const afterSnap = captureWorkspaceSnapshot(resolvedCwd);
        const cmp = compareWorkspaceSnapshots(resolvedCwd, beforeSnap, afterSnap, {
          lineCountPaths: new Set(eventMapForLineCounts.keys()),
        });
        snapshotComplete = Boolean(cmp.comparable && cmp.complete);
        rawSnapshotChanges = cmp.filesChanged;
      }

      const { filesChanged, unattributedChanges, attribution } = attributeTurnFileChanges({
        effectiveCwd,
        gitRoot: effectiveGitRoot,
        eventChanges: runRes.eventChanges,
        snapshotChanges: rawSnapshotChanges,
        sawFileChangeEvent: runRes.sawFileChangeEvent,
        sawJsonlEvents: runRes.sawJsonlEvents,
      });

      let usage = runRes.usage;
      if (childSessionId && childNativeRow?.rollout_path) {
        const rollout = parseRolloutDetails(childNativeRow.rollout_path);
        if (rollout.usage.inputTokens > 0) {
          usage = makeUsageObj(
            rollout.usage.inputTokens,
            rollout.usage.cachedInputTokens,
            rollout.usage.outputTokens,
            { source: 'rollout-total' },
          );
        }
      }

      if (childSessionId && !ephemeral && childSessionId !== parentSessionId) {
        withSessionLock(childSessionId, () => {
          if (hasSessionTombstone(childSessionId)) return;
          const current = loadBinding(childSessionId);
          if (initialBindingCreated && !current) return;
          if (current) {
            if (isBindingTerminal(current)) return;
            if (current.activeRunId !== runId) return;
          }
          const existingTurns = Array.isArray(current?.turns) ? current.turns : [];
          const turnIndex = existingTurns.length + 1;
          const turn = {
            turnIndex,
            mode: 'fork',
            runId,
            prompt,
            finalMessage,
            exitCode: runRes.exitCode,
            durationMs: runRes.durationMs,
            startedAt,
            completedAt,
            usage,
            filesChanged,
            unattributedChanges,
            attribution,
            snapshotComplete,
            ...(images && images.length > 0 ? { imagesCount: images.length } : {}),
          };
          saveBindingAtomic({
            ...(current || {
              sessionId: childSessionId,
              forkedFromSessionId: parentSessionId,
              title: effectiveTitle,
              sandbox: effectiveSandbox,
              agyConversationId: effectiveAgyConvId,
              agyRootConversationId: effectiveAgyRootId,
              agyConversationTitle: effectiveAgyTitle,
              agyCallerKind: effectiveCallerKind,
              agyCallerRole: effectiveCallerRole,
              createdAt: startedAt,
            }),
            forkedFromSessionId: parentSessionId,
            cwd: effectiveCwd,
            worktree,
            model: childNativeRow?.model || model || current?.model || parentBinding?.model || '',
            effort:
              childNativeRow?.reasoning_effort || effort || current?.effort || parentBinding?.effort || '',
            gitBranch: childNativeRow?.git_branch || current?.gitBranch || null,
            state: 'idle',
            running: false,
            activeRunId: null,
            runningPid: null,
            leaseExpiresAtMs: null,
            leaseUnbounded: false,
            archived: false,
            deleted: false,
            revision: (current?.revision || 0) + 1,
            updatedAt: completedAt,
            turns: [...existingTurns, turn],
            filesTouched: mergeFilesTouched(current?.filesTouched, filesChanged, turnIndex),
          });
        });
      }

      const diskBeforeFinish = loadJob(jobId);
      let finalStatus;
      if (runRes.timedOut) {
        finalStatus = 'timed_out';
      } else if (
        runRes.cancelled ||
        entry.cancelRequested ||
        diskBeforeFinish?.status === 'cancelled'
      ) {
        finalStatus = 'cancelled';
      } else if (runRes.exitCode === 0 && (ephemeral || Boolean(childSessionId))) {
        finalStatus = 'completed';
      } else {
        finalStatus = 'failed';
      }

      const ok = finalStatus === 'completed';
      const errorText = ok
        ? null
        : finalStatus === 'cancelled'
          ? diskBeforeFinish?.error || runRes.errorMessage || 'Codex fork cancelled'
          : runRes.errorMessage || runRes.stderr || `codex exec fork exited with ${runRes.exitCode}`;

      entry.job.sessionId = childSessionId || entry.job.sessionId || null;
      entry.job.cwd = effectiveCwd;
      entry.job.status = finalStatus;
      entry.job.exitCode = runRes.exitCode;
      entry.job.finalMessage = finalMessage;
      entry.job.filesChanged = filesChanged;
      entry.job.unattributedChanges = unattributedChanges;
      entry.job.attribution = attribution;
      entry.job.snapshotComplete = snapshotComplete;
      entry.job.usage = usage;
      entry.job.durationMs = runRes.durationMs;
      entry.job.completedAt = completedAt;
      entry.job.lastEvent = runRes.lastEvent || entry.job.lastEvent;
      entry.job.error = errorText;
      entry.settled = true;
      persistJobEntry(entry, { allowOverwriteCancelled: finalStatus === 'cancelled' });

      const callerSnapshot = getCallerActiveSessionsSnapshot(effectiveAgyConvId);
      const result = {
        ok,
        jobId,
        status: finalStatus,
        mode: 'fork',
        sessionId: childSessionId || null,
        forkedFromSessionId: parentSessionId,
        ...(ephemeral ? { ephemeral: true } : {}),
        agyRootConversationId: effectiveAgyRootId,
        agyConversationTitle: effectiveAgyTitle,
        agyCallerKind: effectiveCallerKind,
        agyCallerRole: effectiveCallerRole,
        title: effectiveTitle,
        cwd: effectiveCwd,
        worktreeRoot: entry.job.worktreeRoot || null,
        finalMessage,
        filesChanged,
        unattributedChanges,
        attribution,
        snapshotComplete,
        usage,
        durationMs: runRes.durationMs,
        exitCode: runRes.exitCode,
        activeSessionCount: callerSnapshot.activeSessionCount,
        activeSessions: callerSnapshot.activeSessions,
      };
      if (!ok) result.error = errorText;
      entry.result = result;
      return result;
    } catch (err) {
      if (lockedSessionId && !ephemeral) {
        try {
          withSessionLock(lockedSessionId, () => {
            const current = loadBinding(lockedSessionId);
            if (!current || isBindingTerminal(current) || current.activeRunId !== runId) return;
            current.state = 'idle';
            current.running = false;
            current.activeRunId = null;
            current.runningPid = null;
            current.leaseExpiresAtMs = null;
            current.leaseUnbounded = false;
            current.revision = (current.revision || 0) + 1;
            current.updatedAt = new Date().toISOString();
            saveBindingAtomic(current);
          });
        } catch {
          // ignore
        }
      }
      const errMsg = err?.message || String(err);
      entry.job.status = 'failed';
      entry.job.completedAt = new Date().toISOString();
      entry.job.durationMs = computeJobElapsedMs(entry.job);
      entry.job.error = errMsg;
      entry.error = err;
      entry.result = {
        ok: false,
        jobId,
        status: 'failed',
        mode: 'fork',
        sessionId: lockedSessionId || null,
        forkedFromSessionId: parentSessionId,
        title: effectiveTitle,
        error: errMsg,
      };
      entry.settled = true;
      try {
        persistJobEntry(entry);
      } catch {
        // ignore
      }
      return entry.result;
    } finally {
      stopCancelWatcher();
      try {
        if (fs.existsSync(tmpLastMsg)) fs.unlinkSync(tmpLastMsg);
      } catch {
        // ignore
      }
    }
  })();

  entry.donePromise = runPromise;
  runPromise.catch(() => {});

  if (!isAsyncMode) {
    await runPromise;
    if (entry.error) throw entry.error;
    return entry.result;
  }
  if (waitSeconds === 0) {
    if (entry.settled) {
      if (entry.error) throw entry.error;
      return entry.result;
    }
    return {
      ok: true,
      status: entry.job.status === 'starting' ? 'running' : entry.job.status,
      mode: 'fork',
      jobId,
      sessionId: entry.job.sessionId || null,
      forkedFromSessionId: parentSessionId,
      title: effectiveTitle,
    };
  }
  const finishedInWindow = await waitForJobOrTimeoutMs(
    entry,
    Math.max(0, waitDeadlineMs - Date.now()),
    waitSignal,
  );
  if (finishedInWindow) {
    if (entry.error) throw entry.error;
    return entry.result;
  }
  return {
    ok: true,
    status: entry.job.status === 'starting' ? 'running' : entry.job.status,
    mode: 'fork',
    jobId,
    sessionId: entry.job.sessionId || null,
    forkedFromSessionId: parentSessionId,
    title: effectiveTitle,
  };
}

export async function dispatchCodexReview(rawParams = {}, internalOptions = {}) {
  const params = validateReviewParams(rawParams, { allowSignal: true });
  const {
    cwd,
    target,
    focus,
    structured,
    title,
    ephemeral,
    agyConversationId,
    agyConversationTitle,
    model,
    effort,
    timeoutMs,
    waitSeconds,
    signal,
    waitSignal,
  } = params;

  const resolvedCwd = normalizeDisplayPath(cwd);
  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${resolvedCwd}`);
  }

  const envStatus = inspectCodexEnvironment();
  if (!envStatus.ready) {
    return {
      ok: false,
      errorCode: envStatus.reasonCode,
      error: envStatus.remediation || 'Codex environment is not ready.',
      setupStatus: envStatus,
    };
  }

  const worktreeProbe = resolvePhysicalWorktreeRootDetailed(resolvedCwd, {
    runGitSync: internalOptions.runGitSync,
  });
  if (!worktreeProbe.ok) {
    return {
      ok: false,
      errorCode: worktreeProbe.errorCode || 'ERR_GIT_ROOT_PROBE_FAILED',
      error: worktreeProbe.error || `Unable to verify Git repository root for ${resolvedCwd}.`,
    };
  }
  if (!worktreeProbe.gitRoot) {
    return {
      ok: false,
      errorCode: 'ERR_NOT_GIT_REPO',
      error: `codex_review requires a Git repository; "${resolvedCwd}" is not inside a Git working tree.`,
    };
  }

  const bin = requireCodexCliBinary();
  const agyMeta = await resolveAgyConversationMeta(agyConversationId);
  const effectiveAgyConversationId =
    agyMeta.conversationId && agyMeta.conversationId !== 'unbound'
      ? agyMeta.conversationId
      : agyConversationId || agyMeta.rootConversationId || 'unbound';
  const agyRootConversationId = agyMeta.rootConversationId || 'unbound';
  const agyCallerKind = agyMeta.callerKind || 'unbound';
  const agyCallerRole = agyMeta.callerRole || '';
  const resolvedAgyTitle =
    agyMeta.title ||
    (typeof agyConversationTitle === 'string' && agyConversationTitle.trim()) ||
    '';

  const useStructuredExec = Boolean(structured || focus);
  const effectiveTitle =
    (typeof title === 'string' && title.trim()) || formatDefaultReviewTitle(target, useStructuredExec);

  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();
  // Strictly read-only: counts toward 3-slot cap, NEVER acquires or collides with worktree write locks
  const admission = admitStartingJob({
    mode: 'review',
    sessionId: null,
    title: effectiveTitle,
    cwd: resolvedCwd,
    worktreeRoot: worktreeProbe.root,
    worktree: false,
    sandbox: 'read-only',
    ephemeral,
    reviewTarget: target,
    agyConversationId: effectiveAgyConversationId,
    agyRootConversationId,
    agyConversationTitle: resolvedAgyTitle,
    agyCallerKind,
    agyCallerRole,
    ownerStartTime,
  });
  if (!admission.ok) {
    return admission;
  }

  const { jobId, entry } = admission;
  const startedAt = entry.job.startedAt;
  const runId = crypto.randomUUID();
  const leaseUnbounded = timeoutMs === TIMEOUT_UNLIMITED_MS;
  const leaseExpiresAtMs = computeLeaseExpiresAtMs(timeoutMs);
  const isAsyncMode = waitSeconds !== undefined;
  const waitDeadlineMs = isAsyncMode && waitSeconds > 0 ? Date.now() + waitSeconds * 1000 : 0;

  const tmpLastMsg = path.join(
    os.tmpdir(),
    `codex-hub-review-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`,
  );
  let tmpSchemaPath = null;
  let reviewPrompt = null;
  let args;

  if (useStructuredExec) {
    tmpSchemaPath = path.join(
      os.tmpdir(),
      `codex-hub-review-schema-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`,
    );
    fs.writeFileSync(tmpSchemaPath, JSON.stringify(REVIEW_OUTPUT_SCHEMA, null, 2), 'utf8');
    reviewPrompt = buildReviewPromptForTarget(target, focus);
    args = [
      'exec',
      '-C',
      resolvedCwd,
      '-s',
      'read-only',
      '--json',
      '-o',
      tmpLastMsg,
      '--output-schema',
      tmpSchemaPath,
    ];
    if (ephemeral) args.push('--ephemeral');
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    args.push('-');
  } else {
    args = ['exec', '-C', resolvedCwd, 'review'];
    if (target.kind === 'uncommitted') args.push('--uncommitted');
    else if (target.kind === 'base') args.push('--base', target.base);
    else if (target.kind === 'commit') args.push('--commit', target.commit);
    args.push('--json', '-o', tmpLastMsg);
    if (ephemeral) args.push('--ephemeral');
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  }

  const displayPrompt =
    reviewPrompt ||
    (target.kind === 'base'
      ? `codex exec review --base ${target.base}`
      : target.kind === 'commit'
        ? `codex exec review --commit ${target.commit}`
        : 'codex exec review --uncommitted');

  let lockedSessionId = null;
  let initialBindingCreated = false;

  const runPromise = (async () => {
    const stopCancelWatcher = startOwnerRemoteCancelWatcher(entry);
    try {
      const preSpawnDisk = loadJob(jobId);
      if (
        entry.cancelRequested ||
        preSpawnDisk?.cancelRequestedAt ||
        preSpawnDisk?.status === 'cancelled' ||
        (!isAsyncMode && signal?.aborted)
      ) {
        entry.cancelRequested = true;
        const nowIso = new Date().toISOString();
        entry.job.status = 'cancelled';
        entry.job.completedAt = nowIso;
        entry.job.durationMs = computeJobElapsedMs(entry.job);
        entry.job.error = preSpawnDisk?.error || 'Cancelled before process spawn';
        entry.settled = true;
        persistJobEntry(entry, { allowOverwriteCancelled: true });
        entry.result = {
          ok: false,
          jobId,
          status: 'cancelled',
          mode: 'review',
          sessionId: null,
          target,
          structured: useStructuredExec,
          ephemeral,
          title: effectiveTitle,
          cwd: resolvedCwd,
          finalMessage: '',
          review: null,
          filesChanged: [],
          unattributedChanges: [],
          usage: null,
          durationMs: entry.job.durationMs,
          exitCode: 130,
          error: entry.job.error,
        };
        return entry.result;
      }

      const runRes = await runCodexJsonlProcess({
        bin,
        args,
        cwd: resolvedCwd,
        prompt: reviewPrompt,
        timeoutMs,
        signal: isAsyncMode ? undefined : signal,
        onSpawn: (pid, handle) => {
          entry.spawned = true;
          entry.child = handle?.child || null;
          entry.cancel = handle?.cancel || null;
          entry.setPidStartTime = handle?.setPidStartTime || null;
          entry.isChildExited = handle?.isChildExited || null;
          const disk = loadJob(jobId);
          if (entry.cancelRequested || disk?.cancelRequestedAt || disk?.status === 'cancelled') {
            entry.cancelRequested = true;
            entry.job.pid = pid;
            try {
              entry.cancel?.('pre-spawn-cancel');
            } catch {
              // ignore
            }
            return;
          }
          entry.job.status = 'running';
          entry.job.pid = pid;
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          attachJobPidStartTimeLookup(entry, pid);
        },
        onSessionId: (sid, pid) => {
          lockedSessionId = sid;
          entry.job.sessionId = sid;
          if (!entry.job.lastEvent) entry.job.lastEvent = 'thread.started';
          try {
            persistJobEntry(entry);
          } catch {
            // ignore
          }
          if (ephemeral) return;
          withSessionLock(sid, () => {
            if (hasSessionTombstone(sid)) return;
            const existing = loadBinding(sid);
            if (isBindingTerminal(existing)) return;
            if (existing?.activeRunId && existing.activeRunId !== runId) return;
            saveBindingAtomic({
              ...(existing || {}),
              sessionId: sid,
              title: effectiveTitle,
              cwd: resolvedCwd,
              sandbox: 'read-only',
              model: model || '',
              effort: effort || '',
              worktree: false,
              agyConversationId: effectiveAgyConversationId,
              agyRootConversationId,
              agyConversationTitle: resolvedAgyTitle,
              agyCallerKind,
              agyCallerRole,
              state: 'running',
              running: true,
              activeRunId: runId,
              runningPid: pid || null,
              leaseExpiresAtMs,
              leaseUnbounded,
              archived: false,
              deleted: false,
              revision: (existing?.revision || 0) + 1,
              createdAt: existing?.createdAt || startedAt,
              updatedAt: startedAt,
              turns: Array.isArray(existing?.turns) ? existing.turns : [],
              filesTouched: Array.isArray(existing?.filesTouched) ? existing.filesTouched : [],
            });
            initialBindingCreated = true;
          });
        },
        onEvent: (evLabel) => {
          entry.job.lastEvent = evLabel;
          if (Date.now() - entry.lastDiskWriteMs >= 300) {
            try {
              persistJobEntry(entry);
            } catch {
              // ignore
            }
          }
        },
      });

      const completedAt = new Date().toISOString();
      const finalMessage = readTmpLastMessage(tmpLastMsg, runRes.lastAgentMessage);
      const parsedReview = parseStructuredReviewOutput(finalMessage);
      const sessionId = runRes.sessionId;
      const nativeRes = sessionId && !ephemeral ? readNativeThreadsMap() : null;
      const nativeRow =
        sessionId && nativeRes?.status === 'ok' ? nativeRes.threads.get(sessionId) || null : null;

      let usage = runRes.usage;
      if (sessionId && !ephemeral && nativeRow?.rollout_path) {
        const rollout = parseRolloutDetails(nativeRow.rollout_path);
        if (rollout.usage.inputTokens > 0) {
          usage = makeUsageObj(
            rollout.usage.inputTokens,
            rollout.usage.cachedInputTokens,
            rollout.usage.outputTokens,
            { source: 'rollout-total' },
          );
        }
      }

      if (sessionId && !ephemeral) {
        withSessionLock(sessionId, () => {
          if (hasSessionTombstone(sessionId)) return;
          const current = loadBinding(sessionId);
          if (initialBindingCreated && !current) return;
          if (current) {
            if (isBindingTerminal(current)) return;
            if (current.activeRunId !== runId) return;
          } else if (nativeRes?.status === 'ok' && (!nativeRow || Number(nativeRow.archived) !== 0)) {
            return;
          }
          const existingTurns = Array.isArray(current?.turns) ? current.turns : [];
          const turnIndex = existingTurns.length + 1;
          const turn = {
            turnIndex,
            mode: 'review',
            runId,
            prompt: displayPrompt,
            finalMessage,
            reviewTarget: target,
            ...(focus ? { reviewFocus: focus } : {}),
            ...(parsedReview ? { review: parsedReview } : {}),
            exitCode: runRes.exitCode,
            durationMs: runRes.durationMs,
            startedAt,
            completedAt,
            usage,
            filesChanged: [],
            unattributedChanges: [],
            attribution: 'read-only',
            snapshotComplete: true,
          };
          saveBindingAtomic({
            ...(current || {
              sessionId,
              title: effectiveTitle,
              sandbox: 'read-only',
              agyConversationId: effectiveAgyConversationId,
              agyRootConversationId,
              agyConversationTitle: resolvedAgyTitle,
              agyCallerKind,
              agyCallerRole,
              createdAt: startedAt,
            }),
            cwd: resolvedCwd,
            sandbox: 'read-only',
            worktree: false,
            model: nativeRow?.model || model || current?.model || '',
            effort: nativeRow?.reasoning_effort || effort || current?.effort || '',
            gitBranch: nativeRow?.git_branch || current?.gitBranch || null,
            state: 'idle',
            running: false,
            activeRunId: null,
            runningPid: null,
            leaseExpiresAtMs: null,
            leaseUnbounded: false,
            archived: false,
            deleted: false,
            revision: (current?.revision || 0) + 1,
            updatedAt: completedAt,
            turns: [...existingTurns, turn],
            filesTouched: Array.isArray(current?.filesTouched) ? current.filesTouched : [],
          });
        });
      }

      const diskBeforeFinish = loadJob(jobId);
      let finalStatus;
      if (runRes.timedOut) {
        finalStatus = 'timed_out';
      } else if (
        runRes.cancelled ||
        entry.cancelRequested ||
        diskBeforeFinish?.status === 'cancelled'
      ) {
        finalStatus = 'cancelled';
      } else if (runRes.exitCode === 0) {
        finalStatus = 'completed';
      } else {
        finalStatus = 'failed';
      }

      const ok = finalStatus === 'completed';
      const errorText = ok
        ? null
        : finalStatus === 'cancelled'
          ? diskBeforeFinish?.error || runRes.errorMessage || 'Codex review cancelled'
          : runRes.errorMessage ||
            runRes.stderr ||
            `codex review exited with ${runRes.exitCode}`;

      entry.job.sessionId = sessionId || entry.job.sessionId || null;
      entry.job.status = finalStatus;
      entry.job.exitCode = runRes.exitCode;
      entry.job.finalMessage = finalMessage;
      entry.job.review = parsedReview;
      entry.job.reviewTarget = target;
      entry.job.filesChanged = [];
      entry.job.unattributedChanges = [];
      entry.job.attribution = 'read-only';
      entry.job.snapshotComplete = true;
      entry.job.usage = usage;
      entry.job.durationMs = runRes.durationMs;
      entry.job.completedAt = completedAt;
      entry.job.lastEvent = runRes.lastEvent || entry.job.lastEvent;
      entry.job.error = errorText;
      entry.settled = true;
      persistJobEntry(entry, { allowOverwriteCancelled: finalStatus === 'cancelled' });

      const callerSnapshot = getCallerActiveSessionsSnapshot(effectiveAgyConversationId);
      const result = {
        ok,
        jobId,
        status: finalStatus,
        mode: 'review',
        sessionId: sessionId || null,
        target,
        structured: useStructuredExec,
        ephemeral,
        agyRootConversationId,
        agyConversationTitle: resolvedAgyTitle,
        agyCallerKind,
        agyCallerRole,
        title: effectiveTitle,
        cwd: resolvedCwd,
        finalMessage,
        review: parsedReview,
        usage,
        durationMs: runRes.durationMs,
        exitCode: runRes.exitCode,
        activeSessionCount: callerSnapshot.activeSessionCount,
        activeSessions: callerSnapshot.activeSessions,
      };
      if (!ok) result.error = errorText;
      entry.result = result;
      return result;
    } catch (err) {
      if (lockedSessionId && !ephemeral) {
        try {
          withSessionLock(lockedSessionId, () => {
            const current = loadBinding(lockedSessionId);
            if (!current || isBindingTerminal(current) || current.activeRunId !== runId) return;
            current.state = 'idle';
            current.running = false;
            current.activeRunId = null;
            current.runningPid = null;
            current.leaseExpiresAtMs = null;
            current.leaseUnbounded = false;
            current.revision = (current.revision || 0) + 1;
            current.updatedAt = new Date().toISOString();
            saveBindingAtomic(current);
          });
        } catch {
          // ignore
        }
      }
      const errMsg = err?.message || String(err);
      entry.job.status = 'failed';
      entry.job.completedAt = new Date().toISOString();
      entry.job.durationMs = computeJobElapsedMs(entry.job);
      entry.job.error = errMsg;
      entry.error = err;
      entry.result = {
        ok: false,
        jobId,
        status: 'failed',
        mode: 'review',
        sessionId: lockedSessionId || null,
        target,
        structured: useStructuredExec,
        ephemeral,
        title: effectiveTitle,
        review: null,
        error: errMsg,
      };
      entry.settled = true;
      try {
        persistJobEntry(entry);
      } catch {
        // ignore
      }
      return entry.result;
    } finally {
      stopCancelWatcher();
      try {
        if (fs.existsSync(tmpLastMsg)) fs.unlinkSync(tmpLastMsg);
      } catch {
        // ignore
      }
      if (tmpSchemaPath) {
        try {
          if (fs.existsSync(tmpSchemaPath)) fs.unlinkSync(tmpSchemaPath);
        } catch {
          // ignore
        }
      }
    }
  })();

  entry.donePromise = runPromise;
  runPromise.catch(() => {});

  if (!isAsyncMode) {
    await runPromise;
    if (entry.error) throw entry.error;
    return entry.result;
  }
  if (waitSeconds === 0) {
    if (entry.settled) {
      if (entry.error) throw entry.error;
      return entry.result;
    }
    return {
      ok: true,
      status: entry.job.status === 'starting' ? 'running' : entry.job.status,
      mode: 'review',
      jobId,
      sessionId: entry.job.sessionId || null,
      target,
      structured: useStructuredExec,
      ephemeral,
      title: effectiveTitle,
    };
  }
  const finishedInWindow = await waitForJobOrTimeoutMs(
    entry,
    Math.max(0, waitDeadlineMs - Date.now()),
    waitSignal,
  );
  if (finishedInWindow) {
    if (entry.error) throw entry.error;
    return entry.result;
  }
  return {
    ok: true,
    status: entry.job.status === 'starting' ? 'running' : entry.job.status,
    mode: 'review',
    jobId,
    sessionId: entry.job.sessionId || null,
    target,
    structured: useStructuredExec,
    ephemeral,
    title: effectiveTitle,
  };
}

export async function archiveCodexSession(sessionId, { signal } = {}) {
  assertValidSessionId(sessionId);
  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();
  // #8: Atomically verify no active job AND reserve session maintenance guard inside admission lock
  const maint = acquireSessionMaintenance(sessionId, 'archive', ownerStartTime);
  if (!maint.ok) {
    return {
      ok: false,
      sessionId,
      errorCode: maint.errorCode,
      error: maint.error,
      ...(maint.conflictingJobs ? { conflictingJobs: maint.conflictingJobs } : {}),
    };
  }

  try {
    const priorBinding = loadBinding(sessionId);
    const ownerConvId = priorBinding?.agyConversationId || priorBinding?.agyRootConversationId || '';
    const bin = requireCodexCliBinary();
    const res = await execCodexAsync(bin, ['archive', sessionId], { timeoutMs: 30000, signal });

    if (res.ok) {
      withSessionLock(sessionId, () => {
        const existing = loadBinding(sessionId);
        if (existing && !existing.deleted) {
          const now = new Date().toISOString();
          existing.state = 'archived';
          existing.running = false;
          existing.activeRunId = null;
          existing.runningPid = null;
          existing.leaseExpiresAtMs = null;
          existing.leaseUnbounded = false;
          existing.archived = true;
          existing.archivedAt = now;
          existing.revision = (existing.revision || 0) + 1;
          existing.updatedAt = now;
          saveBindingAtomic(existing);
        }
      });
    }

    const callerSnapshot = getCallerActiveSessionsSnapshot(ownerConvId);
    return {
      ok: res.ok,
      sessionId,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      activeSessionCount: callerSnapshot.activeSessionCount,
      activeSessions: callerSnapshot.activeSessions,
    };
  } finally {
    releaseSessionMaintenance(sessionId, maint.maintId);
  }
}

export async function unarchiveCodexSession(sessionId, { signal } = {}) {
  assertValidSessionId(sessionId);
  if (hasSessionTombstone(sessionId)) {
    return {
      ok: false,
      sessionId,
      errorCode: 'ERR_SESSION_DELETED',
      error: `Cannot unarchive permanently deleted session: ${sessionId}`,
    };
  }
  const existingCheck = loadBinding(sessionId);
  if (existingCheck && (existingCheck.deleted === true || existingCheck.state === 'deleted')) {
    return {
      ok: false,
      sessionId,
      errorCode: 'ERR_SESSION_DELETED',
      error: `Cannot unarchive permanently deleted session: ${sessionId}`,
    };
  }

  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();
  const maint = acquireSessionMaintenance(sessionId, 'unarchive', ownerStartTime);
  if (!maint.ok) {
    return {
      ok: false,
      sessionId,
      errorCode: maint.errorCode,
      error: maint.error,
      ...(maint.conflictingJobs ? { conflictingJobs: maint.conflictingJobs } : {}),
    };
  }

  try {
    const priorBinding = loadBinding(sessionId);
    const ownerConvId = priorBinding?.agyConversationId || priorBinding?.agyRootConversationId || '';
    const bin = requireCodexCliBinary();
    const res = await execCodexAsync(bin, ['unarchive', sessionId], { timeoutMs: 30000, signal });

    if (res.ok) {
      withSessionLock(sessionId, () => {
        if (hasSessionTombstone(sessionId)) return;
        const existing = loadBinding(sessionId);
        if (existing && !existing.deleted && existing.state !== 'deleted') {
          const now = new Date().toISOString();
          existing.state = 'idle';
          existing.running = false;
          existing.activeRunId = null;
          existing.runningPid = null;
          existing.leaseExpiresAtMs = null;
          existing.leaseUnbounded = false;
          existing.archived = false;
          existing.archivedAt = null;
          existing.revision = (existing.revision || 0) + 1;
          existing.updatedAt = now;
          saveBindingAtomic(existing);
        }
      });
    }

    const callerSnapshot = getCallerActiveSessionsSnapshot(ownerConvId);
    return {
      ok: res.ok,
      sessionId,
      unarchived: res.ok,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      activeSessionCount: callerSnapshot.activeSessionCount,
      activeSessions: callerSnapshot.activeSessions,
    };
  } finally {
    releaseSessionMaintenance(sessionId, maint.maintId);
  }
}

/**
 * P1-4: Safe delete — NEVER deletes the local binding file when native `codex delete --force`
 * fails or times out! Returns explicit structured status:
 * - 'completed': native deleted AND local binding removed (or already absent)
 * - 'timeout-unverified': native command timed out; binding preserved intact
 * - 'native-delete-failed': native delete returned non-zero; binding preserved intact
 * - 'local-cleanup-pending': native deleted, local unlink failed; binding tombstoned
 * - 'session-has-active-job': target session has a non-terminal job; deletion refused
 */
export async function deleteCodexSession(sessionId, { signal } = {}) {
  assertValidSessionId(sessionId);
  const ownerStartTime = await ensureCurrentProcessStartTimeAsync();
  // #8: Atomically verify no active job AND reserve session maintenance guard inside admission lock
  const maint = acquireSessionMaintenance(sessionId, 'delete', ownerStartTime);
  if (!maint.ok) {
    return {
      ok: false,
      status: maint.errorCode === 'ERR_SESSION_HAS_ACTIVE_JOB' ? 'session-has-active-job' : 'session-busy',
      sessionId,
      errorCode: maint.errorCode,
      error: maint.error,
      ...(maint.conflictingJobs ? { conflictingJobs: maint.conflictingJobs } : {}),
      nativeDeleted: false,
      bindingDeleted: false,
      cleanupPending: false,
    };
  }

  try {
    const priorBinding = loadBinding(sessionId);
    const ownerConvId = priorBinding?.agyConversationId || priorBinding?.agyRootConversationId || '';
    const bin = requireCodexCliBinary();
    const res = await execCodexAsync(bin, ['delete', '--force', sessionId], {
      timeoutMs: 30000,
      signal,
    });

    if (res.timedOut) {
      return {
        ok: false,
        status: 'timeout-unverified',
        sessionId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        nativeDeleted: null,
        bindingDeleted: false,
        cleanupPending: false,
      };
    }

    if (res.cancelled) {
      return {
        ok: false,
        status: 'cancelled-unverified',
        sessionId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        nativeDeleted: null,
        bindingDeleted: false,
        cleanupPending: false,
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: 'native-delete-failed',
        sessionId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        nativeDeleted: false,
        bindingDeleted: false,
        cleanupPending: false,
      };
    }

    let cleanupRes = { ok: true, existed: false, error: null };
    withSessionLock(sessionId, () => {
      // Blocker #5: Persist durable tombstone FIRST so late-finishing runs can NEVER resurrect the deleted binding
      writeSessionTombstone(sessionId);
      cleanupRes = removeBindingFileStrict(sessionId);
      if (!cleanupRes.ok) {
        // Write tombstone so session stays hidden and cannot be resurrected while cleanup is pending
        try {
          const existing = loadBinding(sessionId);
          if (existing) {
            existing.state = 'deleted';
            existing.deleted = true;
            existing.archived = true;
            existing.running = false;
            existing.activeRunId = null;
            existing.runningPid = null;
            existing.leaseExpiresAtMs = null;
            existing.leaseUnbounded = false;
            existing.cleanupPending = true;
            existing.revision = (existing.revision || 0) + 1;
            existing.updatedAt = new Date().toISOString();
            saveBindingAtomic(existing);
          }
        } catch {
          // ignore
        }
      }
    });

    if (!cleanupRes.ok) {
      return {
        ok: false,
        status: 'local-cleanup-pending',
        sessionId,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        error: cleanupRes.error,
        nativeDeleted: true,
        bindingDeleted: false,
        cleanupPending: true,
      };
    }

    const callerSnapshot = getCallerActiveSessionsSnapshot(ownerConvId);
    return {
      ok: true,
      status: 'completed',
      sessionId,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      nativeDeleted: true,
      bindingDeleted: cleanupRes.existed,
      cleanupPending: false,
      activeSessionCount: callerSnapshot.activeSessionCount,
      activeSessions: callerSnapshot.activeSessions,
    };
  } finally {
    releaseSessionMaintenance(sessionId, maint.maintId);
  }
}
