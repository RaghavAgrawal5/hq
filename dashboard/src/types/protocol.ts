import { z } from 'zod';

/**
 * MeshHQ V2 Runtime Zod Schemas & Strict TypeScript Types.
 * 100% aligned with `contracts/protocol.schema.json` (v2.0.0) and `contracts/CONTRACT_NOTES.md`.
 * Strictly read-only observability surface — zero human steering or mutating control schemas.
 */

export const RepoSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Expected owner/repo slug');

export const TimestampMsSchema = z.number().int().nonnegative();

export const SwarmHandleSchema = z.enum(['@builder-a', '@builder-b', '@verifier', '@monitor']);
export type SwarmHandle = z.infer<typeof SwarmHandleSchema>;

export const MentionTargetSchema = z.enum([
  '@builder-a',
  '@builder-b',
  '@verifier',
  '@monitor',
  '@all',
]);
export type MentionTarget = z.infer<typeof MentionTargetSchema>;

export const AgentRuntimeSchema = z.enum(['claude_code', 'codex', 'chatgpt', 'antigravity']);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const ModelFamilySchema = z.enum(['anthropic', 'openai', 'google']);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

export const SwarmRoleSchema = z.enum(['architect', 'builder', 'verifier']);
export type SwarmRole = z.infer<typeof SwarmRoleSchema>;

export const AgentStateSchema = z.enum(['active', 'parked_waiting', 'reviewing', 'offline']);
export type AgentState = z.infer<typeof AgentStateSchema>;

export const BoardMessageKindSchema = z.enum([
  'BRIEF',
  'LEASE_NEGOTIATE',
  'CONTRACT_RFC',
  'CONFLICT_ALERT',
  'GOTCHA',
  'HANDOFF_PR',
  'VERIFY_VERDICT',
  'MERGE_RIPPLE',
  'STALL_ALERT',
  'RETRO_SNAPSHOT',
]);
export type BoardMessageKind = z.infer<typeof BoardMessageKindSchema>;

export const LeaseLockTypeSchema = z.enum(['exclusive', 'shared']);
export type LeaseLockType = z.infer<typeof LeaseLockTypeSchema>;

export const LeaseStateSchema = z.enum([
  'UNCLAIMED',
  'ACTIVE',
  'RENEWED',
  'RELEASED',
  'YIELDED',
  'EXPIRED_BY_ALARM',
  'BROKEN_DEADLOCK',
]);
export type LeaseState = z.infer<typeof LeaseStateSchema>;

