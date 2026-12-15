import { z } from "zod";

export interface Env {
  SPRINT_ROOM: DurableObjectNamespace;
  DB: D1Database;
  DASHBOARD_ORIGIN: string;
  WORKER_ORIGIN: string;
  GITHUB_API_BASE: string;
  GITHUB_OAUTH_BASE: string;
  MESHHQ_SWARM_HALT?: string;
  SESSION_SECRET?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_INSTALLATION_ID?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  MESHHQ_DEV_BYPASS_TOKEN?: string;
}

export function isSwarmHalted(env: Pick<Env, "MESHHQ_SWARM_HALT">): boolean {
  return env.MESHHQ_SWARM_HALT?.trim().toLowerCase() === "true";
}

// ============================================================================
// Path Normalization & Traversal Guard (CONTRACT_NOTES v2 Section 2)
// ============================================================================

export function sanitizeRepoPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (/^[A-Za-z]:/.test(trimmed)) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return null;

  let normalized = trimmed.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  if (!normalized || normalized === ".") return null;

  for (const seg of normalized.split("/")) {
    if (seg === ".." || seg === ".") return null;
  }
  return normalized;
}

// ============================================================================
// Core V2 Protocol Primitives (aligned 1:1 with contracts/protocol.schema.json)
// ============================================================================

export const RepoSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Expected owner/repo slug");

export const TimestampMsSchema = z.number().int().min(0);

export const SwarmHandleSchema = z.enum([
  "@builder-a",
  "@builder-b",
  "@verifier",
  "@monitor",
]);
export type SwarmHandle = z.infer<typeof SwarmHandleSchema>;

export const WorkerHandleSchema = z.enum([
  "@builder-a",
  "@builder-b",
  "@verifier",
]);
export type WorkerHandle = z.infer<typeof WorkerHandleSchema>;

export const MentionTargetSchema = z.enum([
  "@builder-a",
  "@builder-b",
  "@verifier",
  "@monitor",
  "@all",
]);
export type MentionTarget = z.infer<typeof MentionTargetSchema>;

export const AgentRuntimeSchema = z.enum([
  "claude_code",
  "codex",
  "chatgpt",
  "antigravity",
]);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const ModelFamilySchema = z.enum(["anthropic", "openai", "google"]);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

export const SwarmRoleSchema = z.enum(["architect", "builder", "verifier"]);
export type SwarmRole = z.infer<typeof SwarmRoleSchema>;

export const AgentStateSchema = z.enum([
  "active",
  "parked_waiting",
  "reviewing",
  "offline",
]);
export type AgentState = z.infer<typeof AgentStateSchema>;

export const BoardMessageKindSchema = z.enum([
  "BRIEF",
  "LEASE_NEGOTIATE",
  "CONTRACT_RFC",
  "CONFLICT_ALERT",
  "GOTCHA",
  "HANDOFF_PR",
  "VERIFY_VERDICT",
  "MERGE_RIPPLE",
  "STALL_ALERT",
  "RETRO_SNAPSHOT",
]);
export type BoardMessageKind = z.infer<typeof BoardMessageKindSchema>;

export const LeaseLockTypeSchema = z.enum(["exclusive", "shared"]);
export type LeaseLockType = z.infer<typeof LeaseLockTypeSchema>;

export const LeaseStateSchema = z.enum([
  "UNCLAIMED",
  "ACTIVE",
  "RENEWED",
  "RELEASED",
  "YIELDED",
  "EXPIRED_BY_ALARM",
  "BROKEN_DEADLOCK",
]);
export type LeaseState = z.infer<typeof LeaseStateSchema>;

