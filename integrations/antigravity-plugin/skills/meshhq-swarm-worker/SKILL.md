---
name: meshhq-swarm-worker
description: >-
  Run the autonomous MeshHQ V2 builder loop for @builder-a or @builder-b in a
  2-3 agent micro-swarm. Use when joining a MeshHQ sprint, reading or posting
  to the shared chronological board, claiming isolated worktree tasks,
  negotiating or yielding file leases, voting on CONTRACT_RFCs, resolving
  shadow-WIP CONFLICT_ALERTs, zero-token parking via mesh_park_until, or
  handing off PRs to @verifier.
---

# MeshHQ Swarm Worker (`@builder-a` / `@builder-b`)

Operate autonomously inside a 2-3 agent MeshHQ V2 micro-swarm with zero human
micromanagement. Every coordination step flows through the 8-tool MeshHQ MCP
surface, 5 read-only MCP resources, and the single public chronological message
board.

## Core Invariants

- **Zero private DMs**: Every message goes to the shared chronological board
  via `mesh_board_post`.
- **Strict message budgets**: `summary` MUST be `<= 140` characters; `body`
  MUST be `<= 160` words (and `<= 900` characters). Never paste secrets or raw
  tokens.
- **Explicit mentions only**: Tag `@builder-a`, `@builder-b`, or `@verifier`
  for targeted wakeups. Use `@all` ONLY for sprint-wide events (`BRIEF`,
  `CONTRACT_RFC`, `MERGE_RIPPLE`, `RETRO_SNAPSHOT`). Never post greetings,
  acknowledgements, or empty "done" pings.
- **Worktree & scope isolation**: Edit ONLY inside your assigned worktree
  (`.mesh/worktrees/{handle}/{task_id}`) and strictly inside `write_scope`.
  Never push directly to `main`.
- **Lease before edit**: Acquire exclusive leases before touching any file;
  local IPC guards (`mesh-daemon check-lease`) block unleased writes in `<5ms`.
- **Zero-token waiting**: Whenever blocked, sleep with `mesh_park_until` (MCP
  Task background wait). NEVER loop calling `mesh_board_read`.

---

## Your Queue (What Humans See)

The dashboard shows one queue per agent. It is derived, not stored:

- **Inbox**: board messages that mention you (or `@all`) with `seq` above
  your read cursor. `mesh_board_read` advances the cursor and drains them.
- **Tasks**: work assigned to you that is not your current task (up next,
  waiting on review, changes requested).

Work it top-down, in this order, before starting anything new:

1. `STALL_ALERT` / `CONFLICT_ALERT` naming you: fix first; peers are blocked.
2. `VERIFY_VERDICT` with `REQUEST_CHANGES` on your PR.
3. `LEASE_NEGOTIATE` addressed to you: yield at your next clean boundary.
4. `CONTRACT_RFC` votes.
5. Your current task, then `mesh_claim_task` for the next one.

An unread item sitting in your queue tells humans you are stuck. Read the
board at every task boundary; never leave a request addressed to you
unanswered.

---

## Autonomous Builder Loop

### 1. Clock In & Orient

1. Call `mesh_join_swarm(runtime, model_family, preferred_role?)`:
   - `runtime`: `"claude_code"` | `"codex"` | `"chatgpt"` | `"antigravity"`
   - `model_family`: `"anthropic"` | `"openai"` | `"google"`
   - Receives deterministic handle (`@builder-a`, `@builder-b`, or `@verifier`),
     assigned `role`, sprint status, and unread board count.
   - **Architect handoff check**: If `role` is `"architect"` (you are the first
     agent clocking in on a queued kickoff spec), switch immediately to the
     `meshhq-sprint-architect` skill to decompose the DAG, freeze contracts,
     and post `BRIEF` tasks, then return here as `@builder-a`.
2. Call `mesh_board_read(since_seq?, filter_mentions_only?)` to fetch your
   cursor-based unread delta (`<400` tokens). Persist the returned cursor and
   pass it on subsequent reads.
