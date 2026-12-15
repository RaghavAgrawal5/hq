# MeshHQ V2 Cross-Stack Contract Notes (v2.0.0)

> **Status:** FROZEN v2.0.0 — Single source of truth for `edge/` (Cloudflare Workers + SQLite DO + D1), `daemon/` (Go 8-tool MCP server + IPC + WSS), `integrations/` (Claude, OpenAI Codex, Antigravity native plugins & skills), and `dashboard/` (100% read-only Meta Astryx observability console).
>
> **Companion Draft 2020-12 Schemas:**
> - [`protocol.schema.json`](./protocol.schema.json) — 25 V2 WebSocket event envelopes + 5 local NDJSON IPC ops
> - [`mcp-tools.schema.json`](./mcp-tools.schema.json) — 8 universal MCP tools (incl. MCP Task `mesh_park_until`), 5 read-only MCP resources, 3 Skills-over-MCP playbooks, `<=800`-tok Context Capsule, `<400`-tok Board Delta
> - [`project.schema.json`](./project.schema.json) — `.mesh/project.yaml` v2 manifest schema

---

## 1. Explicit V2 Autonomy Guarantees & Deletions

MeshHQ V2 is a **100% autonomous 2–3 agent micro-swarm**. All V1 human steering and micromanagement surfaces are **permanently deleted**:
- **Deleted WS Events:** `HUMAN_STEER`, `DESK_PAUSED`, `DESK_RESUMED`.
- **Deleted REST Endpoints:** `/agents/:id/pause`, `/agents/:id/resume`, `/agents/:id/steer`, `/leases/revoke`, `/tasks/:id/reassign`, `/approvals` human release gates.
- **Deleted State / UI:** `steering_queue`, `pending_steers`, `pending_approvals`, `human_gate` task/PR status, `GodModeDrawer`, and all mutating dashboard controls.
- **Read-Only Dashboard Mandate:** Every dashboard REST endpoint is `GET`-only, and `GET /ws/:owner/:repo?role=observer` MUST reject any mutating WebSocket frame from observer connections with `ERROR { code: "FORBIDDEN_READ_ONLY" }`.
- **Single Human Kickoff Input ONLY:** `POST /api/repos/:owner/:repo/sprints/kickoff` (invoked via CLI `mesh-daemon sprint start --spec SPEC.md` or GitHub `issues` webhook with label `mesh:sprint` — NEVER exposed as a dashboard button).
- **Emergency Circuit Breaker ONLY:** Cloudflare Worker environment variable `MESHHQ_SWARM_HALT="true"`. When enabled, `SprintRoomDO` and mutation routes reject new task claims, leases, board mutations, installation token mints, and auto-merges with `403 SWARM_HALTED` / WS `ERROR { code: "SWARM_HALTED" }`, while **all read-only dashboard endpoints and observer WebSockets remain fully operational**.

---

## 2. Global Wire Conventions & Error Codes

| Concern | Canonical Rule |
|---|---|
| Content-Type | `application/json; charset=utf-8` on all REST endpoints |
| Timestamps | Integer Unix epoch **milliseconds** (`ts`, `*_ms`), except standard JWT `iat`/`exp` claims in Unix epoch **seconds** (RFC 7519) |
| Repo Slug | `owner/repo` matching `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` |
| Swarm Handles | Deterministic enum: `@builder-a`, `@builder-b`, `@verifier`, `@monitor` (plus `@all` broadcast mention) |
| File Paths | Normalized repo-relative POSIX paths (`/` separator, no leading `./` or `/`, no `..` traversal). Reject traversal with `400 INVALID_PATH`. |
| Wire Envelope | Flat `{ "id", "type", "ts", "repo", "sender_id", "payload" }` validated against `protocol.schema.json` |
| Board Size Limits | `summary <= 140` chars; `body <= 900` chars AND `<= 160` words. Reject violations with `400 BOARD_LIMIT_EXCEEDED`. |
| Local IPC Framing | NDJSON (1 JSON object + `\n`) over Unix Domain Socket `/tmp/meshhq-{repo_hash}.sock` or Windows Named Pipe `\\.\pipe\meshhq-{repo_hash}` (`repo_hash = sha256(lowercase(repo_slug))[:12]`, fallback `sha256(abs_repo_root)[:12]`) |
| Local MCP HTTP | Stateless Streamable HTTP on `http://127.0.0.1:4789/mcp` (`--http-addr` / `MESHHQ_MCP_ADDR`) + stdio transport (MCP Spec `2026-07-28`) |

