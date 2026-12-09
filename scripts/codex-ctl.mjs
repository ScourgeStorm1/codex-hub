#!/usr/bin/env node
import {
  MAX_PROMPT_BYTES,
  archiveCodexSession,
  cancelCodexJob,
  deleteCodexSession,
  dispatchCodexFork,
  dispatchCodexResume,
  dispatchCodexReview,
  dispatchCodexRun,
  getActiveDashboardState,
  getSessionDetail,
  listActiveJobs,
  listDashboardJobs,
  runCodexDoctor,
  shapeCompactListPayload,
  unarchiveCodexSession,
  validateCancelParams,
  validateListParams,
  validateResumeParams,
  validateReviewParams,
  validateRunParams,
  validateSessionIdOnlyParams,
  validateWaitParams,
  waitCodexJobs,
} from './lib-codex-native.mjs';

function printHelp() {
  console.log(`codex-ctl — Codex Hub CLI (also usable by /swarm workers via run_command)

Usage:
  node scripts/codex-ctl.mjs doctor [--json]
  node scripts/codex-ctl.mjs list [--agy-conv <id>] [--scope all|current] [--include-archived] [--limit <1..50>] [--json]
  node scripts/codex-ctl.mjs jobs [--all] [--agy-conv <id>] [--json]
  node scripts/codex-ctl.mjs wait <jobId...> [--mode any|all] [--wait-seconds <0..120>] [--json]
  node scripts/codex-ctl.mjs cancel <jobId> [--json]
  node scripts/codex-ctl.mjs show <sessionId> [--json]
  node scripts/codex-ctl.mjs run --cwd <dir> [--title <t>] [--sandbox read-only|workspace-write|danger-full-access] [--model <m>] [--effort low|medium|high|xhigh] [--worktree] [--ephemeral] [--image <file>...] [--agy-conv <id>] [--agy-title <t>] [--timeout <ms>] [--wait-seconds <0..120>] [--json] [--prompt-stdin | <prompt>]
  node scripts/codex-ctl.mjs resume <sessionId> [--model <m>] [--effort low|medium|high|xhigh] [--image <file>...] [--timeout <ms>] [--wait-seconds <0..120>] [--json] [--prompt-stdin | <prompt>]
  node scripts/codex-ctl.mjs fork <sessionId> [--title <t>] [--worktree] [--ephemeral] [--model <m>] [--effort low|medium|high|xhigh] [--image <file>...] [--timeout <ms>] [--wait-seconds <0..120>] [--json] [--prompt-stdin | <prompt>]
  node scripts/codex-ctl.mjs review --cwd <dir> [--uncommitted | --base <branch> | --commit <sha>] [--focus <text>] [--structured] [--ephemeral] [--title <t>] [--model <m>] [--effort low|medium|high|xhigh] [--agy-conv <id>] [--agy-title <t>] [--timeout <ms>] [--wait-seconds <0..120>] [--json]
  node scripts/codex-ctl.mjs archive <sessionId> [--json]
  node scripts/codex-ctl.mjs unarchive <sessionId> [--json]
  node scripts/codex-ctl.mjs delete <sessionId> [--json]

  --timeout 0 disables the execution timeout; run/resume/fork/review then return a
  jobId immediately when --wait-seconds is omitted (an explicit --wait-seconds 1..120
  still waits), and the job must be polled with \`wait\` (or codex_wait over MCP).
`);
}