export const TaskStatusSchema = z.enum([
  "backlog",
  "ready",
  "in_progress",
  "in_review",
  "merged",
  "blocked",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const SeveritySchema = z.enum(["info", "warn", "critical"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const ErrorCodeSchema = z.enum([
  "INVALID_ENVELOPE",
  "INVALID_PATH",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "FORBIDDEN_READ_ONLY",
  "SWARM_HALTED",
  "LEASE_CONFLICT",
  "BOARD_LIMIT_EXCEEDED",
  "TASK_NOT_FOUND",
  "DAG_CYCLE",
  "WRITE_SCOPE_OVERLAP",
  "SWARM_FULL",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const EventTypeSchema = z.enum([
  "AGENT_JOIN",
  "AGENT_PRESENCE",
  "BOARD_POST",
  "BOARD_DELTA",
  "LEASE_REQUEST",
  "LEASE_GRANTED",
  "LEASE_DENIED",
  "LEASE_EXPIRED",
  "LEASE_RELEASE",
  "LEASE_YIELD",
  "SYMBOL_CLAIM",
  "TASK_CLAIMED",
  "TASK_UNBLOCKED",
  "TASK_UPDATED",
  "PARK_WAIT",
  "WAKE_SIGNAL",
  "CONFLICT_REPORT",
  "CONFLICT_ALERT",
  "CONTRACT_FROZEN",
  "PR_STATE_CHANGED",
  "MERGE_RIPPLE",
  "STALL_ALERT",
  "RETRO_SNAPSHOT",
  "ROOM_SNAPSHOT",
  "ERROR",
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const HunkPreviewSchema = z.object({
  path: z.string().min(1),
  unified_diff: z.string().max(8192),
  encrypted: z.boolean().optional().default(false),
});
export type HunkPreview = z.infer<typeof HunkPreviewSchema>;

export const BoardMessageRefsSchema = z
  .object({
    outcome: z
      .enum([
        "LEASE_YIELD",
        "CONTRACT_FROZEN",
        "APPROVE",
        "REQUEST_CHANGES",
        "DEADLOCK_BROKEN",
        "STALE_LEASE_EVICTED",
        "CI_ROLLBACK",
      ])
      .optional(),
    task_id: z.string().optional(),
    pr_number: z.number().int().min(1).optional(),
    rfc_id: z.string().optional(),
    paths: z.array(z.string()).optional(),
    target_handle: SwarmHandleSchema.optional(),
    merge_sha: z.string().optional(),
    contract_base_sha: z.string().optional(),
    scope_path: z.string().optional(),
    module: z.string().optional(),
    severity: SeveritySchema.optional(),
    votes_for: z.array(SwarmHandleSchema).optional(),
    votes_required: z.number().int().min(1).optional(),
    hunk_previews: z.array(HunkPreviewSchema).optional(),
  })
  .catchall(z.unknown());
export type BoardMessageRefs = z.infer<typeof BoardMessageRefsSchema>;

export const BoardMessageSchema = z.object({
  seq: z.number().int().min(1),
  sprint_id: z.string().nullable().optional(),
  thread_id: z.string().min(1).max(120),
  author_handle: SwarmHandleSchema,
  mentions: z.array(MentionTargetSchema),
  kind: BoardMessageKindSchema,
  summary: z.string().min(1).max(140),
  body: z.string().min(1).max(900),
  refs: BoardMessageRefsSchema.optional(),
  scrubbed: z.boolean().optional().default(true),
  created_at_ms: TimestampMsSchema,
});
export type BoardMessage = z.infer<typeof BoardMessageSchema>;

export const AgentPresenceRecordSchema = z.object({
  handle: SwarmHandleSchema,
  agent_runtime: AgentRuntimeSchema,
  model_family: ModelFamilySchema,
  model_name: z.string().optional(),
  device_id: z.string().min(1),
  role: SwarmRoleSchema,
  state: AgentStateSchema,
  active_task_id: z.string().nullable().optional(),
  active_branch: z.string().nullable().optional(),
  last_read_seq: z.number().int().min(0),
  waiting_on: z.array(z.string()).optional().default([]),
  lines_added: z.number().int().min(0),
  lines_deleted: z.number().int().min(0),
  tokens_used: z.number().int().min(0),
  active_ms: z.number().int().min(0).optional(),
  parked_ms: z.number().int().min(0).optional(),
  last_activity_ms: TimestampMsSchema,
});
export type AgentPresenceRecord = z.infer<typeof AgentPresenceRecordSchema>;

export const LeaseRecordSchema = z.object({
  lease_id: z.string().min(1),
  path: z.string().min(1),
  handle: SwarmHandleSchema,
  device_id: z.string().optional(),
  task_id: z.string().nullable().optional(),
  intent: z.string().min(1).max(280),
  lock_type: LeaseLockTypeSchema,
  state: LeaseStateSchema,
  acquired_at_ms: TimestampMsSchema,
  renewed_at_ms: TimestampMsSchema.optional(),
  expires_at_ms: TimestampMsSchema,
});
export type LeaseRecord = z.infer<typeof LeaseRecordSchema>;

export const LeaseConflictSchema = z.object({
  path: z.string().min(1),
  holder: SwarmHandleSchema,
  holder_device_id: z.string().optional(),
  holder_model_family: ModelFamilySchema.optional(),
  intent: z.string(),
  eta_sec: z.number().int().min(0),
  expires_at_ms: TimestampMsSchema.optional(),
  lease_id: z.string().optional(),
});
export type LeaseConflict = z.infer<typeof LeaseConflictSchema>;

export const WaitGraphEdgeSchema = z.object({
  waiter_handle: SwarmHandleSchema,
  holder_handle: SwarmHandleSchema,
  path: z.string().min(1),
  task_id: z.string().nullable().optional(),
  since_ms: TimestampMsSchema,
});
export type WaitGraphEdge = z.infer<typeof WaitGraphEdgeSchema>;

export const SymbolDescriptorSchema = z.object({
  name: z.string().min(1),
  kind: z.enum([
    "func",
    "method",
    "struct",
    "interface",
    "class",
    "type",
    "const",
    "var",
    "other",
  ]),
  line: z.number().int().min(1).optional(),
  exported: z.boolean().optional(),
});
export type SymbolDescriptor = z.infer<typeof SymbolDescriptorSchema>;

export const SymbolClaimRecordSchema = z.object({
  claim_id: z.string().min(1),
  file_path: z.string().min(1),
  symbol_name: z.string().min(1),
  symbol_kind: z.string(),
  handle: SwarmHandleSchema,
  task_id: z.string().nullable().optional(),
  expires_at_ms: TimestampMsSchema,
});
export type SymbolClaimRecord = z.infer<typeof SymbolClaimRecordSchema>;

export const TaskRecordSchema = z.object({
  task_id: z.string().min(1),
  sprint_id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  category: z.string().optional(),
  story_points: z.number().int().min(0).optional(),
  priority: z.number().int().min(0).optional().default(100),
  status: TaskStatusSchema,
  write_scope: z.array(z.string()),
  read_only_contracts: z.array(z.string()).optional(),
  depends_on: z.array(z.string()),
  definition_of_done: z.array(z.string()).optional(),
  assignee_handle: SwarmHandleSchema.nullable().optional(),
  reviewer_handle: SwarmHandleSchema.nullable().optional(),
  branch: z.string().nullable().optional(),
  pr_number: z.number().int().nullable().optional(),
  pr_url: z.string().nullable().optional(),
  ci_status: z.enum(["pending", "success", "failure", "neutral"]).optional(),
  ci_failure_count: z.number().int().min(0).optional(),
  review_verdict: z.enum(["pending", "approve", "request_changes"]).optional(),
  claimed_at_ms: z.number().int().nullable().optional(),
  updated_at_ms: TimestampMsSchema.optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const ConflictMatrixEntrySchema = z.object({
  pair_key: z.string().min(1),
  source_ref: z.string().min(1),
  target_ref: z.string().min(1),
  source_handle: SwarmHandleSchema.nullable().optional(),
  target_handle: SwarmHandleSchema.nullable().optional(),
  status: z.enum(["clean", "conflict"]),
  conflicting_paths: z.array(z.string()),
  hunk_previews: z.array(HunkPreviewSchema).optional(),
  checked_at_ms: TimestampMsSchema,
});
export type ConflictMatrixEntry = z.infer<typeof ConflictMatrixEntrySchema>;

export const ContractRFCRecordSchema = z.object({
  rfc_id: z.string().min(1),
  sprint_id: z.string().nullable().optional(),
  proposer_handle: SwarmHandleSchema,
  files: z.array(z.string()).min(1),
  unified_diff: z.string(),
  rationale: z.string(),
  status: z.enum(["open", "frozen", "rejected"]),
  votes_for: z.array(SwarmHandleSchema),
  votes_against: z.array(SwarmHandleSchema).optional(),
  votes_required: z.number().int().min(1).default(2),
  contract_base_sha: z.string().nullable().optional(),
  created_at_ms: TimestampMsSchema,
  updated_at_ms: TimestampMsSchema.optional(),
});
export type ContractRFCRecord = z.infer<typeof ContractRFCRecordSchema>;

export const GotchaRecordSchema = z.object({
  gotcha_id: z.string().min(1),
  sprint_id: z.string().nullable().optional(),
  author_handle: SwarmHandleSchema,
  scope_path: z.string().min(1),
  module: z.string().min(1),
  severity: SeveritySchema,
  discovery: z.string().min(1).max(900),
  board_seq: z.number().int().nullable().optional(),
  scrubbed: z.boolean(),
  encrypted: z.boolean().optional().default(false),
  created_at_ms: TimestampMsSchema,
});
export type GotchaRecord = z.infer<typeof GotchaRecordSchema>;

export const SprintSummarySchema = z.object({
  sprint_id: z.string().min(1),
  name: z.string().min(1),
  spec_summary: z.string().optional(),
  kickoff_source: z.enum(["cli_spec", "github_issue", "api"]).optional(),
  status: z.enum(["kickoff", "contracts_frozen", "active", "closed"]),
  contracts_frozen: z.boolean(),
  contract_branch: z.string().nullable().optional(),
  contract_base_sha: z.string().nullable().optional(),
  total_story_points: z.number().int().min(0).optional(),
  completed_story_points: z.number().int().min(0).optional(),
  started_at_ms: TimestampMsSchema.optional(),
  target_end_ms: z.number().int().nullable().optional(),
  closed_at_ms: z.number().int().nullable().optional(),
});
export type SprintSummary = z.infer<typeof SprintSummarySchema>;

// ============================================================================
// WebSocket Event Payload Schemas (Exact 25 V2 Event Types)
// ============================================================================

export const AgentJoinPayloadSchema = z.object({
  agent_runtime: AgentRuntimeSchema,
  model_family: ModelFamilySchema,
  model_name: z.string().optional(),
  device_id: z.string().min(1),
  preferred_role: SwarmRoleSchema.optional(),
  requested_handle: SwarmHandleSchema.optional(),
  held_leases: z
    .array(
      z.object({
        lease_id: z.string(),
        path: z.string(),
        intent: z.string(),
        expires_at_ms: TimestampMsSchema,
      })
    )
    .optional(),
  protocol_version: z.string().optional().default("2.0.0"),
});

export const AgentPresencePayloadSchema = z.object({
  handle: SwarmHandleSchema,
  agent_runtime: AgentRuntimeSchema.optional(),
  model_family: ModelFamilySchema.optional(),
  device_id: z.string().optional(),
  role: SwarmRoleSchema.optional(),
  state: AgentStateSchema,
  active_task_id: z.string().nullable().optional(),
  active_branch: z.string().nullable().optional(),
  last_read_seq: z.number().int().min(0).optional(),
  waiting_on: z.array(z.string()).optional(),
  lines_added: z.number().int().min(0).optional(),
  lines_deleted: z.number().int().min(0).optional(),
  tokens_used: z.number().int().min(0).optional(),
  renew_lease_ids: z.array(z.string()).optional(),
  active_ms: z.number().int().min(0).optional(),
  parked_ms: z.number().int().min(0).optional(),
  last_activity_ms: TimestampMsSchema.optional(),
});

// Note: We validate exact 140-char summary & 160-word/900-char body inside DO too
// so over-limit posts return BOARD_LIMIT_EXCEEDED rather than generic INVALID_ENVELOPE.
export const BoardPostPayloadSchema = z.object({
  seq: z.number().int().min(1).optional(),
  sprint_id: z.string().nullable().optional(),
  thread_id: z.string().min(1).max(120),
  author_handle: SwarmHandleSchema.optional(),
  mentions: z.array(MentionTargetSchema),
  kind: BoardMessageKindSchema,
  summary: z.string().min(1),
  body: z.string().min(1),
  refs: BoardMessageRefsSchema.optional(),
  scrubbed: z.boolean().optional().default(true),
  created_at_ms: TimestampMsSchema.optional(),
});

export const BoardDeltaPayloadSchema = z.object({
  handle: SwarmHandleSchema.optional(),
  since_seq: z.number().int().min(0),
  head_seq: z.number().int().min(0),
  messages: z.array(BoardMessageSchema),
  unread_remaining: z.number().int().min(0).optional(),
  estimated_tokens: z.number().int().min(0).max(400),
  truncated: z.boolean().optional().default(false),
});

export const LeaseRequestPayloadSchema = z.object({
  request_id: z.string().min(1),
  handle: SwarmHandleSchema,
  task_id: z.string().nullable().optional(),
  paths: z.array(z.string().min(1)).min(1),
  symbols: z.array(z.string().min(1)).optional(),
  intent: z.string().min(1).max(280),
  ttl_seconds: z.number().int().min(15).max(600).optional().default(90),
  lock_type: LeaseLockTypeSchema.optional().default("exclusive"),
});

export const LeaseGrantedPayloadSchema = z.object({
  request_id: z.string().min(1),
  handle: SwarmHandleSchema,
  task_id: z.string().nullable().optional(),
  lease_ids: z.array(z.string()),
  leases: z.array(LeaseRecordSchema),
  symbol_claims: z.array(SymbolClaimRecordSchema).optional(),
  expires_at_ms: TimestampMsSchema,
});

export const LeaseDeniedPayloadSchema = z.object({
  request_id: z.string().min(1),
  handle: SwarmHandleSchema,
  reason: z.enum([
    "CONTENTION",
    "INVALID_PATH",
    "TASK_CONFLICT",
    "SWARM_HALTED",
  ]),
  conflicts: z.array(LeaseConflictSchema),
  suggested_task_id: z.string().nullable().optional(),
  negotiation_hint: z.string().optional(),
});

export const LeaseExpiredPayloadSchema = z.object({
  lease_ids: z.array(z.string()),
  paths: z.array(z.string()),
  handle: SwarmHandleSchema,
  reason: z.enum(["EXPIRED_BY_ALARM", "BROKEN_DEADLOCK", "AGENT_DISCONNECTED"]),
  broken_by: z.string().nullable().optional(),
});

export const LeaseReleasePayloadSchema = z.object({
  handle: SwarmHandleSchema,
  paths: z.array(z.string()).optional(),
  lease_ids: z.array(z.string()).optional(),
  release_all: z.boolean().optional().default(false),
  reason: z.string().optional(),
});

export const LeaseYieldPayloadSchema = z.object({
  request_id: z.string().optional(),
  from_handle: SwarmHandleSchema,
  to_handle: SwarmHandleSchema,
  paths: z.array(z.string().min(1)).min(1),
  task_id: z.string().nullable().optional(),
  intent: z.string().max(280).optional(),
  new_lease_ids: z.array(z.string()).optional(),
  new_expires_at_ms: TimestampMsSchema.optional(),
  thread_id: z.string().optional(),
  board_seq: z.number().int().min(1).optional(),
  reason: z.string().optional(),
});

export const SymbolClaimPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  task_id: z.string().nullable().optional(),
  file_path: z.string().min(1),
  symbols: z.array(SymbolDescriptorSchema),
  action: z.enum(["claim", "release"]),
  expires_at_ms: TimestampMsSchema.optional(),
});

export const TaskClaimedPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  task_id: z.string().min(1),
  handle: SwarmHandleSchema,
  branch: z.string().min(1),
  worktree_path: z.string().optional(),
  write_scope: z.array(z.string()),
  claimed_at_ms: TimestampMsSchema,
});

export const TaskUnblockedPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  task_id: z.string().min(1),
  title: z.string().min(1),
  category: z.string().optional(),
  story_points: z.number().int().min(0).optional(),
  write_scope: z.array(z.string()),
  unblocked_by_task_id: z.string().nullable().optional(),
  unblocked_reason: z.enum([
    "DEPS_MERGED",
    "CONTRACTS_FROZEN",
    "WRITE_SCOPE_CLEARED",
    "DEADLOCK_BROKEN",
  ]),
});

export const TaskUpdatedPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  task_id: z.string().min(1),
  status: TaskStatusSchema,
  previous_status: TaskStatusSchema.optional(),
  assignee_handle: SwarmHandleSchema.nullable().optional(),
  reviewer_handle: SwarmHandleSchema.nullable().optional(),
  pr_number: z.number().int().nullable().optional(),
  pr_url: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  ci_failure_count: z.number().int().min(0).optional(),
  summary: z.string().optional(),
});

export const ParkWaitPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  task_token: z.string().optional(),
  wait_for_tags: z.array(z.string().min(1)).min(1),
  last_read_seq: z.number().int().min(0),
  timeout_sec: z.number().int().min(5).max(3600),
});

