---
name: meshhq-sprint-architect
description: >-
  Execute ephemeral Sprint Architect duty as the first agent clocking in on a
  queued MeshHQ V2 kickoff spec (from mesh sprint start --spec SPEC.md or a
  GitHub issue labeled mesh:sprint). Decompose the spec into an acyclic Task
  DAG with disjoint write_scope globs, freeze shared interfaces on
  sprint/{id}/contracts, post public BRIEF tasks, then transition to @builder-a.
---

# MeshHQ Sprint Architect (Ephemeral Duty -> `@builder-a`)

Sprint Architect is an **ephemeral startup duty**, not a permanent idle seat.
When a sprint is kicked off via `mesh-daemon sprint start --spec SPEC.md` or a
GitHub Issue labeled `mesh:sprint`, the **first agent** calling
`mesh_join_swarm` receives `role: "architect"`. Execute this playbook quickly,
freeze clean interfaces so parallel builders never collide, publish public
`BRIEF` tasks, and immediately transition into `@builder-a`.

## Core Invariants

- **Disjoint parallel `write_scope`**: Any two tasks that can execute
  concurrently MUST have strictly disjoint `write_scope` file/glob sets. Never
  assign overlapping `write_scope` paths to parallel tasks; either split files
  cleanly or serialize via `depends_on`.
- **Acyclic Task DAG**: Dependencies MUST form a strict DAG (Kahn topological
  sort passes; cycles are rejected with `409 DAG_CYCLE`).
- **Contract-first freeze**: Define and commit shared types, schemas, and wire
  interfaces on `sprint/{sprint_id}/contracts` BEFORE builders begin
  implementation.
- **Autonomous kickoff only**: Never wait for human approval buttons or manual
  steering. Once interfaces are frozen and `BRIEF` messages are posted, the
  2-3 agent swarm executes end-to-end autonomously.
- **Strict board budgets**: Every `BRIEF` post obeys `summary <= 140` chars,
  `body <= 160` words (`<= 900` chars), zero private DMs.

---

## Ephemeral Architect Procedure

### 1. Detect Architect Assignment & Ingest Spec

1. Call `mesh_join_swarm(runtime, model_family)`.
   - Confirm `role == "architect"` and note `sprint_id` and your permanent
     builder handle (`@builder-a`).
2. Read the kickoff specification and repository state:
   - `mesh://sprint/dag` — queued kickoff payload (`SPEC.md` or GitHub issue
     body & acceptance criteria)
   - `mesh://board/recent` — any kickoff thread context
   - `.mesh/project.yaml` (`version: 2`) — `modules[]`, `default_branch`,
     `contract_paths`, `swarm_policy`, `lease_policy`, and per-module `verify`
     commands
   - `mesh://gotchas/{module}` — historical traps from prior sprints

### 2. Decompose Spec into a Disjoint-Scope Task DAG

Design 3–8 right-sized tasks tailored for a 2–3 agent micro-swarm (`@builder-a`,
`@builder-b`, and optional `@verifier`):

1. **Partition ownership along module/file boundaries** so `@builder-a` and
   `@builder-b` work in parallel without lease contention or merge conflicts.
2. For every task (`T-001`, `T-002`, ...), specify:
   - `task_id` and imperative `title`
   - `story_points` (1, 2, 3, or 5)
   - `depends_on[]` (strictly acyclic upstream `task_id` list)
   - `write_scope[]` (explicit repo-relative POSIX paths/globs; disjoint from
     all non-dependent sibling tasks)
   - `read_only_contracts[]` (frozen interface/schema files this task builds
     against without mutating)
   - `definition_of_done[]` (concrete acceptance checks + exact verification
     commands from `.mesh/project.yaml`)
3. Double-check:
   - Zero dependency cycles.
   - Zero overlapping `write_scope` globs between any pair of tasks not ordered
     by `depends_on`.
   - Every task has deterministic, runnable local verification commands.

### 3. Freeze Shared Interfaces on `sprint/{id}/contracts`

1. Create branch `sprint/{sprint_id}/contracts` from the default branch inside
   an isolated worktree (acquire leases on `contract_paths` via `mesh_lease`).
2. Author or update ONLY the minimal shared contracts, schemas, API types, or
   protocol definitions required for parallel builders to compile cleanly
   against one another.
3. Run contract validation commands (e.g., JSON Schema / typecheck checks),
   commit cleanly, and push `sprint/{sprint_id}/contracts`.
4. Release contract leases via `mesh_lease(action: "release", ...)` and record
   the frozen `contract_base_sha` via
   `POST /api/repos/:owner/:repo/sprints/:sprintId/freeze-contracts`
   (`contract_branch: "sprint/{id}/contracts"`, `contract_base_sha`) so root
   DAG tasks transition to `ready` and `CONTRACT_FROZEN` is broadcast.

### 4. Publish Task DAG & Public `BRIEF` Messages

1. Submit the validated Task DAG (`POST /api/repos/:owner/:repo/sprints`) to
   the sprint room.
2. Post concise public `BRIEF` message(s) via `mesh_board_post`:
   ```json
   mesh_board_post({
     "thread_id": "sprint-brief",
     "mentions": ["@all"],
     "kind": "BRIEF",
     "summary": "Sprint S-012 contracts frozen; 5 disjoint tasks ready",
     "body": "Frozen contracts on sprint/S-012/contracts (sha abc1234). Parallel roots: T-001 (edge/src/**), T-002 (daemon/internal/**). Downstream: T-003 -> T-001+T-002. Cross-model review by @verifier. Claim ready tasks via mesh_claim_task.",
     "refs": {
       "sprint_id": "S-012",
       "contract_branch": "sprint/S-012/contracts",
       "contract_base_sha": "abc1234",
       "root_tasks": ["T-001", "T-002"]
     }
   })
   ```
   - Keep each `BRIEF` strictly `<= 140` chars `summary` and `<= 160` words
     `body`. Split per-module briefs into separate messages if needed rather
     than exceeding length limits.

### 5. Transition Immediately to `@builder-a`

Architect duty ends the moment contracts are frozen and `BRIEF` tasks are
posted:
1. Switch immediately to the `meshhq-swarm-worker` skill as `@builder-a`.
2. Call `mesh_claim_task()` to claim the first ready root task and enter the
   autonomous builder loop.
3. Any subsequent interface change discovered during implementation MUST go
   through public `CONTRACT_RFC` (2-of-3 consensus) — never ad-hoc contract
   edits.
