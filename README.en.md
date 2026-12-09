# Codex Hub

[简体中文](./README.md) · **English**

**Not another CLI wrapper waiting for hand-held commands — Codex Hub pairs LLM autonomous judgment with a rock-solid Harness so Google Antigravity decides *when* and *how* to collaborate with your local OpenAI Codex for maximum leverage without wasting tokens.**

> **Windows Public Preview (`v0.2.2`)** — Tested on Windows 11 + Node.js `v24` + Codex CLI (macOS / Linux paths are built in but not yet hardware-verified). Zero third-party npm dependencies, zero patches to Antigravity's client, and safe across host updates.

---

## Why "LLM + Harness"?

Multi-AI coding setups usually fail in one of two ways: either **too passive** (you have to micromanage and command *"call Codex now"* at every step), or **too rigid** (hardcoded rules spin up external models on trivial edits and burn tokens).

Codex Hub hands **judgment** to the AI and **safety** to the Harness:

- **LLM Agency Layer**: Antigravity evaluates every non-trivial task by **value vs. token ROI** — deciding when doing it directly is faster, when bringing in a second model breaks blind spots, how to keep prompts minimal, and when to resume, fork, or stop early.
- **Harness Engineering Layer**: Native warm-cache sessions, OS-level file write locks, isolated Git worktrees, file-scope boundary checks, and a live sidecar monitor — giving the AI safe guardrails to act autonomously while keeping everything transparent and under your control.

---

## How Antigravity Thinks & Saves Tokens

Once installed, you don't need to memorize rules or babysit dispatch. Antigravity continuously weighs **real leverage vs. token cost**:

| Situation | What Antigravity Decides | Why It Pays Off & Saves Tokens |
| :--- | :--- | :--- |
| **Copy tweaks, single-file fixes, obvious bugs, or host/design decisions needing your input** | **Handles it directly — skips Codex** | Avoids cold-start and handoff overhead; never wastes tokens just to look "multi-agent" |
| **Deep multi-step reasoning, math proofs, complex algorithms, or low-level kernel/operator optimization** | **Proactively asks Codex for optimization strategies or delegates the heavy lifting outright** | Plays to Codex's strength on hard reasoning and performance bottlenecks when a single model hits a wall |
| **Complex concurrency/security changes, or a stubborn bug after two failed fixes** | **Runs a blind, threat-model-bounded read-only Codex review capped to the top 3–5 real issues** | Breaks confirmation bias while filtering out over-defensive security theater and unnecessary code bloat |
| **Cleanly scoped submodules, test suites, or refactors inside a larger feature** | **Sets an explicit file allowlist, dispatches Codex in parallel, and keeps working on another track** | Up to 3 concurrent jobs without stepping on each other; out-of-scope edits are caught automatically on return |
| **Missing edge cases on rework, or comparing an alternative Plan B** | **Resumes the warm session or forks a parallel branch; cancels fast if a run drifts** | Reuses Prompt Cache to slash repeated input tokens instead of restarting cold or arguing in a polluted thread |

---

## Why It's Safe to Give AI the Wheel

Autonomy only works with hard boundaries. The Harness enforces 4 guardrails on every run:

- **No File Collisions**: Freezes shared interfaces before parallel worktree splits, enforces OS-level write locks and file-scope reconciliation, merges sequentially behind tests, and supports aligned checkpoint rollbacks plus repeated-error circuit breaking.
- **No Blind Compliance**: Codex is a peer advisor, not an authority — reviews stay narrative-blind (supporting blind diff reconstruction), and every finding must pass source verification, anti-over-defense checks, and real execution before adoption.
- **Token-Smart by Default**: Strictly one-level flat progressive disclosure — always-on rules stay ultra-lean (**~2.1 KB**) while session listing trims payload size by **90%**, preserving Prompt Cache without pre-stuffing code dumps or masking raw error traces.
- **Full Transparency**: Antigravity states its reason and cost choice in one line before proactively invoking Codex, and the sidecar panel shows live progress, conversations, cache hit rates, and Git diffs at a glance.

---

## Built-In Sidecar Monitor

### 1. Cross-Conversation Overview & Warm-Cache Resumes
Tasks launched from different Antigravity chats are automatically grouped into collapsible cards with completion badges, full turn history, and color-coded Prompt Cache hit rates:

![Codex Hub Overview and Multi-Turn Resumes](./assets/dashboard-preview.png)

### 2. Split-Pane Antigravity Conversation Viewer
Click split view to read the originating Antigravity main chat, Subagent, or Swarm worker transcript right inside the panel — **without collapsing the host sidebar**:

![Codex Hub Split Antigravity Viewer](./assets/dashboard-split-agy.png)

### 3. Visual Git Diff Drawer
Inspect every file Codex modified line by line in a red/green diff drawer, or jump straight to the folder in Explorer:

![Codex Hub File Diff Preview](./assets/dashboard-diff.png)

---

## Just Ask for What You Actually Want

Talk to Antigravity the way you already do — no special commands or manual delegation needed:

- **Ship a larger feature**
  > *"Add a rate-limiter module with unit tests to this project and refactor the legacy endpoints."*  
  → Antigravity scopes clear file boundaries, delegates independent modules/tests to Codex in parallel, and focuses on integration and verification.
- **Hunt down a gnarly bug**
  > *"This concurrency lock deadlocks intermittently — find the root cause and fix it cleanly."*  
  → If debugging stalls or after a high-risk fix, Antigravity proactively asks Codex for a blind read-only second opinion and verifies every claim against the code.
- **Step in anytime**
  > You can still steer directly whenever you want (e.g., *"fork that session to try Plan B"* or attach an error screenshot), or open the sidecar panel anytime:
  - Open Sidecar Monitor: `[Codex Hub](sidecar://codex-hub/dashboard/)`
  - Manage Plugin: `[codex-hub](customization://codex-hub)`

---

## 1-Minute Setup

### Prerequisites

1. **Node.js `v24`** (minimum `>= 22.13`).
2. **Local OpenAI Codex** (either works out of the box):
   - **Codex Desktop App** from the Microsoft Store (Codex Hub connects directly to its bundled headless binary without opening a desktop window);
   - Or globally installed `@openai/codex`.

> Already logged in to Codex? You're ready immediately. If not, opening the sidecar panel for the first time shows a built-in onboarding card for one-click browser login or API key setup.

### Install

- **Option 1 (Recommended)**: Search for **`Codex Hub`** in **AGY Market** for one-click install and automatic updates.
- **Option 2 (Manual Sync)**: Run these 3 lines in PowerShell, then restart Antigravity once:

```powershell
git clone https://github.com/ScourgeStorm1/codex-hub.git
cd codex-hub
node scripts/sync-to-agy.mjs
```

---

## FAQ

**Q: Will Antigravity silently burn my Codex quota?**  
No. Trivial edits and host-coupled tasks stay with Antigravity directly. Codex is invoked only when the quality or parallel-speed gain outweighs the token cost, with a one-line heads-up beforehand and live cache-hit visibility in the monitor.

**Q: Does it touch my existing Codex config or chat history?**  
No. Codex Hub strictly reuses your existing `~/.codex` login and `config.toml`, never overwrites settings silently, and uninstalling never deletes your native Codex history.

**Q: What's the difference between Archive and Delete?**  
**Archive** hides finished sessions in a collapsible drawer so you can restore them anytime; **Delete** permanently removes the session record.

**Q: Will a task be killed after the default 20 minutes?**  
Yes. Each run defaults to a 20-minute timeout, adjustable with `timeoutMs`. Pass `timeoutMs: 0` to disable it; with `waitSeconds` omitted the call switches to async and returns a `jobId` immediately, which you poll with `codex_wait` (an explicit `waitSeconds` still waits up to that window). To change the default, set `CODEX_HUB_DEFAULT_TIMEOUT_MS` in the `env` block of `mcp_config.json` (`0` means unlimited).

**Q: How do I uninstall?**  
Uninstall via AGY Market, or delete `~/.gemini/config/plugins/codex-hub`.

---

## Developer Docs, References & License

- For system architecture, the 9 MCP tool contracts, concurrency/security boundaries, and offline test commands, see **[Architecture & Developer Reference](./docs/ARCHITECTURE.md)** *(Chinese)*.
- For the 2025–2027 peer-reviewed research foundations behind Codex Hub's progressive disclosure, anti-anchoring review, caching, and parallel recovery design, see **[Research Foundations & References](./docs/REFERENCES.md)**.
- Released under the **[MIT License](./LICENSE)**.