const COMMAND_FLAG_SPECS = {
  doctor: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
  list: {
    bool: new Set(['json', 'include-archived', 'includeArchived', 'help', 'h']),
    value: new Set(['agy-conv', 'agyConv', 'scope', 'limit']),
    multi: new Set([]),
  },
  jobs: {
    bool: new Set(['all', 'json', 'help', 'h']),
    value: new Set(['agy-conv', 'agyConv']),
    multi: new Set([]),
  },
  wait: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set(['mode', 'wait-seconds', 'waitSeconds']),
    multi: new Set([]),
  },
  cancel: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
  show: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
  run: {
    bool: new Set(['json', 'prompt-stdin', 'worktree', 'ephemeral', 'help', 'h']),
    value: new Set([
      'cwd',
      'title',
      'sandbox',
      'model',
      'effort',
      'agy-conv',
      'agyConv',
      'agy-title',
      'agyTitle',
      'timeout',
      'wait-seconds',
      'waitSeconds',
      'prompt',
    ]),
    multi: new Set(['image']),
  },
  resume: {
    bool: new Set(['json', 'prompt-stdin', 'help', 'h']),
    value: new Set(['model', 'effort', 'timeout', 'wait-seconds', 'waitSeconds', 'prompt']),
    multi: new Set(['image']),
  },
  fork: {
    bool: new Set(['json', 'prompt-stdin', 'worktree', 'ephemeral', 'help', 'h']),
    value: new Set(['title', 'model', 'effort', 'timeout', 'wait-seconds', 'waitSeconds', 'prompt']),
    multi: new Set(['image']),
  },
  review: {
    bool: new Set(['json', 'uncommitted', 'structured', 'ephemeral', 'help', 'h']),
    value: new Set([
      'cwd',
      'base',
      'commit',
      'focus',
      'title',
      'model',
      'effort',
      'agy-conv',
      'agyConv',
      'agy-title',
      'agyTitle',
      'timeout',
      'wait-seconds',
      'waitSeconds',
    ]),
    multi: new Set([]),
  },
  archive: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
  unarchive: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
  delete: {
    bool: new Set(['json', 'help', 'h']),
    value: new Set([]),
    multi: new Set([]),
  },
};

function parseStrictFlags(cmd, argv) {
  const spec = COMMAND_FLAG_SPECS[cmd];
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (arg === '-h') {
      flags.help = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const hasInlineVal = eq !== -1;
      const inlineVal = hasInlineVal ? arg.slice(eq + 1) : undefined;

      if (spec.bool.has(key)) {
        if (hasInlineVal) {
          if (inlineVal === 'true') flags[key] = true;
          else if (inlineVal === 'false') flags[key] = false;
          else {
            throw new Error(
              `Invalid boolean value for --${key}: "${inlineVal}" (expected true or false)`,
            );
          }
        } else {
          flags[key] = true;
        }
        continue;
      }

      if (spec.multi && spec.multi.has(key)) {
        let val;
        if (hasInlineVal) {
          if (inlineVal === '') {
            throw new Error(`Flag --${key} requires a non-empty value`);
          }
          val = inlineVal;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new Error(`Flag --${key} requires a value`);
          }
          val = next;
          i++;
        }
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
        continue;
      }

      if (spec.value.has(key)) {
        if (hasInlineVal) {
          if (inlineVal === '') {
            throw new Error(`Flag --${key} requires a non-empty value`);
          }
          flags[key] = inlineVal;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new Error(`Flag --${key} requires a value`);
          }
          flags[key] = next;
          i++;
        }
        continue;
      }

      throw new Error(`Unknown flag "--${key}" for command "${cmd}"`);
    }

    if (arg.startsWith('-') && arg.length > 1) {
      throw new Error(`Unknown option "${arg}" for command "${cmd}"`);
    }

    positional.push(arg);
  }

  return { flags, positional };
}