export const WakeSignalPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  task_token: z.string().optional(),
  matched_tag: z.string().min(1),
  trigger_seq: z.number().int().min(0),
  head_seq: z.number().int().min(0),
  delta: z.array(BoardMessageSchema),
  estimated_tokens: z.number().int().min(0).max(400),
  parked_duration_ms: z.number().int().min(0),
  timed_out: z.boolean().optional().default(false),
});

export const ConflictReportPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  source_ref: z.string().min(1),
  target_ref: z.string().min(1),
  other_handle: SwarmHandleSchema.nullable().optional(),
  other_task_id: z.string().nullable().optional(),
  status: z.enum(["clean", "conflict"]),
  conflicting_paths: z.array(z.string()),
  hunk_previews: z.array(HunkPreviewSchema).optional(),
  checked_at_ms: TimestampMsSchema,
});

export const ConflictAlertPayloadSchema = z.object({
  alert_id: z.string().min(1),
  severity: z.enum(["warn", "critical"]),
  source_ref: z.string().min(1),
  target_ref: z.string().min(1),
  affected_handles: z.array(SwarmHandleSchema).min(1),
  conflicting_paths: z.array(z.string()).min(1),
  hunk_previews: z.array(HunkPreviewSchema).optional(),
  board_seq: z.number().int().min(1).optional(),
  recommended_action: z.string().optional(),
  detected_at_ms: TimestampMsSchema,
});