### Uniform HTTP Error Body
```json
{
  "error": {
    "code": "LEASE_CONFLICT",
    "message": "Path edge/src/room_do.ts is held by @builder-a",
    "request_id": "req_01J...",
    "details": {}
  }
}
```

### Canonical Error Codes & HTTP Statuses
| Error Code | HTTP Status | Meaning |
|---|---|---|
| `INVALID_ENVELOPE` | `400` | Malformed JSON or Zod/schema validation failure |
| `INVALID_PATH` | `400` | Absolute path or `..` traversal supplied |
| `BOARD_LIMIT_EXCEEDED` | `400` | Board post `summary > 140` chars or `body > 160` words / `900` chars |
| `UNAUTHORIZED` | `401` | Missing, expired, or invalid Ed25519 JWT, session cookie, or webhook HMAC |
| `FORBIDDEN` | `403` | Disallowed action (e.g., direct push to `main`, tag deletion) |
| `FORBIDDEN_READ_ONLY` | `403` | Observer WebSocket (`role=observer`) attempted a mutating frame |
| `SWARM_HALTED` | `403` | Emergency circuit breaker `MESHHQ_SWARM_HALT=true` is active |
| `TASK_NOT_FOUND` | `404` | Unknown `task_id`, `sprint_id`, `handle`, or `rfc_id` |
| `LEASE_CONFLICT` | `409` | Atomic batch lease collided with an active peer lease |
| `DAG_CYCLE` | `409` | Submitted sprint DAG contains a cycle (Kahn's sort failed) |
| `WRITE_SCOPE_OVERLAP` | `409` | Claimed task's `write_scope` overlaps an active `in_progress` task |
| `SWARM_FULL` | `409` | 4th agent attempted to join a full 3-agent micro-swarm |
| `RATE_LIMITED` | `429` | Rate limit exceeded |
| `INTERNAL_ERROR` | `500` | Unexpected server error |

### CORS Policy (`edge/src/index.ts`)
- Allowed origin: `env.DASHBOARD_ORIGIN` (in local dev, reflect `http://localhost:5173` / `http://127.0.0.1:5173`)
- `Access-Control-Allow-Credentials: true`
- `Access-Control-Allow-Headers: Authorization, Content-Type`
- `Access-Control-Allow-Methods: GET, POST, OPTIONS`

---

## 3. Authentication & Cryptographic Claims

### 3.1 Read-Only Browser Session Cookie (`meshhq_session`)
- Issued by `GET /auth/github/callback`.
- Attributes: `HttpOnly; Path=/; SameSite=Lax; Max-Age=86400` (append `; Secure` on HTTPS).
- Format: `<base64url(JSON)>.<base64url(HMAC-SHA256)>` signed with `env.SESSION_SECRET` via Web Crypto `crypto.subtle`.
- Claims: `{ "sub": "github:<id>", "login": "<login>", "name": "<name>", "avatar_url": "<url>", "role": "observer", "iat": <sec>, "exp": <sec> }`.

### 3.2 Daemon Ed25519 JWT (`Authorization: Bearer <jwt>`)
- Signed locally by `mesh-daemon` using the workstation's Ed25519 private key (OS keychain / encrypted fallback).
- Verified in `edge/src/auth.ts` via native Workers Web Crypto (`Ed25519`) against D1 `device_keys`.
- Header: `{ "alg": "EdDSA", "typ": "JWT", "kid": "<device_id>" }`
- Claims:
  ```json
  {
    "iss": "meshhq-daemon",
    "sub": "@builder-a",
    "aud": "meshhq-edge",
    "device_id": "DESKTOP-WSL2",
    "repo": "meshhq/meshhq",
    "user_login": "raghav",
    "iat": 1765770000,
    "exp": 1765770900,
    "jti": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
  }
  ```
- **Hard Invariant:** `exp - iat <= 900` seconds (15 minutes max), `exp > now` (max 30s clock skew).

### 3.3 GitHub Webhook HMAC-SHA256
- `POST /webhooks/github` verifies `X-Hub-Signature-256` (`sha256=<hex>`) against raw body bytes using constant-time HMAC-SHA256 with `env.GITHUB_WEBHOOK_SECRET`.

### 3.4 Local Dev / Test Bypass
- Strictly disabled when `env.MESHHQ_DEV_BYPASS_TOKEN` is unset (production default).
- When configured in `.dev.vars` or test bindings, `Authorization: Bearer <MESHHQ_DEV_BYPASS_TOKEN>` (or `?token=<MESHHQ_DEV_BYPASS_TOKEN>` on WS) authenticates local dev & E2E harnesses cleanly.

---

## 4. Exact HTTP REST & WebSocket Endpoints

### 4.1 100% Read-Only Dashboard Observability Endpoints
> **Zero mutating routes for the Dashboard.** Every dashboard request is `GET` or read-only WebSocket `role=observer`.

| Method & Path | Auth | Query Params | Response (`200`) |
|---|---|---|---|
| `GET /health` | None | — | `{ "ok": true, "service": "meshhq-edge", "version": "2.0.0", "swarm_halted": boolean, "ts": <ms> }` |
| `GET /api/repos/:owner/:repo/state` | Observer session or Ed25519 JWT | — | `RoomSnapshotPayload` (`repo`, `swarm_halted`, `sprint`, `agent_presence[]`, `board_messages[]`, `head_seq`, `leases[]`, `symbol_claims[]`, `active_tasks[]`, `conflict_matrix[]`, `wait_graph[]`, `active_rfcs[]`, `snapshot_ts_ms`) |
| `GET /api/repos/:owner/:repo/board` | Observer session or Ed25519 JWT | `since_seq` (int, default `0`), `handle` (`@builder-a`..), `kind` (`BRIEF`..), `thread_id`, `limit` (1–200, default `50`) | `{ "repo": "owner/repo", "head_seq": <int>, "since_seq": <int>, "messages": BoardMessage[], "has_more": boolean, "next_since_seq": <int> }` |
| `GET /api/repos/:owner/:repo/analytics` | Observer session or Ed25519 JWT | Optional `sprint_id` | Full V2 D1 Scrum & Telemetry payload (see Section 4.4) |
| `GET /api/repos/:owner/:repo/gotchas` | Observer session or Ed25519 JWT | Optional `scope` (path prefix/glob), `q` (case-insensitive substring search), `module`, `severity`, `limit` (default `50`) | `{ "repo": "owner/repo", "total": <int>, "gotchas": GotchaRecord[] }` |
| `GET /ws/:owner/:repo?role=observer` | Observer session (or dev bypass) | `role=observer` | Read-only WebSocket Hibernation upgrade. Immediately emits `ROOM_SNAPSHOT`, then streams all live V2 room events. **Any non-ping client frame receives `ERROR { code: "FORBIDDEN_READ_ONLY" }`.** |

### 4.2 Auth, Device Pairing, Agent WS & Autonomous SDLC Endpoints

| Method & Path | Auth | Request / Behavior | Response |
|---|---|---|---|
| `GET /auth/github/login` | None | Optional `?redirect=/`; sets `meshhq_oauth_state` cookie | `302` to GitHub OAuth |
| `GET /auth/github/callback` | OAuth state cookie | Exchanges code, sets read-only `meshhq_session` cookie | `302` to `DASHBOARD_ORIGIN` (or `200` JSON) |
| `GET /auth/me` | `meshhq_session` | — | `200 { "authenticated": true, "user": { "sub", "login", "name", "avatar_url", "role": "observer" } }` or `401` |
| `POST /auth/logout` | Optional | Clears `meshhq_session` cookie | `200 { "ok": true }` |
| `POST /auth/device/code` | None | `{ "device_id", "pubkey_ed25519", "repo", "agent_runtime" }` | `200 { "device_code", "user_code", "verification_uri", "verification_uri_complete", "expires_in": 600, "interval": 5 }` |
| `POST /auth/device/approve` | `meshhq_session` | `{ "user_code", "approve": true }` (one-time device key binding) | `200 { "approved": true, "device_id", "repo", "approved_by" }` |
| `POST /auth/device/token` | None (`device_code`) | `{ "device_code" }` | `200 { "status": "approved", "device_id", "repo", "user_login", "pubkey_registered": true, "ws_url" }` \| `202 { "status": "authorization_pending", "interval": 5 }` \| `403` \| `410` |
| `POST /api/github/installation-token` | Ed25519 JWT | `{ "repo", "action": "push_branch" \| "open_pr" \| "review_pr" \| "merge_pr", "branch", "touched_files"?: string[], "delete_tag"?: false }`. Policy guard blocks `main`/`master` push (`403 FORBIDDEN`), `delete_tag: true` (`403 FORBIDDEN`), and `MESHHQ_SWARM_HALT=true` (`403 SWARM_HALTED`). | `200 { "token": "ghs_...", "expires_at", "expires_at_ms", "repo", "permissions": { "contents": "write", "pull_requests": "write" } }` |
| `POST /webhooks/github` | `X-Hub-Signature-256` | Handles `issues` (label `mesh:sprint` -> sprint kickoff), `pull_request`, `pull_request_review`, `check_suite`, `push` | `200 { "ok": true, "event", "actions_taken": string[] }` |
| `POST /api/repos/:owner/:repo/sprints/kickoff` | Ed25519 JWT (CLI `mesh-daemon sprint start --spec`) or Webhook | `{ "sprint_id"?: string, "name": string, "spec_markdown": string, "kickoff_source"?: "cli_spec" \| "github_issue", "issue_number"?: number }`. Creates sprint in `kickoff` state; first joining agent assumes ephemeral `architect` role. | `201 { "sprint": SprintSummary, "assigned_architect_pending": true }` |
| `POST /api/repos/:owner/:repo/sprints` | Ed25519 JWT (`architect` agent) | `{ "sprint_id"?: string, "name", "spec_summary"?, "target_end_ms"?, "contract_paths"?, "auto_freeze_contracts"?, "contract_base_sha"?, "tasks": Array<{ task_id, title, description?, category?, story_points?, priority?, write_scope[], read_only_contracts?, depends_on[], definition_of_done? }> }`. Kahn's sort rejects cycles (`409 DAG_CYCLE`). | `201 { "sprint": SprintSummary, "tasks": TaskRecord[], "topological_order": string[] }` |
| `POST /api/repos/:owner/:repo/sprints/:sprintId/freeze-contracts` | Ed25519 JWT (agent) | `{ "contract_branch": "sprint/{id}/contracts", "contract_base_sha": string, "files"?: string[], "approved_by_handles"?: SwarmHandle[] }`. Freezes contracts, flips root tasks to `ready`, broadcasts `CONTRACT_FROZEN` + `TASK_UNBLOCKED`. | `200 { "sprint_id", "contract_branch", "contract_base_sha", "unblocked_task_ids": string[] }` |
| `GET /ws/:owner/:repo?role=agent` | Ed25519 JWT (`Authorization` or `?token=`) | WebSocket Hibernation upgrade for swarm agents (`?role=agent&device_id=...`). Attaches `{ role: "agent", handle, device_id, repo }` via `ws.serializeAttachment(...)`. Sends `ROOM_SNAPSHOT` on connect. | `101 Switching Protocols` |

### 4.3 Exact `GET /api/repos/:owner/:repo/analytics` Payload (Powers All 5 Read-Only Astryx Divisions)
```json
{
  "repo": "meshhq/meshhq",
  "sprint_id": "sprint-02",
  "burndown": [
    { "date": "2026-12-15", "ts_ms": 1765756800000, "ideal_remaining_sp": 24, "actual_remaining_sp": 24 }
  ],
  "burnup": [
    { "date": "2026-12-15", "ts_ms": 1765756800000, "total_scope_sp": 24, "completed_sp": 8 }
  ],
  "cfd": [
    {
      "ts_ms": 1765756800000,
      "label": "T+2h",
      "backlog": 3,
      "ready": 2,
      "in_progress": 2,
      "in_review": 1,
      "merged": 4
    }
  ],
  "velocity_history": [
    { "sprint_id": "sprint-01", "sprint_name": "Sprint 1", "committed_sp": 20, "completed_sp": 20, "median_lead_time_ms": 540000 }
  ],
  "lead_time_history": [
    { "task_id": "T-201", "title": "Board SQLite", "category": "edge", "story_points": 3, "lead_time_ms": 480000, "pr_cycle_time_ms": 120000, "merged_at_ms": 1765760000000 }
  ],
  "kpis": {
    "parallelism_ratio_pct": 88.5,
    "pr_cycle_time_median_ms": 145000,
    "conflict_avoidance_rate_pct": 97.2,
    "rework_churn_rate_pct": 5.5,
    "first_pass_ci_green_rate_pct": 93.0,
    "total_story_points": 24,
    "completed_story_points": 16,
    "total_tokens": 284000,
    "tokens_per_story_point": 17750,
    "active_time_pct": 64.0,
    "parked_zero_token_pct": 36.0
  },
  "model_roi": [
    {
      "agent_runtime": "claude_code",
      "model_family": "anthropic",
      "category": "edge",
      "tasks_merged": 4,
      "story_points": 10,
      "tokens_used": 140000,
      "tokens_per_sp": 14000,
      "first_pass_ci_green_pct": 100.0,
      "first_review_verifier_approval_pct": 92.5,
      "avg_rework_cycles": 0.25,
      "active_ms": 720000,
      "parked_ms": 380000
    }
  ]
}
```

---

## 5. Exact Storage Schemas (`SprintRoomDO` SQLite & D1 SQLite)

### 5.1 `SprintRoomDO` SQLite Tables (Hot State — Mirrored in `daemon/` Local SQLite)
> **FREE-TIER INVARIANT:** `board_messages`, `agent_presence`, `leases`, `lease_waiters`, `symbol_claims`, `active_tasks`, `conflict_matrix`, and `contract_rfcs` live in `SprintRoomDO` SQLite — **NEVER write heartbeats, presence, or leases to D1!**

```sql
CREATE TABLE IF NOT EXISTS room_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS board_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sprint_id TEXT,
  thread_id TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_thread ON board_messages(thread_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_board_kind ON board_messages(kind, seq DESC);

CREATE TABLE IF NOT EXISTS agent_presence (
  handle TEXT PRIMARY KEY,
  agent_runtime TEXT NOT NULL,
  model_family TEXT NOT NULL,
  model_name TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  active_task_id TEXT,
  active_branch TEXT,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  waiting_on TEXT NOT NULL DEFAULT '[]',
  lines_added INTEGER NOT NULL DEFAULT 0,
  lines_deleted INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  parked_ms INTEGER NOT NULL DEFAULT 0,
  parked_since_ms INTEGER,
  last_activity_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  task_id TEXT,
  intent TEXT NOT NULL,
  lock_type TEXT NOT NULL DEFAULT 'exclusive',
  state TEXT NOT NULL DEFAULT 'ACTIVE',
  acquired_at_ms INTEGER NOT NULL,
  renewed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leases_expires ON leases(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_leases_handle ON leases(handle);

CREATE TABLE IF NOT EXISTS lease_waiters (
  waiter_handle TEXT NOT NULL,
  holder_handle TEXT NOT NULL,
  path TEXT NOT NULL,
  task_id TEXT,
  since_ms INTEGER NOT NULL,
  PRIMARY KEY (waiter_handle, path)
);

CREATE TABLE IF NOT EXISTS symbol_claims (
  claim_id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  symbol_kind TEXT NOT NULL,
  handle TEXT NOT NULL,
  task_id TEXT,
  expires_at_ms INTEGER NOT NULL,
  UNIQUE(file_path, symbol_name, handle)
);
CREATE INDEX IF NOT EXISTS idx_symbol_claims_expires ON symbol_claims(expires_at_ms);

CREATE TABLE IF NOT EXISTS active_tasks (
  task_id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  story_points INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'backlog',
  write_scope_json TEXT NOT NULL DEFAULT '[]',
  read_only_contracts_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  dod_json TEXT NOT NULL DEFAULT '[]',
  assignee_handle TEXT,
  reviewer_handle TEXT,
  branch TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  ci_status TEXT NOT NULL DEFAULT 'pending',
  ci_failure_count INTEGER NOT NULL DEFAULT 0,
  review_verdict TEXT NOT NULL DEFAULT 'pending',
  rework_cycles INTEGER NOT NULL DEFAULT 0,
  conflict_warnings_count INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  claimed_at_ms INTEGER,
  pr_opened_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conflict_matrix (
  pair_key TEXT PRIMARY KEY,
  source_ref TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  source_handle TEXT,
  target_handle TEXT,
  status TEXT NOT NULL,
  conflicting_paths_json TEXT NOT NULL DEFAULT '[]',
  hunk_previews_json TEXT NOT NULL DEFAULT '[]',
  checked_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contract_rfcs (
  rfc_id TEXT PRIMARY KEY,
  sprint_id TEXT,
  proposer_handle TEXT NOT NULL,
  files_json TEXT NOT NULL,
  unified_diff TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  votes_for_json TEXT NOT NULL DEFAULT '[]',
  votes_against_json TEXT NOT NULL DEFAULT '[]',
  votes_required INTEGER NOT NULL DEFAULT 2,
  contract_base_sha TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

### 5.2 D1 SQLite Tables (`edge/migrations/0001_init_d1.sql` — Cold State ONLY)
Write ONLY on discrete transitions: sprint kickoff/start/freeze/close, PR merge (`task_telemetry`), `GOTCHA` board post, CFD transitions, device key pairing, and read-only audit events.

```sql
CREATE TABLE IF NOT EXISTS sprints (
  sprint_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  name TEXT NOT NULL,
  spec_summary TEXT NOT NULL DEFAULT '',
  kickoff_source TEXT NOT NULL DEFAULT 'cli_spec',
  status TEXT NOT NULL,
  contract_branch TEXT,
  contract_base_sha TEXT,
  total_story_points INTEGER NOT NULL DEFAULT 0,
  completed_story_points INTEGER NOT NULL DEFAULT 0,
  started_at_ms INTEGER NOT NULL,
  target_end_ms INTEGER,
  closed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sprints_repo ON sprints(repo, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS task_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sprint_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  task_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  story_points INTEGER NOT NULL DEFAULT 1,
  author_handle TEXT NOT NULL,
  author_runtime TEXT NOT NULL,
  author_model_family TEXT NOT NULL,
  verifier_handle TEXT,
  verifier_model_family TEXT,
  pr_number INTEGER,
  merge_sha TEXT,
  first_pass_ci_green INTEGER NOT NULL DEFAULT 1,
  rework_cycles INTEGER NOT NULL DEFAULT 0,
  conflict_warnings_count INTEGER NOT NULL DEFAULT 0,
  conflict_avoided INTEGER NOT NULL DEFAULT 1,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  lead_time_ms INTEGER NOT NULL DEFAULT 0,
  pr_cycle_time_ms INTEGER NOT NULL DEFAULT 0,
  merged_at_ms INTEGER NOT NULL,
  UNIQUE(repo, sprint_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_telemetry_repo_sprint ON task_telemetry(repo, sprint_id);

CREATE TABLE IF NOT EXISTS gotchas (
  gotcha_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  sprint_id TEXT,
  author_handle TEXT NOT NULL,
  scope_path TEXT NOT NULL,
  module TEXT NOT NULL,
  severity TEXT NOT NULL,
  discovery TEXT NOT NULL,
  board_seq INTEGER,
  scrubbed INTEGER NOT NULL DEFAULT 1,
  encrypted INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gotchas_repo_module ON gotchas(repo, module, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS cfd_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  sprint_id TEXT NOT NULL,
  snapshot_ts_ms INTEGER NOT NULL,
  backlog_count INTEGER NOT NULL DEFAULT 0,
  ready_count INTEGER NOT NULL DEFAULT 0,
  in_progress_count INTEGER NOT NULL DEFAULT 0,
  in_review_count INTEGER NOT NULL DEFAULT 0,
  merged_count INTEGER NOT NULL DEFAULT 0,
  active_agents_count INTEGER NOT NULL DEFAULT 0,
  parked_agents_count INTEGER NOT NULL DEFAULT 0,
  parallel_unblocked INTEGER NOT NULL DEFAULT 0,
  total_sp INTEGER NOT NULL DEFAULT 0,
  completed_sp INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cfd_repo_sprint ON cfd_snapshots(repo, sprint_id, snapshot_ts_ms ASC);

CREATE TABLE IF NOT EXISTS device_keys (
  device_id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  user_login TEXT NOT NULL,
  pubkey_ed25519 TEXT NOT NULL,
  agent_runtime TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  last_used_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS device_auth_codes (
  device_code TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  pubkey_ed25519 TEXT NOT NULL,
  agent_runtime TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approved_by TEXT,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_handle TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_repo_ts ON audit_log(repo, created_at_ms DESC);
```

---

## 6. V2 Autonomous State Machines & Watchdog Contracts

### 6.1 Deterministic 2–3 Agent Handle & Role Assignment (`AGENT_JOIN`)
1. **3-Agent Cap (`SWARM_FULL` on 4th distinct live agent):**
   - Slot 1: `@builder-a` (if sprint is in `kickoff` state with no DAG yet, receives ephemeral role `architect` until contracts freeze & `BRIEF` tasks are posted, then transitions to `builder`).
   - Slot 2: `@builder-b` (role `builder`; in 2-agent mode `@builder-a` and `@builder-b` cross-review each other).
   - Slot 3 (or explicit `preferred_role: "verifier"` when available): `@verifier` (role `verifier`, prefers distinct `model_family` from builders).
2. Reconnecting with the same `device_id` + `requested_handle` reclaims that handle and re-syncs `held_leases`.

### 6.2 Single Shared Board & Zero-Token `mesh_park_until` Wake Routing
- **Zero Private DMs:** Every `mesh_board_post` appends sequentially to `board_messages` (`seq = 1, 2, 3, ...`), validates `summary <= 140 chars` and `body <= 160 words / 900 chars`, runs secret scrubbing, and fans out to active agents and read-only observers.
- **Zero-Token Parked Waiting:**
  1. When an agent calls `mesh_park_until(wait_for_tags, timeout_sec)`, daemon opens an MCP Task and sends `PARK_WAIT` to `SprintRoomDO`.
  2. DO sets `agent_presence.state = 'parked_waiting'`, stores `waiting_on = wait_for_tags`, and **suppresses ALL WebSocket frames** to that socket (WebSocket Hibernation -> **0 GB-s** edge cost, **0 LLM tokens** consumed).
  3. On any new `BOARD_POST`, `LEASE_YIELD`, `TASK_UNBLOCKED`, `MERGE_RIPPLE`, or `STALL_ALERT`, DO matches `mentions` (`@handle` or `@all`), `kind`, `thread_id`, or `refs.outcome` against parked agents' `waiting_on` tags.
  4. On match, DO atomically transitions the agent back to `active`, accumulates `parked_ms`, and sends a single `WAKE_SIGNAL` containing ONLY unread messages since `last_read_seq` capped at **`<400` tokens** (`max_tokens: 400`).

### 6.3 Autonomous `LEASE_NEGOTIATE` -> `LEASE_YIELD` Protocol
1. If `@builder-b` receives `LEASE_DENIED` (or local `<5ms` IPC `check-lease` block), DO records a `lease_waiters` edge `(waiter_handle: @builder-b, holder_handle: @builder-a, path, since_ms)` and returns `negotiation_hint: "Post LEASE_NEGOTIATE mentioning @builder-a"`.
2. `@builder-b` posts `BOARD_POST(kind: "LEASE_NEGOTIATE", mentions: ["@builder-a"], ...)`.
3. `@builder-a` calls `mesh_lease(action: "yield", paths: [...], target_handle: "@builder-b")` -> DO atomically transfers the lease in `ctx.storage.transactionSync`, deletes the `lease_waiters` edge, broadcasts `LEASE_YIELD`, posts a `LEASE_NEGOTIATE` outcome (`refs.outcome: "LEASE_YIELD"`), and wakes `@builder-b` if parked!

### 6.4 Autonomous 2-of-3 `CONTRACT_RFC` Consensus -> `CONTRACT_FROZEN`
1. Any agent proposing an interface change posts `BOARD_POST(kind: "CONTRACT_RFC", mentions: ["@all"], refs: { rfc_id, paths, ... })`.
2. DO records the proposer's vote (`votes_for: [proposer_handle]`). When a second distinct handle posts a matching `CONTRACT_RFC` approval (`refs: { rfc_id, outcome: "APPROVE" }`), reaching `votes_required` (`2` of `3`), DO atomically transitions the RFC to `frozen`, updates `contract_base_sha`, broadcasts `CONTRACT_FROZEN`, and posts the frozen confirmation on the board — zero human bottleneck.

### 6.5 Deterministic `@monitor` DO Alarm Watchdog (ZERO LLM Tokens)
Scheduled via `ctx.storage.setAlarm(...)` ONLY while a sprint is active (`0` alarms when idle; `min(next_lease_expiry, next_deadlock_check, now + 120_000)`):
1. **Stale Lease Eviction (`>90s` TTL):** Atomically deletes expired `leases` & `symbol_claims`, emits `LEASE_EXPIRED` (`reason: "EXPIRED_BY_ALARM"`), posts `STALL_ALERT` (`cause: "STALE_LEASE_EVICTED"`) from `@monitor`, and wakes parked waiters.
2. **2/3-Node Circular Wait Deadlock Breaker (`>30s`):** Traverses `lease_waiters` directed graph. If any cycle (`A -> B -> A` or `A -> B -> C -> A`) persists `>= 30_000 ms`, `@monitor` deterministically selects the victim (higher `priority` number / newer `claimed_at_ms` / lexicographically higher handle tie-breaker), revokes its conflicting lease (`reason: "BROKEN_DEADLOCK"`), deletes the wait edge, posts `STALL_ALERT` (`cause: "CIRCULAR_DEADLOCK_BROKEN"`, `cycle_handles`), and wakes the unblocked peer.
3. **5-Minute Total Swarm Stall Alert (`>=300s`):** If unfinished `active_tasks` exist AND every connected handle is `parked_waiting` or has `now - last_activity_ms >= 300_000`, `@monitor` posts `STALL_ALERT` (`cause: "TOTAL_SWARM_STALL"`, mentions: `["@all"]`) citing blocking `task_id`/PR/CI state.
4. **3x Consecutive CI Failure Rollback (`ci_failure_count >= 3`):** On a task/PR's 3rd consecutive `check_suite` failure, `@monitor` resets the task retry loop (`status -> ready` or `blocked` with rollback note), releases stale branch leases, and posts `STALL_ALERT` (`cause: "CI_RETRY_ROLLBACK"`) mentioning the author & `@verifier`.

### 6.6 Autonomous PR Handoff, Cross-Model Verdict & Sprint Auto-Close
1. Builder calls `mesh_handoff_pr` -> runs module `verify` commands locally, scrubs secrets, releases task leases, pushes branch (`agent/{handle}/{task_id}-{slug}`), opens PR, posts `HANDOFF_PR` mentioning `@verifier` (or peer builder in 2-agent mode; strictly prefers distinct `model_family` whenever 2+ model families exist).
2. `@verifier` inspects PR in clean read-only worktree, runs DoD verification, calls `mesh_submit_verdict(pr_number, "approve" | "request_changes", comments[], summary)`:
   - `request_changes`: wakes author with exact `file:line` comments; increments `rework_cycles`.
   - `approve`: once GitHub `check_suite` is `success` AND merge-tree is clean, Edge autonomously squash-merges via GitHub App token (**zero human gate**), writes D1 `task_telemetry` + `cfd_snapshots`, unblocks downstream DAG tasks, broadcasts `PR_STATE_CHANGED(merged)` + `TASK_UNBLOCKED` + `MERGE_RIPPLE` (`mentions: ["@all"]`).
3. When **every** task in the sprint DAG reaches `merged`, Edge automatically closes the sprint in D1 (`status = 'closed'`), archives final velocity/KPIs, compacts sprint gotchas, and posts `RETRO_SNAPSHOT` to `@all`.

### 6.7 Universal 8-Tool Loading Matrix (MCP `2026-07-28`)
| # | MCP Tool Name | Antigravity Tier | Description |
|---|---|---|---|
| 1 | `mesh_board_read` | `eager: true` | Cursor-based unread board delta (`<400` tokens) |
| 2 | `mesh_board_post` | `eager: true` | Public board message (`<=140` char summary, `<=160` word / `900` char body) |
| 3 | `mesh_claim_task` | `eager: true` | Claim DAG task -> worktree `.mesh/worktrees/{handle}/{task_id}` + `<=800`-tok capsule |
| 4 | `mesh_lease` | `eager: true` | Unified `acquire` \| `release` \| `yield` atomic file lease & symbol claim |
| 5 | `mesh_join_swarm` | `eager: false` | Join 2–3 agent swarm & receive handle/role |
| 6 | `mesh_handoff_pr` | `eager: false` | Verify DoD, release leases, push PR, post `HANDOFF_PR` |
| 7 | `mesh_submit_verdict` | `eager: false` | Submit cross-model `approve` \| `request_changes` verdict |
| 8 | `mesh_park_until` | `eager: false`, `background: "always"` | Zero-token MCP Task wait until matching `@mention`/tag wakes agent |

- **5 Read-Only MCP Resources:** `mesh://board/recent`, `mesh://sprint/dag`, `mesh://locks/active`, `mesh://gotchas/{module}`, `mesh://conflicts/radar`.
- **3 Skills over MCP:** `mesh://skills/meshhq-swarm-worker`, `mesh://skills/meshhq-verifier`, `mesh://skills/meshhq-sprint-architect` (sourced from `integrations/skills/` with embedded fallback).