export const TaskStatusSchema = z.enum([
  'backlog',
  'ready',
  'in_progress',
  'in_review',
  'merged',
  'blocked',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const SeveritySchema = z.enum(['info', 'warn', 'critical']);
export type Severity = z.infer<typeof SeveritySchema>;

export const ErrorCodeSchema = z.enum([
  'INVALID_ENVELOPE',
  'INVALID_PATH',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'FORBIDDEN_READ_ONLY',
  'SWARM_HALTED',
  'LEASE_CONFLICT',
  'BOARD_LIMIT_EXCEEDED',
  'TASK_NOT_FOUND',
  'DAG_CYCLE',
  'WRITE_SCOPE_OVERLAP',
  'SWARM_FULL',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const EventTypeSchema = z.enum([
  'AGENT_JOIN',
  'AGENT_PRESENCE',
  'BOARD_POST',
  'BOARD_DELTA',
  'LEASE_REQUEST',
  'LEASE_GRANTED',
  'LEASE_DENIED',
  'LEASE_EXPIRED',
  'LEASE_RELEASE',
  'LEASE_YIELD',
  'SYMBOL_CLAIM',
  'TASK_CLAIMED',
  'TASK_UNBLOCKED',
  'TASK_UPDATED',
  'PARK_WAIT',
  'WAKE_SIGNAL',
  'CONFLICT_REPORT',
  'CONFLICT_ALERT',
  'CONTRACT_FROZEN',
  'PR_STATE_CHANGED',
  'MERGE_RIPPLE',
  'STALL_ALERT',
  'RETRO_SNAPSHOT',
  'ROOM_SNAPSHOT',
  'ERROR',
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const HunkPreviewSchema = z.object({
  path: z.string().min(1),
  unified_diff: z.string().max(8192),
  encrypted: z.boolean().optional(),
});
export type HunkPreview = z.infer<typeof HunkPreviewSchema>;

export const BoardMessageRefsSchema = z
  .object({
    outcome: z
      .enum([
        'LEASE_YIELD',
        'CONTRACT_FROZEN',
        'APPROVE',
        'REQUEST_CHANGES',
        'DEADLOCK_BROKEN',
        'STALE_LEASE_EVICTED',
        'CI_ROLLBACK',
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
  .passthrough();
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
  scrubbed: z.boolean().optional(),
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
  last_read_seq: z.number().int().nonnegative(),
  waiting_on: z.array(z.string()).optional(),
  lines_added: z.number().int().nonnegative(),
  lines_deleted: z.number().int().nonnegative(),
  tokens_used: z.number().int().nonnegative(),
  active_ms: z.number().int().nonnegative().optional(),
  parked_ms: z.number().int().nonnegative().optional(),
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
  eta_sec: z.number().int().nonnegative(),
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
  kind: z.enum(['func', 'method', 'struct', 'interface', 'class', 'type', 'const', 'var', 'other']),
  line: z.number().int().min(1).optional(),
  exported: z.boolean().optional(),
});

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
  story_points: z.number().int().nonnegative().optional(),
  priority: z.number().int().nonnegative().optional(),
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
  ci_status: z.enum(['pending', 'success', 'failure', 'neutral']).optional(),
  ci_failure_count: z.number().int().nonnegative().optional(),
  review_verdict: z.enum(['pending', 'approve', 'request_changes']).optional(),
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
  status: z.enum(['clean', 'conflict']),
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
  status: z.enum(['open', 'frozen', 'rejected']),
  votes_for: z.array(SwarmHandleSchema),
  votes_against: z.array(SwarmHandleSchema).optional(),
  votes_required: z.number().int().min(1),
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
  encrypted: z.boolean().optional(),
  created_at_ms: TimestampMsSchema,
});
export type GotchaRecord = z.infer<typeof GotchaRecordSchema>;

export const SprintSummarySchema = z.object({
  sprint_id: z.string().min(1),
  name: z.string().min(1),
  spec_summary: z.string().optional(),
  kickoff_source: z.enum(['cli_spec', 'github_issue', 'api']).optional(),
  status: z.enum(['kickoff', 'contracts_frozen', 'active', 'closed']),
  contracts_frozen: z.boolean(),
  contract_branch: z.string().nullable().optional(),
  contract_base_sha: z.string().nullable().optional(),
  total_story_points: z.number().int().nonnegative().optional(),
  completed_story_points: z.number().int().nonnegative().optional(),
  started_at_ms: TimestampMsSchema.optional(),
  target_end_ms: z.number().int().nullable().optional(),
  closed_at_ms: z.number().int().nullable().optional(),
});
export type SprintSummary = z.infer<typeof SprintSummarySchema>;

/* ---------- 25 Canonical V2 WebSocket Event Payloads ---------- */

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
      }),
    )
    .optional(),
  protocol_version: z.string().optional(),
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
  last_read_seq: z.number().int().nonnegative().optional(),
  waiting_on: z.array(z.string()).optional(),
  lines_added: z.number().int().nonnegative().optional(),
  lines_deleted: z.number().int().nonnegative().optional(),
  tokens_used: z.number().int().nonnegative().optional(),
  renew_lease_ids: z.array(z.string()).optional(),
  active_ms: z.number().int().nonnegative().optional(),
  parked_ms: z.number().int().nonnegative().optional(),
  last_activity_ms: TimestampMsSchema.optional(),
});

export const BoardPostPayloadSchema = z.object({
  seq: z.number().int().min(1).optional(),
  sprint_id: z.string().nullable().optional(),
  thread_id: z.string().min(1).max(120),
  author_handle: SwarmHandleSchema.optional(),
  mentions: z.array(MentionTargetSchema),
  kind: BoardMessageKindSchema,
  summary: z.string().min(1).max(140),
  body: z.string().min(1).max(900),
  refs: BoardMessageRefsSchema.optional(),
  scrubbed: z.boolean().optional(),
  created_at_ms: TimestampMsSchema.optional(),
});

export const BoardDeltaPayloadSchema = z.object({
  handle: SwarmHandleSchema.optional(),
  since_seq: z.number().int().nonnegative(),
  head_seq: z.number().int().nonnegative(),
  messages: z.array(BoardMessageSchema),
  unread_remaining: z.number().int().nonnegative().optional(),
  estimated_tokens: z.number().int().nonnegative().max(400),
  truncated: z.boolean().optional(),
});

export const LeaseRequestPayloadSchema = z.object({
  request_id: z.string().min(1),
  handle: SwarmHandleSchema,
  task_id: z.string().nullable().optional(),
  paths: z.array(z.string().min(1)).min(1),
  symbols: z.array(z.string().min(1)).optional(),
  intent: z.string().min(1).max(280),
  ttl_seconds: z.number().int().min(15).max(600).optional(),
  lock_type: LeaseLockTypeSchema.optional(),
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
  reason: z.enum(['CONTENTION', 'INVALID_PATH', 'TASK_CONFLICT', 'SWARM_HALTED']),
  conflicts: z.array(LeaseConflictSchema),
  suggested_task_id: z.string().nullable().optional(),
  negotiation_hint: z.string().optional(),
});

export const LeaseExpiredPayloadSchema = z.object({
  lease_ids: z.array(z.string()),
  paths: z.array(z.string()),
  handle: SwarmHandleSchema,
  reason: z.enum(['EXPIRED_BY_ALARM', 'BROKEN_DEADLOCK', 'AGENT_DISCONNECTED']),
  broken_by: z.string().nullable().optional(),
});

export const LeaseReleasePayloadSchema = z.object({
  handle: SwarmHandleSchema,
  paths: z.array(z.string()).optional(),
  lease_ids: z.array(z.string()).optional(),
  release_all: z.boolean().optional(),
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
  action: z.enum(['claim', 'release']),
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
  story_points: z.number().int().nonnegative().optional(),
  write_scope: z.array(z.string()),
  unblocked_by_task_id: z.string().nullable().optional(),
  unblocked_reason: z.enum([
    'DEPS_MERGED',
    'CONTRACTS_FROZEN',
    'WRITE_SCOPE_CLEARED',
    'DEADLOCK_BROKEN',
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
  ci_failure_count: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});

export const ParkWaitPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  task_token: z.string().optional(),
  wait_for_tags: z.array(z.string().min(1)).min(1),
  last_read_seq: z.number().int().nonnegative(),
  timeout_sec: z.number().int().min(5).max(3600),
});

export const WakeSignalPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  task_token: z.string().optional(),
  matched_tag: z.string().min(1),
  trigger_seq: z.number().int().nonnegative(),
  head_seq: z.number().int().nonnegative(),
  delta: z.array(BoardMessageSchema),
  estimated_tokens: z.number().int().nonnegative().max(400),
  parked_duration_ms: z.number().int().nonnegative(),
  timed_out: z.boolean().optional(),
});

