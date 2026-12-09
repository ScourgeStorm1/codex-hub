#!/usr/bin/env node
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WAIT_SECONDS,
  MAX_TIMEOUT_MS,
  MAX_WAIT_SECONDS,
  MIN_TIMEOUT_MS,
  MIN_WAIT_SECONDS,
  archiveCodexSession,
  cancelAllActiveProcesses,
  cancelAllActiveProcessesAsync,
  cancelCodexJob,
  deleteCodexSession,
  dispatchCodexResume,
  dispatchCodexReview,
  dispatchCodexRun,
  getActiveDashboardState,
  getActiveProcessCount,
  listActiveJobs,
  reconcileActiveJobs,
  runCodexDoctor,
  shapeCompactListPayload,
  unarchiveCodexSession,
  validateArchiveParams,
  validateCancelParams,
  validateListParams,
  validateResumeParams,
  validateReviewParams,
  validateRunParams,
  validateSessionIdOnlyParams,
  validateWaitParams,
  waitCodexJobs,
  warmCurrentProcessStartTime,
} from './lib-codex-native.mjs';

const SERVER_INFO = {
  name: 'codex-hub',
  version: '0.2.2',
};

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BUFFER_BYTES = 20 * 1024 * 1024;

const TOOLS = [
  {
    name: 'codex_run',
    description:
      'Start a new native headless OpenAI Codex CLI session in the target directory. Supports synchronous execution (omit waitSeconds) or async background execution (waitSeconds: 0..120), enforces cross-process slot and worktree write admission, tracks attributed file changes vs unattributed workspace diffs, and returns a compact structured summary.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cwd', 'prompt'],
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the target working directory.',
        },
        prompt: {
          type: 'string',
          description: 'Task instructions to delegate to Codex.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable session title shown in the Codex Hub dashboard.',
        },
        agyConversationId: {
          type: 'string',
          description:
            'Current Antigravity Conversation ID (e.g. from <user_information>) to bind this Codex session for the dashboard.',
        },
        agyConversationTitle: {
          type: 'string',
          description: 'Optional Antigravity conversation title override.',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          default: 'workspace-write',
          description: 'Codex sandbox mode (default: workspace-write). Use read-only for reviews/audits.',
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (leave omitted to use user config default).',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort override.',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run inside a new managed Git worktree (Git repos only). Must be boolean.',
        },
        images: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string' },
          description: 'Optional absolute paths to local image files (.png/.jpg/.webp/.gif) to attach via -i.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Run without persisting session files or Codex Hub bindings (for disposable one-shot checks).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          default: DEFAULT_TIMEOUT_MS,
          description: `Execution timeout in milliseconds. 0 disables the timeout (unlimited; with waitSeconds omitted the call returns a jobId immediately, while an explicit waitSeconds 1..${MAX_WAIT_SECONDS} still waits up to that window), otherwise ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (default: ${DEFAULT_TIMEOUT_MS}).`,
        },
        waitSeconds: {
          type: 'integer',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          description: `Optional async wait time in seconds (${MIN_WAIT_SECONDS}..${MAX_WAIT_SECONDS}). Omit for synchronous execution; 0 returns immediately after admission; 1..${MAX_WAIT_SECONDS} waits up to N seconds before returning running status while the job continues in the background.`,
        },
      },
    },
  },
  {
    name: 'codex_resume',
    description:
      'Resume an existing native Codex session by sessionId without overriding -C or -s, preserving prefix consistency for server-side Prompt Cache hits. Pass fork: true to branch a new child session from the warm parent cache without mutating the parent. Supports images and optional waitSeconds (0..120).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'prompt'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Existing Codex session UUID returned by codex_run or codex_list.',
        },
        prompt: {
          type: 'string',
          description: 'Follow-up prompt, fix instructions, or fork branch prompt.',
        },
        model: {
          type: 'string',
          description: 'Optional model override. Omit to keep prefix consistency.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort override. Omit to keep prefix consistency.',
        },
        images: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string' },
          description: 'Optional absolute paths to local image files to attach via -i.',
        },
        fork: {
          type: 'boolean',
          default: false,
          description: 'When true, runs `codex exec fork` to branch a new child session from sessionId without mutating the parent.',
        },
        title: {
          type: 'string',
          description: 'Optional title for the forked child session (only valid when fork: true).',
        },
        worktree: {
          type: 'boolean',
          default: false,
          description: 'Run the forked session in an isolated Git worktree (only valid when fork: true).',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Do not persist the forked session to disk/bindings (only valid when fork: true).',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          default: DEFAULT_TIMEOUT_MS,
          description: `Execution timeout in milliseconds. 0 disables the timeout (unlimited; with waitSeconds omitted the call returns a jobId immediately, while an explicit waitSeconds 1..${MAX_WAIT_SECONDS} still waits up to that window), otherwise ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (default: ${DEFAULT_TIMEOUT_MS}).`,
        },
        waitSeconds: {
          type: 'integer',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          description: `Optional async wait time in seconds (${MIN_WAIT_SECONDS}..${MAX_WAIT_SECONDS}). Omit for synchronous execution; 0 returns immediately after admission; 1..${MAX_WAIT_SECONDS} waits up to N seconds before returning running status while the job continues in the background.`,
        },
      },
    },
  },
  {
    name: 'codex_review',
    description:
      'Run a strictly read-only code review on a Git repository without blocking worktree write locks (counts toward the 3-slot cap). Uses native `codex exec review` for standard uncommitted/base/commit diffs, or structured adversarial JSON output (`verdict`, `summary`, `findings[]`, `next_steps[]`) when `focus` or `structured: true` is set. Supports optional `ephemeral: true` and async `waitSeconds`.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cwd'],
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the target Git repository directory.',
        },
        target: {
          description:
            'Review target: "uncommitted" (default), { "base": "<branch>" }, or { "commit": "<sha>" }.',
          oneOf: [
            { type: 'string', enum: ['uncommitted'] },
            {
              type: 'object',
              additionalProperties: false,
              required: ['base'],
              properties: { base: { type: 'string' } },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['commit'],
              properties: { commit: { type: 'string' } },
            },
          ],
        },
        focus: {
          type: 'string',
          description: 'Optional adversarial/targeted review instructions (automatically enables structured JSON findings).',
        },
        structured: {
          type: 'boolean',
          description:
            'When true (or when focus is set), emits strict schema-validated JSON findings (verdict, summary, findings[], next_steps[]). Default: false unless focus is provided.',
        },
        title: {
          type: 'string',
          description: 'Optional short human-readable review title shown in the dashboard.',
        },
        ephemeral: {
          type: 'boolean',
          default: false,
          description: 'Run review without persisting session files or bindings.',
        },
        agyConversationId: {
          type: 'string',
          description: 'Current Antigravity Conversation ID to bind this review session.',
        },
        agyConversationTitle: {
          type: 'string',
          description: 'Optional Antigravity conversation title override.',
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional reasoning effort override.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          default: DEFAULT_TIMEOUT_MS,
          description: `Execution timeout in milliseconds. 0 disables the timeout (unlimited; with waitSeconds omitted the call returns a jobId immediately, while an explicit waitSeconds 1..${MAX_WAIT_SECONDS} still waits up to that window), otherwise ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (default: ${DEFAULT_TIMEOUT_MS}).`,
        },
        waitSeconds: {
          type: 'integer',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          description: `Optional async wait time in seconds (${MIN_WAIT_SECONDS}..${MAX_WAIT_SECONDS}). Omit for synchronous execution; 0 returns immediately after admission.`,
        },
      },
    },
  },
  {
    name: 'codex_wait',
    description:
      'Wait for or poll one or more Codex background jobs by jobIds without consuming results. Terminal jobs return full results; active jobs return status snapshots. Timeout or client cancellation only ends this wait and never cancels background jobs.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobIds'],
      properties: {
        jobIds: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Non-empty array of job IDs to query or wait on.',
        },
        mode: {
          type: 'string',
          enum: ['any', 'all'],
          default: 'any',
          description: '"any" returns as soon as any known job reaches a terminal state; "all" waits until all known jobs finish.',
        },
        waitSeconds: {
          type: 'integer',
          minimum: MIN_WAIT_SECONDS,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Maximum wait duration in seconds (${MIN_WAIT_SECONDS}..${MAX_WAIT_SECONDS}, default: ${DEFAULT_WAIT_SECONDS}). Pass 0 for a non-blocking snapshot query.`,
        },
      },
    },
  },
  {
    name: 'codex_cancel',
    description:
      'Cancel an active or orphaned Codex job by jobId. Verifies PID and OS process start time before terminating the process tree, then marks the job cancelled and releases execution slots and write locks.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobId'],
      properties: {
        jobId: {
          type: 'string',
          description: 'Job ID returned by codex_run, codex_resume, or codex_list.',
        },
      },
    },
  },
  {
    name: 'codex_list',
    description:
      'List active Codex Hub sessions as a compact single-level progressive index plus active jobs. Defaults to scope="current" when agyConversationId is given (otherwise "all"). Archived sessions are summarized as archivedCount unless includeArchived=true.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agyConversationId: {
          type: 'string',
          description: 'Optional Antigravity conversation ID to scope currentSessions and latestResumable.',
        },
        scope: {
          type: 'string',
          enum: ['all', 'current'],
          description: 'Return only current conversation ("current", default when agyConversationId is set) or a flat cross-conversation index ("all", default when agyConversationId is omitted).',
        },
        includeArchived: {
          type: 'boolean',
          default: false,
          description: 'When true, expands archivedSessions (capped by limit); when false (default), returns only archivedCount.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 20,
          description: 'Maximum active (and archived when expanded) sessions returned (1..50, default 20).',
        },
      },
    },
  },
  {
    name: 'codex_archive',
    description:
      'Archive a completed Codex session using native `codex archive <sessionId>` (or restore it with `unarchive: true` via `codex unarchive <sessionId>`).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Codex session UUID to archive or unarchive.',
        },
        unarchive: {
          type: 'boolean',
          default: false,
          description: 'When true, restores a previously archived session via `codex unarchive`.',
        },
      },
    },
  },
  {
    name: 'codex_delete',
    description:
      'Permanently delete a Codex session using native `codex delete --force <sessionId>`. Keeps binding intact if native delete fails or times out.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: {
          type: 'string',
          description: 'Codex session UUID to permanently delete.',
        },
      },
    },
  },
  {
    name: 'codex_doctor',
    description:
      'Run diagnostics on Node.js runtime, headless codex-cli binary resolution, startup latency, ChatGPT login status, ~/.codex/state_5.sqlite readability, and binding storage.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
];

// Connection-locked framing mode ('ndjson' | 'content-length' | null)
let framingMode = null;
let streamClosed = false;
let shuttingDown = false;
let discardingOversizedLine = false;

const inFlightRequests = new Map();

function logErr(msg) {
  process.stderr.write(`[codex-hub mcp] ${msg}\n`);
}

function sendRpc(payload) {
  if (shuttingDown && process.stdout.destroyed) return;
  const json = JSON.stringify(payload);
  try {
    if (framingMode === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  } catch (err) {
    logErr(`stdout write error: ${err?.message || err}`);
  }
}

function sendResult(id, result) {
  sendRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const errObj = { code, message };
  if (data !== undefined) errObj.data = data;
  sendRpc({ jsonrpc: '2.0', id, error: errObj });
}

const MAX_MCP_FINAL_MESSAGE_CHARS = 12000;
const MCP_FINAL_MESSAGE_HEAD_CHARS = 8000;
const MCP_FINAL_MESSAGE_TAIL_CHARS = 2500;

function compactFinalMessageRecord(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  if (typeof obj.finalMessage !== 'string' || obj.finalMessage.length <= MAX_MCP_FINAL_MESSAGE_CHARS) {
    return obj;
  }
  const fullLen = obj.finalMessage.length;
  const omitted = fullLen - MCP_FINAL_MESSAGE_HEAD_CHARS - MCP_FINAL_MESSAGE_TAIL_CHARS;
  const head = obj.finalMessage.slice(0, MCP_FINAL_MESSAGE_HEAD_CHARS);
  const tail = obj.finalMessage.slice(-MCP_FINAL_MESSAGE_TAIL_CHARS);
  const sidHint = obj.sessionId ? ` (sessionId=${obj.sessionId})` : '';
  const truncatedMessage =
    `${head}\n\n... [MCP 上下文保护：已省略中间 ${omitted} 字符，完整回复共 ${fullLen} 字符，已原样保存至本地 bindings 与 Codex Hub 侧边栏${sidHint}] ...\n\n${tail}`;
  return {
    ...obj,
    finalMessage: truncatedMessage,
    finalMessageTruncated: true,
    finalMessageTotalChars: fullLen,
  };
}

function shapeMcpToolPayload(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  let shaped = compactFinalMessageRecord(result);
  if (Array.isArray(shaped.jobs)) {
    let anyJobCompacted = false;
    const nextJobs = shaped.jobs.map((job) => {
      const compacted = compactFinalMessageRecord(job);
      if (compacted !== job) anyJobCompacted = true;
      return compacted;
    });
    if (anyJobCompacted) {
      shaped = { ...shaped, jobs: nextJobs };
    }
  }
  return shaped;
}

function formatToolResult(result, forceError = false) {
  const isError = forceError || result?.ok === false;
  const payload = shapeMcpToolPayload(result);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

async function handleToolCall(name, args = {}, signal) {
  switch (name) {
    case 'codex_run': {
      const validated = validateRunParams(args, { allowSignal: false });
      const res = await dispatchCodexRun(
        validated.waitSeconds !== undefined
          ? { ...validated, waitSignal: signal }
          : { ...validated, signal },
      );
      return formatToolResult(res);
    }
    case 'codex_resume': {
      const validated = validateResumeParams(args, { allowSignal: false });
      const res = await dispatchCodexResume(
        validated.waitSeconds !== undefined
          ? { ...validated, waitSignal: signal }
          : { ...validated, signal },
      );
      return formatToolResult(res);
    }
    case 'codex_review': {
      const validated = validateReviewParams(args, { allowSignal: false });
      const res = await dispatchCodexReview(
        validated.waitSeconds !== undefined
          ? { ...validated, waitSignal: signal }
          : { ...validated, signal },
      );
      return formatToolResult(res);
    }
    case 'codex_wait': {
      const validated = validateWaitParams(args, { allowSignal: false });
      const res = await waitCodexJobs({ ...validated, signal });
      return formatToolResult(res);
    }
    case 'codex_cancel': {
      const { jobId } = validateCancelParams(args);
      const res = await cancelCodexJob(jobId);
      return formatToolResult(res);
    }
    case 'codex_list': {
      const validated = validateListParams(args);
      const jobs =
        validated.scope === 'current'
          ? validated.agyConversationId
            ? listActiveJobs({ agyConversationId: validated.agyConversationId })
            : []
          : listActiveJobs();
      const state = getActiveDashboardState(validated.agyConversationId);
      return formatToolResult(shapeCompactListPayload(state, jobs, validated));
    }
    case 'codex_archive': {
      const { sessionId, unarchive } = validateArchiveParams(args);
      const res = unarchive
        ? await unarchiveCodexSession(sessionId, { signal })
        : await archiveCodexSession(sessionId, { signal });
      return formatToolResult(res);
    }
    case 'codex_delete': {
      const { sessionId } = validateSessionIdOnlyParams(args, 'codex_delete');
      const res = await deleteCodexSession(sessionId, { signal });
      return formatToolResult(res);
    }
    case 'codex_doctor': {
      if (args && typeof args === 'object' && Object.keys(args).length > 0) {
        throw new Error(`Unknown parameter "${Object.keys(args)[0]}" for codex_doctor`);
      }
      const res = await runCodexDoctor();
      return formatToolResult(res);
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

function requestKey(id) {
  return `${typeof id}:${String(id)}`;
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    sendError(null, -32600, 'Invalid Request: payload must be a JSON object');
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params } = msg;

  if (typeof method !== 'string' || !method) {
    if (hasId) sendError(id, -32600, 'Invalid Request: missing method');
    return;
  }

  // Notifications have no id and MUST NOT receive a response
  if (!hasId) {
    if (method === 'notifications/cancelled' && params && params.requestId !== undefined) {
      const ctrl = inFlightRequests.get(requestKey(params.requestId));
      if (ctrl) ctrl.abort('client-cancelled');
    }
    return;
  }

  // Regression 3: Reject duplicate in-flight JSON-RPC id instead of overwriting active controller
  const reqKey = requestKey(id);
  if (inFlightRequests.has(reqKey)) {
    sendError(id, -32600, `Duplicate in-flight request id: ${String(id)}`);
    return;
  }

  const controller = new AbortController();
  inFlightRequests.set(reqKey, controller);

  try {
    switch (method) {
      case 'initialize': {
        const negotiated = negotiateProtocolVersion(params?.protocolVersion);
        sendResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }
      case 'ping': {
        sendResult(id, {});
        return;
      }
      case 'tools/list': {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs =
          params?.arguments === undefined
            ? {}
            : params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
              ? params.arguments
              : null;
        if (!toolName || typeof toolName !== 'string') {
          sendError(id, -32602, 'Invalid params: missing tool name');
          return;
        }
        if (toolArgs === null) {
          sendError(id, -32602, 'Invalid params: arguments must be an object');
          return;
        }
        try {
          const toolResult = await handleToolCall(toolName, toolArgs, controller.signal);
          sendResult(id, toolResult);
        } catch (err) {
          if (err && err.code === -32602) {
            sendError(id, -32602, err.message);
          } else {
            sendResult(
              id,
              formatToolResult({ ok: false, error: err?.message || String(err) }, true),
            );
          }
        }
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${String(method)}`);
        return;
      }
    }
  } catch (err) {
    logErr(`Unhandled error for method ${String(method)}: ${err?.stack || err}`);
    sendError(id, -32603, err?.message || 'Internal error');
  } finally {
    // Only delete if this exact controller is still registered under reqKey
    if (inFlightRequests.get(reqKey) === controller) {
      inFlightRequests.delete(reqKey);
    }
  }
}