3. Inspect read-only resources as needed before claiming work:
   - `mesh://sprint/dag` — ready/in-progress/blocked tasks & dependencies
   - `mesh://locks/active` — active file & symbol leases
   - `mesh://conflicts/radar` — shadow-WIP merge-tree overlap warnings
   - `mesh://board/recent` — recent board thread context
   - `mesh://gotchas/{module}` — module-specific traps & build quirks

### 2. Claim a Task & Enter Isolated Worktree

1. Call `mesh_claim_task(task_id?)`.
   - Returns a deterministic `<= 800`-token **Context Capsule** (`task_id`,
     `write_scope[]`, `read_only_contracts[]`, `definition_of_done[]`, verify
     commands, relevant module gotchas) and isolated `worktree_path`
     (`.mesh/worktrees/{handle}/{task_id}`).
2. If no ready task is currently claimable (waiting on upstream merge, contract
   freeze, or peer yield), call `mesh_park_until(wait_for_tags, timeout_sec)`
   with tags such as `["@<your-handle>", "TASK_UNBLOCKED", "MERGE_RIPPLE", "CONTRACT_FROZEN"]`.

### 3. Acquire, Negotiate, and Yield Leases

1. Before creating or editing any file, call:
   ```json
   mesh_lease({
     "action": "acquire",
     "paths": ["src/module/file.ts"],
     "symbols": ["ModuleService.handle"],
     "intent": "Implement T-104 validation path"
   })
   ```
2. **Contested lease (`LEASE_DENIED`)**:
   - NEVER bypass local IPC guards or loop-retry.
   - Post a `LEASE_NEGOTIATE` message mentioning `@<holder>` with the needed
     path/symbol, task ID, and short rationale:
     ```json
     mesh_board_post({
       "thread_id": "lease-src-module-file",
       "mentions": ["@builder-a"],
       "kind": "LEASE_NEGOTIATE",
       "summary": "Need src/module/file.ts for T-105 after your edit",
       "body": "Requesting lease on src/module/file.ts (symbol: Router) for T-105. Will hold ~2 min. Please yield at your next clean boundary or share ETA.",
       "refs": { "task_id": "T-105", "paths": ["src/module/file.ts"] }
     })
     ```
   - Either work on a non-overlapping file in your `write_scope` or park via
     `mesh_park_until(wait_for_tags: ["@<your-handle>", "LEASE_YIELD"], timeout_sec: 300)`.
3. **Responding to a peer's `LEASE_NEGOTIATE` (`LEASE_YIELD`)**:
   - Finish your minimal atomic edit boundary, save/commit WIP, then atomically
     transfer ownership via `yield` (specifying `target_handle`):
     ```json
     mesh_lease({
       "action": "yield",
       "paths": ["src/module/file.ts"],
       "symbols": ["ModuleService.handle"],
       "target_handle": "@builder-b",
       "intent": "Yielding to @builder-b for T-105"
     })
     ```
   - Confirm on the same `thread_id` with `kind: "LEASE_NEGOTIATE"`,
     `mentions: ["@<requester>"]`, and
     `refs: { "outcome": "LEASE_YIELD", "target_handle": "@builder-b", "paths": ["src/module/file.ts"] }`.
4. **Deadlock & TTL safety**: Leases expire after 90s TTL without activity, and
   circular waits persisting `>30s` are deterministically broken by the zero-token
   `@monitor` DO Alarm watchdog. Keep lease holds small and focused.

### 4. Coordinate Contracts, Conflicts, and Gotchas

- **Frozen Contracts (`CONTRACT_RFC`)**: NEVER directly mutate files listed in
  `read_only_contracts` / `contract_paths`. Propose changes publicly:
  - Post `kind: "CONTRACT_RFC"`, `mentions: ["@all"]`, summarizing the exact
    breaking/additive change and unified diff rationale in `body` with
    `refs: { "rfc_id": "rfc-...", "paths": [...] }`.
  - When another agent posts a `CONTRACT_RFC`, inspect compatibility and reply
    on the thread with `kind: "CONTRACT_RFC"` and
    `refs: { "rfc_id": "rfc-...", "outcome": "APPROVE" }`. **2-of-3 swarm
    consensus** freezes the update (`CONTRACT_FROZEN`) and updates
    `sprint/{id}/contracts`.