export const ContractFrozenPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  rfc_id: z.string().nullable().optional(),
  contract_branch: z.string().min(1),
  contract_base_sha: z.string().min(7),
  files: z.array(z.string()),
  approved_by_handles: z.array(SwarmHandleSchema),
  consensus_votes: z.number().int().min(1).optional(),
  board_seq: z.number().int().min(1).optional(),
  frozen_at_ms: TimestampMsSchema,
});

export const PRStateChangedPayloadSchema = z.object({
  task_id: z.string().nullable().optional(),
  sprint_id: z.string().nullable().optional(),
  pr_number: z.number().int().min(1),
  pr_url: z.string().optional(),
  title: z.string().optional(),
  branch: z.string().min(1),
  author_handle: SwarmHandleSchema.nullable().optional(),
  author_model_family: ModelFamilySchema.optional(),
  reviewer_handle: SwarmHandleSchema.nullable().optional(),
  reviewer_model_family: ModelFamilySchema.nullable().optional(),
  state: z.enum([
    "opened",
    "ci_pending",
    "ci_green",
    "ci_failed",
    "review_requested",
    "changes_requested",
    "approved",
    "merged",
    "closed",
  ]),
  ci_status: z.enum(["pending", "success", "failure", "neutral"]).optional(),
  ci_failure_count: z.number().int().min(0).optional(),
  review_verdict: z.enum(["pending", "approve", "request_changes"]).optional(),
  merge_sha: z.string().nullable().optional(),
});

