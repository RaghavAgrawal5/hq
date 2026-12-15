import { DurableObject } from "cloudflare:workers";
import {
  assignSwarmHandle,
  checkTaskUnblockable,
  countWords,
  DagTaskInput,
  evaluateContractRfcConsensus,
  evaluateTaskReadiness,
  ExistingSwarmMember,
  findCircularWaitDeadlock,
  LeaseWaitEdge,
  matchGlob,
  ReviewerCandidate,
  selectCrossModelReviewer,
} from "./dag";
import {
  AgentPresenceRecord,
  AgentRuntime,
  AgentState,
  BoardMessage,
  BoardMessageKind,
  BoardMessageRefs,
  ConflictMatrixEntry,
  ContractRFCRecord,
  Envelope,
  EnvelopeSchema,
  Env,
  HunkPreview,
  isSwarmHalted,
  LeaseConflict,
  LeaseLockType,
  LeaseRecord,
  LeaseState,
  makeEnvelope,
  MentionTarget,
  ModelFamily,
  packBoardDelta,
  RoomSnapshotPayload,
  sanitizeRepoPath,
  Severity,
  SprintSummary,
  SwarmHandle,
  SwarmRole,
  SymbolClaimRecord,
  TaskRecord,
  TaskStatus,
  WaitGraphEdge,
  WorkerHandle,
} from "./types";

const TEXT_DECODER = new TextDecoder();
const DEFAULT_LEASE_TTL_SECONDS = 90;
const DEADLOCK_THRESHOLD_MS = 30_000;
const TOTAL_STALL_THRESHOLD_MS = 300_000;
const MONITOR_INTERVAL_MS = 120_000;
const MAX_BOARD_SUMMARY_CHARS = 140;
const MAX_BOARD_BODY_CHARS = 900;
const MAX_BOARD_BODY_WORDS = 160;
const MAX_SNAPSHOT_BOARD_MESSAGES = 100;
const CI_ROLLBACK_THRESHOLD = 3;

interface SocketAttachment {
  role: "agent" | "observer";
  handle: SwarmHandle | null;
  device_id: string | null;
  user_login: string | null;
  repo: string;
  /** Set once this socket completed AGENT_JOIN (handle was assigned, not just claimed at connect). */
  joined?: boolean;
}

type BoardMessageRow = {
  seq: number;
  sprint_id: string | null;
  thread_id: string;
  author_handle: string;
  mentions_json: string;
  kind: string;
  summary: string;
  body: string;
  refs_json: string;
  created_at_ms: number;
};

type AgentPresenceRow = {
  handle: string;
  agent_runtime: string;
  model_family: string;
  model_name: string;
  device_id: string;
  role: string;
  state: string;
  active_task_id: string | null;
  active_branch: string | null;
  last_read_seq: number;
  waiting_on: string;
  lines_added: number;
  lines_deleted: number;
  tokens_used: number;
  active_ms: number;
  parked_ms: number;
  parked_since_ms: number | null;
  last_activity_ms: number;
};

type LeaseRow = {
  lease_id: string;
  path: string;
  handle: string;
  device_id: string;
  task_id: string | null;
  intent: string;
  lock_type: string;
  state: string;
  acquired_at_ms: number;
  renewed_at_ms: number;
  expires_at_ms: number;
};

type LeaseWaiterRow = {
  waiter_handle: string;
  holder_handle: string;
  path: string;
  task_id: string | null;
  since_ms: number;
};

type SymbolClaimRow = {
  claim_id: string;
  file_path: string;
  symbol_name: string;
  symbol_kind: string;
  handle: string;
  task_id: string | null;
  expires_at_ms: number;
};

type ActiveTaskRow = {
  task_id: string;
  sprint_id: string;
  title: string;
  description: string;
  category: string;
  story_points: number;
  priority: number;
  status: string;
  write_scope_json: string;
  read_only_contracts_json: string;
  depends_on_json: string;
  dod_json: string;
  assignee_handle: string | null;
  reviewer_handle: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  ci_status: string;
  ci_failure_count: number;
  review_verdict: string;
  rework_cycles: number;
  conflict_warnings_count: number;
  tokens_used: number;
  claimed_at_ms: number | null;
  pr_opened_at_ms: number | null;
  updated_at_ms: number;
  first_pass_ci_green: number;
  changed_files_json: string;
};

type ConflictMatrixRow = {
  pair_key: string;
  source_ref: string;
  target_ref: string;
  source_handle: string | null;
  target_handle: string | null;
  status: string;
  conflicting_paths_json: string;
  hunk_previews_json: string;
  checked_at_ms: number;
};

type ContractRfcRow = {
  rfc_id: string;
  sprint_id: string | null;
  proposer_handle: string;
  files_json: string;
  unified_diff: string;
  rationale: string;
  status: string;
  votes_for_json: string;
  votes_against_json: string;
  votes_required: number;
  contract_base_sha: string | null;
  created_at_ms: number;
  updated_at_ms: number;
};

