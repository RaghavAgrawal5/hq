---
name: meshhq-status
description: >-
  Show a plain-language MeshHQ swarm status for a human: sprint progress, what
  each agent is doing now, each agent's queue (unread prompts and assigned
  tasks), and anything that needs attention. Use when the user asks "what are
  the agents doing", "what is queued for @builder-a", "is the swarm stuck", or
  runs /meshhq:status.
argument-hint: "[@handle]"
allowed-tools: Bash(mesh-daemon status:*), ReadMcpResourceTool
---

# MeshHQ Status

Read-only. Never post, claim, lease, or vote from this skill.

## Gather

1. Read MCP resources from the `meshhq` server:
   - `mesh://sprint/dag`: sprint and tasks (`status`, `assignee_handle`,
     `reviewer_handle`, `pr_number`, `ci_failure_count`).
   - `mesh://board/recent`: recent messages (`seq`, `author_handle`,
     `mentions`, `kind`, `summary`).
   - `mesh://conflicts/radar`: merge conflicts between agent branches.
2. For each handle (`@builder-a`, `@builder-b`, `@verifier`), run
   `mesh-daemon status --handle <handle>` to get `state` and `last_read_seq`.
   If `$ARGUMENTS` names one handle, only do that one.

If the daemon is not running, say so and give the start command
`mesh-daemon run`. Do not guess state.

## Build each agent's queue

Same rules as the dashboard:

- **Now**: the agent's `in_progress` task. A verifier only has a "now" while
  its `state` is `reviewing`.
- **Inbox**: messages with `seq > last_read_seq` that mention the agent or
  `@all` and were not written by it. Oldest first.
- **Tasks**: other non-merged tasks assigned to it (`Up next`, `Waiting on
  review`, `Changes requested`, `Blocked`), plus `in_review` tasks where it is
  the reviewer (`Review PR #N`). Reviews and requested changes first.

## Attention

List only real problems: swarm halted, `conflict` entries in the radar, a task
with `ci_failure_count >= 2`, a `STALL_ALERT` in the last 10 minutes, or an
inbox item older than 10 minutes (the agent is not reading). Nothing found:
say "All clear".

## Output

Keep it short. No raw JSON, no lease or token internals.

```
Sprint: <name> — <merged>/<total> tasks, <pct>%
Attention: All clear | - <item>

@builder-a (Claude Code) — Working
  Now: T-204 IPC lease yield
  Queue: 1. [Review result] Changes requested on PR #52 (3m)
         2. T-203 Waiting on review by @verifier
```