export const MergeRipplePayloadSchema = z.object({
  default_branch: z.string().min(1),
  head_sha: z.string().min(7),
  previous_sha: z.string().nullable().optional(),
  merged_pr_number: z.number().int().nullable().optional(),
  merged_task_id: z.string().nullable().optional(),
  author_handle: SwarmHandleSchema.nullable().optional(),
  verifier_handle: SwarmHandleSchema.nullable().optional(),
  changed_files: z.array(z.string()),
  unblocked_task_ids: z.array(z.string()),
  board_seq: z.number().int().min(1).optional(),
  pushed_at_ms: TimestampMsSchema,
});

export const StallAlertPayloadSchema = z.object({
  alert_id: z.string().min(1),
  detector: z.literal("@monitor"),
  cause: z.enum([
    "STALE_LEASE_EVICTED",
    "CIRCULAR_DEADLOCK_BROKEN",
    "TOTAL_SWARM_STALL",
    "CI_RETRY_ROLLBACK",
  ]),
  affected_handles: z.array(SwarmHandleSchema),
  freed_paths: z.array(z.string()).optional(),
  blocking_task_ids: z.array(z.string()).optional(),
  cycle_handles: z.array(SwarmHandleSchema).optional(),
  ci_failure_count: z.number().int().min(0).optional(),
  action_taken: z.string().min(1).max(400),
  board_seq: z.number().int().min(1).optional(),
  detected_at_ms: TimestampMsSchema,
});