function parseStrictTimeout(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --timeout value "${String(raw)}" (must be an integer in ms)`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parseStrictWaitSeconds(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --wait-seconds value "${String(raw)}" (must be an integer 0..120)`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function resolveEffectiveAgyConvFlag(flags) {
  const explicit = flags['agy-conv'] || flags.agyConv;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const envConv =
    typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string' &&
    process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
      : '';
  return envConv || undefined;
}

async function readStdinBounded() {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > MAX_PROMPT_BYTES) {
      throw new Error(`stdin prompt exceeds maximum allowed size (${MAX_PROMPT_BYTES} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

async function resolvePrompt(flags, positional) {
  if (flags['prompt-stdin']) {
    if (flags.prompt !== undefined || positional.length > 0) {
      throw new Error('Cannot combine --prompt-stdin with --prompt or positional prompt');
    }
    return (await readStdinBounded()).trim();
  }
  if (typeof flags.prompt === 'string') {
    if (positional.length > 0) {
      throw new Error('Cannot combine --prompt with positional prompt arguments');
    }
    return flags.prompt.trim();
  }
  if (positional.length > 0) {
    return positional.join(' ').trim();
  }
  return '';
}

function formatUsageInline(usage) {
  if (!usage || typeof usage !== 'object') return 'unknown';
  return `in=${usage.inputTokens} cached=${usage.cachedInputTokens} (${usage.cacheHitRate}%) out=${usage.outputTokens}`;
}

function formatDoctor(doc) {
  const lines = [
    `Codex Hub Doctor: ${doc.ok ? 'OK' : 'FAILED'}`,
    `  Node:         ${doc.nodeVersion} (node:sqlite: ${doc.nodeSqliteAvailable ? 'ok' : 'unavailable'})`,
    `  Codex CLI:    ${doc.codex.path || 'NOT FOUND'} (${doc.codex.source || 'none'}, mode=${doc.codex.launchMode || 'none'})`,
    `  Version:      ${doc.codex.version || 'n/a'} (startup: ${doc.codex.startupMs ?? 'n/a'}ms)`,
    `  Login:        ${doc.codex.loginStatus || 'unknown'} (${doc.codex.loggedIn ? 'ok' : 'not logged in'})`,
    `  SQLite:       ${doc.sqlite.path} (${doc.sqlite.ok ? `readable via node:sqlite, ${doc.sqlite.threadCount} threads, ${doc.sqlite.activeThreadCount} active` : `${doc.sqlite.status}: ${doc.sqlite.error}`})`,
    `  Bindings Dir: ${doc.bindingsDir.path} (${doc.bindingsDir.ok ? 'writable' : `ERROR: ${doc.bindingsDir.error}`})`,
  ];
  return lines.join('\n');
}

function formatList(output, scope = 'all') {
  const staleTag = output.stale ? ` [STALE: sqlite ${output.sqliteStatus}]` : '';
  if (scope === 'current') {
    const sessions = Array.isArray(output.currentSessions) ? output.currentSessions : [];
    const convLabel = output.currentConversationId || 'none';
    const runningCount = sessions.filter((s) => s.running).length;
    const lines = [
      `Active Codex Sessions (current=${convLabel}): ${sessions.length} (running: ${runningCount})${staleTag}`,
    ];
    if (sessions.length === 0) {
      lines.push('  (no active sessions in current conversation)');
    } else {
      for (const s of sessions) {
        const status = s.running ? 'RUNNING' : 'ACTIVE';
        const cache =
          s.usage && s.usage.inputTokens > 0 ? ` | cache ${s.usage.cacheHitRate}%` : '';
        lines.push(
          `  [${status}] ${s.sessionId} | ${s.title} | ${s.model || '-'} | ${s.turnCount} turns${cache}`,
        );
      }
    }
    return lines.join('\n');
  }

  const lines = [
    `Active Codex Sessions: ${output.stats.totalAlive} (running: ${output.stats.runningCount}, groups: ${output.stats.agyGroupCount})${staleTag}`,
  ];
  if (output.currentConversationId) {
    lines.push(
      `Current AGY Conversation (${output.currentConversationId}): ${output.currentSessions.length} active`,
    );
    for (const s of output.currentSessions) {
      const status = s.running ? 'RUNNING' : 'ACTIVE';
      const cache =
        s.usage && s.usage.inputTokens > 0 ? ` | cache ${s.usage.cacheHitRate}%` : '';
      lines.push(
        `  [${status}] ${s.sessionId} | ${s.title} | ${s.model || '-'} | ${s.turnCount} turns${cache}`,
      );
    }
  }
  const groups = Array.isArray(output.agyGroups) ? output.agyGroups : [];
  if (groups.length === 0) {
    lines.push('  (no active sessions)');
  } else {
    lines.push('Groups:');
    for (const g of groups) {
      lines.push(`  * ${g.agyConversationTitle} (${g.agyConversationId}) — ${g.count} active`);
      for (const s of g.sessions) {
        const status = s.running ? 'RUNNING' : 'ACTIVE';
        const cache =
          s.usage && s.usage.inputTokens > 0 ? ` | cache ${s.usage.cacheHitRate}%` : '';
        lines.push(`      [${status}] ${s.sessionId} | ${s.title} | cwd=${s.cwd}${cache}`);
      }
    }
  }
  return lines.join('\n');
}

function formatDetail(detail) {
  const lines = [
    `Session:  ${detail.sessionId}`,
    `Title:    ${detail.title}`,
    `Status:   ${detail.running ? 'RUNNING' : detail.archived ? 'ARCHIVED' : 'ACTIVE'}`,
    `AGY Conv: ${detail.agyConversationTitle || '-'} (${detail.agyRootConversationId})`,
    `CWD:      ${detail.cwd}`,
    `Model:    ${detail.model || '-'} | Sandbox: ${detail.sandbox || '-'}`,
    `Usage:    ${formatUsageInline(detail.usage)}`,
    `Turns:    ${detail.turns.length}${detail.rolloutTruncated ? ' (rollout truncated)' : ''}`,
  ];
  for (const t of detail.turns) {
    const cacheStr =
      t.usage && typeof t.usage.cacheHitRate === 'number'
        ? `cache ${t.usage.cacheHitRate}%`
        : 'cache unknown';
    lines.push(
      `  Turn #${t.turnIndex} [${t.mode}] (${t.durationMs ?? '-'}ms, ${cacheStr}, files: ${t.filesChanged?.length || 0})`,
    );
    lines.push(`    Prompt:   ${String(t.prompt || '').replace(/\s+/g, ' ').slice(0, 140)}`);
    lines.push(`    Response: ${String(t.finalMessage || '').replace(/\s+/g, ' ').slice(0, 140)}`);
  }
  if (detail.filesTouched.length > 0) {
    lines.push(`Files Touched (${detail.filesTouched.length}):`);
    for (const f of detail.filesTouched) {
      const diffStr =
        f.additions !== null || f.deletions !== null
          ? ` (+${f.additions ?? '?'}/-${f.deletions ?? '?'})`
          : '';
      lines.push(`  [${f.lastAction}] ${f.path}${diffStr} (turns: ${f.turns.join(',')})`);
    }
  }
  if (Array.isArray(detail.unattributedChanges) && detail.unattributedChanges.length > 0) {
    lines.push(`Unattributed Changes (${detail.unattributedChanges.length}):`);
    for (const f of detail.unattributedChanges) {
      lines.push(`  [${f.lastAction}] ${f.path} (turns: ${(f.turns || []).join(',')})`);
    }
  }
  return lines.join('\n');
}

