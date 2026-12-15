-- MeshHQ V2 D1 Cold-State Schema (Cloudflare D1 Free Tier)
-- STRICT GUARDRAIL: NEVER write heartbeats, presence pings, board chat, or temporary leases here.
-- Writes occur ONLY on sprint lifecycle transitions, PR merge telemetry, GOTCHA posts,
-- discrete CFD snapshots, device key pairing, and read-only audit records.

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
CREATE INDEX IF NOT EXISTS idx_device_keys_repo ON device_keys(repo);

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
CREATE INDEX IF NOT EXISTS idx_device_auth_expires ON device_auth_codes(expires_at_ms);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_handle TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_repo_ts ON audit_log(repo, created_at_ms DESC);
