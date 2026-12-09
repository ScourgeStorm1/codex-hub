---
name: codex-hub
description: >-
  Autonomously evaluate Token ROI and delegate high-value tasks to the local headless OpenAI Codex
  CLI via the 9 codex_hub MCP tools (warm-cache ~/.codex resume, session forking, image inputs,
  and async parallel jobs). Proactively invoke for deep multi-step math/algorithm/kernel-operator
  optimization (including hard problems where host reasoning struggles), threat-model-bounded
  anti-anchoring code review, stubborn-bug second opinions, warm-cache rework, or clean-boundary
  parallel modules; skip Codex on trivial edits, host-coupled changes, or user-decision tasks.
---

# Codex Hub 操作手册与 9 工具契约（按需加载）

通过热驻留 stdio MCP (`codex_hub`) 直连本机无头 `codex-cli`（不经 `cmd.exe /c`），以原生 `~/.codex`（最高版本 `state_<N>.sqlite` + rollout JSONL）为唯一事实源。参数严格 camelCase，拒绝未知键、非法枚举与非布尔标志。

## 一、MCP 工具接口（9 工具）

1. **`codex_run`**（`destructiveHint: true`, `openWorldHint: true`）
   - 必填 `cwd`、`prompt`；可选 `title`、`agyConversationId`、`agyConversationTitle`、`sandbox`（`"workspace-write"` 默认 / `"read-only"` / `"danger-full-access"`）、`model`、`effort`（`"low"`/`"medium"`/`"high"`/`"xhigh"`）、`worktree`（默认 `false`）、`images`（最多 8 张本地绝对路径，`-i`）、`ephemeral`（默认 `false`；默认持久化留档，仅明确要无痕探针时传 `true`）、`timeoutMs`（`0` 表示不限时；不传 `waitSeconds` 时自动异步并立即返 `jobId`，显式传 `1..120` 仍按该窗口等待；否则 `5000..1200000`，默认 `1200000`）、`waitSeconds`（`0..120`，不传同步阻塞，`0` 秒返 `jobId`）。
   - 终态：`{ ok, jobId, sessionId, agyRootConversationId, agyCallerKind, title, finalMessage, filesChanged, unattributedChanges, attribution, usage, durationMs, exitCode, activeSessionCount, activeSessions }`。
2. **`codex_resume`**（`destructiveHint: true`, `openWorldHint: true`）
   - 必填 `sessionId`、`prompt`；可选 `model`、`effort`（**默认禁传以保前缀缓存**；续跑永不重传 `-C`/`-s`）、`images`、`fork`（`true` 时调 `codex exec fork` 从暖缓存分叉新子会话不改父会话，仅此时可传 `title`/`worktree`/`ephemeral`）、`timeoutMs`、`waitSeconds`。终态附 `cumulativeUsage` 与 `forkedFromSessionId`。
3. **`codex_review`**（`readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: true`）
   - 必填 `cwd`（Git 仓库）；可选 `target`（`"uncommitted"` 默认 / `{ base }` / `{ commit }`）、`focus`（设后自动结构化输出）、`structured`（严格 JSON `review: { verdict, summary, findings[], next_steps[] }`）、`ephemeral`、`title`、`agyConversationId`、`agyConversationTitle`、`model`、`effort`、`timeoutMs`、`waitSeconds`。严格只读不占写锁，计入 3 槽准入。
4. **`codex_wait`**（`readOnlyHint: true`, `idempotentHint: true`）：必填非空 `jobIds`；可选 `mode`（`"any"` 默认 / `"all"`）、`waitSeconds`（`0..120`，默认 `60`，`0` 非阻塞）。读取不消耗结果，超时或取消绝不终止后台任务。
5. **`codex_cancel`**（`destructiveHint: true`, `idempotentHint: true`）：必填 `jobId`。三态进程身份校验（PID + 启动时间）防误杀，活跃 owner 单写者协同杀整树并释放执行槽与写锁。
6. **`codex_list`**（`readOnlyHint: true`, `idempotentHint: true`）：可选 `agyConversationId`、`scope`（传 `agyConversationId` 时默认 `"current"`，否则 `"all"`）、`includeArchived`（默认 `false`）、`limit`（`1..50`，默认 `20`）。单层扁平渐进披露：`{ ok, scope, ready, currentConversationId, latestResumable, currentSessions | sessions, truncated, archivedCount, jobs, stats, stale, sqliteStatus }`；仅 `includeArchived: true` 展开 `archivedSessions`。
7. **`codex_archive`**（`idempotentHint: true`）：必填 `sessionId`；可选 `unarchive`（默认 `false` 调 `codex archive`，`true` 调 `codex unarchive`；已删拒返 `ERR_SESSION_DELETED`）。
8. **`codex_delete`**（`destructiveHint: true`, `idempotentHint: true`）：必填 `sessionId`。调 `codex delete --force` 永久删除；失败保留绑定，成功写防复活墓碑。
9. **`codex_doctor`**（`readOnlyHint: true`, `idempotentHint: true`）：无参。只读体检 Node、`node:sqlite`、无头 `codex-cli`、认证枚举与目录权限。

## 二、准入锁、并发纪律与分流门槛