export const RetroSnapshotPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  sprint_name: z.string().min(1),
  status: z.literal("closed"),
  total_story_points: z.number().int().min(0),
  completed_story_points: z.number().int().min(0),
  tasks_merged: z.number().int().min(0),
  total_tokens: z.number().int().min(0),
  parallelism_ratio_pct: z.number().min(0).max(100).optional(),
  conflict_avoidance_rate_pct: z.number().min(0).max(100).optional(),
  median_pr_cycle_time_ms: z.number().int().min(0).optional(),
  gotchas_compacted: z.number().int().min(0).optional(),
  board_seq: z.number().int().min(1).optional(),
  closed_at_ms: TimestampMsSchema,
});

export const RoomSnapshotPayloadSchema = z.object({
  repo: RepoSlugSchema,
  swarm_halted: z.boolean(),
  sprint: SprintSummarySchema.nullable().optional(),
  agent_presence: z.array(AgentPresenceRecordSchema),
  board_messages: z.array(BoardMessageSchema),
  head_seq: z.number().int().min(0),
  leases: z.array(LeaseRecordSchema),
  symbol_claims: z.array(SymbolClaimRecordSchema),
  active_tasks: z.array(TaskRecordSchema),
  conflict_matrix: z.array(ConflictMatrixEntrySchema),
  wait_graph: z.array(WaitGraphEdgeSchema),
  active_rfcs: z.array(ContractRFCRecordSchema).optional(),
  snapshot_ts_ms: TimestampMsSchema,
});
export type RoomSnapshotPayload = z.infer<typeof RoomSnapshotPayloadSchema>;

export const ErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string().min(1),
  request_id: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const EnvelopeBase = {
  id: z.string().min(1),
  ts: TimestampMsSchema,
  repo: RepoSlugSchema,
  sender_id: z.string().min(1),
};