function formatJobs(jobs, includeAll = false) {
  const label = includeAll ? 'Dashboard Jobs' : 'Active Jobs';
  const lines = [`${label}: ${jobs.length}`];
  if (jobs.length === 0) {
    lines.push('  (none)');
    return lines.join('\n');
  }
  for (const j of jobs) {
    const sid = j.sessionId ? ` session=${j.sessionId}` : '';
    const ev = j.lastEvent ? ` last=${j.lastEvent}` : '';
    const err = j.error ? ` err=${j.error}` : '';
    lines.push(
      `  [${String(j.status || 'unknown').toUpperCase()}] ${j.jobId} | ${j.title || '-'} | ${j.sandbox || '-'} | ${j.elapsedMs ?? 0}ms${sid}${ev}${err}`,
    );
  }
  return lines.join('\n');
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  if (!Object.prototype.hasOwnProperty.call(COMMAND_FLAG_SPECS, cmd)) {
    console.error(`Unknown command: ${cmd}`);
    printHelp();
    process.exit(1);
  }

  const { flags, positional } = parseStrictFlags(cmd, rest);
  if (flags.help || flags.h) {
    printHelp();
    process.exit(0);
  }

  const asJson = Boolean(flags.json);

  switch (cmd) {
    case 'doctor': {
      if (positional.length > 0) {
        throw new Error(`Unexpected positional arguments for doctor: ${positional.join(' ')}`);
      }
      const doc = await runCodexDoctor();
      if (asJson) console.log(JSON.stringify(doc, null, 2));
      else console.log(formatDoctor(doc));
      process.exit(doc.ok ? 0 : 1);
      break;
    }
    case 'list': {
      if (positional.length > 0) {
        throw new Error(`Unexpected positional arguments for list: ${positional.join(' ')}`);
      }
      const effectiveAgyConv = resolveEffectiveAgyConvFlag(flags);
      const rawLimit = flags.limit !== undefined ? Number(flags.limit) : undefined;
      const validated = validateListParams({
        ...(effectiveAgyConv ? { agyConversationId: effectiveAgyConv } : {}),
        ...(flags.scope !== undefined ? { scope: flags.scope } : {}),
        ...(flags['include-archived'] || flags.includeArchived ? { includeArchived: true } : {}),
        ...(rawLimit !== undefined ? { limit: rawLimit } : {}),
      });
      const state = getActiveDashboardState(validated.agyConversationId);
      const jobs =
        validated.scope === 'current'
          ? validated.agyConversationId
            ? listActiveJobs({ agyConversationId: validated.agyConversationId })
            : []
          : listActiveJobs();
      const compactJson = shapeCompactListPayload(state, jobs, validated);
      if (asJson) console.log(JSON.stringify(compactJson, null, 2));
      else console.log(formatList({ ...state, jobs }, validated.scope));
      break;
    }
    case 'jobs': {
      if (positional.length > 0) {
        throw new Error(`Unexpected positional arguments for jobs: ${positional.join(' ')}`);
      }
      const agyConv = flags['agy-conv'] || flags.agyConv || null;
      const includeAll = Boolean(flags.all);
      const jobs = includeAll
        ? listDashboardJobs({ agyConversationId: agyConv })
        : listActiveJobs({ agyConversationId: agyConv });
      if (asJson) console.log(JSON.stringify({ ok: true, jobs }, null, 2));
      else console.log(formatJobs(jobs, includeAll));
      break;
    }
    case 'wait': {
      if (positional.length === 0) {
        throw new Error('wait requires at least one <jobId>');
      }
      const rawWaitSeconds = flags['wait-seconds'] ?? flags.waitSeconds;
      const validated = validateWaitParams({
        jobIds: positional,
        ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
        ...(rawWaitSeconds !== undefined
          ? { waitSeconds: parseStrictWaitSeconds(rawWaitSeconds) }
          : {}),
      });
      const res = await waitCodexJobs(validated);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Wait Result (timedOut=${Boolean(res.timedOut)}): ${res.jobs.length} job(s)`);
        for (const j of res.jobs) {
          console.log(
            `  [${String(j.status || 'unknown').toUpperCase()}] ${j.jobId} session=${j.sessionId || 'none'}${j.error ? ` err=${j.error}` : ''}`,
          );
          if (j.finalMessage) console.log(`    ${String(j.finalMessage).slice(0, 200)}`);
        }
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'cancel': {
      if (positional.length !== 1) {
        throw new Error('cancel requires exactly one <jobId>');
      }
      const { jobId } = validateCancelParams({ jobId: positional[0] });
      const res = await cancelCodexJob(jobId);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[${res.ok ? 'CANCELLED' : 'FAILED'}] ${res.jobId} (status=${res.status || 'unknown'})${res.error ? ` — ${res.error}` : ''}`,
        );
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'show': {
      if (positional.length !== 1) {
        throw new Error('show requires exactly one <sessionId>');
      }
      const { sessionId } = validateSessionIdOnlyParams({ sessionId: positional[0] }, 'show');
      const detail = getSessionDetail(sessionId);
      if (!detail) {
        if (asJson) console.log(JSON.stringify({ ok: false, error: 'Session not found' }, null, 2));
        else console.error(`Session not found: ${sessionId}`);
        process.exit(1);
      }
      if (asJson) console.log(JSON.stringify(detail, null, 2));
      else console.log(formatDetail(detail));
      break;
    }
    case 'run': {
      const prompt = await resolvePrompt(flags, positional);
      const rawWaitSeconds = flags['wait-seconds'] ?? flags.waitSeconds;
      const effectiveAgyConv = resolveEffectiveAgyConvFlag(flags);
      const rawRun = {
        cwd: flags.cwd,
        prompt,
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(flags.sandbox !== undefined ? { sandbox: flags.sandbox } : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
        ...(flags.worktree !== undefined ? { worktree: flags.worktree } : {}),
        ...(flags.ephemeral !== undefined ? { ephemeral: flags.ephemeral } : {}),
        ...(Array.isArray(flags.image) && flags.image.length > 0 ? { images: flags.image } : {}),
        ...(effectiveAgyConv ? { agyConversationId: effectiveAgyConv } : {}),
        ...(flags['agy-title'] || flags.agyTitle
          ? { agyConversationTitle: flags['agy-title'] || flags.agyTitle }
          : {}),
        ...(flags.timeout !== undefined ? { timeoutMs: parseStrictTimeout(flags.timeout) } : {}),
        ...(rawWaitSeconds !== undefined
          ? { waitSeconds: parseStrictWaitSeconds(rawWaitSeconds) }
          : {}),
      };
      const validated = validateRunParams(rawRun);
      const res = await dispatchCodexRun(validated);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok && (res.status === 'starting' || res.status === 'running')) {
        console.log(
          `[${res.status.toUpperCase()}] jobId=${res.jobId} sessionId=${res.sessionId || 'pending'} title=${res.title || '-'}`,
        );
      } else {
        const cacheStr =
          res.usage && typeof res.usage.cacheHitRate === 'number'
            ? `${res.usage.cacheHitRate}%`
            : 'unknown';
        console.log(
          `[${res.ok ? 'OK' : 'FAILED'}] sessionId=${res.sessionId || 'none'} jobId=${res.jobId || '-'} (${res.durationMs ?? 0}ms, cache=${cacheStr}, files=${res.filesChanged?.length || 0})`,
        );
        if (res.finalMessage) console.log(res.finalMessage);
        if (res.error) console.error(`Error: ${res.error}`);
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'resume': {
      const sessionId = positional[0];
      if (!sessionId) {
        throw new Error('resume requires <sessionId>');
      }
      const prompt = await resolvePrompt(flags, positional.slice(1));
      const rawWaitSeconds = flags['wait-seconds'] ?? flags.waitSeconds;
      const rawResume = {
        sessionId,
        prompt,
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
        ...(Array.isArray(flags.image) && flags.image.length > 0 ? { images: flags.image } : {}),
        ...(flags.timeout !== undefined ? { timeoutMs: parseStrictTimeout(flags.timeout) } : {}),
        ...(rawWaitSeconds !== undefined
          ? { waitSeconds: parseStrictWaitSeconds(rawWaitSeconds) }
          : {}),
      };
      const validated = validateResumeParams(rawResume);
      const res = await dispatchCodexResume(validated);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok && (res.status === 'starting' || res.status === 'running')) {
        console.log(
          `[${res.status.toUpperCase()}] jobId=${res.jobId} sessionId=${res.sessionId || sessionId}`,
        );
      } else {
        const cacheStr =
          res.usage && typeof res.usage.cacheHitRate === 'number'
            ? `${res.usage.cacheHitRate}%`
            : 'unknown';
        console.log(
          `[${res.ok ? 'OK' : 'FAILED'}] sessionId=${res.sessionId} jobId=${res.jobId || '-'} (${res.durationMs ?? 0}ms, cache=${cacheStr}, files=${res.filesChanged?.length || 0})`,
        );
        if (res.finalMessage) console.log(res.finalMessage);
        if (res.error) console.error(`Error: ${res.error}`);
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'fork': {
      const sessionId = positional[0];
      if (!sessionId) {
        throw new Error('fork requires <sessionId>');
      }
      const prompt = await resolvePrompt(flags, positional.slice(1));
      const rawWaitSeconds = flags['wait-seconds'] ?? flags.waitSeconds;
      const rawFork = {
        sessionId,
        prompt,
        fork: true,
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(flags.worktree !== undefined ? { worktree: flags.worktree } : {}),
        ...(flags.ephemeral !== undefined ? { ephemeral: flags.ephemeral } : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
        ...(Array.isArray(flags.image) && flags.image.length > 0 ? { images: flags.image } : {}),
        ...(flags.timeout !== undefined ? { timeoutMs: parseStrictTimeout(flags.timeout) } : {}),
        ...(rawWaitSeconds !== undefined
          ? { waitSeconds: parseStrictWaitSeconds(rawWaitSeconds) }
          : {}),
      };
      const validated = validateResumeParams(rawFork);
      const res = await dispatchCodexFork(validated);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok && (res.status === 'starting' || res.status === 'running')) {
        console.log(
          `[${res.status.toUpperCase()}] jobId=${res.jobId} forkedFrom=${sessionId} sessionId=${res.sessionId || 'pending'}`,
        );
      } else {
        console.log(
          `[${res.ok ? 'OK' : 'FAILED'}] sessionId=${res.sessionId || 'none'} forkedFrom=${sessionId} jobId=${res.jobId || '-'} (${res.durationMs ?? 0}ms)`,
        );
        if (res.finalMessage) console.log(res.finalMessage);
        if (res.error) console.error(`Error: ${res.error}`);
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'review': {
      if (positional.length > 0) {
        throw new Error(`Unexpected positional arguments for review: ${positional.join(' ')}`);
      }
      const targetFlagsSet = [
        flags.uncommitted ? 'uncommitted' : null,
        flags.base !== undefined ? 'base' : null,
        flags.commit !== undefined ? 'commit' : null,
      ].filter(Boolean);
      if (targetFlagsSet.length > 1) {
        throw new Error('Specify at most one of --uncommitted, --base <branch>, or --commit <sha>');
      }
      const target =
        flags.base !== undefined
          ? { base: flags.base }
          : flags.commit !== undefined
            ? { commit: flags.commit }
            : 'uncommitted';
      const rawWaitSeconds = flags['wait-seconds'] ?? flags.waitSeconds;
      const effectiveAgyConv = resolveEffectiveAgyConvFlag(flags);
      const rawReview = {
        cwd: flags.cwd,
        target,
        ...(flags.focus !== undefined ? { focus: flags.focus } : {}),
        ...(flags.structured !== undefined ? { structured: flags.structured } : {}),
        ...(flags.ephemeral !== undefined ? { ephemeral: flags.ephemeral } : {}),
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(flags.model !== undefined ? { model: flags.model } : {}),
        ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
        ...(effectiveAgyConv ? { agyConversationId: effectiveAgyConv } : {}),
        ...(flags['agy-title'] || flags.agyTitle
          ? { agyConversationTitle: flags['agy-title'] || flags.agyTitle }
          : {}),
        ...(flags.timeout !== undefined ? { timeoutMs: parseStrictTimeout(flags.timeout) } : {}),
        ...(rawWaitSeconds !== undefined
          ? { waitSeconds: parseStrictWaitSeconds(rawWaitSeconds) }
          : {}),
      };
      const validated = validateReviewParams(rawReview);
      const res = await dispatchCodexReview(validated);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok && (res.status === 'starting' || res.status === 'running')) {
        console.log(
          `[${res.status.toUpperCase()}] jobId=${res.jobId} mode=review title=${res.title || '-'}`,
        );
      } else {
        const verdictTag = res.review?.verdict ? ` verdict=${res.review.verdict} findings=${res.review.findings?.length || 0}` : '';
        console.log(
          `[${res.ok ? 'OK' : 'FAILED'}] review sessionId=${res.sessionId || 'ephemeral'} jobId=${res.jobId || '-'}${verdictTag} (${res.durationMs ?? 0}ms)`,
        );
        if (res.review?.summary) console.log(res.review.summary);
        else if (res.finalMessage) console.log(res.finalMessage);
        if (res.error) console.error(`Error: ${res.error}`);
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'archive': {
      if (positional.length !== 1) {
        throw new Error('archive requires exactly one <sessionId>');
      }
      const { sessionId } = validateSessionIdOnlyParams({ sessionId: positional[0] }, 'archive');
      const res = await archiveCodexSession(sessionId);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[${res.ok ? 'ARCHIVED' : 'FAILED'}] ${res.sessionId}${res.stderr ? ` — ${res.stderr}` : ''}`,
        );
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'unarchive': {
      if (positional.length !== 1) {
        throw new Error('unarchive requires exactly one <sessionId>');
      }
      const { sessionId } = validateSessionIdOnlyParams({ sessionId: positional[0] }, 'unarchive');
      const res = await unarchiveCodexSession(sessionId);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[${res.ok ? 'UNARCHIVED' : 'FAILED'}] ${res.sessionId}${res.stderr || res.error ? ` — ${res.stderr || res.error}` : ''}`,
        );
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'delete': {
      if (positional.length !== 1) {
        throw new Error('delete requires exactly one <sessionId>');
      }
      const { sessionId } = validateSessionIdOnlyParams({ sessionId: positional[0] }, 'delete');
      const res = await deleteCodexSession(sessionId);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[${res.ok ? 'DELETED' : 'FAILED'}] ${res.sessionId} (status=${res.status}, nativeDeleted=${res.nativeDeleted}, bindingDeleted=${res.bindingDeleted})${res.stderr ? ` — ${res.stderr}` : ''}`,
        );
      }
      process.exit(res.ok ? 0 : 1);
      break;
    }
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