// ============================================================================
// Bounded Chunked Byte Queue with Persistent O(n) Scan Cursor
// ============================================================================

class ByteQueue {
  constructor() {
    this.chunks = [];
    this.headOffset = 0;
    this.length = 0;
    this.scanChunkIdx = 0;
    this.scanChunkPos = 0;
    this.scannedBytes = 0;
  }

  resetScanCursor() {
    this.scanChunkIdx = 0;
    this.scanChunkPos = this.headOffset;
    this.scannedBytes = 0;
  }

  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  clear() {
    this.chunks.length = 0;
    this.headOffset = 0;
    this.length = 0;
    this.resetScanCursor();
  }

  skipLeadingCrLf() {
    let skipped = false;
    while (this.length > 0) {
      const head = this.chunks[0];
      while (
        this.headOffset < head.length &&
        (head[this.headOffset] === 10 || head[this.headOffset] === 13)
      ) {
        this.headOffset++;
        this.length--;
        skipped = true;
      }
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      } else {
        break;
      }
    }
    if (skipped) this.resetScanCursor();
  }

  peekAscii(maxBytes) {
    const take = Math.min(maxBytes, this.length);
    if (take <= 0) return '';
    const out = Buffer.allocUnsafe(take);
    let copied = 0;
    for (let i = 0; i < this.chunks.length && copied < take; i++) {
      const chunk = this.chunks[i];
      const start = i === 0 ? this.headOffset : 0;
      const avail = chunk.length - start;
      const n = Math.min(avail, take - copied);
      chunk.copy(out, copied, start, start + n);
      copied += n;
    }
    return out.toString('ascii');
  }

  indexOfByte(byte, maxScan = this.length) {
    const limit = Math.min(maxScan, this.length);
    let pos = 0;
    for (let i = 0; i < this.chunks.length && pos < limit; i++) {
      const chunk = this.chunks[i];
      const start = i === 0 ? this.headOffset : 0;
      const end = Math.min(chunk.length, start + (limit - pos));
      const found = chunk.indexOf(byte, start);
      if (found !== -1 && found < end) {
        return pos + (found - start);
      }
      pos += end - start;
    }
    return -1;
  }

  /**
   * Persistent incremental newline scan: resumes where the previous scan left off
   * so chunked long NDJSON lines take O(n) total time instead of O(n^2).
   */
  findNewlineIncremental(maxScan = this.length) {
    const limit = Math.min(maxScan, this.length);
    if (this.scannedBytes >= limit) return -1;

    if (this.scanChunkIdx === 0 && this.scanChunkPos < this.headOffset) {
      this.scanChunkPos = this.headOffset;
    }

    while (this.scanChunkIdx < this.chunks.length && this.scannedBytes < limit) {
      const chunk = this.chunks[this.scanChunkIdx];
      const start = this.scanChunkPos;
      const remaining = limit - this.scannedBytes;
      const end = Math.min(chunk.length, start + remaining);
      const found = chunk.indexOf(10, start);
      if (found !== -1 && found < end) {
        return this.scannedBytes + (found - start);
      }
      this.scannedBytes += end - start;
      if (end >= chunk.length) {
        this.scanChunkIdx++;
        this.scanChunkPos = 0;
      } else {
        this.scanChunkPos = end;
      }
    }
    return -1;
  }

  consumeBuffer(count) {
    const take = Math.min(count, this.length);
    if (take <= 0) return Buffer.alloc(0);
    if (this.chunks.length > 0 && this.chunks[0].length - this.headOffset >= take) {
      const slice = this.chunks[0].subarray(this.headOffset, this.headOffset + take);
      this.headOffset += take;
      this.length -= take;
      if (this.headOffset >= this.chunks[0].length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      this.resetScanCursor();
      return slice;
    }
    const out = Buffer.allocUnsafe(take);
    let copied = 0;
    while (copied < take && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      const n = Math.min(avail, take - copied);
      head.copy(out, copied, this.headOffset, this.headOffset + n);
      copied += n;
      this.headOffset += n;
      this.length -= n;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.resetScanCursor();
    return out;
  }

  discard(count) {
    let rem = Math.min(count, this.length);
    if (rem <= 0) return;
    while (rem > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      if (rem >= avail) {
        rem -= avail;
        this.length -= avail;
        this.chunks.shift();
        this.headOffset = 0;
      } else {
        this.headOffset += rem;
        this.length -= rem;
        rem = 0;
      }
    }
    this.resetScanCursor();
  }
}

const queue = new ByteQueue();

function dispatchRawJson(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (err) {
    logErr(`JSON parse error: ${err.message}`);
    sendError(null, -32700, 'Parse error');
    return;
  }
  handleMessage(msg).catch((err) => {
    logErr(`Async handler error: ${err?.stack || err}`);
  });
}

function abortFatalStream(message) {
  logErr(`Fatal framing error: ${message}`);
  sendError(null, -32600, message);
  streamClosed = true;
  queue.clear();
  shutdownServer('framing-error', 1);
}

function processQueue() {
  while (!streamClosed && queue.length > 0) {
    // Handle oversized NDJSON discard recovery cleanly
    if (discardingOversizedLine) {
      const nlIdx = queue.indexOfByte(10);
      if (nlIdx === -1) {
        queue.clear();
        return;
      }
      queue.discard(nlIdx + 1);
      discardingOversizedLine = false;
      continue;
    }

    if (framingMode === null) {
      queue.skipLeadingCrLf();
      if (queue.length === 0) return;

      // Peek enough bytes to decide framing mode ONCE for this connection
      const head = queue.peekAscii(20);
      if (head[0] === '{' || head[0] === '[') {
        framingMode = 'ndjson';
      } else if (/^content-length\s*:/i.test(head)) {
        framingMode = 'content-length';
      } else if (
        head.length < 15 &&
        'content-length:'.startsWith(head.toLowerCase())
      ) {
        // Wait for remaining header prefix bytes unless newline arrives
        if (queue.indexOfByte(10) === -1) return;
        framingMode = 'ndjson';
      } else {
        // Default to NDJSON so malformed non-JSON lines return -32700 and recover cleanly
        framingMode = 'ndjson';
      }
    }

    if (framingMode === 'content-length') {
      const peekLen = Math.min(queue.length, MAX_HEADER_BYTES + 4);
      const headerProbe = queue.peekAscii(peekLen);
      let sepIdx = headerProbe.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = headerProbe.indexOf('\n\n');
        sepLen = 2;
      }
      if (sepIdx === -1) {
        if (queue.length > MAX_HEADER_BYTES) {
          abortFatalStream(`MCP Content-Length header exceeds ${MAX_HEADER_BYTES} bytes`);
        }
        return;
      }
      if (sepIdx > MAX_HEADER_BYTES) {
        abortFatalStream(`MCP Content-Length header exceeds ${MAX_HEADER_BYTES} bytes`);
        return;
      }

      const headerStr = headerProbe.slice(0, sepIdx);
      const match = /^content-length\s*:\s*(\d+)\s*$/im.exec(headerStr);
      if (!match) {
        abortFatalStream('Malformed or missing Content-Length header');
        return;
      }
      const contentLen = Number.parseInt(match[1], 10);
      if (!Number.isSafeInteger(contentLen) || contentLen <= 0 || contentLen > MAX_BODY_BYTES) {
        abortFatalStream(
          `Content-Length ${match[1]} out of allowed range (1..${MAX_BODY_BYTES})`,
        );
        return;
      }

      const totalFrameBytes = sepIdx + sepLen + contentLen;
      if (queue.length < totalFrameBytes) {
        if (queue.length > MAX_TOTAL_BUFFER_BYTES) {
          abortFatalStream(`Input buffer limit (${MAX_TOTAL_BUFFER_BYTES} bytes) exceeded`);
        }
        return;
      }

      queue.discard(sepIdx + sepLen);
      const bodyStr = queue.consumeBuffer(contentLen).toString('utf8');
      dispatchRawJson(bodyStr);
      continue;
    }

    // NDJSON mode (locked) — O(n) incremental newline scan
    queue.skipLeadingCrLf();
    if (queue.length === 0) return;

    const nlIdx = queue.findNewlineIncremental(MAX_LINE_BYTES + 1);
    if (nlIdx === -1) {
      if (queue.length > MAX_LINE_BYTES) {
        logErr(`Oversized NDJSON frame (> ${MAX_LINE_BYTES} bytes); discarding until newline`);
        sendError(null, -32600, `Frame exceeds maximum line size of ${MAX_LINE_BYTES} bytes`);
        const actualNl = queue.indexOfByte(10);
        if (actualNl !== -1) {
          queue.discard(actualNl + 1);
          continue;
        }
        queue.clear();
        discardingOversizedLine = true;
      }
      return;
    }

    const lineStr = queue.consumeBuffer(nlIdx).toString('utf8').trim();
    queue.discard(1); // consume '\n'
    if (!lineStr) continue;
    dispatchRawJson(lineStr);
  }
}