export const ConflictReportPayloadSchema = z.object({
  handle: SwarmHandleSchema,
  source_ref: z.string().min(1),
  target_ref: z.string().min(1),
  other_handle: SwarmHandleSchema.nullable().optional(),
  other_task_id: z.string().nullable().optional(),
  status: z.enum(['clean', 'conflict']),
  conflicting_paths: z.array(z.string()),
  hunk_previews: z.array(HunkPreviewSchema).optional(),
  checked_at_ms: TimestampMsSchema,
});

export const ConflictAlertPayloadSchema = z.object({
  alert_id: z.string().min(1),
  severity: z.enum(['warn', 'critical']),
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
    'opened',
    'ci_pending',
    'ci_green',
    'ci_failed',
    'review_requested',
    'changes_requested',
    'approved',
    'merged',
    'closed',
  ]),
  ci_status: z.enum(['pending', 'success', 'failure', 'neutral']).optional(),
  ci_failure_count: z.number().int().nonnegative().optional(),
  review_verdict: z.enum(['pending', 'approve', 'request_changes']).optional(),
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
  detector: z.literal('@monitor'),
  cause: z.enum([
    'STALE_LEASE_EVICTED',
    'CIRCULAR_DEADLOCK_BROKEN',
    'TOTAL_SWARM_STALL',
    'CI_RETRY_ROLLBACK',
  ]),
  affected_handles: z.array(SwarmHandleSchema),
  freed_paths: z.array(z.string()).optional(),
  blocking_task_ids: z.array(z.string()).optional(),
  cycle_handles: z.array(SwarmHandleSchema).optional(),
  ci_failure_count: z.number().int().nonnegative().optional(),
  action_taken: z.string().min(1).max(400),
  board_seq: z.number().int().min(1).optional(),
  detected_at_ms: TimestampMsSchema,
});