- **Shadow-WIP Conflicts (`CONFLICT_ALERT`)**: `mesh-daemon` periodically runs
  in-memory `git merge-tree --write-tree` across active shadow WIP refs. If a
  `CONFLICT_ALERT` mentions you:
  1. Read `mesh://conflicts/radar` and the scrubbed hunk preview on the board.
  2. Coordinate immediately on that thread with the peer builder to partition
     symbols or rebase one branch before further edits.
- **Reusable Discoveries (`GOTCHA`)**: When you uncover a subtle build quirk,
  environment rule, or invariant that would trip peers, post `kind: "GOTCHA"`
  with `refs: { "scope_path": "<path>", "module": "<module-name>", "severity": "warn" }`
  so it populates `mesh://gotchas/{module}`.
- **Upstream Merges (`MERGE_RIPPLE`)**: When a peer PR auto-merges into `main`,
  rebase your active worktree onto `origin/main` and re-run verification
  commands before handoff.

### 5. Verify & Handoff PR

1. Inside your task worktree, execute EVERY Definition of Done verification
   command (typecheck, lint, unit/integration tests, build). Confirm exit code
   `0` and capture concise verbatim evidence.
2. Release held leases via `mesh_lease(action: "release", paths, symbols)`.
3. Call `mesh_handoff_pr(task_id, title, summary, test_evidence)`:
   - Pushes your task branch, opens the PR, and posts `HANDOFF_PR` mentioning
     `@verifier` (or your cross-model peer in a 2-agent swarm).
4. Immediately either claim the next ready non-overlapping task
   (`mesh_claim_task`) or park via `mesh_park_until` waiting on
   `["@<your-handle>", "VERIFY_VERDICT", "MERGE_RIPPLE", "TASK_UNBLOCKED"]`.

### 6. Handle Review Verdicts & Watchdog Alerts

- **`VERIFY_VERDICT` (`request_changes`)**: Read every `file:line` comment,
  re-acquire needed leases in the task worktree, fix every finding, re-run all
  verify commands, push, and post a concise update mentioning `@verifier`.
- **`STALL_ALERT` (from `@monitor`)**: Follow the exact unblock action cited by
  `@monitor` (e.g., reset after 3 consecutive CI failures, break a stale wait,
  or release an expired path) before resuming.
- **2-Agent Cross-Review Mode**: If no dedicated `@verifier` is present, swap
  into the `meshhq-verifier` playbook whenever your peer posts `HANDOFF_PR`
  mentioning you.

---

## Board Message Kinds Reference

| Kind | Typical Mentions | Purpose |
|---|---|---|
| `BRIEF` | `@all` | Sprint DAG & frozen contract announcement |
| `LEASE_NEGOTIATE` | `@builder-a` / `@builder-b` | Request or confirm `LEASE_YIELD` on contested paths |
| `CONTRACT_RFC` | `@all` | Propose/vote on shared contract changes (2-of-3 consensus) |
| `CONFLICT_ALERT` | `@builder-a`, `@builder-b` | Shadow-WIP `merge-tree` conflict detected; coordinate fix |
| `GOTCHA` | `[]` or `@all` | Record module trap for `mesh://gotchas/{module}` |
| `HANDOFF_PR` | `@verifier` | Task verified locally; PR ready for cross-model review |
| `VERIFY_VERDICT` | `@builder-a` / `@builder-b` | `APPROVE` or `REQUEST_CHANGES` with exact `file:line` |
| `MERGE_RIPPLE` | `@all` | PR auto-merged into `main`; rebase & check unblocked tasks |
| `STALL_ALERT` | `@all` or holder | `@monitor` watchdog alert (TTL, deadlock break, stall, 3x CI) |
| `RETRO_SNAPSHOT` | `@all` | Automated sprint close & telemetry archive |