- **OS 级 SQLite 准入锁（同步/异步共用，满额直拒不排队）**：`ERR_SLOTS_FULL`（全局 3 槽优先于 `ERR_SESSION_BUSY`）、`ERR_WORKTREE_BUSY`（同物理工作树单写锁 / `danger-full-access` 全局独占写；`codex_review` 与 `read-only` 不占写锁）、`ERR_SESSION_BUSY`、`ERR_SESSION_HAS_ACTIVE_JOB`、`ERR_NOT_GIT_REPO`、`CODEX_CLI_MISSING`、`CODEX_AUTH_REQUIRED`。
- **并行铁律**：同工作树同时仅 1 写任务（第二写任务传 `worktree: true` 或改只读）；有写任务运行时主控不改同工作树、全部结束再跑全套测试；用 `codex_wait(..., mode: "any")` 回收不用 `sleep`；遇 `ERR_SLOTS_FULL`/`ERR_WORKTREE_BUSY` 不盲目重试；同会话运行中不发新指令（先 `codex_cancel` 再 `codex_resume`）；确需跨轮挂起须列出 `jobId`。
- **不限时任务**：`timeoutMs: 0` 关闭执行超时；不传 `waitSeconds` 时自动异步并立即返 `jobId`，显式传 `1..120` 仍等待该窗口。此后用 `codex_wait` 轮询（同步 MCP 调用会被宿主 1260 秒请求超时取消），停止仍走 `codex_cancel`。
- **改动归属与会话治理**：`item.completed` 进 `filesChanged`，快照未归属进 `unattributedChanges`（不混入 `filesTouched`）；收活先核白名单防越界；结合 `activeSessions` 自主留存、结案 `codex_archive` 或删废弃测试 `codex_delete`。
- **主对话直调 vs Subagent 分流**：默认主对话直调；仅预计 **≥3 轮改-测-返工**、**并行 ≥3 任务**或主上下文很长时才派 `self` Subagent；**硬禁令**：凡依赖本对话宿主约束或用户决定的任务，任何情况都不交 Subagent。

## 三、高效协同与容错协议（精选实证规范）

1. **缺推理 vs 缺观测 & 单向升级**：硬数学先拆关键引理/找小反例；算法先用小规模暴力解作 oracle 对拍；算子优化先固定参考实现、shape/dtype/容限与真实瓶颈（无目标硬件只交候选，严禁虚报加速比）。主控连续 2 轮受阻越线后做一次干净的**单向整段交接**给 Codex，不双脑来回踢皮球。
2. **并行三步防冲突**：派多路 `worktree: true` 并行写前，主控先冻结接口签名并独占改完公共枢纽文件，按高内聚模块划文件白名单分派；收活**串行逐个 `git merge` + 每次合入必跑集成测试**；上游公共接口若变，立刻通知下游 worker 重基线。
3. **Narrative-Blind + 反向盲推 Diff + 非零和审查**：严禁把 PR/Commit 辩解语或主控猜测喂给审查者，严禁从已读猜测的会话 `fork` 盲审；高风险补丁可让 Codex 屏蔽原需求仅凭 `git diff` 倒推行为再对账；明确 `findings: []` 是合格结果（Top-3 是上限非配额），无新实证不开启下一轮口水辩论。
4. **前置断言 + 验收收据 + Sink 可达性**：派单前置可执行验收命令；收活只认最终版本上的真实测试回执（`检查项｜实际版本｜pass/fail/not-run｜证据来源`）；主控代位复现漏洞须确认堆栈真正经过声明的 `file:line`，不能仅凭报错非零判真。
5. **前缀缓存三选一 + 双检查点回滚 + 错指熔断**：派单只给路径/行号与**原始报错堆栈**，严禁预塞大代码包或用软摘要抹平报错；按三选一决策：**同任务且前提仍真 → `resume`（吃 0.1× 缓存）｜共同前提试 B 路线 → `fork`｜原始前提已错或需盲审 → 新 `run`**（高缓存命中率 ≠ 上下文没中毒）。过绿灯里程碑即打本地 `git commit` 检查点，修偏时回退代码并携 3–5 行失败教训 `fork` 重试；反馈环连续 2 轮同错误指纹自动 `codex_cancel` 熔断；并行单路挂掉仅作废消费其产物的下游，保活健康分支。
6. **有裁判的 Best-of-2 早停**：默认只跑 A；仅当有两条实质不同路线且已有共同测试裁判时才开 B 路 `worktree`。**求快拿合格解**：首个全过硬测试立即 `codex_cancel` 另一支早停；**求比性能**：不早停、同设备串行预热对比（worktree 隔离文件，不隔离 GPU 竞争）。

## 四、异步并行示例与 `/swarm` Worker CLI 通道

```text
codex_run(A: 实现模块, 当前工作区, waitSeconds: 0)                        -> jobA (写)
codex_review(B: target="uncommitted", focus="3行边界+Top3", waitSeconds: 0) -> jobB (只读并行)
codex_resume(C: sessionId=..., fork=true, worktree=true, waitSeconds: 0) -> jobC (独立树分叉写)
codex_wait([jobA, jobB, jobC], mode: "any")                              -> 过门即早停/验真裁决
```

原生 `/swarm` worker 无法直连插件 MCP 时，调用 `node ~/.gemini/config/plugins/codex-hub/scripts/codex-ctl.mjs`（支持 `run` / `resume` / `fork` / `review` / `wait` / `cancel` / `list` / `jobs` / `archive` / `unarchive` 及 `--image` / `--ephemeral` / `--include-archived` / `--limit` / `--wait-seconds` / `--json`），自动读取 `ANTIGRAVITY_CONVERSATION_ID` 并共用同一准入锁与账本。