interface ParkMeta {
  task_token?: string;
  timeout_at_ms: number;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function deriveModuleFromPath(scopePath: string): string {
  const clean = scopePath.replace(/\\/g, "/").replace(/^\.?\//, "");
  const first = clean.split("/")[0]?.toLowerCase() ?? "root";
  return first.replace(/[^a-z0-9_-]/g, "") || "root";
}

function parseReviewerTrailer(body: string): {
  handle?: SwarmHandle;
  model_family?: ModelFamily;
} {
  const match = body.match(
    /MeshHQ-Reviewer:\s*(@(?:builder-a|builder-b|verifier))(?:\s*\((anthropic|openai|google)\))?/i
  );
  if (!match) return {};
  return {
    handle: match[1]!.toLowerCase() as SwarmHandle,
    model_family: match[2]
      ? (match[2].toLowerCase() as ModelFamily)
      : undefined,
  };
}

function extractTaskIdFromBranchOrText(
  branch: string,
  title: string,
  body: string
): string | null {
  const branchMatch = branch.match(
    /^agent\/[^/]+\/([A-Za-z]+-\d+|[A-Za-z0-9_]+)(?:-|$)/
  );
  if (branchMatch?.[1]) return branchMatch[1];

  const tagMatch = `${title}\n${body}`.match(/\[([A-Za-z]+-\d+)\]/);
  if (tagMatch?.[1]) return tagMatch[1];

  const metaMatch = body.match(/MeshHQ-Task:\s*([A-Za-z0-9._-]+)/i);
  if (metaMatch?.[1]) return metaMatch[1];

  return null;
}

function isWorkerHandle(h: string | null | undefined): h is WorkerHandle {
  return h === "@builder-a" || h === "@builder-b" || h === "@verifier";
}

export class SprintRoomDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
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
        updated_at_ms INTEGER NOT NULL,
        first_pass_ci_green INTEGER NOT NULL DEFAULT 1,
        changed_files_json TEXT NOT NULL DEFAULT '[]'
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
    `);
  }

  // ==========================================================================
  // Room Metadata Helpers
  // ==========================================================================

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>(`SELECT value FROM room_meta WHERE key = ?`, key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO room_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value
    );
  }

  private deleteMeta(key: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM room_meta WHERE key = ?`, key);
  }

  private getRepo(fallback = "meshhq/meshhq"): string {
    return this.getMeta("repo") ?? fallback;
  }

  private setRepo(repo: string): void {
    if (repo) this.setMeta("repo", repo);
  }

  private getSprint(): SprintSummary | null {
    return safeParseJson<SprintSummary | null>(this.getMeta("sprint_json"), null);
  }

  private setSprint(sprint: SprintSummary): void {
    this.setMeta("sprint_json", JSON.stringify(sprint));
  }

  private getContractPaths(): string[] {
    return safeParseJson<string[]>(this.getMeta("contract_paths_json"), []);
  }

  private getDefaultBranch(): string {
    return this.getMeta("default_branch") ?? "main";
  }

  private getRequireCrossModelReview(): boolean {
    const raw = this.getMeta("require_cross_model_review");
    return raw === null ? true : raw !== "false";
  }

  private isSprintActive(): boolean {
    const s = this.getSprint();
    return s !== null && s.status !== "closed";
  }

  private getHeadSeq(): number {
    const row = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>(
        `SELECT MAX(seq) AS max_seq FROM board_messages`
      )
      .toArray()[0];
    return row?.max_seq ?? 0;
  }

  private getParkMeta(handle: string): ParkMeta | null {
    return safeParseJson<ParkMeta | null>(this.getMeta(`park:${handle}`), null);
  }

  private setParkMeta(handle: string, meta: ParkMeta): void {
    this.setMeta(`park:${handle}`, JSON.stringify(meta));
  }

  private clearParkMeta(handle: string): void {
    this.deleteMeta(`park:${handle}`);
  }

  // ==========================================================================
  // WebSocket Broadcast & Zero-Token Parked-Agent Suppression
  // ==========================================================================

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    const raw = ws.deserializeAttachment();
    if (!raw || typeof raw !== "object") return null;
    return raw as SocketAttachment;
  }

  private getParkedHandlesSet(): Set<string> {
    const rows = this.ctx.storage.sql
      .exec<{ handle: string }>(
        `SELECT handle FROM agent_presence WHERE state = 'parked_waiting'`
      )
      .toArray();
    return new Set(rows.map((r) => r.handle));
  }

  private sendEnvelope(ws: WebSocket, envelope: Envelope): boolean {
    try {
      ws.send(JSON.stringify(envelope));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Broadcasts an envelope to all read-only observers and ACTIVE/REVIEWING agents.
   * STRICT V2 ZERO-TOKEN INVARIANT: NEVER pushes broadcast frames to sockets whose
   * attached handle is currently `parked_waiting`! Parked agents ONLY receive a
   * targeted `WAKE_SIGNAL` once a matching tag/mention wakes them.
   */
  private broadcastEnvelope(
    envelope: Envelope,
    options: { exclude?: WebSocket; includeParked?: boolean } = {}
  ): number {
    const parked = options.includeParked
      ? new Set<string>()
      : this.getParkedHandlesSet();
    const serialized = JSON.stringify(envelope);
    let sent = 0;

    for (const ws of this.ctx.getWebSockets()) {
      if (options.exclude && ws === options.exclude) continue;
      const att = this.getAttachment(ws);
      if (att?.role === "agent" && att.handle && parked.has(att.handle)) {
        continue;
      }
      try {
        ws.send(serialized);
        sent++;
      } catch {
        // Ignore stale socket
      }
    }
    return sent;
  }

  private sendToHandle(handle: SwarmHandle, envelope: Envelope): number {
    const serialized = JSON.stringify(envelope);
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att?.role === "agent" && att.handle === handle) {
        try {
          ws.send(serialized);
          sent++;
        } catch {
          // ignore stale socket
        }
      }
    }
    return sent;
  }

  // ==========================================================================
  // Row Serializers
  // ==========================================================================

  private rowToBoardMessage(row: BoardMessageRow): BoardMessage {
    const refs = safeParseJson<BoardMessageRefs>(row.refs_json, {});
    return {
      seq: row.seq,
      sprint_id: row.sprint_id,
      thread_id: row.thread_id,
      author_handle: row.author_handle as SwarmHandle,
      mentions: safeParseJson<MentionTarget[]>(row.mentions_json, []),
      kind: row.kind as BoardMessageKind,
      summary: row.summary,
      body: row.body,
      refs: Object.keys(refs).length > 0 ? refs : undefined,
      scrubbed: true,
      created_at_ms: row.created_at_ms,
    };
  }

  private rowToPresence(row: AgentPresenceRow): AgentPresenceRecord {
    return {
      handle: row.handle as SwarmHandle,
      agent_runtime: row.agent_runtime as AgentRuntime,
      model_family: row.model_family as ModelFamily,
      model_name: row.model_name || undefined,
      device_id: row.device_id,
      role: row.role as SwarmRole,
      state: row.state as AgentState,
      active_task_id: row.active_task_id,
      active_branch: row.active_branch,
      last_read_seq: row.last_read_seq,
      waiting_on: safeParseJson<string[]>(row.waiting_on, []),
      lines_added: row.lines_added,
      lines_deleted: row.lines_deleted,
      tokens_used: row.tokens_used,
      active_ms: row.active_ms,
      parked_ms: row.parked_ms,
      last_activity_ms: row.last_activity_ms,
    };
  }

  private rowToLease(row: LeaseRow): LeaseRecord {
    return {
      lease_id: row.lease_id,
      path: row.path,
      handle: row.handle as SwarmHandle,
      device_id: row.device_id,
      task_id: row.task_id,
      intent: row.intent,
      lock_type: row.lock_type as LeaseLockType,
      state: row.state as LeaseState,
      acquired_at_ms: row.acquired_at_ms,
      renewed_at_ms: row.renewed_at_ms,
      expires_at_ms: row.expires_at_ms,
    };
  }

  private rowToSymbolClaim(row: SymbolClaimRow): SymbolClaimRecord {
    return {
      claim_id: row.claim_id,
      file_path: row.file_path,
      symbol_name: row.symbol_name,
      symbol_kind: row.symbol_kind,
      handle: row.handle as SwarmHandle,
      task_id: row.task_id,
      expires_at_ms: row.expires_at_ms,
    };
  }

  private rowToTask(row: ActiveTaskRow): TaskRecord {
    return {
      task_id: row.task_id,
      sprint_id: row.sprint_id,
      title: row.title,
      description: row.description,
      category: row.category,
      story_points: row.story_points,
      priority: row.priority,
      status: row.status as TaskStatus,
      write_scope: safeParseJson<string[]>(row.write_scope_json, []),
      read_only_contracts: safeParseJson<string[]>(row.read_only_contracts_json, []),
      depends_on: safeParseJson<string[]>(row.depends_on_json, []),
      definition_of_done: safeParseJson<string[]>(row.dod_json, []),
      assignee_handle: row.assignee_handle as SwarmHandle | null,
      reviewer_handle: row.reviewer_handle as SwarmHandle | null,
      branch: row.branch,
      pr_number: row.pr_number,
      pr_url: row.pr_url,
      ci_status: row.ci_status as "pending" | "success" | "failure" | "neutral",
      ci_failure_count: row.ci_failure_count,
      review_verdict: row.review_verdict as
        | "pending"
        | "approve"
        | "request_changes",
      claimed_at_ms: row.claimed_at_ms,
      updated_at_ms: row.updated_at_ms,
    };
  }

  private rowToRfc(row: ContractRfcRow): ContractRFCRecord {
    return {
      rfc_id: row.rfc_id,
      sprint_id: row.sprint_id,
      proposer_handle: row.proposer_handle as SwarmHandle,
      files: safeParseJson<string[]>(row.files_json, []),
      unified_diff: row.unified_diff,
      rationale: row.rationale,
      status: row.status as "open" | "frozen" | "rejected",
      votes_for: safeParseJson<SwarmHandle[]>(row.votes_for_json, []),
      votes_against: safeParseJson<SwarmHandle[]>(row.votes_against_json, []),
      votes_required: row.votes_required,
      contract_base_sha: row.contract_base_sha,
      created_at_ms: row.created_at_ms,
      updated_at_ms: row.updated_at_ms,
    };
  }

  private getAllTaskRows(): ActiveTaskRow[] {
    return this.ctx.storage.sql
      .exec<ActiveTaskRow>(
        `SELECT * FROM active_tasks ORDER BY priority ASC, task_id ASC`
      )
      .toArray();
  }

  private getAllPresenceRows(): AgentPresenceRow[] {
    return this.ctx.storage.sql
      .exec<AgentPresenceRow>(`SELECT * FROM agent_presence ORDER BY handle ASC`)
      .toArray();
  }

  private buildSnapshot(): RoomSnapshotPayload {
    const now = Date.now();
    const leaseRows = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT * FROM leases WHERE expires_at_ms > ? ORDER BY acquired_at_ms ASC`,
        now
      )
      .toArray();

    const boardRows = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM (
           SELECT * FROM board_messages ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
        MAX_SNAPSHOT_BOARD_MESSAGES
      )
      .toArray();

    const symbolClaims = this.ctx.storage.sql
      .exec<SymbolClaimRow>(
        `SELECT * FROM symbol_claims WHERE expires_at_ms > ? ORDER BY file_path ASC`,
        now
      )
      .toArray()
      .map((r) => this.rowToSymbolClaim(r));

    const conflictMatrix: ConflictMatrixEntry[] = this.ctx.storage.sql
      .exec<ConflictMatrixRow>(
        `SELECT * FROM conflict_matrix ORDER BY checked_at_ms DESC`
      )
      .toArray()
      .map((r) => ({
        pair_key: r.pair_key,
        source_ref: r.source_ref,
        target_ref: r.target_ref,
        source_handle: r.source_handle as SwarmHandle | null,
        target_handle: r.target_handle as SwarmHandle | null,
        status: r.status as "clean" | "conflict",
        conflicting_paths: safeParseJson<string[]>(r.conflicting_paths_json, []),
        hunk_previews: safeParseJson<HunkPreview[]>(r.hunk_previews_json, []),
        checked_at_ms: r.checked_at_ms,
      }));

    const waitGraph: WaitGraphEdge[] = this.ctx.storage.sql
      .exec<LeaseWaiterRow>(
        `SELECT * FROM lease_waiters ORDER BY since_ms ASC`
      )
      .toArray()
      .map((w) => ({
        waiter_handle: w.waiter_handle as SwarmHandle,
        holder_handle: w.holder_handle as SwarmHandle,
        path: w.path,
        task_id: w.task_id,
        since_ms: w.since_ms,
      }));

    const activeRfcs = this.ctx.storage.sql
      .exec<ContractRfcRow>(
        `SELECT * FROM contract_rfcs ORDER BY created_at_ms DESC`
      )
      .toArray()
      .map((r) => this.rowToRfc(r));

    return {
      repo: this.getRepo(),
      swarm_halted: isSwarmHalted(this.env),
      sprint: this.getSprint(),
      agent_presence: this.getAllPresenceRows().map((r) => this.rowToPresence(r)),
      board_messages: boardRows.map((r) => this.rowToBoardMessage(r)),
      head_seq: this.getHeadSeq(),
      leases: leaseRows.map((r) => this.rowToLease(r)),
      symbol_claims: symbolClaims,
      active_tasks: this.getAllTaskRows().map((r) => this.rowToTask(r)),
      conflict_matrix: conflictMatrix,
      wait_graph: waitGraph,
      active_rfcs: activeRfcs,
      snapshot_ts_ms: now,
    };
  }

  private computeCfdSnapshot(sprintId: string): {
    repo: string;
    sprint_id: string;
    snapshot_ts_ms: number;
    backlog_count: number;
    ready_count: number;
    in_progress_count: number;
    in_review_count: number;
    merged_count: number;
    active_agents_count: number;
    parked_agents_count: number;
    parallel_unblocked: number;
    total_sp: number;
    completed_sp: number;
  } {
    const tasks = this.getAllTaskRows().filter((t) => t.sprint_id === sprintId);
    let backlog = 0;
    let ready = 0;
    let inProgress = 0;
    let inReview = 0;
    let merged = 0;
    let totalSp = 0;
    let completedSp = 0;

    for (const t of tasks) {
      totalSp += t.story_points;
      switch (t.status) {
        case "backlog":
        case "blocked":
          backlog++;
          break;
        case "ready":
          ready++;
          break;
        case "in_progress":
          inProgress++;
          break;
        case "in_review":
          inReview++;
          break;
        case "merged":
          merged++;
          completedSp += t.story_points;
          break;
      }
    }

    const presence = this.getAllPresenceRows();
    const activeAgents = presence.filter(
      (a) => a.state === "active" || a.state === "reviewing"
    ).length;
    const parkedAgents = presence.filter((a) => a.state === "parked_waiting").length;
    const onlineAgents = activeAgents + parkedAgents;
    const parallelUnblocked = inProgress + ready >= 2 && onlineAgents >= 2 ? 1 : 0;

    return {
      repo: this.getRepo(),
      sprint_id: sprintId,
      snapshot_ts_ms: Date.now(),
      backlog_count: backlog,
      ready_count: ready,
      in_progress_count: inProgress,
      in_review_count: inReview,
      merged_count: merged,
      active_agents_count: activeAgents,
      parked_agents_count: parkedAgents,
      parallel_unblocked: parallelUnblocked,
      total_sp: totalSp,
      completed_sp: completedSp,
    };
  }

  // ==========================================================================
  // Shared Chronological Board Writer & Parked-Agent Wake Router
  // ==========================================================================

  private appendBoardMessage(params: {
    sprint_id?: string | null;
    thread_id: string;
    author_handle: SwarmHandle;
    mentions: MentionTarget[];
    kind: BoardMessageKind;
    summary: string;
    body: string;
    refs?: BoardMessageRefs;
    created_at_ms?: number;
  }): BoardMessage {
    const now = params.created_at_ms ?? Date.now();
    const sprintId =
      params.sprint_id !== undefined
        ? params.sprint_id
        : (this.getSprint()?.sprint_id ?? null);
    const summary =
      params.summary.length > MAX_BOARD_SUMMARY_CHARS
        ? `${params.summary.slice(0, MAX_BOARD_SUMMARY_CHARS - 3)}...`
        : params.summary;
    const body =
      params.body.length > MAX_BOARD_BODY_CHARS
        ? `${params.body.slice(0, MAX_BOARD_BODY_CHARS - 3)}...`
        : params.body;
    const refsJson = JSON.stringify(params.refs ?? {});

    this.ctx.storage.sql.exec(
      `INSERT INTO board_messages (
        sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sprintId,
      params.thread_id,
      params.author_handle,
      JSON.stringify(params.mentions),
      params.kind,
      summary,
      body,
      refsJson,
      now
    );

    const inserted = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM board_messages ORDER BY seq DESC LIMIT 1`
      )
      .toArray()[0]!;

    return this.rowToBoardMessage(inserted);
  }

  private buildEventTagSet(params: {
    mentions?: readonly string[];
    kind?: string;
    thread_id?: string;
    refs?: BoardMessageRefs;
    extra_tags?: readonly string[];
  }): Set<string> {
    const tags = new Set<string>();
    for (const m of params.mentions ?? []) tags.add(m);
    if (params.kind) tags.add(params.kind);
    if (params.thread_id) tags.add(params.thread_id);
    if (params.refs?.outcome) tags.add(params.refs.outcome);
    if (params.refs?.task_id) tags.add(params.refs.task_id);
    if (params.refs?.pr_number) tags.add(`pr:${params.refs.pr_number}`);
    if (params.refs?.rfc_id) tags.add(params.refs.rfc_id);
    if (params.refs?.target_handle) tags.add(params.refs.target_handle);
    for (const t of params.extra_tags ?? []) tags.add(t);
    return tags;
  }

  private wakeSingleParkedAgent(
    row: AgentPresenceRow,
    matchedTag: string,
    triggerSeq: number,
    nowMs: number,
    timedOut = false
  ): void {
    const handle = row.handle as SwarmHandle;
    const parkedDurationMs = Math.max(0, nowMs - (row.parked_since_ms ?? nowMs));
    const headSeq = this.getHeadSeq();

    const unreadRows = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM board_messages WHERE seq > ? ORDER BY seq ASC`,
        row.last_read_seq
      )
      .toArray();
    const unreadMessages = unreadRows.map((r) => this.rowToBoardMessage(r));
    const packed = packBoardDelta(unreadMessages, 400);
    const nextReadSeq =
      packed.messages.length > 0
        ? packed.messages[packed.messages.length - 1]!.seq
        : headSeq;

    const parkMeta = this.getParkMeta(handle);
    this.clearParkMeta(handle);

    this.ctx.storage.sql.exec(
      `UPDATE agent_presence
       SET state = 'active',
           waiting_on = '[]',
           last_read_seq = ?,
           parked_ms = parked_ms + ?,
           parked_since_ms = NULL,
           last_activity_ms = ?
       WHERE handle = ?`,
      Math.max(row.last_read_seq, nextReadSeq),
      parkedDurationMs,
      nowMs,
      handle
    );

    const repo = this.getRepo();
    this.sendToHandle(
      handle,
      makeEnvelope(
        "WAKE_SIGNAL",
        repo,
        "@monitor",
        {
          handle,
          task_token: parkMeta?.task_token,
          matched_tag: matchedTag,
          trigger_seq: triggerSeq,
          head_seq: headSeq,
          delta: packed.messages,
          estimated_tokens: packed.estimated_tokens,
          parked_duration_ms: parkedDurationMs,
          timed_out: timedOut,
        },
        nowMs
      )
    );

    const updated = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        handle
      )
      .toArray()[0];
    if (updated) {
      this.broadcastEnvelope(
        makeEnvelope(
          "AGENT_PRESENCE",
          repo,
          handle,
          {
            handle,
            agent_runtime: updated.agent_runtime as AgentRuntime,
            model_family: updated.model_family as ModelFamily,
            device_id: updated.device_id,
            role: updated.role as SwarmRole,
            state: "active",
            active_task_id: updated.active_task_id,
            active_branch: updated.active_branch,
            last_read_seq: updated.last_read_seq,
            waiting_on: [],
            lines_added: updated.lines_added,
            lines_deleted: updated.lines_deleted,
            tokens_used: updated.tokens_used,
            active_ms: updated.active_ms,
            parked_ms: updated.parked_ms,
            last_activity_ms: updated.last_activity_ms,
          },
          nowMs
        )
      );
    }
  }

  private wakeMatchingParkedAgents(params: {
    author_handle: SwarmHandle;
    mentions?: readonly string[];
    kind?: string;
    thread_id?: string;
    refs?: BoardMessageRefs;
    trigger_seq: number;
    extra_tags?: readonly string[];
    force_handles?: readonly SwarmHandle[];
    nowMs?: number;
  }): SwarmHandle[] {
    const now = params.nowMs ?? Date.now();
    const parkedRows = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE state = 'parked_waiting'`
      )
      .toArray();
    if (parkedRows.length === 0) return [];

    const eventTags = this.buildEventTagSet(params);
    const forceSet = new Set<string>(params.force_handles ?? []);
    const woken: SwarmHandle[] = [];

    for (const row of parkedRows) {
      const handle = row.handle as SwarmHandle;
      if (handle === params.author_handle && params.author_handle !== "@monitor") {
        continue;
      }

      const waitingOn = safeParseJson<string[]>(row.waiting_on, []);
      let matchedTag: string | null = null;

      if (forceSet.has(handle)) {
        matchedTag = params.kind ?? handle;
      } else {
        for (const tag of waitingOn) {
          if (eventTags.has(tag)) {
            matchedTag = tag;
            break;
          }
        }
        // Always wake on explicit @mention of this handle or @monitor STALL_ALERT to @all
        if (!matchedTag && params.mentions?.includes(handle)) {
          matchedTag = handle;
        }
        if (
          !matchedTag &&
          params.author_handle === "@monitor" &&
          params.mentions?.includes("@all")
        ) {
          matchedTag = "@all";
        }
      }

      if (matchedTag) {
        this.wakeSingleParkedAgent(row, matchedTag, params.trigger_seq, now, false);
        woken.push(handle);
      }
    }

    return woken;
  }

  // ==========================================================================
  // Deterministic Zero-Token @monitor DO Alarm Watchdog
  // ==========================================================================

  private async rescheduleAlarm(nowMs = Date.now()): Promise<void> {
    const candidates: number[] = [];

    // 1. Earliest lease or symbol claim expiration
    const expRow = this.ctx.storage.sql
      .exec<{ next_exp: number | null }>(`
        SELECT MIN(exp) AS next_exp FROM (
          SELECT expires_at_ms AS exp FROM leases
          UNION ALL
          SELECT expires_at_ms AS exp FROM symbol_claims
        )
      `)
      .toArray()[0];
    if (expRow?.next_exp !== null && expRow?.next_exp !== undefined) {
      candidates.push(expRow.next_exp);
    }

    // 2. Earliest circular wait deadlock check: schedule at exact maturity time
    //    (max since_ms of waiters + 30_000ms) whenever >= 2 wait edges exist so
    //    every edge in the cycle is guaranteed >= 30s old when alarm() fires!
    const waiterRows = this.ctx.storage.sql
      .exec<LeaseWaiterRow>(`SELECT * FROM lease_waiters`)
      .toArray();
    if (waiterRows.length >= 2) {
      const cycleCheck = findCircularWaitDeadlock(
        waiterRows.map((w) => ({
          waiter_handle: w.waiter_handle,
          holder_handle: w.holder_handle,
          path: w.path,
          lease_id: "",
          waiting_since_ms: w.since_ms,
        })),
        Number.MAX_SAFE_INTEGER,
        0
      );
      if (cycleCheck.detected) {
        const cycleSet = new Set(cycleCheck.cycle_handles);
        const cycleWaiters = waiterRows.filter(
          (w) => cycleSet.has(w.waiter_handle) && cycleSet.has(w.holder_handle)
        );
        const latestCycleEdge = Math.max(
          ...cycleWaiters.map((w) => w.since_ms)
        );
        candidates.push(Math.max(nowMs + 1, latestCycleEdge + DEADLOCK_THRESHOLD_MS));
      }
    }

    // 3. Parked agent timeout timers
    const parkedRows = this.ctx.storage.sql
      .exec<{ handle: string }>(
        `SELECT handle FROM agent_presence WHERE state = 'parked_waiting'`
      )
      .toArray();
    for (const p of parkedRows) {
      const pm = this.getParkMeta(p.handle);
      if (pm && Number.isFinite(pm.timeout_at_ms)) {
        candidates.push(pm.timeout_at_ms);
      }
    }

    // 4. Periodic 120s @monitor watchdog sweep ONLY while sprint is active (0 alarms when idle!)
    if (this.isSprintActive()) {
      const unfinished =
        this.ctx.storage.sql
          .exec<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM active_tasks WHERE status != 'merged'`
          )
          .toArray()[0]?.cnt ?? 0;

      if (unfinished > 0) {
        candidates.push(nowMs + MONITOR_INTERVAL_MS);

        const onlineAgents = this.ctx.storage.sql
          .exec<AgentPresenceRow>(
            `SELECT * FROM agent_presence WHERE state != 'offline'`
          )
          .toArray();
        if (onlineAgents.length > 0) {
          const latestActivity = Math.max(
            ...onlineAgents.map((a) => a.last_activity_ms)
          );
          const stallAt = latestActivity + TOTAL_STALL_THRESHOLD_MS;
          if (stallAt > nowMs) {
            candidates.push(stallAt);
          }
        }
      }
    }

    if (candidates.length === 0) {
      this.deleteMeta("scheduled_alarm_ms");
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const nextAlarm = Math.min(...candidates);
    this.setMeta("scheduled_alarm_ms", String(nextAlarm));
    await this.ctx.storage.setAlarm(nextAlarm);
  }

  private purgeExpiredLeasesSync(cutoffMs: number): Array<{
    handle: SwarmHandle;
    lease_ids: string[];
    paths: string[];
  }> {
    const expiredLeases = this.ctx.storage.sql
      .exec<LeaseRow>(
        `SELECT * FROM leases WHERE expires_at_ms <= ? ORDER BY acquired_at_ms ASC`,
        cutoffMs
      )
      .toArray();

    this.ctx.storage.sql.exec(
      `DELETE FROM leases WHERE expires_at_ms <= ?`,
      cutoffMs
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM symbol_claims WHERE expires_at_ms <= ?`,
      cutoffMs
    );

    const byHandle = new Map<SwarmHandle, { lease_ids: string[]; paths: string[] }>();
    for (const row of expiredLeases) {
      const h = row.handle as SwarmHandle;
      this.ctx.storage.sql.exec(
        `DELETE FROM lease_waiters WHERE holder_handle = ? AND path = ?`,
        h,
        row.path
      );
      let bucket = byHandle.get(h);
      if (!bucket) {
        bucket = { lease_ids: [], paths: [] };
        byHandle.set(h, bucket);
      }
      bucket.lease_ids.push(row.lease_id);
      bucket.paths.push(row.path);
    }

    return [...byHandle.entries()].map(([handle, data]) => ({
      handle,
      lease_ids: data.lease_ids,
      paths: data.paths,
    }));
  }

  private emitStallAlert(params: {
    cause:
      | "STALE_LEASE_EVICTED"
      | "CIRCULAR_DEADLOCK_BROKEN"
      | "TOTAL_SWARM_STALL"
      | "CI_RETRY_ROLLBACK";
    affected_handles: SwarmHandle[];
    mentions: MentionTarget[];
    thread_id: string;
    summary: string;
    body: string;
    action_taken: string;
    freed_paths?: string[];
    blocking_task_ids?: string[];
    cycle_handles?: SwarmHandle[];
    ci_failure_count?: number;
    outcome?: "DEADLOCK_BROKEN" | "STALE_LEASE_EVICTED" | "CI_ROLLBACK";
    force_wake_handles?: SwarmHandle[];
    nowMs: number;
  }): number {
    const repo = this.getRepo();
    const boardMsg = this.appendBoardMessage({
      thread_id: params.thread_id,
      author_handle: "@monitor",
      mentions: params.mentions,
      kind: "STALL_ALERT",
      summary: params.summary,
      body: params.body,
      refs: {
        ...(params.outcome ? { outcome: params.outcome } : {}),
        ...(params.freed_paths ? { paths: params.freed_paths } : {}),
        ...(params.blocking_task_ids?.[0]
          ? { task_id: params.blocking_task_ids[0] }
          : {}),
      },
      created_at_ms: params.nowMs,
    });

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", repo, "@monitor", boardMsg, params.nowMs)
    );

    this.broadcastEnvelope(
      makeEnvelope(
        "STALL_ALERT",
        repo,
        "@monitor",
        {
          alert_id: `stall_${crypto.randomUUID().slice(0, 12)}`,
          detector: "@monitor",
          cause: params.cause,
          affected_handles: params.affected_handles,
          freed_paths: params.freed_paths,
          blocking_task_ids: params.blocking_task_ids,
          cycle_handles: params.cycle_handles,
          ci_failure_count: params.ci_failure_count,
          action_taken: params.action_taken,
          board_seq: boardMsg.seq,
          detected_at_ms: params.nowMs,
        },
        params.nowMs
      )
    );

    this.wakeMatchingParkedAgents({
      author_handle: "@monitor",
      mentions: params.mentions,
      kind: "STALL_ALERT",
      thread_id: params.thread_id,
      refs: boardMsg.refs,
      trigger_seq: boardMsg.seq,
      force_handles: params.force_wake_handles,
      nowMs: params.nowMs,
    });

    return boardMsg.seq;
  }

  override async alarm(): Promise<void> {
    const scheduledRaw = this.getMeta("scheduled_alarm_ms");
    const scheduledMs = scheduledRaw ? Number.parseInt(scheduledRaw, 10) : 0;
    const effectiveNow = Math.max(
      Date.now(),
      Number.isFinite(scheduledMs) ? scheduledMs : 0
    );
    const repo = this.getRepo();

    // (a) Stale Lease Eviction (>90s TTL)
    const expiredGroups = this.ctx.storage.transactionSync(() =>
      this.purgeExpiredLeasesSync(effectiveNow)
    );
    for (const grp of expiredGroups) {
      this.broadcastEnvelope(
        makeEnvelope(
          "LEASE_EXPIRED",
          repo,
          "@monitor",
          {
            lease_ids: grp.lease_ids,
            paths: grp.paths,
            handle: grp.handle,
            reason: "EXPIRED_BY_ALARM",
            broken_by: "@monitor",
          },
          effectiveNow
        )
      );

      this.emitStallAlert({
        cause: "STALE_LEASE_EVICTED",
        affected_handles: [grp.handle],
        mentions: ["@all"],
        thread_id: "monitor:stale-leases",
        summary: `Evicted ${grp.paths.length} stale lease(s) from ${grp.handle}`,
        body: `@monitor evicted expired leases (${grp.paths.join(", ")}) held by ${grp.handle} past TTL. Paths are now free.`,
        action_taken: `Evicted expired leases on ${grp.paths.join(", ")}`,
        freed_paths: grp.paths,
        outcome: "STALE_LEASE_EVICTED",
        nowMs: effectiveNow,
      });
    }

    // (b) 2-node / 3-node Circular Wait Deadlock Breaker (>30s)
    const waiterRows = this.ctx.storage.sql
      .exec<LeaseWaiterRow>(`SELECT * FROM lease_waiters`)
      .toArray();
    if (waiterRows.length >= 2) {
      const activeLeases = this.ctx.storage.sql
        .exec<LeaseRow>(
          `SELECT * FROM leases WHERE expires_at_ms > ?`,
          effectiveNow
        )
        .toArray();
      const leaseByPath = new Map(activeLeases.map((l) => [l.path, l]));
      const tasksById = new Map(
        this.getAllTaskRows().map((t) => [t.task_id, t])
      );

      const edges: LeaseWaitEdge[] = [];
      for (const w of waiterRows) {
        const lease = leaseByPath.get(w.path);
        if (!lease || lease.handle !== w.holder_handle) {
          this.ctx.storage.sql.exec(
            `DELETE FROM lease_waiters WHERE waiter_handle = ? AND path = ?`,
            w.waiter_handle,
            w.path
          );
          continue;
        }
        const holderTask = lease.task_id
          ? tasksById.get(lease.task_id)
          : undefined;
        edges.push({
          waiter_handle: w.waiter_handle,
          holder_handle: w.holder_handle,
          path: w.path,
          lease_id: lease.lease_id,
          waiting_since_ms: w.since_ms,
          holder_task_priority: holderTask?.priority ?? 100,
          holder_claimed_at_ms: holderTask?.claimed_at_ms ?? 0,
          lease_acquired_at_ms: lease.acquired_at_ms,
        });
      }

      const deadlock = findCircularWaitDeadlock(
        edges,
        effectiveNow,
        DEADLOCK_THRESHOLD_MS
      );
      if (
        deadlock.detected &&
        deadlock.victim_holder_handle &&
        deadlock.victim_path &&
        deadlock.victim_lease_id &&
        deadlock.unblocked_waiter_handle
      ) {
        const victimHandle = deadlock.victim_holder_handle as SwarmHandle;
        const waiterHandle = deadlock.unblocked_waiter_handle as SwarmHandle;
        const cycleHandles = deadlock.cycle_handles as SwarmHandle[];
        const victimPath = deadlock.victim_path;
        const victimLeaseId = deadlock.victim_lease_id;

        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            `DELETE FROM leases WHERE lease_id = ?`,
            victimLeaseId
          );
          this.ctx.storage.sql.exec(
            `DELETE FROM symbol_claims WHERE file_path = ? AND handle = ?`,
            victimPath,
            victimHandle
          );
          this.ctx.storage.sql.exec(
            `DELETE FROM lease_waiters WHERE path = ?`,
            victimPath
          );
        });

        this.broadcastEnvelope(
          makeEnvelope(
            "LEASE_EXPIRED",
            repo,
            "@monitor",
            {
              lease_ids: [victimLeaseId],
              paths: [victimPath],
              handle: victimHandle,
              reason: "BROKEN_DEADLOCK",
              broken_by: "@monitor",
            },
            effectiveNow
          )
        );

        const uniqueAffected = [...new Set(cycleHandles)];
        this.emitStallAlert({
          cause: "CIRCULAR_DEADLOCK_BROKEN",
          affected_handles: uniqueAffected,
          mentions: [...uniqueAffected, "@all"],
          thread_id: "monitor:deadlock",
          summary: `Broke circular wait (${cycleHandles.join(" -> ")}); freed ${victimPath}`,
          body: `@monitor detected circular lease deadlock lasting >30s across ${cycleHandles.join(" -> ")}. Revoked ${victimHandle}'s lease on ${victimPath} so ${waiterHandle} can proceed.`,
          action_taken: `Revoked ${victimHandle} lease on ${victimPath} to unblock ${waiterHandle}`,
          freed_paths: [victimPath],
          cycle_handles: cycleHandles,
          outcome: "DEADLOCK_BROKEN",
          force_wake_handles: [waiterHandle, victimHandle],
          nowMs: effectiveNow,
        });
      }
    }

    // (c) 5-Minute Total Swarm Stall Watchdog
    if (this.isSprintActive()) {
      const unfinished = this.getAllTaskRows().filter(
        (t) => t.status !== "merged"
      );
      const onlineAgents = this.getAllPresenceRows().filter(
        (a) => a.state !== "offline"
      );
      const lastStallRaw = this.getMeta("last_total_stall_alert_ms");
      const lastStallMs = lastStallRaw ? Number.parseInt(lastStallRaw, 10) : 0;

      if (
        unfinished.length > 0 &&
        onlineAgents.length > 0 &&
        effectiveNow - lastStallMs >= TOTAL_STALL_THRESHOLD_MS - 1000
      ) {
        const allStalledOrParked = onlineAgents.every(
          (a) =>
            a.state === "parked_waiting" ||
            effectiveNow - a.last_activity_ms >= TOTAL_STALL_THRESHOLD_MS
        );
        const latestActivity = Math.max(
          ...onlineAgents.map((a) => a.last_activity_ms)
        );

        if (
          allStalledOrParked &&
          effectiveNow - latestActivity >= TOTAL_STALL_THRESHOLD_MS
        ) {
          this.setMeta("last_total_stall_alert_ms", String(effectiveNow));
          const blockingIds = unfinished.slice(0, 6).map((t) => t.task_id);
          const handles = onlineAgents.map((a) => a.handle as SwarmHandle);

          this.emitStallAlert({
            cause: "TOTAL_SWARM_STALL",
            affected_handles: handles,
            mentions: ["@all"],
            thread_id: "monitor:swarm-stall",
            summary: `Swarm stalled >=5m with ${unfinished.length} unfinished task(s)`,
            body: `@monitor detected zero swarm progress for >=5 minutes while tasks remain unfinished (${blockingIds.join(", ")}). Waking all agents to inspect blockers or open PRs.`,
            action_taken: `Woke all parked agents for unfinished tasks: ${blockingIds.join(", ")}`,
            blocking_task_ids: blockingIds,
            force_wake_handles: handles,
            nowMs: effectiveNow,
          });
        }
      }
    }

    // (d) Parked Agent Timeout Wakeups
    const stillParked = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE state = 'parked_waiting'`
      )
      .toArray();
    for (const p of stillParked) {
      const pm = this.getParkMeta(p.handle);
      if (pm && pm.timeout_at_ms <= effectiveNow) {
        this.wakeSingleParkedAgent(p, "timeout", this.getHeadSeq(), effectiveNow, true);
      }
    }

    await this.rescheduleAlarm(effectiveNow);
  }

  // ==========================================================================
  // HTTP & WebSocket Upgrade Entrypoint
  // ==========================================================================

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const repoHeader = request.headers.get("X-Mesh-Repo");
    if (repoHeader) this.setRepo(repoHeader);

    // 1. WebSocket Hibernation Upgrade (`agent` or strictly read-only `observer`)
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const role =
        request.headers.get("X-Mesh-Role") === "observer"
          ? "observer"
          : "agent";
      const rawHandle = request.headers.get("X-Mesh-Handle");
      const handle = isWorkerHandle(rawHandle) ? rawHandle : null;
      const deviceId = request.headers.get("X-Mesh-Device-Id") || null;
      const userLogin = request.headers.get("X-Mesh-User-Login") || null;
      const repo = this.getRepo(repoHeader ?? "meshhq/meshhq");

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];

      const tags = [`role:${role}`];
      if (handle) tags.push(`handle:${handle}`);

      this.ctx.acceptWebSocket(server, tags);
      server.serializeAttachment({
        role,
        handle,
        device_id: deviceId,
        user_login: userLogin,
        repo,
      } satisfies SocketAttachment);

      // Immediately push initial ROOM_SNAPSHOT
      this.sendEnvelope(
        server,
        makeEnvelope("ROOM_SNAPSHOT", repo, "@monitor", this.buildSnapshot())
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    const pathname = url.pathname;

    // 2. Strictly Read-Only Internal Inspection Endpoints
    if (request.method === "GET" && pathname === "/internal/state") {
      return Response.json(this.buildSnapshot());
    }

    if (request.method === "GET" && pathname === "/internal/board") {
      return this.handleGetBoard(url);
    }

    if (request.method === "GET" && pathname === "/internal/policy-check") {
      return Response.json({
        default_branch: this.getDefaultBranch(),
        swarm_halted: isSwarmHalted(this.env),
        contract_paths: this.getContractPaths(),
      });
    }

    if (request.method === "GET" && pathname === "/internal/presence-summary") {
      const now = Date.now();
      const rows = this.getAllPresenceRows().map((r) => {
        const extraParked =
          r.state === "parked_waiting" && r.parked_since_ms
            ? Math.max(0, now - r.parked_since_ms)
            : 0;
        return {
          handle: r.handle,
          agent_runtime: r.agent_runtime,
          model_family: r.model_family,
          active_ms: r.active_ms,
          parked_ms: r.parked_ms + extraParked,
          tokens_used: r.tokens_used,
        };
      });
      return Response.json({ presence: rows });
    }

    // 3. Autonomous Sprint Kickoff, DAG & Contract Freeze Endpoints
    if (request.method === "POST" && pathname === "/internal/sprints/kickoff") {
      return this.handleSprintKickoff(request);
    }

    if (request.method === "POST" && pathname === "/internal/sprints") {
      return this.handleLoadSprint(request);
    }

    const freezeMatch = pathname.match(
      /^\/internal\/sprints\/([^/]+)\/freeze-contracts$/
    );
    if (request.method === "POST" && freezeMatch) {
      return this.handleFreezeContracts(decodeURIComponent(freezeMatch[1]!), request);
    }

    // 4. Autonomous GitHub Webhook Handlers
    if (request.method === "POST" && pathname === "/internal/github/pull-request") {
      return this.handleGitHubPullRequest(request);
    }

    if (request.method === "POST" && pathname === "/internal/github/check-suite") {
      return this.handleGitHubCheckSuite(request);
    }

    if (
      request.method === "POST" &&
      pathname === "/internal/github/pull-request-review"
    ) {
      return this.handleGitHubPullRequestReview(request);
    }

    if (request.method === "POST" && pathname === "/internal/github/task-merged") {
      return this.handleGitHubTaskMerged(request);
    }

    if (request.method === "POST" && pathname === "/internal/github/push") {
      return this.handleGitHubPush(request);
    }

    return new Response("Not Found", { status: 404 });
  }

  // ==========================================================================
  // WebSocket Hibernation Message / Close / Error Handlers
  // ==========================================================================

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): Promise<void> {
    const repo = this.getRepo();
    const att = this.getAttachment(ws);
    const rawText =
      typeof message === "string"
        ? message
        : TEXT_DECODER.decode(new Uint8Array(message));

    // STRICT READ-ONLY OBSERVER GUARD
    if (att?.role === "observer") {
      const trimmed = rawText.trim();
      if (trimmed === "ping" || trimmed === '{"type":"PING"}') {
        try {
          ws.send("pong");
        } catch {
          // ignore
        }
        return;
      }
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", repo, "@monitor", {
          code: "FORBIDDEN_READ_ONLY",
          message:
            "Observer WebSocket connections (?role=observer) are strictly read-only and cannot send mutating frames",
        })
      );
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", repo, "@monitor", {
          code: "INVALID_ENVELOPE",
          message: "WebSocket frame must be valid JSON",
        })
      );
      return;
    }

    const parsed = EnvelopeSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", repo, "@monitor", {
          code: "INVALID_ENVELOPE",
          message: "WebSocket envelope failed V2 schema validation",
          details: { issues: parsed.error.issues.slice(0, 5) },
        })
      );
      return;
    }

    const env = parsed.data;
    this.setRepo(env.repo);

    // EMERGENCY CIRCUIT BREAKER: MESHHQ_SWARM_HALT=true
    const mutatingTypes = new Set<Envelope["type"]>([
      "BOARD_POST",
      "LEASE_REQUEST",
      "LEASE_YIELD",
      "SYMBOL_CLAIM",
      "TASK_CLAIMED",
      "PR_STATE_CHANGED",
      "CONFLICT_REPORT",
    ]);
    if (isSwarmHalted(this.env) && mutatingTypes.has(env.type)) {
      if (env.type === "LEASE_REQUEST") {
        this.sendEnvelope(
          ws,
          makeEnvelope("LEASE_DENIED", env.repo, "@monitor", {
            request_id: env.payload.request_id,
            handle: env.payload.handle,
            reason: "SWARM_HALTED",
            conflicts: [],
            suggested_task_id: null,
          })
        );
      } else {
        this.sendEnvelope(
          ws,
          makeEnvelope("ERROR", env.repo, "@monitor", {
            code: "SWARM_HALTED",
            message: "Swarm mutations halted by MESHHQ_SWARM_HALT=true",
          })
        );
      }
      return;
    }

    switch (env.type) {
      case "AGENT_JOIN":
        await this.onAgentJoin(ws, env);
        break;
      case "AGENT_PRESENCE":
        await this.onAgentPresence(ws, env);
        break;
      case "BOARD_POST":
        await this.onBoardPost(ws, env);
        break;
      case "BOARD_DELTA":
        this.onBoardDeltaRequest(ws, env);
        break;
      case "LEASE_REQUEST":
        await this.onLeaseRequest(ws, env);
        break;
      case "LEASE_RELEASE":
        await this.onLeaseRelease(env);
        break;
      case "LEASE_YIELD":
        await this.onLeaseYield(ws, env);
        break;
      case "SYMBOL_CLAIM":
        await this.onSymbolClaim(ws, env);
        break;
      case "TASK_CLAIMED":
        this.onTaskClaimed(ws, env);
        break;
      case "PARK_WAIT":
        await this.onParkWait(ws, env);
        break;
      case "CONFLICT_REPORT":
        this.onConflictReport(env);
        break;
      case "PR_STATE_CHANGED":
        await this.onPrStateChanged(env);
        break;
      default:
        break;
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    const att = this.getAttachment(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }

    if (att?.role === "agent" && att.handle) {
      const remaining = this.ctx
        .getWebSockets()
        .filter((s) => s !== ws && this.getAttachment(s)?.handle === att.handle);
      if (remaining.length === 0) {
        this.ctx.storage.sql.exec(
          `UPDATE agent_presence SET state = 'offline', last_activity_ms = ? WHERE handle = ?`,
          Date.now(),
          att.handle
        );
      }
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const att = this.getAttachment(ws);
    if (att?.role === "agent" && att.handle) {
      const remaining = this.ctx
        .getWebSockets()
        .filter((s) => s !== ws && this.getAttachment(s)?.handle === att.handle);
      if (remaining.length === 0) {
        this.ctx.storage.sql.exec(
          `UPDATE agent_presence SET state = 'offline', last_activity_ms = ? WHERE handle = ?`,
          Date.now(),
          att.handle
        );
      }
    }
  }

  // ==========================================================================
  // V2 WebSocket Event Handlers
  // ==========================================================================

  private async onAgentJoin(
    ws: WebSocket,
    env: Extract<Envelope, { type: "AGENT_JOIN" }>
  ): Promise<void> {
    const now = Date.now();
    const p = env.payload;
    // A socket that already holds a handle is re-identifying (e.g. the daemon's
    // bootstrap join followed by its MCP client's mesh_join_swarm with a new
    // device_id). Keep its own slot instead of minting a ghost second agent.
    const ownAtt = this.getAttachment(ws);
    const rejoinHandle =
      ownAtt?.joined && isWorkerHandle(ownAtt.handle) ? ownAtt.handle : undefined;
    const existingRows = this.getAllPresenceRows();
    const existingMembers: ExistingSwarmMember[] = existingRows
      .filter((r) => r.handle !== rejoinHandle)
      .map((r) => ({
      handle: r.handle,
      device_id: r.device_id,
      agent_runtime: r.agent_runtime,
      model_family: r.model_family,
      role: r.role as SwarmRole,
      state: r.state,
    }));

    const sprint = this.getSprint();
    const taskCount = this.getAllTaskRows().length;
    const sprintNeedsArchitect =
      (sprint?.status === "kickoff" && taskCount === 0) ||
      (sprint !== null && !sprint.contracts_frozen && taskCount === 0);

    const assigned = assignSwarmHandle(
      existingMembers,
      {
        device_id: p.device_id,
        agent_runtime: p.agent_runtime,
        model_family: p.model_family,
        preferred_role: p.preferred_role,
        preferred_handle: isWorkerHandle(p.requested_handle)
          ? p.requested_handle
          : rejoinHandle,
      },
      sprintNeedsArchitect
    );

    if (!assigned) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", env.repo, "@monitor", {
          code: "SWARM_FULL",
          message:
            "Micro-swarm is at maximum 3-agent capacity (@builder-a, @builder-b, @verifier)",
        })
      );
      return;
    }

    const prevAtt = this.getAttachment(ws);
    ws.serializeAttachment({
      role: "agent",
      handle: assigned.handle,
      device_id: p.device_id,
      user_login: prevAtt?.user_login ?? null,
      repo: env.repo,
      joined: true,
    } satisfies SocketAttachment);

    this.ctx.storage.sql.exec(
      `INSERT INTO agent_presence (
        handle, agent_runtime, model_family, model_name, device_id, role,
        state, last_read_seq, waiting_on, lines_added, lines_deleted, tokens_used,
        active_ms, parked_ms, parked_since_ms, last_activity_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 0, '[]', 0, 0, 0, 0, 0, NULL, ?)
      ON CONFLICT(handle) DO UPDATE SET
        agent_runtime = excluded.agent_runtime,
        model_family = excluded.model_family,
        model_name = excluded.model_name,
        device_id = excluded.device_id,
        role = excluded.role,
        state = 'active',
        waiting_on = '[]',
        parked_since_ms = NULL,
        last_activity_ms = excluded.last_activity_ms`,
      assigned.handle,
      p.agent_runtime,
      p.model_family,
      p.model_name ?? "",
      p.device_id,
      assigned.role,
      now
    );

    // Re-sync unexpired held_leases if uncontested
    if (p.held_leases && p.held_leases.length > 0 && !isSwarmHalted(this.env)) {
      let resynced = false;
      this.ctx.storage.transactionSync(() => {
        for (const hl of p.held_leases!) {
          const cleanPath = sanitizeRepoPath(hl.path);
          if (!cleanPath || hl.expires_at_ms <= now) continue;
          const holder = this.ctx.storage.sql
            .exec<{ handle: string }>(
              `SELECT handle FROM leases WHERE path = ? AND expires_at_ms > ?`,
              cleanPath,
              now
            )
            .toArray()[0];
          if (!holder || holder.handle === assigned.handle) {
            this.ctx.storage.sql.exec(
              `INSERT INTO leases (
                lease_id, path, handle, device_id, task_id, intent,
                lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms
              ) VALUES (?, ?, ?, ?, NULL, ?, 'exclusive', 'RENEWED', ?, ?, ?)
              ON CONFLICT(path) DO UPDATE SET
                expires_at_ms = excluded.expires_at_ms,
                renewed_at_ms = excluded.renewed_at_ms,
                state = 'RENEWED'`,
              hl.lease_id,
              cleanPath,
              assigned.handle,
              p.device_id,
              hl.intent,
              now,
              now,
              hl.expires_at_ms
            );
            resynced = true;
          }
        }
      });
      if (resynced) await this.rescheduleAlarm(now);
    }

    const row = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        assigned.handle
      )
      .toArray()[0]!;

    const presenceEnv = makeEnvelope(
      "AGENT_PRESENCE",
      env.repo,
      assigned.handle,
      {
        handle: assigned.handle,
        agent_runtime: row.agent_runtime as AgentRuntime,
        model_family: row.model_family as ModelFamily,
        device_id: row.device_id,
        role: row.role as SwarmRole,
        state: "active",
        active_task_id: row.active_task_id,
        active_branch: row.active_branch,
        last_read_seq: row.last_read_seq,
        waiting_on: [],
        lines_added: row.lines_added,
        lines_deleted: row.lines_deleted,
        tokens_used: row.tokens_used,
        active_ms: row.active_ms,
        parked_ms: row.parked_ms,
        last_activity_ms: now,
      },
      now
    );

    // Send assigned handle/role confirmation back to joining agent AND broadcast to active peers + observers
    this.broadcastEnvelope(presenceEnv);
    await this.rescheduleAlarm(now);
  }

  private async onAgentPresence(
    ws: WebSocket,
    env: Extract<Envelope, { type: "AGENT_PRESENCE" }>
  ): Promise<void> {
    // STRICT FREE-TIER GUARDRAIL: ZERO D1 WRITES ON PRESENCE / HEARTBEATS!
    const now = Date.now();
    const p = env.payload;

    const existing = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        p.handle
      )
      .toArray()[0];

    if (existing) {
      const deltaActive =
        existing.state === "active" || existing.state === "reviewing"
          ? Math.max(0, Math.min(300_000, now - existing.last_activity_ms))
          : 0;
      const tokenDelta =
        p.tokens_used !== undefined && p.tokens_used > existing.tokens_used
          ? p.tokens_used - existing.tokens_used
          : 0;

      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET
          state = ?,
          role = COALESCE(?, role),
          active_task_id = COALESCE(?, active_task_id),
          active_branch = COALESCE(?, active_branch),
          last_read_seq = MAX(last_read_seq, COALESCE(?, last_read_seq)),
          lines_added = COALESCE(?, lines_added),
          lines_deleted = COALESCE(?, lines_deleted),
          tokens_used = COALESCE(?, tokens_used),
          active_ms = active_ms + ?,
          last_activity_ms = ?
         WHERE handle = ?`,
        p.state,
        p.role ?? null,
        p.active_task_id !== undefined ? p.active_task_id : null,
        p.active_branch !== undefined ? p.active_branch : null,
        p.last_read_seq ?? null,
        p.lines_added ?? null,
        p.lines_deleted ?? null,
        p.tokens_used ?? null,
        deltaActive,
        now,
        p.handle
      );

      const targetTaskId = p.active_task_id ?? existing.active_task_id;
      if (tokenDelta > 0 && targetTaskId) {
        this.ctx.storage.sql.exec(
          `UPDATE active_tasks SET tokens_used = tokens_used + ?, updated_at_ms = ? WHERE task_id = ?`,
          tokenDelta,
          now,
          targetTaskId
        );
      }
    }

    // Renew active leases held by this handle
    const newExpiry = now + DEFAULT_LEASE_TTL_SECONDS * 1000;
    let renewedAny = false;
    if (p.renew_lease_ids && p.renew_lease_ids.length > 0) {
      for (const lid of p.renew_lease_ids) {
        this.ctx.storage.sql.exec(
          `UPDATE leases SET state = 'RENEWED', renewed_at_ms = ?, expires_at_ms = ?
           WHERE lease_id = ? AND handle = ? AND expires_at_ms > ?`,
          now,
          newExpiry,
          lid,
          p.handle,
          now
        );
        renewedAny = true;
      }
    } else {
      const held =
        this.ctx.storage.sql
          .exec<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM leases WHERE handle = ? AND expires_at_ms > ?`,
            p.handle,
            now
          )
          .toArray()[0]?.cnt ?? 0;
      if (held > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE leases SET state = 'RENEWED', renewed_at_ms = ?, expires_at_ms = ?
           WHERE handle = ? AND expires_at_ms > ?`,
          now,
          newExpiry,
          p.handle,
          now
        );
        renewedAny = true;
      }
    }

    if (renewedAny) await this.rescheduleAlarm(now);
    this.broadcastEnvelope(env, { exclude: ws });
  }

  private async onBoardPost(
    ws: WebSocket,
    env: Extract<Envelope, { type: "BOARD_POST" }>
  ): Promise<void> {
    const p = env.payload;
    const now = p.created_at_ms ?? Date.now();
    const att = this.getAttachment(ws);
    const authorHandle =
      p.author_handle ??
      att?.handle ??
      (isWorkerHandle(env.sender_id) ? env.sender_id : "@builder-a");

    // Enforce hard V2 board size limits (summary <= 140 chars; body <= 900 chars AND <= 160 words)
    if (
      p.summary.length > MAX_BOARD_SUMMARY_CHARS ||
      p.body.length > MAX_BOARD_BODY_CHARS ||
      countWords(p.body) > MAX_BOARD_BODY_WORDS
    ) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", env.repo, "@monitor", {
          code: "BOARD_LIMIT_EXCEEDED",
          message: `Board post exceeded limits (summary <= ${MAX_BOARD_SUMMARY_CHARS} chars, body <= ${MAX_BOARD_BODY_WORDS} words / ${MAX_BOARD_BODY_CHARS} chars)`,
          details: {
            summary_chars: p.summary.length,
            body_chars: p.body.length,
            body_words: countWords(p.body),
          },
        })
      );
      return;
    }

    const saved = this.appendBoardMessage({
      sprint_id: p.sprint_id,
      thread_id: p.thread_id,
      author_handle: authorHandle,
      mentions: p.mentions,
      kind: p.kind,
      summary: p.summary,
      body: p.body,
      refs: p.refs,
      created_at_ms: now,
    });

    // Advance author's cursor past its own post ONLY if it had read everything
    // before it; otherwise unread peer messages would silently vanish from its queue.
    this.ctx.storage.sql.exec(
      `UPDATE agent_presence
       SET last_read_seq = CASE WHEN last_read_seq >= ? THEN ? ELSE last_read_seq END,
           last_activity_ms = ?
       WHERE handle = ?`,
      saved.seq - 1,
      saved.seq,
      now,
      authorHandle
    );

    // Broadcast to active peers + read-only observers (parked agents receive ZERO frames unless matched below!)
    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", env.repo, authorHandle, saved, now)
    );

    // Handle special board kinds
    if (p.kind === "GOTCHA") {
      await this.persistGotchaFromBoard(env.repo, saved);
    } else if (p.kind === "CONTRACT_RFC") {
      await this.handleContractRfcBoardPost(env.repo, saved, now);
    } else if (p.kind === "HANDOFF_PR" && saved.refs?.pr_number) {
      await this.linkPrFromHandoffBoardPost(env.repo, saved, now);
    } else if (p.kind === "VERIFY_VERDICT" && saved.refs?.pr_number) {
      this.recordVerdictFromBoardPost(env.repo, saved, now);
    }

    // Wake ONLY parked agents whose waiting_on tags or @mention match this post
    this.wakeMatchingParkedAgents({
      author_handle: authorHandle,
      mentions: saved.mentions,
      kind: saved.kind,
      thread_id: saved.thread_id,
      refs: saved.refs,
      trigger_seq: saved.seq,
      nowMs: now,
    });

    await this.rescheduleAlarm(now);
  }

  private async persistGotchaFromBoard(
    repo: string,
    msg: BoardMessage
  ): Promise<void> {
    const scopePath = msg.refs?.scope_path ?? msg.refs?.paths?.[0] ?? "repo";
    const moduleName = msg.refs?.module ?? deriveModuleFromPath(scopePath);
    const severity: Severity = msg.refs?.severity ?? "warn";
    const gotchaId = `gotcha_${msg.seq}_${crypto.randomUUID().slice(0, 6)}`;

    try {
      await this.env.DB.prepare(
        `INSERT INTO gotchas (
          gotcha_id, repo, sprint_id, author_handle, scope_path, module,
          severity, discovery, board_seq, scrubbed, encrypted, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
        ON CONFLICT(gotcha_id) DO NOTHING`
      )
        .bind(
          gotchaId,
          repo,
          msg.sprint_id ?? null,
          msg.author_handle,
          scopePath,
          moduleName,
          severity,
          msg.body,
          msg.seq,
          msg.created_at_ms
        )
        .run();
    } catch {
      // Do not interrupt live board fan-out if D1 write fails transiently
    }
  }

  private async handleContractRfcBoardPost(
    repo: string,
    msg: BoardMessage,
    now: number
  ): Promise<void> {
    const rfcId = msg.refs?.rfc_id ?? msg.thread_id;
    const existing = this.ctx.storage.sql
      .exec<ContractRfcRow>(
        `SELECT * FROM contract_rfcs WHERE rfc_id = ?`,
        rfcId
      )
      .toArray()[0];

    if (!existing) {
      const files = msg.refs?.paths?.length
        ? msg.refs.paths
        : this.getContractPaths().length
          ? this.getContractPaths()
          : ["contracts/"];
      const votesRequired = msg.refs?.votes_required ?? 2;
      const unifiedDiff =
        typeof msg.refs?.unified_diff === "string"
          ? msg.refs.unified_diff
          : msg.body;

      this.ctx.storage.sql.exec(
        `INSERT INTO contract_rfcs (
          rfc_id, sprint_id, proposer_handle, files_json, unified_diff, rationale,
          status, votes_for_json, votes_against_json, votes_required, contract_base_sha,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, '[]', ?, ?, ?, ?)`,
        rfcId,
        msg.sprint_id ?? this.getSprint()?.sprint_id ?? null,
        msg.author_handle,
        JSON.stringify(files),
        unifiedDiff,
        msg.body,
        JSON.stringify([msg.author_handle]),
        votesRequired,
        msg.refs?.contract_base_sha ?? null,
        now,
        now
      );
      return;
    }

    if (existing.status !== "open") return;

    const votesFor = new Set<SwarmHandle>(
      safeParseJson<SwarmHandle[]>(existing.votes_for_json, [])
    );
    const votesAgainst = new Set<SwarmHandle>(
      safeParseJson<SwarmHandle[]>(existing.votes_against_json, [])
    );

    const outcome = msg.refs?.outcome;
    if (outcome === "REQUEST_CHANGES") {
      votesFor.delete(msg.author_handle);
      votesAgainst.add(msg.author_handle);
    } else if (
      outcome === "APPROVE" ||
      msg.author_handle !== existing.proposer_handle
    ) {
      votesAgainst.delete(msg.author_handle);
      votesFor.add(msg.author_handle);
    }

    const voteMap: Record<string, "approve" | "reject"> = {};
    for (const h of votesFor) voteMap[h] = "approve";
    for (const h of votesAgainst) voteMap[h] = "reject";

    const activeSwarmSize = Math.max(
      2,
      this.getAllPresenceRows().filter((a) => a.state !== "offline").length
    );
    const consensus = evaluateContractRfcConsensus(voteMap, activeSwarmSize);

    const newSha =
      msg.refs?.contract_base_sha ??
      existing.contract_base_sha ??
      `rfc${now.toString(16).slice(-7)}`;

    if (consensus.status === "approved" || votesFor.size >= existing.votes_required) {
      const approvedHandles = [...votesFor];
      this.ctx.storage.sql.exec(
        `UPDATE contract_rfcs
         SET status = 'frozen', votes_for_json = ?, votes_against_json = ?,
             contract_base_sha = ?, updated_at_ms = ?
         WHERE rfc_id = ?`,
        JSON.stringify(approvedHandles),
        JSON.stringify([...votesAgainst]),
        newSha,
        now,
        rfcId
      );

      const sprint = this.getSprint();
      const sprintId = sprint?.sprint_id ?? existing.sprint_id ?? "sprint-active";
      const contractBranch =
        sprint?.contract_branch ?? `sprint/${sprintId}/contracts`;

      if (sprint) {
        this.setSprint({
          ...sprint,
          status: "active",
          contracts_frozen: true,
          contract_branch: contractBranch,
          contract_base_sha: newSha,
        });
      }

      // Transition any ephemeral architect role to builder once contracts freeze
      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET role = 'builder' WHERE role = 'architect'`
      );

      // Unblock eligible tasks
      const allRows = this.getAllTaskRows();
      const dagInputs: DagTaskInput[] = allRows.map((r) => ({
        task_id: r.task_id,
        depends_on: safeParseJson<string[]>(r.depends_on_json, []),
        write_scope: safeParseJson<string[]>(r.write_scope_json, []),
        status: r.status as TaskStatus,
        owner_agent_id: r.assignee_handle,
      }));
      const { newlyReady } = evaluateTaskReadiness(dagInputs, true);
      const byId = new Map(allRows.map((r) => [r.task_id, r]));
      for (const tid of newlyReady) {
        this.ctx.storage.sql.exec(
          `UPDATE active_tasks SET status = 'ready', updated_at_ms = ? WHERE task_id = ?`,
          now,
          tid
        );
      }

      const files = safeParseJson<string[]>(existing.files_json, []);
      const frozenMsg = this.appendBoardMessage({
        sprint_id: sprintId,
        thread_id: msg.thread_id,
        author_handle: "@monitor",
        mentions: ["@all"],
        kind: "CONTRACT_RFC",
        summary: `Contract RFC ${rfcId} reached ${approvedHandles.length}-of-${activeSwarmSize} consensus -> FROZEN`,
        body: `Autonomous swarm consensus achieved (${approvedHandles.join(", ")}). Contract base SHA ${newSha} frozen on ${contractBranch}.`,
        refs: {
          rfc_id: rfcId,
          outcome: "CONTRACT_FROZEN",
          contract_base_sha: newSha,
          paths: files,
          votes_for: approvedHandles,
          votes_required: existing.votes_required,
        },
        created_at_ms: now,
      });

      this.broadcastEnvelope(
        makeEnvelope("BOARD_POST", repo, "@monitor", frozenMsg, now)
      );
      this.broadcastEnvelope(
        makeEnvelope(
          "CONTRACT_FROZEN",
          repo,
          "@monitor",
          {
            sprint_id: sprintId,
            rfc_id: rfcId,
            contract_branch: contractBranch,
            contract_base_sha: newSha,
            files,
            approved_by_handles: approvedHandles,
            consensus_votes: approvedHandles.length,
            board_seq: frozenMsg.seq,
            frozen_at_ms: now,
          },
          now
        )
      );

      for (const tid of newlyReady) {
        const taskRow = byId.get(tid);
        if (!taskRow) continue;
        this.broadcastEnvelope(
          makeEnvelope(
            "TASK_UNBLOCKED",
            repo,
            "@monitor",
            {
              sprint_id: sprintId,
              task_id: tid,
              title: taskRow.title,
              category: taskRow.category,
              story_points: taskRow.story_points,
              write_scope: safeParseJson<string[]>(taskRow.write_scope_json, []),
              unblocked_by_task_id: null,
              unblocked_reason: "CONTRACTS_FROZEN",
            },
            now
          )
        );
      }

      this.wakeMatchingParkedAgents({
        author_handle: "@monitor",
        mentions: ["@all"],
        kind: "CONTRACT_RFC",
        thread_id: msg.thread_id,
        refs: frozenMsg.refs,
        trigger_seq: frozenMsg.seq,
        extra_tags: ["CONTRACT_FROZEN", ...newlyReady],
        nowMs: now,
      });
    } else if (consensus.status === "rejected") {
      this.ctx.storage.sql.exec(
        `UPDATE contract_rfcs
         SET status = 'rejected', votes_for_json = ?, votes_against_json = ?, updated_at_ms = ?
         WHERE rfc_id = ?`,
        JSON.stringify([...votesFor]),
        JSON.stringify([...votesAgainst]),
        now,
        rfcId
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE contract_rfcs
         SET votes_for_json = ?, votes_against_json = ?, updated_at_ms = ?
         WHERE rfc_id = ?`,
        JSON.stringify([...votesFor]),
        JSON.stringify([...votesAgainst]),
        now,
        rfcId
      );
    }
  }

  private async linkPrFromHandoffBoardPost(
    repo: string,
    msg: BoardMessage,
    now: number
  ): Promise<void> {
    const prNum = msg.refs?.pr_number;
    const taskId = msg.refs?.task_id ?? null;
    if (!prNum) return;

    const task = this.findTaskForPr(taskId, prNum, null);
    if (!task) return;

    const authorHandle = (task.assignee_handle ?? msg.author_handle) as SwarmHandle;
    const authorRow = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        authorHandle
      )
      .toArray()[0];
    const authorFamily = (authorRow?.model_family as ModelFamily | undefined) ?? "anthropic";

    let reviewerHandle = task.reviewer_handle as SwarmHandle | null;
    if (!reviewerHandle) {
      const picked = this.pickReviewerForTask(authorHandle, authorFamily);
      reviewerHandle = picked.reviewer_agent_id as SwarmHandle | null;
    }

    this.ctx.storage.sql.exec(
      `UPDATE active_tasks
       SET pr_number = ?, reviewer_handle = COALESCE(?, reviewer_handle),
           status = 'in_review', pr_opened_at_ms = COALESCE(pr_opened_at_ms, ?), updated_at_ms = ?
       WHERE task_id = ?`,
      prNum,
      reviewerHandle,
      now,
      now,
      task.task_id
    );

    // Release author's task leases upon PR handoff
    this.ctx.storage.sql.exec(
      `DELETE FROM leases WHERE handle = ? AND (task_id = ? OR task_id IS NULL)`,
      authorHandle,
      task.task_id
    );
    await this.rescheduleAlarm(now);

    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        repo,
        authorHandle,
        {
          task_id: task.task_id,
          sprint_id: task.sprint_id,
          pr_number: prNum,
          pr_url: task.pr_url ?? undefined,
          title: task.title,
          branch: task.branch ?? `agent/${authorHandle}/${task.task_id}`,
          author_handle: authorHandle,
          author_model_family: authorFamily,
          reviewer_handle: reviewerHandle,
          state: "review_requested",
        },
        now
      )
    );
  }

  private recordVerdictFromBoardPost(
    repo: string,
    msg: BoardMessage,
    now: number
  ): void {
    const prNum = msg.refs?.pr_number;
    const outcome = msg.refs?.outcome;
    if (!prNum || (outcome !== "APPROVE" && outcome !== "REQUEST_CHANGES")) return;

    const task = this.findTaskForPr(msg.refs?.task_id ?? null, prNum, null);
    if (!task) return;
    if (outcome === "APPROVE" && task.assignee_handle === msg.author_handle) return;

    const verdict = outcome === "APPROVE" ? "approve" : "request_changes";
    if (verdict === "request_changes") {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET review_verdict = 'request_changes', reviewer_handle = ?,
             rework_cycles = rework_cycles + 1, updated_at_ms = ?
         WHERE task_id = ?`,
        msg.author_handle,
        now,
        task.task_id
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET review_verdict = 'approve', reviewer_handle = ?, updated_at_ms = ?
         WHERE task_id = ?`,
        msg.author_handle,
        now,
        task.task_id
      );
    }

    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        repo,
        msg.author_handle,
        {
          task_id: task.task_id,
          sprint_id: task.sprint_id,
          pr_number: prNum,
          branch: task.branch ?? `pr-${prNum}`,
          author_handle: task.assignee_handle as SwarmHandle | null,
          reviewer_handle: msg.author_handle,
          state: verdict === "approve" ? "approved" : "changes_requested",
          review_verdict: verdict,
        },
        now
      )
    );
  }

  private onBoardDeltaRequest(
    ws: WebSocket,
    env: Extract<Envelope, { type: "BOARD_DELTA" }>
  ): void {
    const p = env.payload;
    const att = this.getAttachment(ws);
    const handle = p.handle ?? att?.handle ?? undefined;
    const headSeq = this.getHeadSeq();

    const rows = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM board_messages WHERE seq > ? ORDER BY seq ASC`,
        p.since_seq
      )
      .toArray();
    const packed = packBoardDelta(
      rows.map((r) => this.rowToBoardMessage(r)),
      400
    );

    if (handle && packed.messages.length > 0) {
      const lastSeq = packed.messages[packed.messages.length - 1]!.seq;
      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET last_read_seq = MAX(last_read_seq, ?) WHERE handle = ?`,
        lastSeq,
        handle
      );
      // Let observers drain this agent's queue right away.
      const row = this.ctx.storage.sql
        .exec<AgentPresenceRow>(`SELECT * FROM agent_presence WHERE handle = ?`, handle)
        .toArray()[0];
      if (row) {
        this.broadcastEnvelope(
          makeEnvelope("AGENT_PRESENCE", env.repo, handle, this.rowToPresence(row)),
          { exclude: ws }
        );
      }
    }

    this.sendEnvelope(
      ws,
      makeEnvelope("BOARD_DELTA", env.repo, "@monitor", {
        handle,
        since_seq: p.since_seq,
        head_seq: headSeq,
        messages: packed.messages,
        unread_remaining: packed.unread_remaining,
        estimated_tokens: packed.estimated_tokens,
        truncated: packed.truncated,
      })
    );
  }

  private async onParkWait(
    ws: WebSocket,
    env: Extract<Envelope, { type: "PARK_WAIT" }>
  ): Promise<void> {
    const now = Date.now();
    const p = env.payload;

    const existing = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        p.handle
      )
      .toArray()[0];

    if (existing) {
      const activeDelta =
        existing.state === "active" || existing.state === "reviewing"
          ? Math.max(0, Math.min(300_000, now - existing.last_activity_ms))
          : 0;

      this.ctx.storage.sql.exec(
        `UPDATE agent_presence
         SET state = 'parked_waiting',
             waiting_on = ?,
             last_read_seq = MAX(last_read_seq, ?),
             active_ms = active_ms + ?,
             parked_since_ms = ?,
             last_activity_ms = ?
         WHERE handle = ?`,
        JSON.stringify(p.wait_for_tags),
        p.last_read_seq,
        activeDelta,
        now,
        now,
        p.handle
      );
    }

    this.setParkMeta(p.handle, {
      task_token: p.task_token,
      timeout_at_ms: now + p.timeout_sec * 1000,
    });

    // Check if an unread matching board message ALREADY arrived before PARK_WAIT landed
    const unread = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM board_messages WHERE seq > ? ORDER BY seq ASC`,
        p.last_read_seq
      )
      .toArray();
    for (const row of unread) {
      const msg = this.rowToBoardMessage(row);
      if (msg.author_handle === p.handle) continue;
      const tags = this.buildEventTagSet({
        mentions: msg.mentions,
        kind: msg.kind,
        thread_id: msg.thread_id,
        refs: msg.refs,
      });
      const matched = p.wait_for_tags.find((t) => tags.has(t));
      if (matched) {
        const refreshed = this.ctx.storage.sql
          .exec<AgentPresenceRow>(
            `SELECT * FROM agent_presence WHERE handle = ?`,
            p.handle
          )
          .toArray()[0];
        if (refreshed) {
          this.wakeSingleParkedAgent(refreshed, matched, msg.seq, now, false);
          await this.rescheduleAlarm(now);
          return;
        }
      }
    }

    // Notify active peers & observers that this agent entered zero-token parked_waiting
    const updated = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        p.handle
      )
      .toArray()[0];
    if (updated) {
      this.broadcastEnvelope(
        makeEnvelope(
          "AGENT_PRESENCE",
          env.repo,
          p.handle,
          {
            handle: p.handle,
            agent_runtime: updated.agent_runtime as AgentRuntime,
            model_family: updated.model_family as ModelFamily,
            device_id: updated.device_id,
            role: updated.role as SwarmRole,
            state: "parked_waiting",
            active_task_id: updated.active_task_id,
            active_branch: updated.active_branch,
            last_read_seq: updated.last_read_seq,
            waiting_on: p.wait_for_tags,
            lines_added: updated.lines_added,
            lines_deleted: updated.lines_deleted,
            tokens_used: updated.tokens_used,
            active_ms: updated.active_ms,
            parked_ms: updated.parked_ms,
            last_activity_ms: now,
          },
          now
        ),
        { exclude: ws }
      );
    }

    await this.rescheduleAlarm(now);
  }

  private findSuggestedTaskId(activeLeasePaths: readonly string[]): string | null {
    const readyTasks = this.ctx.storage.sql
      .exec<ActiveTaskRow>(
        `SELECT * FROM active_tasks WHERE status = 'ready' ORDER BY priority ASC, task_id ASC`
      )
      .toArray();

    for (const t of readyTasks) {
      const scope = safeParseJson<string[]>(t.write_scope_json, []);
      const collides = activeLeasePaths.some((p) =>
        scope.some((g) => matchGlob(g, p))
      );
      if (!collides) return t.task_id;
    }
    return null;
  }

  private async onLeaseRequest(
    ws: WebSocket,
    env: Extract<Envelope, { type: "LEASE_REQUEST" }>
  ): Promise<void> {
    const p = env.payload;
    const now = Date.now();
    const repo = env.repo;

    const normalizedPaths: string[] = [];
    const seenPaths = new Set<string>();
    for (const rawPath of p.paths) {
      const clean = sanitizeRepoPath(rawPath);
      if (!clean) {
        this.sendEnvelope(
          ws,
          makeEnvelope(
            "LEASE_DENIED",
            repo,
            "@monitor",
            {
              request_id: p.request_id,
              handle: p.handle,
              reason: "INVALID_PATH",
              conflicts: [],
              suggested_task_id: null,
            },
            now
          )
        );
        return;
      }
      if (!seenPaths.has(clean)) {
        seenPaths.add(clean);
        normalizedPaths.push(clean);
      }
    }

    const ttlMs = (p.ttl_seconds ?? DEFAULT_LEASE_TTL_SECONDS) * 1000;
    const expiresAtMs = now + ttlMs;
    const lockType: LeaseLockType = p.lock_type ?? "exclusive";

    type TxOutcome =
      | {
          granted: true;
          lease_ids: string[];
          leases: LeaseRecord[];
          symbol_claims: SymbolClaimRecord[];
          expiredGroups: Array<{
            handle: SwarmHandle;
            lease_ids: string[];
            paths: string[];
          }>;
        }
      | {
          granted: false;
          conflicts: LeaseConflict[];
          suggested_task_id: string | null;
          negotiation_hint: string;
          expiredGroups: Array<{
            handle: SwarmHandle;
            lease_ids: string[];
            paths: string[];
          }>;
        };

    const outcome = this.ctx.storage.transactionSync<TxOutcome>(() => {
      const expiredGroups = this.purgeExpiredLeasesSync(now);

      const conflicts: LeaseConflict[] = [];
      for (const path of normalizedPaths) {
        const existing = this.ctx.storage.sql
          .exec<LeaseRow>(
            `SELECT * FROM leases WHERE path = ? AND expires_at_ms > ?`,
            path,
            now
          )
          .toArray()[0];

        if (
          existing &&
          existing.handle !== p.handle &&
          (lockType === "exclusive" || existing.lock_type === "exclusive")
        ) {
          const holderPresence = this.ctx.storage.sql
            .exec<{ device_id: string; model_family: string }>(
              `SELECT device_id, model_family FROM agent_presence WHERE handle = ?`,
              existing.handle
            )
            .toArray()[0];

          // Record directed wait-for edge for @monitor 30s circular deadlock detection
          this.ctx.storage.sql.exec(
            `INSERT INTO lease_waiters (waiter_handle, holder_handle, path, task_id, since_ms)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(waiter_handle, path) DO UPDATE SET
               holder_handle = excluded.holder_handle,
               task_id = COALESCE(excluded.task_id, lease_waiters.task_id)`,
            p.handle,
            existing.handle,
            path,
            p.task_id ?? null,
            now
          );

          conflicts.push({
            path,
            holder: existing.handle as SwarmHandle,
            holder_device_id:
              existing.device_id || holderPresence?.device_id || undefined,
            holder_model_family: holderPresence?.model_family as
              | ModelFamily
              | undefined,
            intent: existing.intent,
            eta_sec: Math.max(0, Math.ceil((existing.expires_at_ms - now) / 1000)),
            expires_at_ms: existing.expires_at_ms,
            lease_id: existing.lease_id,
          });
        }
      }

      if (conflicts.length > 0) {
        const activePaths = this.ctx.storage.sql
          .exec<{ path: string }>(
            `SELECT path FROM leases WHERE expires_at_ms > ?`,
            now
          )
          .toArray()
          .map((r) => r.path);
        const suggestedTaskId = this.findSuggestedTaskId(activePaths);
        const firstHolder = conflicts[0]!.holder;
        return {
          granted: false,
          conflicts,
          suggested_task_id: suggestedTaskId,
          negotiation_hint: `Post LEASE_NEGOTIATE mentioning ${firstHolder} on the shared board`,
          expiredGroups,
        };
      }

      const agentRow = this.ctx.storage.sql
        .exec<AgentPresenceRow>(
          `SELECT * FROM agent_presence WHERE handle = ?`,
          p.handle
        )
        .toArray()[0];
      const deviceId =
        agentRow?.device_id ?? this.getAttachment(ws)?.device_id ?? "";
      const leases: LeaseRecord[] = [];
      const leaseIds: string[] = [];

      for (const path of normalizedPaths) {
        this.ctx.storage.sql.exec(
          `DELETE FROM lease_waiters WHERE waiter_handle = ? AND path = ?`,
          p.handle,
          path
        );

        const existingOwn = this.ctx.storage.sql
          .exec<LeaseRow>(
            `SELECT * FROM leases WHERE path = ? AND handle = ?`,
            path,
            p.handle
          )
          .toArray()[0];

        if (existingOwn) {
          this.ctx.storage.sql.exec(
            `UPDATE leases
             SET intent = ?, task_id = COALESCE(?, task_id), lock_type = ?,
                 state = 'RENEWED', renewed_at_ms = ?, expires_at_ms = ?
             WHERE lease_id = ?`,
            p.intent,
            p.task_id ?? null,
            lockType,
            now,
            expiresAtMs,
            existingOwn.lease_id
          );
          leaseIds.push(existingOwn.lease_id);
          leases.push({
            lease_id: existingOwn.lease_id,
            path,
            handle: p.handle,
            device_id: deviceId,
            task_id: p.task_id ?? existingOwn.task_id,
            intent: p.intent,
            lock_type: lockType,
            state: "RENEWED",
            acquired_at_ms: existingOwn.acquired_at_ms,
            renewed_at_ms: now,
            expires_at_ms: expiresAtMs,
          });
        } else {
          const leaseId = `lease_${crypto.randomUUID().slice(0, 12)}`;
          this.ctx.storage.sql.exec(
            `INSERT INTO leases (
              lease_id, path, handle, device_id, task_id, intent,
              lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
            leaseId,
            path,
            p.handle,
            deviceId,
            p.task_id ?? null,
            p.intent,
            lockType,
            now,
            now,
            expiresAtMs
          );
          leaseIds.push(leaseId);
          leases.push({
            lease_id: leaseId,
            path,
            handle: p.handle,
            device_id: deviceId,
            task_id: p.task_id ?? null,
            intent: p.intent,
            lock_type: lockType,
            state: "ACTIVE",
            acquired_at_ms: now,
            renewed_at_ms: now,
            expires_at_ms: expiresAtMs,
          });
        }
      }

      const symbolClaims: SymbolClaimRecord[] = [];
      if (p.symbols && p.symbols.length > 0 && normalizedPaths[0]) {
        for (const sym of p.symbols) {
          const claimId = `sym_${crypto.randomUUID().slice(0, 12)}`;
          this.ctx.storage.sql.exec(
            `INSERT INTO symbol_claims (
              claim_id, file_path, symbol_name, symbol_kind, handle, task_id, expires_at_ms
            ) VALUES (?, ?, ?, 'other', ?, ?, ?)
            ON CONFLICT(file_path, symbol_name, handle) DO UPDATE SET
              expires_at_ms = excluded.expires_at_ms,
              task_id = excluded.task_id`,
            claimId,
            normalizedPaths[0],
            sym,
            p.handle,
            p.task_id ?? null,
            expiresAtMs
          );
          symbolClaims.push({
            claim_id: claimId,
            file_path: normalizedPaths[0],
            symbol_name: sym,
            symbol_kind: "other",
            handle: p.handle,
            task_id: p.task_id ?? null,
            expires_at_ms: expiresAtMs,
          });
        }
      }

      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET last_activity_ms = ? WHERE handle = ?`,
        now,
        p.handle
      );

      return {
        granted: true,
        lease_ids: leaseIds,
        leases,
        symbol_claims: symbolClaims,
        expiredGroups,
      };
    });

    for (const grp of outcome.expiredGroups) {
      this.broadcastEnvelope(
        makeEnvelope(
          "LEASE_EXPIRED",
          repo,
          "@monitor",
          {
            lease_ids: grp.lease_ids,
            paths: grp.paths,
            handle: grp.handle,
            reason: "EXPIRED_BY_ALARM",
            broken_by: "@monitor",
          },
          now
        )
      );
    }

    await this.rescheduleAlarm(now);

    if (!outcome.granted) {
      this.sendEnvelope(
        ws,
        makeEnvelope(
          "LEASE_DENIED",
          repo,
          "@monitor",
          {
            request_id: p.request_id,
            handle: p.handle,
            reason: "CONTENTION",
            conflicts: outcome.conflicts,
            suggested_task_id: outcome.suggested_task_id,
            negotiation_hint: outcome.negotiation_hint,
          },
          now
        )
      );
      return;
    }

    this.broadcastEnvelope(
      makeEnvelope(
        "LEASE_GRANTED",
        repo,
        "@monitor",
        {
          request_id: p.request_id,
          handle: p.handle,
          task_id: p.task_id ?? null,
          lease_ids: outcome.lease_ids,
          leases: outcome.leases,
          symbol_claims: outcome.symbol_claims,
          expires_at_ms: expiresAtMs,
        },
        now
      )
    );
  }

  private async onLeaseRelease(
    env: Extract<Envelope, { type: "LEASE_RELEASE" }>
  ): Promise<void> {
    const p = env.payload;
    const now = Date.now();
    const releasedPaths: string[] = [];
    const releasedIds: string[] = [];

    this.ctx.storage.transactionSync(() => {
      const owned = this.ctx.storage.sql
        .exec<LeaseRow>(`SELECT * FROM leases WHERE handle = ?`, p.handle)
        .toArray();
      let rows: LeaseRow[];
      if (p.release_all) {
        rows = owned;
      } else {
        const wantedIds = new Set(p.lease_ids ?? []);
        const wantedPaths = new Set(
          (p.paths ?? [])
            .map((raw) => sanitizeRepoPath(raw))
            .filter((x): x is string => x !== null)
        );
        rows = owned.filter(
          (r) => wantedIds.has(r.lease_id) || wantedPaths.has(r.path)
        );
      }

      for (const r of rows) {
        releasedIds.push(r.lease_id);
        releasedPaths.push(r.path);
        this.ctx.storage.sql.exec(
          `DELETE FROM leases WHERE lease_id = ?`,
          r.lease_id
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM symbol_claims WHERE file_path = ? AND handle = ?`,
          r.path,
          p.handle
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM lease_waiters WHERE holder_handle = ? AND path = ?`,
          p.handle,
          r.path
        );
      }
    });

    await this.rescheduleAlarm(now);
    this.broadcastEnvelope(
      makeEnvelope(
        "LEASE_RELEASE",
        env.repo,
        env.sender_id,
        {
          handle: p.handle,
          paths: releasedPaths,
          lease_ids: releasedIds,
          release_all: p.release_all ?? false,
          reason: p.reason,
        },
        now
      )
    );
  }

  private async onLeaseYield(
    ws: WebSocket,
    env: Extract<Envelope, { type: "LEASE_YIELD" }>
  ): Promise<void> {
    const p = env.payload;
    const now = Date.now();
    const repo = env.repo;

    const normalizedPaths: string[] = [];
    for (const raw of p.paths) {
      const clean = sanitizeRepoPath(raw);
      if (!clean) {
        this.sendEnvelope(
          ws,
          makeEnvelope("ERROR", repo, "@monitor", {
            code: "INVALID_PATH",
            message: `Invalid path in LEASE_YIELD: ${raw}`,
          })
        );
        return;
      }
      normalizedPaths.push(clean);
    }

    const expiresAtMs = now + DEFAULT_LEASE_TTL_SECONDS * 1000;
    const toPresence = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        p.to_handle
      )
      .toArray()[0];

    type YieldTx =
      | { ok: true; new_lease_ids: string[] }
      | { ok: false; path: string; holder: string };

    const tx = this.ctx.storage.transactionSync<YieldTx>(() => {
      for (const path of normalizedPaths) {
        const cur = this.ctx.storage.sql
          .exec<LeaseRow>(
            `SELECT * FROM leases WHERE path = ? AND expires_at_ms > ?`,
            path,
            now
          )
          .toArray()[0];
        if (cur && cur.handle !== p.from_handle && cur.handle !== p.to_handle) {
          return { ok: false, path, holder: cur.handle };
        }
      }

      const newLeaseIds: string[] = [];
      for (const path of normalizedPaths) {
        this.ctx.storage.sql.exec(
          `DELETE FROM leases WHERE path = ?`,
          path
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM symbol_claims WHERE file_path = ? AND handle = ?`,
          path,
          p.from_handle
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM lease_waiters WHERE path = ? AND (waiter_handle = ? OR holder_handle = ?)`,
          path,
          p.to_handle,
          p.from_handle
        );

        const newId = `lease_${crypto.randomUUID().slice(0, 12)}`;
        this.ctx.storage.sql.exec(
          `INSERT INTO leases (
            lease_id, path, handle, device_id, task_id, intent,
            lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'exclusive', 'YIELDED', ?, ?, ?)`,
          newId,
          path,
          p.to_handle,
          toPresence?.device_id ?? "",
          p.task_id ?? null,
          p.intent ?? `Yielded by ${p.from_handle}`,
          now,
          now,
          expiresAtMs
        );
        newLeaseIds.push(newId);
      }

      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET last_activity_ms = ? WHERE handle IN (?, ?)`,
        now,
        p.from_handle,
        p.to_handle
      );
      return { ok: true, new_lease_ids: newLeaseIds };
    });

    if (!tx.ok) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", repo, "@monitor", {
          code: "LEASE_CONFLICT",
          message: `Cannot yield ${tx.path}: currently held by ${tx.holder}`,
        })
      );
      return;
    }

    const threadId = p.thread_id ?? `lease:${normalizedPaths[0]}`;
    const boardMsg = this.appendBoardMessage({
      thread_id: threadId,
      author_handle: p.from_handle,
      mentions: [p.to_handle],
      kind: "LEASE_NEGOTIATE",
      summary: `${p.from_handle} yielded ${normalizedPaths.join(", ")} to ${p.to_handle}`,
      body:
        p.reason ??
        `${p.from_handle} atomically yielded lease on ${normalizedPaths.join(", ")} to ${p.to_handle}.`,
      refs: {
        outcome: "LEASE_YIELD",
        paths: normalizedPaths,
        target_handle: p.to_handle,
        task_id: p.task_id ?? undefined,
      },
      created_at_ms: now,
    });

    await this.rescheduleAlarm(now);

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", repo, p.from_handle, boardMsg, now)
    );
    this.broadcastEnvelope(
      makeEnvelope(
        "LEASE_YIELD",
        repo,
        p.from_handle,
        {
          request_id: p.request_id,
          from_handle: p.from_handle,
          to_handle: p.to_handle,
          paths: normalizedPaths,
          task_id: p.task_id ?? null,
          intent: p.intent,
          new_lease_ids: tx.new_lease_ids,
          new_expires_at_ms: expiresAtMs,
          thread_id: threadId,
          board_seq: boardMsg.seq,
          reason: p.reason,
        },
        now
      )
    );

    // Wake receiving peer if parked!
    this.wakeMatchingParkedAgents({
      author_handle: p.from_handle,
      mentions: [p.to_handle],
      kind: "LEASE_NEGOTIATE",
      thread_id: threadId,
      refs: boardMsg.refs,
      trigger_seq: boardMsg.seq,
      extra_tags: ["LEASE_YIELD", "lease_yield", ...normalizedPaths],
      force_handles: [p.to_handle],
      nowMs: now,
    });
  }

  private async onSymbolClaim(
    ws: WebSocket,
    env: Extract<Envelope, { type: "SYMBOL_CLAIM" }>
  ): Promise<void> {
    const p = env.payload;
    const cleanPath = sanitizeRepoPath(p.file_path);
    if (!cleanPath) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", env.repo, "@monitor", {
          code: "INVALID_PATH",
          message: `Invalid file_path in SYMBOL_CLAIM: ${p.file_path}`,
        })
      );
      return;
    }

    const now = Date.now();
    const expiresAtMs =
      p.expires_at_ms ?? now + DEFAULT_LEASE_TTL_SECONDS * 1000;

    this.ctx.storage.transactionSync(() => {
      for (const sym of p.symbols) {
        if (p.action === "claim") {
          const claimId = `sym_${crypto.randomUUID().slice(0, 12)}`;
          this.ctx.storage.sql.exec(
            `INSERT INTO symbol_claims (
              claim_id, file_path, symbol_name, symbol_kind, handle, task_id, expires_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(file_path, symbol_name, handle) DO UPDATE SET
              symbol_kind = excluded.symbol_kind,
              task_id = excluded.task_id,
              expires_at_ms = excluded.expires_at_ms`,
            claimId,
            cleanPath,
            sym.name,
            sym.kind,
            p.handle,
            p.task_id ?? null,
            expiresAtMs
          );
        } else {
          this.ctx.storage.sql.exec(
            `DELETE FROM symbol_claims
             WHERE file_path = ? AND symbol_name = ? AND handle = ?`,
            cleanPath,
            sym.name,
            p.handle
          );
        }
      }
    });

    await this.rescheduleAlarm(now);
    this.broadcastEnvelope(env);
  }

  private onTaskClaimed(
    ws: WebSocket,
    env: Extract<Envelope, { type: "TASK_CLAIMED" }>
  ): void {
    const p = env.payload;
    const now = Date.now();
    const rows = this.getAllTaskRows();
    const target = rows.find((r) => r.task_id === p.task_id);
    if (!target) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", env.repo, "@monitor", {
          code: "TASK_NOT_FOUND",
          message: `Task ${p.task_id} not found`,
        })
      );
      return;
    }

    const dagInputs: DagTaskInput[] = rows.map((r) => ({
      task_id: r.task_id,
      depends_on: safeParseJson<string[]>(r.depends_on_json, []),
      write_scope: safeParseJson<string[]>(r.write_scope_json, []),
      status: r.status as TaskStatus,
      owner_agent_id: r.assignee_handle,
    }));
    const targetInput = dagInputs.find((d) => d.task_id === p.task_id)!;
    const check = checkTaskUnblockable(targetInput, dagInputs);
    if (!check.unblockable && target.assignee_handle !== p.handle) {
      this.sendEnvelope(
        ws,
        makeEnvelope("ERROR", env.repo, "@monitor", {
          code: "WRITE_SCOPE_OVERLAP",
          message: `Task ${p.task_id} cannot be claimed (${check.reason}: ${check.blockingTaskId})`,
          details: {
            reason: check.reason,
            blocking_task_id: check.blockingTaskId,
          },
        })
      );
      return;
    }

    const prevStatus = target.status as TaskStatus;
    this.ctx.storage.sql.exec(
      `UPDATE active_tasks
       SET status = 'in_progress', assignee_handle = ?, branch = ?, claimed_at_ms = ?, updated_at_ms = ?
       WHERE task_id = ?`,
      p.handle,
      p.branch,
      p.claimed_at_ms,
      now,
      p.task_id
    );

    this.ctx.storage.sql.exec(
      `UPDATE agent_presence
       SET active_task_id = ?, active_branch = ?, state = 'active', last_activity_ms = ?
       WHERE handle = ?`,
      p.task_id,
      p.branch,
      now,
      p.handle
    );

    this.broadcastEnvelope(env);
    this.broadcastEnvelope(
      makeEnvelope(
        "TASK_UPDATED",
        env.repo,
        "@monitor",
        {
          sprint_id: target.sprint_id,
          task_id: target.task_id,
          status: "in_progress",
          previous_status: prevStatus,
          assignee_handle: p.handle,
          branch: p.branch,
        },
        now
      )
    );

    // Serialize overlapping ready tasks
    const updatedDag: DagTaskInput[] = this.getAllTaskRows().map((r) => ({
      task_id: r.task_id,
      depends_on: safeParseJson<string[]>(r.depends_on_json, []),
      write_scope: safeParseJson<string[]>(r.write_scope_json, []),
      status: r.status as TaskStatus,
      owner_agent_id: r.assignee_handle,
    }));
    const sprint = this.getSprint();
    const readiness = evaluateTaskReadiness(
      updatedDag,
      sprint?.contracts_frozen ?? true
    );
    for (const ser of readiness.newlySerialized) {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET status = 'blocked', updated_at_ms = ? WHERE task_id = ?`,
        now,
        ser.task_id
      );
      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UPDATED",
          env.repo,
          "@monitor",
          {
            sprint_id: target.sprint_id,
            task_id: ser.task_id,
            status: "blocked",
            previous_status: "ready",
            summary: `Serialized due to write_scope overlap with ${ser.blocking_task_id}`,
          },
          now
        )
      );
    }
  }

  private onConflictReport(
    env: Extract<Envelope, { type: "CONFLICT_REPORT" }>
  ): void {
    const p = env.payload;
    const pairKey = [p.source_ref, p.target_ref].sort().join("::");

    this.ctx.storage.sql.exec(
      `INSERT INTO conflict_matrix (
        pair_key, source_ref, target_ref, source_handle, target_handle,
        status, conflicting_paths_json, hunk_previews_json, checked_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pair_key) DO UPDATE SET
        source_ref = excluded.source_ref,
        target_ref = excluded.target_ref,
        source_handle = excluded.source_handle,
        target_handle = excluded.target_handle,
        status = excluded.status,
        conflicting_paths_json = excluded.conflicting_paths_json,
        hunk_previews_json = excluded.hunk_previews_json,
        checked_at_ms = excluded.checked_at_ms`,
      pairKey,
      p.source_ref,
      p.target_ref,
      p.handle,
      p.other_handle ?? null,
      p.status,
      JSON.stringify(p.conflicting_paths),
      JSON.stringify(p.hunk_previews ?? []),
      p.checked_at_ms
    );

    this.broadcastEnvelope(env);

    if (p.status === "conflict" && p.conflicting_paths.length > 0) {
      const affected = new Set<SwarmHandle>([p.handle]);
      if (p.other_handle) affected.add(p.other_handle);

      for (const h of affected) {
        this.ctx.storage.sql.exec(
          `UPDATE active_tasks
           SET conflict_warnings_count = conflict_warnings_count + 1
           WHERE assignee_handle = ? AND status IN ('in_progress', 'in_review')`,
          h
        );
      }

      const affectedArr = [...affected];
      const boardMsg = this.appendBoardMessage({
        thread_id: `conflict:${pairKey}`,
        author_handle: p.handle,
        mentions: affectedArr,
        kind: "CONFLICT_ALERT",
        summary: `Merge conflict predicted on ${p.conflicting_paths.join(", ")}`,
        body: `Speculative merge-tree detected conflict between ${p.source_ref} and ${p.target_ref} on ${p.conflicting_paths.join(", ")}. Coordinate lease/rebase before PR handoff.`,
        refs: {
          paths: p.conflicting_paths,
          hunk_previews: p.hunk_previews,
        },
        created_at_ms: p.checked_at_ms,
      });

      this.broadcastEnvelope(
        makeEnvelope("BOARD_POST", env.repo, p.handle, boardMsg, p.checked_at_ms)
      );

      this.broadcastEnvelope(
        makeEnvelope(
          "CONFLICT_ALERT",
          env.repo,
          "@monitor",
          {
            alert_id: `conf_${crypto.randomUUID().slice(0, 12)}`,
            severity: "critical",
            source_ref: p.source_ref,
            target_ref: p.target_ref,
            affected_handles: affectedArr,
            conflicting_paths: p.conflicting_paths,
            hunk_previews: p.hunk_previews,
            board_seq: boardMsg.seq,
            recommended_action:
              "Negotiate lease or rebase onto peer shadow WIP before committing",
            detected_at_ms: p.checked_at_ms,
          },
          p.checked_at_ms
        )
      );

      this.wakeMatchingParkedAgents({
        author_handle: p.handle,
        mentions: affectedArr,
        kind: "CONFLICT_ALERT",
        thread_id: boardMsg.thread_id,
        refs: boardMsg.refs,
        trigger_seq: boardMsg.seq,
        nowMs: p.checked_at_ms,
      });
    }
  }

  private async onPrStateChanged(
    env: Extract<Envelope, { type: "PR_STATE_CHANGED" }>
  ): Promise<void> {
    const p = env.payload;
    const now = Date.now();
    const task = this.findTaskForPr(p.task_id ?? null, p.pr_number, p.branch);
    let assignedReviewer =
      p.reviewer_handle ?? (task?.reviewer_handle as SwarmHandle | null) ?? null;

    if (task) {
      const authorHandle = (p.author_handle ??
        task.assignee_handle ??
        "@builder-a") as SwarmHandle;
      const authorRow = this.ctx.storage.sql
        .exec<AgentPresenceRow>(
          `SELECT * FROM agent_presence WHERE handle = ?`,
          authorHandle
        )
        .toArray()[0];
      const authorFamily =
        p.author_model_family ??
        ((authorRow?.model_family as ModelFamily | undefined) ?? "anthropic");

      if (
        !assignedReviewer &&
        (p.state === "opened" || p.state === "review_requested")
      ) {
        const selection = this.pickReviewerForTask(authorHandle, authorFamily);
        assignedReviewer = selection.reviewer_agent_id as SwarmHandle | null;
      }

      const nextStatus: TaskStatus =
        p.state === "merged"
          ? "merged"
          : p.state === "opened" ||
              p.state === "review_requested" ||
              p.state === "ci_pending" ||
              p.state === "ci_green"
            ? "in_review"
            : (task.status as TaskStatus);

      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET
          pr_number = ?,
          pr_url = COALESCE(?, pr_url),
          branch = COALESCE(?, branch),
          reviewer_handle = COALESCE(?, reviewer_handle),
          ci_status = COALESCE(?, ci_status),
          review_verdict = COALESCE(?, review_verdict),
          status = ?,
          pr_opened_at_ms = COALESCE(pr_opened_at_ms, ?),
          updated_at_ms = ?
         WHERE task_id = ?`,
        p.pr_number,
        p.pr_url ?? null,
        p.branch,
        assignedReviewer,
        p.ci_status ?? null,
        p.review_verdict ?? null,
        nextStatus,
        now,
        now,
        task.task_id
      );

      if (p.state === "opened" || p.state === "review_requested") {
        this.ctx.storage.sql.exec(
          `DELETE FROM leases WHERE handle = ? AND (task_id = ? OR task_id IS NULL)`,
          authorHandle,
          task.task_id
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM symbol_claims WHERE handle = ? AND (task_id = ? OR task_id IS NULL)`,
          authorHandle,
          task.task_id
        );
        await this.rescheduleAlarm(now);
      }

      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UPDATED",
          env.repo,
          "@monitor",
          {
            sprint_id: task.sprint_id,
            task_id: task.task_id,
            status: nextStatus,
            previous_status: task.status as TaskStatus,
            assignee_handle: task.assignee_handle as SwarmHandle | null,
            reviewer_handle: assignedReviewer,
            pr_number: p.pr_number,
            pr_url: p.pr_url ?? task.pr_url,
            branch: p.branch,
          },
          now
        )
      );
    }

    const reviewerRow = assignedReviewer
      ? this.ctx.storage.sql
          .exec<AgentPresenceRow>(
            `SELECT * FROM agent_presence WHERE handle = ?`,
            assignedReviewer
          )
          .toArray()[0]
      : undefined;

    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        env.repo,
        env.sender_id,
        {
          ...p,
          task_id: task?.task_id ?? p.task_id ?? null,
          sprint_id: task?.sprint_id ?? p.sprint_id ?? null,
          reviewer_handle: assignedReviewer,
          reviewer_model_family:
            (reviewerRow?.model_family as ModelFamily | undefined) ?? null,
        },
        now
      )
    );
  }

  // ==========================================================================
  // Internal HTTP Handlers (Board Replay, Kickoff, Sprint DAG, GitHub Webhooks)
  // ==========================================================================

  private handleGetBoard(url: URL): Response {
    const sinceSeq = Math.max(
      0,
      Number.parseInt(url.searchParams.get("since_seq") ?? "0", 10) || 0
    );
    const handleFilter = url.searchParams.get("handle")?.trim() || null;
    const kindFilter = url.searchParams.get("kind")?.trim() || null;
    const threadFilter = url.searchParams.get("thread_id")?.trim() || null;
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, rawLimit))
      : 50;

    const conditions = ["seq > ?"];
    const params: unknown[] = [sinceSeq];

    if (handleFilter) {
      conditions.push("(author_handle = ? OR mentions_json LIKE ?)");
      params.push(handleFilter, `%"${handleFilter}"%`);
    }
    if (kindFilter) {
      conditions.push("kind = ?");
      params.push(kindFilter);
    }
    if (threadFilter) {
      conditions.push("thread_id = ?");
      params.push(threadFilter);
    }
    params.push(limit + 1);

    const rows = this.ctx.storage.sql
      .exec<BoardMessageRow>(
        `SELECT * FROM board_messages WHERE ${conditions.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
        ...params
      )
      .toArray();

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const messages = sliced.map((r) => this.rowToBoardMessage(r));
    const headSeq = this.getHeadSeq();
    const nextSinceSeq =
      messages.length > 0 ? messages[messages.length - 1]!.seq : sinceSeq;

    return Response.json({
      repo: this.getRepo(),
      head_seq: headSeq,
      since_seq: sinceSeq,
      messages,
      has_more: hasMore,
      next_since_seq: nextSinceSeq,
    });
  }

  private async handleSprintKickoff(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      repo: string;
      sprint_id: string;
      name: string;
      spec_markdown: string;
      kickoff_source: "cli_spec" | "github_issue" | "api";
      issue_number?: number;
    };
    const now = Date.now();
    this.setRepo(body.repo);

    const sprint: SprintSummary = {
      sprint_id: body.sprint_id,
      name: body.name,
      spec_summary: body.spec_markdown.slice(0, 280),
      kickoff_source: body.kickoff_source,
      status: "kickoff",
      contracts_frozen: false,
      contract_branch: `sprint/${body.sprint_id}/contracts`,
      contract_base_sha: null,
      total_story_points: 0,
      completed_story_points: 0,
      started_at_ms: now,
      target_end_ms: null,
      closed_at_ms: null,
    };
    this.setSprint(sprint);
    this.setMeta("kickoff_spec_markdown", body.spec_markdown);
    this.ctx.storage.sql.exec(`DELETE FROM active_tasks`);

    const boardMsg = this.appendBoardMessage({
      sprint_id: body.sprint_id,
      thread_id: `sprint:${body.sprint_id}`,
      author_handle: "@monitor",
      mentions: ["@all"],
      kind: "BRIEF",
      summary: `Sprint kickoff: ${body.name}`,
      body: body.spec_markdown.slice(0, 880),
      created_at_ms: now,
    });

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", body.repo, "@monitor", boardMsg, now)
    );
    this.wakeMatchingParkedAgents({
      author_handle: "@monitor",
      mentions: ["@all"],
      kind: "BRIEF",
      thread_id: boardMsg.thread_id,
      trigger_seq: boardMsg.seq,
      nowMs: now,
    });

    await this.rescheduleAlarm(now);
    return Response.json({
      ok: true,
      sprint,
      assigned_architect_pending: true,
    });
  }

  private async handleLoadSprint(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      repo: string;
      sprint: SprintSummary;
      contract_paths?: string[];
      require_cross_model_review?: boolean;
      default_branch?: string;
      tasks: TaskRecord[];
    };

    const now = Date.now();
    this.setRepo(body.repo);
    this.setSprint(body.sprint);
    if (body.contract_paths) {
      this.setMeta("contract_paths_json", JSON.stringify(body.contract_paths));
    }
    if (body.require_cross_model_review !== undefined) {
      this.setMeta(
        "require_cross_model_review",
        body.require_cross_model_review ? "true" : "false"
      );
    }
    if (body.default_branch) {
      this.setMeta("default_branch", body.default_branch);
    }
    this.deleteMeta("last_total_stall_alert_ms");

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM active_tasks`);
      for (const t of body.tasks) {
        this.ctx.storage.sql.exec(
          `INSERT INTO active_tasks (
            task_id, sprint_id, title, description, category, story_points, priority,
            status, write_scope_json, read_only_contracts_json, depends_on_json,
            dod_json, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          t.task_id,
          t.sprint_id,
          t.title,
          t.description ?? "",
          t.category ?? "general",
          t.story_points ?? 1,
          t.priority ?? 100,
          t.status,
          JSON.stringify(t.write_scope),
          JSON.stringify(t.read_only_contracts ?? []),
          JSON.stringify(t.depends_on),
          JSON.stringify(t.definition_of_done ?? []),
          now
        );
      }
    });

    const unblockedIds: string[] = [];
    if (body.sprint.contracts_frozen) {
      this.ctx.storage.sql.exec(
        `UPDATE agent_presence SET role = 'builder' WHERE role = 'architect'`
      );
      for (const t of body.tasks) {
        if (t.status === "ready") {
          unblockedIds.push(t.task_id);
          this.broadcastEnvelope(
            makeEnvelope(
              "TASK_UNBLOCKED",
              body.repo,
              "@monitor",
              {
                sprint_id: t.sprint_id,
                task_id: t.task_id,
                title: t.title,
                category: t.category,
                story_points: t.story_points,
                write_scope: t.write_scope,
                unblocked_by_task_id: null,
                unblocked_reason: "CONTRACTS_FROZEN",
              },
              now
            )
          );
        }
      }
    }

    await this.rescheduleAlarm(now);
    return Response.json({
      ok: true,
      sprint: body.sprint,
      tasks: this.getAllTaskRows().map((r) => this.rowToTask(r)),
      unblocked_task_ids: unblockedIds,
      cfd: this.computeCfdSnapshot(body.sprint.sprint_id),
    });
  }

  private async handleFreezeContracts(
    sprintId: string,
    request: Request
  ): Promise<Response> {
    const body = (await request.json()) as {
      contract_branch: string;
      contract_base_sha: string;
      files: string[];
      approved_by_handles: SwarmHandle[];
    };
    const sprint = this.getSprint();
    if (!sprint || sprint.sprint_id !== sprintId) {
      return Response.json({ ok: false, error: "Sprint not found" }, { status: 404 });
    }

    const now = Date.now();
    const updatedSprint: SprintSummary = {
      ...sprint,
      status: "active",
      contracts_frozen: true,
      contract_branch: body.contract_branch,
      contract_base_sha: body.contract_base_sha,
    };
    this.setSprint(updatedSprint);

    // Ephemeral architect transitions to builder
    this.ctx.storage.sql.exec(
      `UPDATE agent_presence SET role = 'builder' WHERE role = 'architect'`
    );

    const rows = this.getAllTaskRows();
    const dagInputs: DagTaskInput[] = rows.map((r) => ({
      task_id: r.task_id,
      depends_on: safeParseJson<string[]>(r.depends_on_json, []),
      write_scope: safeParseJson<string[]>(r.write_scope_json, []),
      status: r.status as TaskStatus,
      owner_agent_id: r.assignee_handle,
    }));
    const { newlyReady } = evaluateTaskReadiness(dagInputs, true);

    for (const tid of newlyReady) {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET status = 'ready', updated_at_ms = ? WHERE task_id = ?`,
        now,
        tid
      );
    }

    const repo = this.getRepo();
    const boardMsg = this.appendBoardMessage({
      sprint_id: sprintId,
      thread_id: `sprint:${sprintId}:contracts`,
      author_handle: body.approved_by_handles[0] ?? "@builder-a",
      mentions: ["@all"],
      kind: "CONTRACT_RFC",
      summary: `Contracts frozen on ${body.contract_branch} @ ${body.contract_base_sha.slice(0, 7)}`,
      body: `Frozen sprint contracts (${body.files.join(", ") || "all contracts"}). Unblocked tasks: ${newlyReady.join(", ") || "none"}.`,
      refs: {
        outcome: "CONTRACT_FROZEN",
        contract_base_sha: body.contract_base_sha,
        paths: body.files,
        votes_for: body.approved_by_handles,
      },
      created_at_ms: now,
    });

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", repo, boardMsg.author_handle, boardMsg, now)
    );
    this.broadcastEnvelope(
      makeEnvelope(
        "CONTRACT_FROZEN",
        repo,
        boardMsg.author_handle,
        {
          sprint_id: sprintId,
          rfc_id: null,
          contract_branch: body.contract_branch,
          contract_base_sha: body.contract_base_sha,
          files: body.files,
          approved_by_handles: body.approved_by_handles,
          consensus_votes: Math.max(1, body.approved_by_handles.length),
          board_seq: boardMsg.seq,
          frozen_at_ms: now,
        },
        now
      )
    );

    const byId = new Map(rows.map((r) => [r.task_id, r]));
    for (const tid of newlyReady) {
      const taskRow = byId.get(tid);
      if (!taskRow) continue;
      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UNBLOCKED",
          repo,
          "@monitor",
          {
            sprint_id: sprintId,
            task_id: tid,
            title: taskRow.title,
            category: taskRow.category,
            story_points: taskRow.story_points,
            write_scope: safeParseJson<string[]>(taskRow.write_scope_json, []),
            unblocked_by_task_id: null,
            unblocked_reason: "CONTRACTS_FROZEN",
          },
          now
        )
      );
    }

    this.wakeMatchingParkedAgents({
      author_handle: boardMsg.author_handle,
      mentions: ["@all"],
      kind: "CONTRACT_RFC",
      thread_id: boardMsg.thread_id,
      refs: boardMsg.refs,
      trigger_seq: boardMsg.seq,
      extra_tags: ["CONTRACT_FROZEN", ...newlyReady],
      nowMs: now,
    });

    await this.rescheduleAlarm(now);
    return Response.json({
      ok: true,
      sprint_id: sprintId,
      contract_branch: body.contract_branch,
      contract_base_sha: body.contract_base_sha,
      unblocked_task_ids: newlyReady,
      cfd: this.computeCfdSnapshot(sprintId),
    });
  }

  // ==========================================================================
  // GitHub Webhook Internal Handlers (Autonomous — ZERO Human Release Gate!)
  // ==========================================================================

  private findTaskForPr(
    taskId: string | null,
    prNumber: number | null,
    branch: string | null
  ): ActiveTaskRow | undefined {
    const all = this.getAllTaskRows();
    if (taskId) {
      const byId = all.find((t) => t.task_id === taskId);
      if (byId) return byId;
    }
    if (prNumber) {
      const byPr = all.find((t) => t.pr_number === prNumber);
      if (byPr) return byPr;
    }
    if (branch) {
      const byBranch = all.find((t) => t.branch === branch);
      if (byBranch) return byBranch;
    }
    return undefined;
  }

  private pickReviewerForTask(
    authorHandle: SwarmHandle,
    authorModelFamily: ModelFamily
  ) {
    const agents = this.getAllPresenceRows();
    const reviewCounts = new Map<string, number>();
    for (const t of this.getAllTaskRows()) {
      if (t.reviewer_handle && t.status === "in_review") {
        reviewCounts.set(
          t.reviewer_handle,
          (reviewCounts.get(t.reviewer_handle) ?? 0) + 1
        );
      }
    }

    const candidates: ReviewerCandidate[] = agents
      .filter((a) => a.state !== "offline")
      .map((a) => ({
        agent_id: a.handle,
        model_family: a.model_family as ModelFamily,
        status: a.state,
        role: a.role as SwarmRole,
        capabilities: a.role === "verifier" ? ["review"] : ["code", "review"],
        active_reviews: reviewCounts.get(a.handle) ?? 0,
      }));

    return selectCrossModelReviewer(authorHandle, authorModelFamily, candidates);
  }

  private hasActiveConflictForBranch(branch: string | null): boolean {
    if (!branch) return false;
    const rows = this.ctx.storage.sql
      .exec<ConflictMatrixRow>(
        `SELECT * FROM conflict_matrix WHERE status = 'conflict' AND (source_ref LIKE ? OR target_ref LIKE ?)`,
        `%${branch}%`,
        `%${branch}%`
      )
      .toArray();
    return rows.length > 0;
  }

  private evaluateAutonomousMergeDecision(task: ActiveTaskRow): {
    merge_decision: "squash_merge" | "wait";
    pr_number?: number;
    task_id?: string | null;
    sprint_id?: string | null;
    branch?: string;
    title?: string;
    default_branch?: string;
    changed_files?: string[];
  } {
    if (isSwarmHalted(this.env)) return { merge_decision: "wait" };
    if (task.status === "merged" || !task.pr_number) {
      return { merge_decision: "wait" };
    }
    if (task.ci_status !== "success" || task.review_verdict !== "approve") {
      return { merge_decision: "wait" };
    }
    if (this.hasActiveConflictForBranch(task.branch)) {
      return { merge_decision: "wait" };
    }

    return {
      merge_decision: "squash_merge",
      pr_number: task.pr_number,
      task_id: task.task_id,
      sprint_id: task.sprint_id,
      branch: task.branch ?? undefined,
      title: task.title,
      default_branch: this.getDefaultBranch(),
      changed_files: safeParseJson<string[]>(task.changed_files_json, []),
    };
  }

  private async handleGitHubPullRequest(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      action: string;
      pr_number: number;
      pr_url: string;
      title: string;
      body: string;
      branch: string;
      head_sha: string;
      base_branch: string;
      author_login: string;
      changed_files: string[];
    };

    const now = Date.now();
    const inferredTaskId = extractTaskIdFromBranchOrText(
      body.branch,
      body.title,
      body.body
    );
    const task = this.findTaskForPr(inferredTaskId, body.pr_number, body.branch);
    let assignedReviewer: SwarmHandle | null =
      (task?.reviewer_handle as SwarmHandle | null) ?? null;

    if (task) {
      const authorHandle = (task.assignee_handle ?? "@builder-a") as SwarmHandle;
      const authorRow = this.ctx.storage.sql
        .exec<AgentPresenceRow>(
          `SELECT * FROM agent_presence WHERE handle = ?`,
          authorHandle
        )
        .toArray()[0];
      const authorFamily =
        (authorRow?.model_family as ModelFamily | undefined) ?? "anthropic";

      if (
        !assignedReviewer &&
        (body.action === "opened" || body.action === "reopened")
      ) {
        const picked = this.pickReviewerForTask(authorHandle, authorFamily);
        assignedReviewer = picked.reviewer_agent_id as SwarmHandle | null;
      }

      const prevStatus = task.status as TaskStatus;
      const nextStatus: TaskStatus =
        body.action === "closed"
          ? "blocked"
          : task.status === "merged"
            ? "merged"
            : "in_review";

      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET
          pr_number = ?,
          pr_url = ?,
          branch = ?,
          reviewer_handle = COALESCE(?, reviewer_handle),
          changed_files_json = CASE WHEN ? != '[]' THEN ? ELSE changed_files_json END,
          status = ?,
          pr_opened_at_ms = COALESCE(pr_opened_at_ms, ?),
          updated_at_ms = ?
         WHERE task_id = ?`,
        body.pr_number,
        body.pr_url,
        body.branch,
        assignedReviewer,
        JSON.stringify(body.changed_files),
        JSON.stringify(body.changed_files),
        nextStatus,
        now,
        now,
        task.task_id
      );

      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UPDATED",
          this.getRepo(),
          "@monitor",
          {
            sprint_id: task.sprint_id,
            task_id: task.task_id,
            status: nextStatus,
            previous_status: prevStatus,
            assignee_handle: authorHandle,
            reviewer_handle: assignedReviewer,
            pr_number: body.pr_number,
            pr_url: body.pr_url,
            branch: body.branch,
          },
          now
        )
      );
    }

    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        this.getRepo(),
        "@monitor",
        {
          task_id: task?.task_id ?? null,
          sprint_id: task?.sprint_id ?? null,
          pr_number: body.pr_number,
          pr_url: body.pr_url,
          title: body.title,
          branch: body.branch,
          author_handle: (task?.assignee_handle as SwarmHandle | null) ?? null,
          reviewer_handle: assignedReviewer,
          state: body.action === "closed" ? "closed" : "opened",
        },
        now
      )
    );

    return Response.json({
      ok: true,
      task_id: task?.task_id ?? null,
      reviewer_handle: assignedReviewer,
    });
  }

  private async handleGitHubCheckSuite(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      pr_number: number | null;
      branch: string | null;
      head_sha: string;
      conclusion: string;
    };

    const now = Date.now();
    const task = this.findTaskForPr(null, body.pr_number, body.branch);
    if (!task) return Response.json({ merge_decision: "wait" });

    const ciStatus: "success" | "failure" | "neutral" =
      body.conclusion === "success"
        ? "success"
        : body.conclusion === "failure" ||
            body.conclusion === "timed_out" ||
            body.conclusion === "cancelled"
          ? "failure"
          : "neutral";

    if (ciStatus === "failure") {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET ci_status = 'failure',
             ci_failure_count = ci_failure_count + 1,
             first_pass_ci_green = 0,
             rework_cycles = rework_cycles + 1,
             updated_at_ms = ?
         WHERE task_id = ?`,
        now,
        task.task_id
      );
    } else if (ciStatus === "success") {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET ci_status = 'success', ci_failure_count = 0, updated_at_ms = ?
         WHERE task_id = ?`,
        now,
        task.task_id
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET ci_status = 'neutral', updated_at_ms = ? WHERE task_id = ?`,
        now,
        task.task_id
      );
    }

    const updated = this.ctx.storage.sql
      .exec<ActiveTaskRow>(
        `SELECT * FROM active_tasks WHERE task_id = ?`,
        task.task_id
      )
      .toArray()[0]!;

    // 3x Consecutive CI Failure Rollback by @monitor
    if (ciStatus === "failure" && updated.ci_failure_count >= CI_ROLLBACK_THRESHOLD) {
      const failCount = updated.ci_failure_count;
      const author = (updated.assignee_handle ?? "@builder-a") as SwarmHandle;
      const verifier = (updated.reviewer_handle ?? "@verifier") as SwarmHandle;

      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `UPDATE active_tasks
           SET status = 'ready', ci_status = 'pending', ci_failure_count = 0,
               review_verdict = 'pending', updated_at_ms = ?
           WHERE task_id = ?`,
          now,
          updated.task_id
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM leases WHERE task_id = ?`,
          updated.task_id
        );
      });
      await this.rescheduleAlarm(now);

      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UPDATED",
          this.getRepo(),
          "@monitor",
          {
            sprint_id: updated.sprint_id,
            task_id: updated.task_id,
            status: "ready",
            previous_status: updated.status as TaskStatus,
            assignee_handle: author,
            reviewer_handle: verifier,
            pr_number: updated.pr_number,
            branch: updated.branch,
            ci_failure_count: failCount,
            summary: `Rolled back retry loop after ${failCount} consecutive CI failures`,
          },
          now
        )
      );

      this.emitStallAlert({
        cause: "CI_RETRY_ROLLBACK",
        affected_handles: [author, verifier],
        mentions: [author, verifier],
        thread_id: `task:${updated.task_id}`,
        summary: `CI failed ${failCount}x on ${updated.task_id} (PR #${updated.pr_number ?? 0}) -> retry loop reset`,
        body: `@monitor rolled back ${updated.task_id} after ${failCount} consecutive CI failures, cleared branch leases, and reset task to ready for clean retry.`,
        action_taken: `Reset ${updated.task_id} retry loop after ${failCount} CI failures`,
        blocking_task_ids: [updated.task_id],
        ci_failure_count: failCount,
        outcome: "CI_ROLLBACK",
        force_wake_handles: [author, verifier],
        nowMs: now,
      });

      return Response.json({
        merge_decision: "wait",
        ci_rollback_triggered: true,
        task_id: updated.task_id,
        pr_number: updated.pr_number,
      });
    }

    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        this.getRepo(),
        "@monitor",
        {
          task_id: updated.task_id,
          sprint_id: updated.sprint_id,
          pr_number: updated.pr_number ?? body.pr_number ?? 1,
          pr_url: updated.pr_url ?? undefined,
          title: updated.title,
          branch: updated.branch ?? body.branch ?? "unknown",
          author_handle: updated.assignee_handle as SwarmHandle | null,
          reviewer_handle: updated.reviewer_handle as SwarmHandle | null,
          state: ciStatus === "success" ? "ci_green" : "ci_failed",
          ci_status: ciStatus,
          ci_failure_count: updated.ci_failure_count,
          review_verdict: updated.review_verdict as
            | "pending"
            | "approve"
            | "request_changes",
        },
        now
      )
    );

    return Response.json(this.evaluateAutonomousMergeDecision(updated));
  }

  private async handleGitHubPullRequestReview(
    request: Request
  ): Promise<Response> {
    const body = (await request.json()) as {
      pr_number: number;
      branch: string;
      state: string;
      reviewer_login: string;
      review_body: string;
    };

    const now = Date.now();
    const task = this.findTaskForPr(null, body.pr_number, body.branch);
    if (!task) return Response.json({ merge_decision: "wait" });

    const trailer = parseReviewerTrailer(body.review_body);
    const reviewerHandle: SwarmHandle =
      trailer.handle ??
      ((task.reviewer_handle as SwarmHandle | null) ?? "@verifier");

    // Never allow self-approval by the task's author
    if (
      body.state === "approved" &&
      task.assignee_handle &&
      reviewerHandle === task.assignee_handle
    ) {
      return Response.json({ merge_decision: "wait", ignored: "self_review" });
    }

    // Enforce cross-model review whenever 2+ model families are clocked in
    if (body.state === "approved" && this.getRequireCrossModelReview()) {
      const authorRow = task.assignee_handle
        ? this.ctx.storage.sql
            .exec<AgentPresenceRow>(
              `SELECT * FROM agent_presence WHERE handle = ?`,
              task.assignee_handle
            )
            .toArray()[0]
        : undefined;
      const reviewerRow = this.ctx.storage.sql
        .exec<AgentPresenceRow>(
          `SELECT * FROM agent_presence WHERE handle = ?`,
          reviewerHandle
        )
        .toArray()[0];

      const authorFamily = authorRow?.model_family as ModelFamily | undefined;
      const reviewerFamily =
        trailer.model_family ??
        (reviewerRow?.model_family as ModelFamily | undefined);

      if (authorFamily && reviewerFamily && authorFamily === reviewerFamily) {
        const otherFamilyOnline =
          this.ctx.storage.sql
            .exec<{ cnt: number }>(
              `SELECT COUNT(*) AS cnt FROM agent_presence
               WHERE state != 'offline' AND model_family != ? AND handle != ?`,
              authorFamily,
              task.assignee_handle ?? ""
            )
            .toArray()[0]?.cnt ?? 0;
        if (otherFamilyOnline > 0) {
          return Response.json({
            merge_decision: "wait",
            ignored: "cross_model_review_required",
          });
        }
      }
    }

    if (body.state !== "approved" && body.state !== "changes_requested") {
      return Response.json({ merge_decision: "wait" });
    }

    const verdict: "approve" | "request_changes" =
      body.state === "approved" ? "approve" : "request_changes";

    if (verdict === "request_changes") {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET review_verdict = 'request_changes', reviewer_handle = ?,
             rework_cycles = rework_cycles + 1, updated_at_ms = ?
         WHERE task_id = ?`,
        reviewerHandle,
        now,
        task.task_id
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks
         SET review_verdict = 'approve', reviewer_handle = ?, updated_at_ms = ?
         WHERE task_id = ?`,
        reviewerHandle,
        now,
        task.task_id
      );
    }

    const updated = this.ctx.storage.sql
      .exec<ActiveTaskRow>(
        `SELECT * FROM active_tasks WHERE task_id = ?`,
        task.task_id
      )
      .toArray()[0]!;

    const authorHandle = (updated.assignee_handle ?? "@builder-a") as SwarmHandle;
    const verdictMsg = this.appendBoardMessage({
      sprint_id: updated.sprint_id,
      thread_id: `pr:${updated.pr_number ?? body.pr_number}`,
      author_handle: reviewerHandle,
      mentions: [authorHandle],
      kind: "VERIFY_VERDICT",
      summary: `${reviewerHandle} ${verdict === "approve" ? "APPROVED" : "REQUESTED CHANGES"} on PR #${body.pr_number}`,
      body: (body.review_body || `${verdict} on PR #${body.pr_number}`).slice(0, 880),
      refs: {
        pr_number: body.pr_number,
        task_id: updated.task_id,
        outcome: verdict === "approve" ? "APPROVE" : "REQUEST_CHANGES",
      },
      created_at_ms: now,
    });

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", this.getRepo(), reviewerHandle, verdictMsg, now)
    );
    this.broadcastEnvelope(
      makeEnvelope(
        "PR_STATE_CHANGED",
        this.getRepo(),
        reviewerHandle,
        {
          task_id: updated.task_id,
          sprint_id: updated.sprint_id,
          pr_number: updated.pr_number ?? body.pr_number,
          pr_url: updated.pr_url ?? undefined,
          title: updated.title,
          branch: updated.branch ?? body.branch,
          author_handle: authorHandle,
          reviewer_handle: reviewerHandle,
          state: verdict === "approve" ? "approved" : "changes_requested",
          ci_status: updated.ci_status as
            | "pending"
            | "success"
            | "failure"
            | "neutral",
          review_verdict: verdict,
        },
        now
      )
    );

    // Wake author if parked on review verdict
    this.wakeMatchingParkedAgents({
      author_handle: reviewerHandle,
      mentions: [authorHandle],
      kind: "VERIFY_VERDICT",
      thread_id: verdictMsg.thread_id,
      refs: verdictMsg.refs,
      trigger_seq: verdictMsg.seq,
      nowMs: now,
    });

    return Response.json(this.evaluateAutonomousMergeDecision(updated));
  }

  private async handleGitHubTaskMerged(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      pr_number?: number;
      task_id?: string | null;
      branch?: string;
      merge_sha: string;
      default_branch: string;
      changed_files?: string[];
    };

    const now = Date.now();
    const repo = this.getRepo();
    const task = this.findTaskForPr(
      body.task_id ?? null,
      body.pr_number ?? null,
      body.branch ?? null
    );

    if (!task) {
      this.broadcastEnvelope(
        makeEnvelope(
          "MERGE_RIPPLE",
          repo,
          "@monitor",
          {
            default_branch: body.default_branch,
            head_sha: body.merge_sha,
            merged_pr_number: body.pr_number ?? null,
            merged_task_id: null,
            changed_files: body.changed_files ?? [],
            unblocked_task_ids: [],
            pushed_at_ms: now,
          },
          now
        )
      );
      return Response.json({
        ok: true,
        already_merged: true,
        unblocked_task_ids: [],
        all_tasks_merged: false,
      });
    }

    if (task.status === "merged") {
      return Response.json({
        ok: true,
        already_merged: true,
        unblocked_task_ids: [],
        all_tasks_merged: false,
      });
    }

    const prevStatus = task.status as TaskStatus;
    this.ctx.storage.sql.exec(
      `UPDATE active_tasks SET status = 'merged', updated_at_ms = ? WHERE task_id = ?`,
      now,
      task.task_id
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM leases WHERE task_id = ?`,
      task.task_id
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM symbol_claims WHERE task_id = ?`,
      task.task_id
    );

    if (task.assignee_handle) {
      this.ctx.storage.sql.exec(
        `UPDATE agent_presence
         SET active_task_id = NULL, active_branch = NULL, last_activity_ms = ?
         WHERE handle = ?`,
        now,
        task.assignee_handle
      );
    }

    // Recompute downstream unblocked tasks
    const allRows = this.getAllTaskRows();
    const dagInputs: DagTaskInput[] = allRows.map((r) => ({
      task_id: r.task_id,
      depends_on: safeParseJson<string[]>(r.depends_on_json, []),
      write_scope: safeParseJson<string[]>(r.write_scope_json, []),
      status: r.status as TaskStatus,
      owner_agent_id: r.assignee_handle,
    }));
    const sprint = this.getSprint();
    const { newlyReady } = evaluateTaskReadiness(
      dagInputs,
      sprint?.contracts_frozen ?? true
    );
    const byId = new Map(allRows.map((r) => [r.task_id, r]));
    for (const tid of newlyReady) {
      this.ctx.storage.sql.exec(
        `UPDATE active_tasks SET status = 'ready', updated_at_ms = ? WHERE task_id = ?`,
        now,
        tid
      );
    }

    const sprintTasks = this.getAllTaskRows().filter(
      (t) => t.sprint_id === task.sprint_id
    );
    const allTasksMerged =
      sprintTasks.length > 0 && sprintTasks.every((t) => t.status === "merged");

    const cfd = this.computeCfdSnapshot(task.sprint_id);
    if (sprint && sprint.sprint_id === task.sprint_id) {
      this.setSprint({
        ...sprint,
        status: allTasksMerged ? "closed" : sprint.status,
        completed_story_points: cfd.completed_sp,
        closed_at_ms: allTasksMerged ? now : sprint.closed_at_ms ?? null,
      });
    }

    const authorHandle = (task.assignee_handle ?? "@builder-a") as SwarmHandle;
    const verifierHandle = (task.reviewer_handle as SwarmHandle | null) ?? null;
    const authorRow = this.ctx.storage.sql
      .exec<AgentPresenceRow>(
        `SELECT * FROM agent_presence WHERE handle = ?`,
        authorHandle
      )
      .toArray()[0];
    const verifierRow = verifierHandle
      ? this.ctx.storage.sql
          .exec<AgentPresenceRow>(
            `SELECT * FROM agent_presence WHERE handle = ?`,
            verifierHandle
          )
          .toArray()[0]
      : undefined;

    const changedFiles =
      body.changed_files && body.changed_files.length > 0
        ? body.changed_files
        : safeParseJson<string[]>(task.changed_files_json, []);

    if (task.pr_number) {
      this.broadcastEnvelope(
        makeEnvelope(
          "PR_STATE_CHANGED",
          repo,
          "@monitor",
          {
            task_id: task.task_id,
            sprint_id: task.sprint_id,
            pr_number: task.pr_number,
            pr_url: task.pr_url ?? undefined,
            title: task.title,
            branch: task.branch ?? `pr-${task.pr_number}`,
            author_handle: authorHandle,
            reviewer_handle: verifierHandle,
            state: "merged",
            ci_status: "success",
            review_verdict: "approve",
            merge_sha: body.merge_sha,
          },
          now
        )
      );
    }

    this.broadcastEnvelope(
      makeEnvelope(
        "TASK_UPDATED",
        repo,
        "@monitor",
        {
          sprint_id: task.sprint_id,
          task_id: task.task_id,
          status: "merged",
          previous_status: prevStatus,
          assignee_handle: authorHandle,
          reviewer_handle: verifierHandle,
          pr_number: task.pr_number,
          branch: task.branch,
        },
        now
      )
    );

    for (const tid of newlyReady) {
      const unlocked = byId.get(tid);
      if (!unlocked) continue;
      const deps = safeParseJson<string[]>(unlocked.depends_on_json, []);
      this.broadcastEnvelope(
        makeEnvelope(
          "TASK_UNBLOCKED",
          repo,
          "@monitor",
          {
            sprint_id: unlocked.sprint_id,
            task_id: unlocked.task_id,
            title: unlocked.title,
            category: unlocked.category,
            story_points: unlocked.story_points,
            write_scope: safeParseJson<string[]>(unlocked.write_scope_json, []),
            unblocked_by_task_id: task.task_id,
            unblocked_reason: deps.includes(task.task_id)
              ? "DEPS_MERGED"
              : "WRITE_SCOPE_CLEARED",
          },
          now
        )
      );
    }

    // Post MERGE_RIPPLE to board + broadcast + wake parked peers
    const rippleMsg = this.appendBoardMessage({
      sprint_id: task.sprint_id,
      thread_id: `merge:${task.task_id}`,
      author_handle: "@monitor",
      mentions: ["@all"],
      kind: "MERGE_RIPPLE",
      summary: `Merged ${task.task_id} (PR #${task.pr_number ?? 0}) -> ${body.merge_sha.slice(0, 7)}`,
      body: `Squash-merged ${task.task_id} by ${authorHandle} (verified by ${verifierHandle ?? "cross-model"}). Unblocked: ${newlyReady.join(", ") || "none"}. Run git fetch origin ${body.default_branch}.`,
      refs: {
        task_id: task.task_id,
        pr_number: task.pr_number ?? undefined,
        merge_sha: body.merge_sha,
        paths: changedFiles,
      },
      created_at_ms: now,
    });

    this.broadcastEnvelope(
      makeEnvelope("BOARD_POST", repo, "@monitor", rippleMsg, now)
    );
    this.broadcastEnvelope(
      makeEnvelope(
        "MERGE_RIPPLE",
        repo,
        "@monitor",
        {
          default_branch: body.default_branch,
          head_sha: body.merge_sha,
          merged_pr_number: task.pr_number,
          merged_task_id: task.task_id,
          author_handle: authorHandle,
          verifier_handle: verifierHandle,
          changed_files: changedFiles,
          unblocked_task_ids: newlyReady,
          board_seq: rippleMsg.seq,
          pushed_at_ms: now,
        },
        now
      )
    );

    this.wakeMatchingParkedAgents({
      author_handle: "@monitor",
      mentions: ["@all"],
      kind: "MERGE_RIPPLE",
      thread_id: rippleMsg.thread_id,
      refs: rippleMsg.refs,
      trigger_seq: rippleMsg.seq,
      extra_tags: ["MERGE_RIPPLE", "TASK_UNBLOCKED", ...newlyReady],
      nowMs: now,
    });

    // AUTONOMOUS SPRINT AUTO-CLOSE -> RETRO_SNAPSHOT when all tasks reach merged!
    if (allTasksMerged && sprint) {
      const totalTokens = sprintTasks.reduce((s, t) => s + t.tokens_used, 0);
      const conflictAvoidedCount = sprintTasks.filter(
        (t) => t.conflict_warnings_count === 0
      ).length;
      const conflictAvoidancePct =
        Math.round((conflictAvoidedCount / sprintTasks.length) * 1000) / 10;

      const retroMsg = this.appendBoardMessage({
        sprint_id: sprint.sprint_id,
        thread_id: `sprint:${sprint.sprint_id}:retro`,
        author_handle: "@monitor",
        mentions: ["@all"],
        kind: "RETRO_SNAPSHOT",
        summary: `Sprint ${sprint.name} complete (${cfd.completed_sp}/${cfd.total_sp} SP merged)`,
        body: `All ${sprintTasks.length} sprint DAG tasks merged autonomously. Total tokens: ${totalTokens}. Conflict avoidance: ${conflictAvoidancePct}%. Sprint auto-closed.`,
        created_at_ms: now,
      });

      this.broadcastEnvelope(
        makeEnvelope("BOARD_POST", repo, "@monitor", retroMsg, now)
      );
      this.broadcastEnvelope(
        makeEnvelope(
          "RETRO_SNAPSHOT",
          repo,
          "@monitor",
          {
            sprint_id: sprint.sprint_id,
            sprint_name: sprint.name,
            status: "closed",
            total_story_points: cfd.total_sp,
            completed_story_points: cfd.completed_sp,
            tasks_merged: sprintTasks.length,
            total_tokens: totalTokens,
            conflict_avoidance_rate_pct: conflictAvoidancePct,
            board_seq: retroMsg.seq,
            closed_at_ms: now,
          },
          now
        )
      );
    }

    await this.rescheduleAlarm(now);

    const leadTimeMs = task.claimed_at_ms ? Math.max(0, now - task.claimed_at_ms) : 0;
    const prCycleTimeMs = task.pr_opened_at_ms
      ? Math.max(0, now - task.pr_opened_at_ms)
      : leadTimeMs;

    return Response.json({
      ok: true,
      already_merged: false,
      unblocked_task_ids: newlyReady,
      all_tasks_merged: allTasksMerged,
      sprint_closed_at_ms: allTasksMerged ? now : null,
      telemetry: {
        sprint_id: task.sprint_id,
        repo,
        task_id: task.task_id,
        title: task.title,
        category: task.category,
        story_points: task.story_points,
        author_handle: authorHandle,
        author_runtime: authorRow?.agent_runtime ?? "claude_code",
        author_model_family: authorRow?.model_family ?? "anthropic",
        verifier_handle: verifierHandle,
        verifier_model_family: verifierRow?.model_family ?? null,
        pr_number: task.pr_number,
        merge_sha: body.merge_sha,
        first_pass_ci_green: task.first_pass_ci_green,
        rework_cycles: task.rework_cycles,
        conflict_warnings_count: task.conflict_warnings_count,
        conflict_avoided: task.conflict_warnings_count === 0 ? 1 : 0,
        tokens_used: task.tokens_used,
        lead_time_ms: leadTimeMs,
        pr_cycle_time_ms: prCycleTimeMs,
        merged_at_ms: now,
      },
      cfd,
    });
  }

  private async handleGitHubPush(request: Request): Promise<Response> {
    const body = (await request.json()) as {
      default_branch: string;
      head_sha: string;
      previous_sha: string | null;
      changed_files: string[];
    };
    const now = Date.now();
    this.broadcastEnvelope(
      makeEnvelope(
        "MERGE_RIPPLE",
        this.getRepo(),
        "@monitor",
        {
          default_branch: body.default_branch,
          head_sha: body.head_sha,
          previous_sha: body.previous_sha,
          changed_files: body.changed_files,
          unblocked_task_ids: [],
          pushed_at_ms: now,
        },
        now
      )
    );
    return Response.json({ ok: true });
  }
}