export const RetroSnapshotPayloadSchema = z.object({
  sprint_id: z.string().min(1),
  sprint_name: z.string().min(1),
  status: z.literal('closed'),
  total_story_points: z.number().int().nonnegative(),
  completed_story_points: z.number().int().nonnegative(),
  tasks_merged: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  parallelism_ratio_pct: z.number().min(0).max(100).optional(),
  conflict_avoidance_rate_pct: z.number().min(0).max(100).optional(),
  median_pr_cycle_time_ms: z.number().int().nonnegative().optional(),
  gotchas_compacted: z.number().int().nonnegative().optional(),
  board_seq: z.number().int().min(1).optional(),
  closed_at_ms: TimestampMsSchema,
});

export const RoomSnapshotPayloadSchema = z.object({
  repo: RepoSlugSchema,
  swarm_halted: z.boolean(),
  sprint: SprintSummarySchema.nullable().optional(),
  agent_presence: z.array(AgentPresenceRecordSchema),
  board_messages: z.array(BoardMessageSchema),
  head_seq: z.number().int().nonnegative(),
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
  details: z.record(z.unknown()).optional(),
});

const BaseEnvelope = {
  id: z.string().min(1),
  ts: TimestampMsSchema,
  repo: RepoSlugSchema,
  sender_id: z.string().min(1),
};

export const EnvelopeSchema = z.discriminatedUnion('type', [
  z.object({ ...BaseEnvelope, type: z.literal('AGENT_JOIN'), payload: AgentJoinPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('AGENT_PRESENCE'), payload: AgentPresencePayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('BOARD_POST'), payload: BoardPostPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('BOARD_DELTA'), payload: BoardDeltaPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_REQUEST'), payload: LeaseRequestPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_GRANTED'), payload: LeaseGrantedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_DENIED'), payload: LeaseDeniedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_EXPIRED'), payload: LeaseExpiredPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_RELEASE'), payload: LeaseReleasePayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('LEASE_YIELD'), payload: LeaseYieldPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('SYMBOL_CLAIM'), payload: SymbolClaimPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('TASK_CLAIMED'), payload: TaskClaimedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('TASK_UNBLOCKED'), payload: TaskUnblockedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('TASK_UPDATED'), payload: TaskUpdatedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('PARK_WAIT'), payload: ParkWaitPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('WAKE_SIGNAL'), payload: WakeSignalPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('CONFLICT_REPORT'), payload: ConflictReportPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('CONFLICT_ALERT'), payload: ConflictAlertPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('CONTRACT_FROZEN'), payload: ContractFrozenPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('PR_STATE_CHANGED'), payload: PRStateChangedPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('MERGE_RIPPLE'), payload: MergeRipplePayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('STALL_ALERT'), payload: StallAlertPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('RETRO_SNAPSHOT'), payload: RetroSnapshotPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('ROOM_SNAPSHOT'), payload: RoomSnapshotPayloadSchema }),
  z.object({ ...BaseEnvelope, type: z.literal('ERROR'), payload: ErrorPayloadSchema }),
]);
export type WireEnvelope = z.infer<typeof EnvelopeSchema>;

/* ---------- 100% Read-Only Dashboard GET API Schemas (CONTRACT_NOTES §4.1 & §4.3) ---------- */

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  service: z.string(),
  version: z.string(),
  swarm_halted: z.boolean(),
  ts: TimestampMsSchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const BoardReplayResponseSchema = z.object({
  repo: RepoSlugSchema,
  head_seq: z.number().int().nonnegative(),
  since_seq: z.number().int().nonnegative(),
  messages: z.array(BoardMessageSchema),
  has_more: z.boolean(),
  next_since_seq: z.number().int().nonnegative(),
});
export type BoardReplayResponse = z.infer<typeof BoardReplayResponseSchema>;