const SHUTDOWN_CANCEL_GRACE_MS = 2000;

function cancelAllInFlight(reason) {
  for (const [, ctrl] of inFlightRequests.entries()) {
    try {
      ctrl.abort(reason);
    } catch {
      // ignore
    }
  }
  cancelAllActiveProcesses(reason);
}

async function shutdownServer(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const [, ctrl] of inFlightRequests.entries()) {
    try {
      ctrl.abort(reason);
    } catch {
      // ignore
    }
  }
  try {
    await cancelAllActiveProcessesAsync(reason, SHUTDOWN_CANCEL_GRACE_MS);
  } catch {
    // ignore
  }
  process.exit(exitCode);
}

// Reconcile orphaned/lost jobs from prior exited MCP servers on startup (never modifies live owners)
try {
  reconcileActiveJobs({ cleanupExpired: true });
} catch (err) {
  logErr(`startup job reconciliation error: ${err?.message || err}`);
}
warmCurrentProcessStartTime();

process.stdin.on('data', (chunk) => {
  if (streamClosed) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
  if (discardingOversizedLine) {
    // Fast-path discard without retaining bytes in memory
    const nl = buf.indexOf(10);
    if (nl === -1) return;
    discardingOversizedLine = false;
    const rest = buf.subarray(nl + 1);
    if (rest.length > 0) {
      queue.push(rest);
      processQueue();
    }
    return;
  }

  if (queue.length + buf.length > MAX_TOTAL_BUFFER_BYTES && framingMode === 'content-length') {
    abortFatalStream(`Input buffer limit (${MAX_TOTAL_BUFFER_BYTES} bytes) exceeded`);
    return;
  }

  queue.push(buf);
  processQueue();
});