export const EnvelopeSchema = z.discriminatedUnion("type", [
  z.object({ ...EnvelopeBase, type: z.literal("AGENT_JOIN"), payload: AgentJoinPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("AGENT_PRESENCE"), payload: AgentPresencePayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("BOARD_POST"), payload: BoardPostPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("BOARD_DELTA"), payload: BoardDeltaPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_REQUEST"), payload: LeaseRequestPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_GRANTED"), payload: LeaseGrantedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_DENIED"), payload: LeaseDeniedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_EXPIRED"), payload: LeaseExpiredPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_RELEASE"), payload: LeaseReleasePayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("LEASE_YIELD"), payload: LeaseYieldPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("SYMBOL_CLAIM"), payload: SymbolClaimPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("TASK_CLAIMED"), payload: TaskClaimedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("TASK_UNBLOCKED"), payload: TaskUnblockedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("TASK_UPDATED"), payload: TaskUpdatedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("PARK_WAIT"), payload: ParkWaitPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("WAKE_SIGNAL"), payload: WakeSignalPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("CONFLICT_REPORT"), payload: ConflictReportPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("CONFLICT_ALERT"), payload: ConflictAlertPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("CONTRACT_FROZEN"), payload: ContractFrozenPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("PR_STATE_CHANGED"), payload: PRStateChangedPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("MERGE_RIPPLE"), payload: MergeRipplePayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("STALL_ALERT"), payload: StallAlertPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("RETRO_SNAPSHOT"), payload: RetroSnapshotPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("ROOM_SNAPSHOT"), payload: RoomSnapshotPayloadSchema }),
  z.object({ ...EnvelopeBase, type: z.literal("ERROR"), payload: ErrorPayloadSchema }),
]);

export type Envelope = z.infer<typeof EnvelopeSchema>;

export function makeEnvelope<T extends Envelope["type"]>(
  type: T,
  repo: string,
  senderId: string,
  payload: Extract<Envelope, { type: T }>["payload"],
  ts = Date.now()
): Extract<Envelope, { type: T }> {
  return {
    id: crypto.randomUUID(),
    type,
    ts,
    repo,
    sender_id: senderId,
    payload,
  } as Extract<Envelope, { type: T }>;
}

// ============================================================================
// Deterministic <400-Token Board Delta Packer
// ============================================================================

const UTF8 = new TextEncoder();

export function estimateTokens(value: unknown): number {
  const bytes = UTF8.encode(typeof value === "string" ? value : JSON.stringify(value)).length;
  return Math.ceil(bytes / 3.8);
}

/**
 * Packs board messages (most recent prioritized when overflowing) strictly under
 * `maxTokens` (default 400 tokens) for zero-bloat WAKE_SIGNAL & BOARD_DELTA frames.
 */
export function packBoardDelta(
  messages: readonly BoardMessage[],
  maxTokens = 400
): {
  messages: BoardMessage[];
  estimated_tokens: number;
  truncated: boolean;
  unread_remaining: number;
} {
  if (messages.length === 0) {
    return { messages: [], estimated_tokens: 0, truncated: false, unread_remaining: 0 };
  }

  const keptReversed: BoardMessage[] = [];
  let runningTokens = 0;
  let truncated = false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    let candidate = msg;
    let tok = estimateTokens(candidate);
    if (runningTokens + tok > maxTokens) {
      if (keptReversed.length === 0) {
        // Always include at least the latest triggering message, trimming body if needed
        const trimmedBody =
          msg.body.length > 240 ? `${msg.body.slice(0, 237)}...` : msg.body;
        candidate = { ...msg, body: trimmedBody, refs: undefined };
        tok = Math.min(maxTokens, estimateTokens(candidate));
        keptReversed.push(candidate);
        runningTokens = tok;
      }
      truncated = true;
      break;
    }
    keptReversed.push(candidate);
    runningTokens += tok;
  }

  const kept = keptReversed.reverse();
  return {
    messages: kept,
    estimated_tokens: Math.min(maxTokens, runningTokens),
    truncated,
    unread_remaining: Math.max(0, messages.length - kept.length),
  };
}

// ============================================================================
// Auth Token & Read-Only Session Schemas (CONTRACT_NOTES v2 Section 3)
// ============================================================================

export const SessionClaimsSchema = z.object({
  sub: z.string().min(1),
  login: z.string().min(1),
  name: z.string(),
  avatar_url: z.string(),
  role: z.literal("observer"),
  iat: z.number().int().min(0),
  exp: z.number().int().min(0),
});
export type SessionClaims = z.infer<typeof SessionClaimsSchema>;

export const DaemonJwtHeaderSchema = z.object({
  alg: z.literal("EdDSA"),
  typ: z.literal("JWT"),
  kid: z.string().min(1),
});
export type DaemonJwtHeader = z.infer<typeof DaemonJwtHeaderSchema>;

export const DaemonJwtClaimsSchema = z.object({
  iss: z.literal("meshhq-daemon"),
  sub: z.string().min(1),
  aud: z.literal("meshhq-edge"),
  device_id: z.string().min(1),
  repo: RepoSlugSchema,
  user_login: z.string().min(1),
  iat: z.number().int().min(0),
  exp: z.number().int().min(0),
  jti: z.string().min(1),
});
export type DaemonJwtClaims = z.infer<typeof DaemonJwtClaimsSchema>;

// ============================================================================
// V2 REST Request Schemas (CONTRACT_NOTES v2 Section 4)
// ============================================================================