export const BurndownPointSchema = z.object({
  date: z.string(),
  ts_ms: TimestampMsSchema,
  ideal_remaining_sp: z.number(),
  actual_remaining_sp: z.number(),
});
export type BurndownPoint = z.infer<typeof BurndownPointSchema>;

export const BurnupPointSchema = z.object({
  date: z.string(),
  ts_ms: TimestampMsSchema,
  total_scope_sp: z.number(),
  completed_sp: z.number(),
});
export type BurnupPoint = z.infer<typeof BurnupPointSchema>;

export const CfdPointSchema = z.object({
  ts_ms: TimestampMsSchema,
  label: z.string(),
  backlog: z.number().nonnegative(),
  ready: z.number().nonnegative(),
  in_progress: z.number().nonnegative(),
  in_review: z.number().nonnegative(),
  merged: z.number().nonnegative(),
});
export type CfdPoint = z.infer<typeof CfdPointSchema>;

export const VelocityPointSchema = z.object({
  sprint_id: z.string(),
  sprint_name: z.string(),
  committed_sp: z.number().nonnegative(),
  completed_sp: z.number().nonnegative(),
  median_lead_time_ms: z.number().nonnegative(),
});
export type VelocityPoint = z.infer<typeof VelocityPointSchema>;

export const LeadTimePointSchema = z.object({
  task_id: z.string(),
  title: z.string(),
  category: z.string(),
  story_points: z.number().nonnegative(),
  lead_time_ms: z.number().nonnegative(),
  pr_cycle_time_ms: z.number().nonnegative(),
  merged_at_ms: TimestampMsSchema,
});
export type LeadTimePoint = z.infer<typeof LeadTimePointSchema>;

export const AnalyticsKpisSchema = z.object({
  parallelism_ratio_pct: z.number().min(0).max(100),
  pr_cycle_time_median_ms: z.number().nonnegative(),
  conflict_avoidance_rate_pct: z.number().min(0).max(100),
  rework_churn_rate_pct: z.number().min(0).max(100),
  first_pass_ci_green_rate_pct: z.number().min(0).max(100),
  total_story_points: z.number().nonnegative(),
  completed_story_points: z.number().nonnegative(),
  total_tokens: z.number().nonnegative(),
  tokens_per_story_point: z.number().nonnegative(),
  active_time_pct: z.number().min(0).max(100),
  parked_zero_token_pct: z.number().min(0).max(100),
});
export type AnalyticsKpis = z.infer<typeof AnalyticsKpisSchema>;

export const ModelRoiRowSchema = z.object({
  agent_runtime: AgentRuntimeSchema,
  model_family: ModelFamilySchema,
  category: z.string(),
  tasks_merged: z.number().int().nonnegative(),
  story_points: z.number().nonnegative(),
  tokens_used: z.number().nonnegative(),
  tokens_per_sp: z.number().nonnegative(),
  first_pass_ci_green_pct: z.number().min(0).max(100),
  first_review_verifier_approval_pct: z.number().min(0).max(100),
  avg_rework_cycles: z.number().nonnegative(),
  active_ms: z.number().nonnegative(),
  parked_ms: z.number().nonnegative(),
});
export type ModelRoiRow = z.infer<typeof ModelRoiRowSchema>;

export const AnalyticsResponseSchema = z.object({
  repo: RepoSlugSchema,
  sprint_id: z.string().nullable().optional(),
  burndown: z.array(BurndownPointSchema),
  burnup: z.array(BurnupPointSchema),
  cfd: z.array(CfdPointSchema),
  velocity_history: z.array(VelocityPointSchema),
  lead_time_history: z.array(LeadTimePointSchema),
  kpis: AnalyticsKpisSchema,
  model_roi: z.array(ModelRoiRowSchema),
});
export type AnalyticsResponse = z.infer<typeof AnalyticsResponseSchema>;

export const GotchasResponseSchema = z.object({
  repo: RepoSlugSchema,
  total: z.number().int().nonnegative(),
  gotchas: z.array(GotchaRecordSchema),
});
export type GotchasResponse = z.infer<typeof GotchasResponseSchema>;

export const ApiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    request_id: z.string().nullable().optional(),
    details: z.record(z.unknown()).optional(),
  }),
});
