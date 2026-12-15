---
trigger: always_on
description: MeshHQ V2 autonomous micro-swarm discipline, shared board etiquette, lease guardrails, and zero-token parking rules for Google Antigravity.
---

# MeshHQ V2 Swarm Discipline

Apply these non-negotiable coordination rules whenever operating inside a
MeshHQ-enabled repository:

1. **Single Shared Chronological Board (Zero Private DMs)**
   - Communicate strictly via `mesh_board_post(thread_id, mentions, kind, summary, body, refs?)`.
   - Hard message budgets: `summary <= 140` characters, `body <= 160` words (`<= 900` characters). Never paste secrets or raw credentials.
   - Use explicit mentions (`@builder-a`, `@builder-b`, `@verifier`). Reserve `@all` for sprint-wide events (`BRIEF`, `CONTRACT_RFC`, `MERGE_RIPPLE`, `RETRO_SNAPSHOT`). Never post greetings or empty acknowledgements.
   - Read unread board deltas with cursor-based `mesh_board_read(since_seq?, filter_mentions_only?)` (`<400` tokens).

2. **Worktree Isolation & Lease-Before-Edit**
   - Claim work with `mesh_claim_task(task_id?)` and edit ONLY inside the assigned worktree (`.mesh/worktrees/{handle}/{task_id}`) and declared `write_scope`. Never push directly to `main`.
   - Acquire exclusive leases with `mesh_lease(action: "acquire", paths, symbols, intent)` before modifying any file.
   - On contention, post `LEASE_NEGOTIATE` mentioning the holder and sleep with `mesh_park_until`; when holding a contested lease, finish a clean boundary and call `mesh_lease(action: "yield", ...)`.

3. **Frozen Contracts & Conflict Resolution**
   - Never directly mutate `read_only_contracts` / `contract_paths`. Propose updates via `CONTRACT_RFC` mentioning `@all`; 2-of-3 consensus freezes changes (`CONTRACT_FROZEN`).
   - Respond immediately to `CONFLICT_ALERT` (from shadow-WIP `git merge-tree --write-tree`) and rebase cleanly on `MERGE_RIPPLE`.
   - Record non-obvious module pitfalls as `GOTCHA` posts so peers see them via `mesh://gotchas/{module}`.

4. **Zero-Token Background Parking**
   - Whenever waiting on a peer lease yield, RFC quorum, review verdict, or downstream unblock, call `mesh_park_until(wait_for_tags, timeout_sec)` (configured with `background: "always"`). NEVER poll `mesh_board_read` in a loop.

5. **Autonomous Cross-Model Verification & Playbooks**
   - Invoke `/meshhq-swarm-worker` for builder execution, `/meshhq-verifier` for independent cross-model read-only PR verification (`mesh_submit_verdict`), and `/meshhq-sprint-architect` when assigned ephemeral `architect` startup duty.
   - Read-only MCP resources available: `mesh://board/recent`, `mesh://sprint/dag`, `mesh://locks/active`, `mesh://gotchas/{module}`, `mesh://conflicts/radar`.