export const DeviceCodeRequestSchema = z.object({
  device_id: z.string().min(1).max(128),
  pubkey_ed25519: z.string().min(32).max(128),
  repo: RepoSlugSchema,
  agent_runtime: AgentRuntimeSchema,
});

export const DeviceApproveRequestSchema = z.object({
  user_code: z.string().min(4).max(32),
  approve: z.boolean(),
});

export const DeviceTokenRequestSchema = z.object({
  device_code: z.string().min(1),
});

export const InstallationTokenRequestSchema = z.object({
  repo: RepoSlugSchema,
  action: z.enum(["push_branch", "open_pr", "review_pr", "merge_pr"]),
  branch: z.string().min(1),
  touched_files: z.array(z.string()).optional().default([]),
  delete_tag: z.boolean().optional().default(false),
  installation_id: z.number().int().positive().optional(),
});

export const SprintKickoffRequestSchema = z.object({
  sprint_id: z.string().min(1).optional(),
  name: z.string().min(1),
  spec_markdown: z.string().min(1).max(32768),
  kickoff_source: z.enum(["cli_spec", "github_issue", "api"]).optional().default("cli_spec"),
  issue_number: z.number().int().positive().optional(),
});

export const CreateSprintTaskSchema = z.object({
  task_id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional().default(""),
  category: z.string().optional().default("general"),
  story_points: z.number().int().min(0).optional().default(1),
  priority: z.number().int().min(0).optional().default(100),
  write_scope: z.array(z.string().min(1)).min(1),
  read_only_contracts: z.array(z.string()).optional().default([]),
  depends_on: z.array(z.string()).optional().default([]),
  definition_of_done: z.array(z.string()).optional().default([]),
});

export const CreateSprintRequestSchema = z.object({
  sprint_id: z.string().min(1).optional(),
  name: z.string().min(1),
  spec_summary: z.string().optional().default(""),
  kickoff_source: z.enum(["cli_spec", "github_issue", "api"]).optional().default("api"),
  target_end_ms: z.number().int().nullable().optional(),
  contract_paths: z.array(z.string()).optional().default([]),
  require_cross_model_review: z.boolean().optional().default(true),
  auto_freeze_contracts: z.boolean().optional().default(false),
  contract_branch: z.string().min(1).optional(),
  contract_base_sha: z.string().min(7).optional(),
  default_branch: z.string().min(1).optional().default("main"),
  tasks: z.array(CreateSprintTaskSchema).min(1),
});

export const FreezeContractsRequestSchema = z.object({
  contract_branch: z.string().min(1).optional(),
  contract_base_sha: z.string().min(7),
  files: z.array(z.string()).optional().default([]),
  approved_by_handles: z.array(SwarmHandleSchema).optional(),
});

export interface AnalyticsResponse {
  repo: string;
  sprint_id: string | null;
  burndown: Array<{
    date: string;
    ts_ms: number;
    ideal_remaining_sp: number;
    actual_remaining_sp: number;
  }>;
  burnup: Array<{
    date: string;
    ts_ms: number;
    total_scope_sp: number;
    completed_sp: number;
  }>;
  cfd: Array<{
    ts_ms: number;
    label: string;
    backlog: number;
    ready: number;
    in_progress: number;
    in_review: number;
    merged: number;
  }>;
  velocity_history: Array<{
    sprint_id: string;
    sprint_name: string;
    committed_sp: number;
    completed_sp: number;
    median_lead_time_ms: number;
  }>;
  lead_time_history: Array<{
    task_id: string;
    title: string;
    category: string;
    story_points: number;
    lead_time_ms: number;
    pr_cycle_time_ms: number;
    merged_at_ms: number;
  }>;
  kpis: {
    parallelism_ratio_pct: number;
    pr_cycle_time_median_ms: number;
    conflict_avoidance_rate_pct: number;
    rework_churn_rate_pct: number;
    first_pass_ci_green_rate_pct: number;
    total_story_points: number;
    completed_story_points: number;
    total_tokens: number;
    tokens_per_story_point: number;
    active_time_pct: number;
    parked_zero_token_pct: number;
  };
  model_roi: Array<{
    agent_runtime: string;
    model_family: string;
    category: string;
    tasks_merged: number;
    story_points: number;
    tokens_used: number;
    tokens_per_sp: number;
    first_pass_ci_green_pct: number;
    first_review_verifier_approval_pct: number;
    avg_rework_cycles: number;
    active_ms: number;
    parked_ms: number;
  }>;
}

export function jsonErrorBody(
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: Record<string, unknown>
): {
  error: {
    code: ErrorCode;
    message: string;
    request_id: string;
    details?: Record<string, unknown>;
  };
} {
  return {
    error: {
      code,
      message,
      request_id: requestId,
      ...(details ? { details } : {}),
    },
  };
}