process.stdin.on('end', () => {
  streamClosed = true;
  if (!discardingOversizedLine && framingMode !== 'content-length' && queue.length > 0) {
    if (queue.length <= MAX_LINE_BYTES) {
      const rest = queue.consumeBuffer(queue.length).toString('utf8').trim();
      if (rest) dispatchRawJson(rest);
    } else {
      sendError(null, -32600, `Frame exceeds maximum line size of ${MAX_LINE_BYTES} bytes`);
      queue.clear();
    }
  }
  // Cancel any long-running child tasks on host stdin EOF and await bounded cancellation grace
  for (const [, ctrl] of inFlightRequests.entries()) {
    try {
      ctrl.abort('stdin-eof');
    } catch {
      // ignore
    }
  }
  if (getActiveProcessCount() > 0) {
    cancelAllActiveProcessesAsync('stdin-eof', SHUTDOWN_CANCEL_GRACE_MS).catch(() => {});
  } else {
    cancelAllActiveProcesses('stdin-eof');
  }
});

process.stdin.on('close', () => {
  cancelAllInFlight('stdin-close');
});

process.stdin.on('error', (err) => {
  logErr(`stdin error: ${err.message}`);
  cancelAllInFlight('stdin-error');
});

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    shutdownServer('stdout-epipe', 0);
  } else {
    logErr(`stdout error: ${err?.message || err}`);
  }
});

process.on('SIGINT', () => shutdownServer('SIGINT', 0));
process.on('SIGTERM', () => shutdownServer('SIGTERM', 0));

process.on('uncaughtException', (err) => {
  logErr(`uncaughtException: ${err?.stack || err}`);
});

process.on('unhandledRejection', (err) => {
  logErr(`unhandledRejection: ${err?.stack || err}`);
});
