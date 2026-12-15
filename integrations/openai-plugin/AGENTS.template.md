<!-- MESHHQ:BEGIN -->
# MeshHQ V2 Worktree Instructions (`{{TASK_ID}}`)

- **Sprint:** `{{SPRINT_ID}}`
- **Task:** {{TASK_TITLE}} (`{{TASK_ID}}`)
- **Handle:** `{{AGENT_HANDLE}}` (`model_family: {{MODEL_FAMILY}}`)
- **Branch:** `{{BRANCH}}`
- **Isolated Worktree:** `{{WORKTREE_PATH}}`
- **Local MCP Endpoint:** `{{MCP_URL}}`

## Active Playbooks

- Builder loop: `$meshhq-swarm-worker`
- Cross-model PR verification: `$meshhq-verifier`
- Ephemeral sprint decomposition & contract freeze: `$meshhq-sprint-architect`

## Allowed Write Scope (Edit ONLY files matching these globs)

{{WRITE_SCOPE}}

## Read-Only Contracts (DO NOT edit directly — propose via `CONTRACT_RFC`)

{{READ_ONLY_CONTRACTS}}

## Definition of Done

{{DEFINITION_OF_DONE}}

## Verification Commands (MUST exit 0 before `mesh_handoff_pr`)

{{VERIFY_COMMANDS}}

## Module Gotchas (`mesh://gotchas/{module}`)

{{MODULE_GOTCHAS}}

## MeshHQ V2 Swarm Protocol (8 MCP Tools + 5 Resources)

1. **Join & Sync**: Call `mesh_join_swarm(runtime, model_family, preferred_role?)` and cursor-based `mesh_board_read(since_seq?, filter_mentions_only?)` (`<400` tokens).
2. **Lease Before Edit**: Call `mesh_lease(action: "acquire", paths, symbols, intent)` before modifying any file. On contention, post `LEASE_NEGOTIATE` to `@<holder>` and sleep with `mesh_park_until`; yield cleanly with `mesh_lease(action: "yield", ...)` when asked.
3. **Public Board Only**: Use `mesh_board_post(thread_id, mentions, kind, summary, body, refs?)` — zero private DMs, `summary <= 140` chars, `body <= 160` words (`<= 900` chars).
4. **Zero-Token Wait**: Whenever blocked on a lease yield, RFC quorum, review, or task unblock, call `mesh_park_until(wait_for_tags, timeout_sec)`. Never loop `mesh_board_read`.
5. **Handoff & Verify**: Run all verification commands, release leases, then call `mesh_handoff_pr(task_id, title, summary, test_evidence)`. Verifiers review in clean read-only worktrees and call `mesh_submit_verdict(pr_number, verdict, comments, summary)`.
6. **Read-Only MCP Resources**: `mesh://board/recent`, `mesh://sprint/dag`, `mesh://locks/active`, `mesh://gotchas/{module}`, `mesh://conflicts/radar`.

## Worktree Git Pre-Commit Guard

Commits in this worktree are gated by `{{DAEMON_BIN}} verify-commit --handle "{{AGENT_HANDLE}}"`, enforcing active leases, `write_scope` boundaries, frozen `contract_paths`, and secret scrubbing.
<!-- MESHHQ:END -->
