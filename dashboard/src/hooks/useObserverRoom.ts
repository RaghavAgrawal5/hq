import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildObserverWebSocketUrl,
  fetchAnalytics,
  fetchGotchas,
  fetchRoomState,
  type ObserverApiConfig,
} from '../api/client';
import {
  createV2SimulationAnalytics,
  createV2SimulationGotchas,
  createV2SimulationSnapshot,
  DEFAULT_REPO,
} from '../data/simulationFixtures';
import {
  EnvelopeSchema,
  type AgentPresenceRecord,
  type AnalyticsResponse,
  type BoardMessage,
  type ConflictMatrixEntry,
  type GotchaRecord,
  type RoomSnapshotPayload,
  type TaskRecord,
  type WireEnvelope,
} from '../types/protocol';

export type ObserverConnectionMode = 'auto' | 'live' | 'simulation';
export type ObserverConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'simulated'
  | 'disconnected';

export interface ObserverRoomState {
  snapshot: RoomSnapshotPayload;
  mainHeadSha: string;
  lastEventTs: number;
  invalidFrameCount: number;
}

const MAX_BOARD_MESSAGES = 250;

function upsertBoardMessage(list: BoardMessage[], msg: BoardMessage): BoardMessage[] {
  const existingIdx = list.findIndex((m) => m.seq === msg.seq);
  const next =
    existingIdx >= 0
      ? list.map((m, i) => (i === existingIdx ? msg : m))
      : [...list, msg].sort((a, b) => a.seq - b.seq);
  return next.slice(-MAX_BOARD_MESSAGES);
}

export function createInitialObserverState(
  repo: string,
  simulated: boolean,
  nowMs: number = Date.now(),
): ObserverRoomState {
  if (simulated) {
    const snap = createV2SimulationSnapshot(nowMs);
    snap.repo = repo;
    return {
      snapshot: snap,
      mainHeadSha: '9c41f2e',
      lastEventTs: nowMs,
      invalidFrameCount: 0,
    };
  }
  return {
    snapshot: {
      repo,
      swarm_halted: false,
      sprint: null,
      agent_presence: [],
      board_messages: [],
      head_seq: 0,
      leases: [],
      symbol_claims: [],
      active_tasks: [],
      conflict_matrix: [],
      wait_graph: [],
      active_rfcs: [],
      snapshot_ts_ms: nowMs,
    },
    mainHeadSha: '-------',
    lastEventTs: nowMs,
    invalidFrameCount: 0,
  };
}

/**
 * Pure deterministic reducer for all 25 V2 canonical WireEnvelope event types.
 * Strictly read-only observer projection — never emits mutating frames.
 */
export function applyV2EnvelopeToState(
  prev: ObserverRoomState,
  env: WireEnvelope,
): ObserverRoomState {
  const snap = prev.snapshot;
  const ts = env.ts;

  switch (env.type) {
    case 'ROOM_SNAPSHOT': {
      const incoming = env.payload;
      return {
        ...prev,
        snapshot: {
          ...incoming,
          active_rfcs: incoming.active_rfcs ?? [],
        },
        mainHeadSha: incoming.sprint?.contract_base_sha ?? prev.mainHeadSha,
        lastEventTs: ts,
      };
    }

    case 'AGENT_JOIN': {
      const p = env.payload;
      const handle = p.requested_handle ?? '@builder-a';
      const existing = snap.agent_presence.find((a) => a.handle === handle);
      const record: AgentPresenceRecord = {
        handle,
        agent_runtime: p.agent_runtime,
        model_family: p.model_family,
        model_name: p.model_name ?? existing?.model_name,
        device_id: p.device_id,
        role: p.preferred_role ?? existing?.role ?? 'builder',
        state: 'active',
        active_task_id: existing?.active_task_id ?? null,
        active_branch: existing?.active_branch ?? null,
        last_read_seq: existing?.last_read_seq ?? snap.head_seq,
        waiting_on: [],
        lines_added: existing?.lines_added ?? 0,
        lines_deleted: existing?.lines_deleted ?? 0,
        tokens_used: existing?.tokens_used ?? 0,
        active_ms: existing?.active_ms ?? 0,
        parked_ms: existing?.parked_ms ?? 0,
        last_activity_ms: ts,
      };
      const presence = existing
        ? snap.agent_presence.map((a) => (a.handle === handle ? record : a))
        : [...snap.agent_presence, record];
      return {
        ...prev,
        snapshot: { ...snap, agent_presence: presence },
        lastEventTs: ts,
      };
    }

    case 'AGENT_PRESENCE': {
      const p = env.payload;
      const renewSet = new Set(p.renew_lease_ids ?? []);
      const leases =
        renewSet.size > 0
          ? snap.leases.map((l) =>
              renewSet.has(l.lease_id)
                ? { ...l, state: 'RENEWED' as const, renewed_at_ms: ts, expires_at_ms: ts + 90_000 }
                : l,
            )
          : snap.leases;

      const existing = snap.agent_presence.find((a) => a.handle === p.handle);
      const presence = existing
        ? snap.agent_presence.map((a) =>
            a.handle === p.handle
              ? {
                  ...a,
                  agent_runtime: p.agent_runtime ?? a.agent_runtime,
                  model_family: p.model_family ?? a.model_family,
                  device_id: p.device_id ?? a.device_id,
                  role: p.role ?? a.role,
                  state: p.state,
                  active_task_id:
                    p.active_task_id !== undefined ? p.active_task_id : a.active_task_id,
                  active_branch:
                    p.active_branch !== undefined ? p.active_branch : a.active_branch,
                  last_read_seq: p.last_read_seq ?? a.last_read_seq,
                  waiting_on: p.waiting_on ?? a.waiting_on,
                  lines_added: p.lines_added ?? a.lines_added,
                  lines_deleted: p.lines_deleted ?? a.lines_deleted,
                  tokens_used: p.tokens_used ?? a.tokens_used,
                  active_ms: p.active_ms ?? a.active_ms,
                  parked_ms: p.parked_ms ?? a.parked_ms,
                  last_activity_ms: p.last_activity_ms ?? ts,
                }
              : a,
          )
        : [
            ...snap.agent_presence,
            {
              handle: p.handle,
              agent_runtime: p.agent_runtime ?? 'claude_code',
              model_family: p.model_family ?? 'anthropic',
              device_id: p.device_id ?? 'WORKSTATION',
              role: p.role ?? 'builder',
              state: p.state,
              active_task_id: p.active_task_id ?? null,
              active_branch: p.active_branch ?? null,
              last_read_seq: p.last_read_seq ?? snap.head_seq,
              waiting_on: p.waiting_on ?? [],
              lines_added: p.lines_added ?? 0,
              lines_deleted: p.lines_deleted ?? 0,
              tokens_used: p.tokens_used ?? 0,
              active_ms: p.active_ms ?? 0,
              parked_ms: p.parked_ms ?? 0,
              last_activity_ms: p.last_activity_ms ?? ts,
            },
          ];

      return {
        ...prev,
        snapshot: { ...snap, agent_presence: presence, leases },
        lastEventTs: ts,
      };
    }

    case 'BOARD_POST': {
      const p = env.payload;
      const nextSeq = p.seq ?? snap.head_seq + 1;
      const msg: BoardMessage = {
        seq: nextSeq,
        sprint_id: p.sprint_id ?? snap.sprint?.sprint_id ?? null,
        thread_id: p.thread_id,
        author_handle: p.author_handle ?? '@monitor',
        mentions: p.mentions,
        kind: p.kind,
        summary: p.summary,
        body: p.body,
        refs: p.refs,
        scrubbed: p.scrubbed ?? true,
        created_at_ms: p.created_at_ms ?? ts,
      };
      return {
        ...prev,
        snapshot: {
          ...snap,
          head_seq: Math.max(snap.head_seq, nextSeq),
          board_messages: upsertBoardMessage(snap.board_messages, msg),
        },
        lastEventTs: ts,
      };
    }

    case 'BOARD_DELTA': {
      const p = env.payload;
      let msgs = snap.board_messages;
      for (const m of p.messages) {
        msgs = upsertBoardMessage(msgs, m);
      }
      return {
        ...prev,
        snapshot: {
          ...snap,
          head_seq: Math.max(snap.head_seq, p.head_seq),
          board_messages: msgs,
        },
        lastEventTs: ts,
      };
    }

    case 'LEASE_GRANTED': {
      const p = env.payload;
      const incomingPaths = new Set(p.leases.map((l) => l.path));
      const leases = [...snap.leases.filter((l) => !incomingPaths.has(l.path)), ...p.leases];
      const symbolClaims = p.symbol_claims?.length
        ? [
            ...snap.symbol_claims.filter(
              (s) =>
                !p.symbol_claims!.some(
                  (ns) =>
                    ns.file_path === s.file_path &&
                    ns.symbol_name === s.symbol_name &&
                    ns.handle === s.handle,
                ),
            ),
            ...p.symbol_claims,
          ]
        : snap.symbol_claims;
      const waitGraph = snap.wait_graph.filter(
        (w) => !(w.waiter_handle === p.handle && incomingPaths.has(w.path)),
      );
      return {
        ...prev,
        snapshot: { ...snap, leases, symbol_claims: symbolClaims, wait_graph: waitGraph },
        lastEventTs: ts,
      };
    }

    case 'LEASE_DENIED': {
      const p = env.payload;
      const addedEdges = p.conflicts.map((c) => ({
        waiter_handle: p.handle,
        holder_handle: c.holder,
        path: c.path,
        task_id: null,
        since_ms: ts,
      }));
      const existingKeys = new Set(addedEdges.map((e) => `${e.waiter_handle}::${e.path}`));
      const waitGraph = [
        ...snap.wait_graph.filter((e) => !existingKeys.has(`${e.waiter_handle}::${e.path}`)),
        ...addedEdges,
      ];
      return {
        ...prev,
        snapshot: { ...snap, wait_graph: waitGraph },
        lastEventTs: ts,
      };
    }

    case 'LEASE_EXPIRED': {
      const p = env.payload;
      const expiredIds = new Set(p.lease_ids);
      const expiredPaths = new Set(p.paths);
      const leases = snap.leases.filter(
        (l) => !(expiredIds.has(l.lease_id) || (expiredPaths.has(l.path) && l.handle === p.handle)),
      );
      const symbolClaims = snap.symbol_claims.filter(
        (s) => !(s.handle === p.handle && expiredPaths.has(s.file_path)),
      );
      const waitGraph = snap.wait_graph.filter(
        (w) => !(w.holder_handle === p.handle && expiredPaths.has(w.path)),
      );
      return {
        ...prev,
        snapshot: { ...snap, leases, symbol_claims: symbolClaims, wait_graph: waitGraph },
        lastEventTs: ts,
      };
    }

    case 'LEASE_RELEASE': {
      const p = env.payload;
      const relPaths = new Set(p.paths ?? []);
      const relIds = new Set(p.lease_ids ?? []);
      const leases = snap.leases.filter((l) => {
        if (l.handle !== p.handle) return true;
        if (p.release_all) return false;
        if (relIds.has(l.lease_id)) return false;
        if (relPaths.has(l.path)) return false;
        return true;
      });
      return {
        ...prev,
        snapshot: { ...snap, leases },
        lastEventTs: ts,
      };
    }

    case 'LEASE_YIELD': {
      const p = env.payload;
      const yieldedPaths = new Set(p.paths);
      const leases = snap.leases.map((l, idx) => {
        if (!yieldedPaths.has(l.path)) return l;
        return {
          ...l,
          lease_id: p.new_lease_ids?.[idx] ?? l.lease_id,
          handle: p.to_handle,
          task_id: p.task_id ?? l.task_id,
          intent: p.intent ?? l.intent,
          state: 'YIELDED' as const,
          expires_at_ms: p.new_expires_at_ms ?? ts + 90_000,
        };
      });
      const waitGraph = snap.wait_graph.filter(
        (w) => !(w.waiter_handle === p.to_handle && yieldedPaths.has(w.path)),
      );
      return {
        ...prev,
        snapshot: { ...snap, leases, wait_graph: waitGraph },
        lastEventTs: ts,
      };
    }

    case 'SYMBOL_CLAIM': {
      const p = env.payload;
      const names = new Set(p.symbols.map((s) => s.name));
      const kept = snap.symbol_claims.filter(
        (s) => !(s.handle === p.handle && s.file_path === p.file_path && names.has(s.symbol_name)),
      );
      const next =
        p.action === 'claim'
          ? [
              ...kept,
              ...p.symbols.map((sym) => ({
                claim_id: `${env.id}-${sym.name}`,
                file_path: p.file_path,
                symbol_name: sym.name,
                symbol_kind: sym.kind,
                handle: p.handle,
                task_id: p.task_id ?? null,
                expires_at_ms: p.expires_at_ms ?? ts + 90_000,
              })),
            ]
          : kept;
      return {
        ...prev,
        snapshot: { ...snap, symbol_claims: next },
        lastEventTs: ts,
      };
    }

    case 'TASK_CLAIMED': {
      const p = env.payload;
      const tasks = snap.active_tasks.map((t) =>
        t.task_id === p.task_id
          ? {
              ...t,
              status: 'in_progress' as const,
              assignee_handle: p.handle,
              branch: p.branch,
              claimed_at_ms: p.claimed_at_ms,
              updated_at_ms: ts,
            }
          : t,
      );
      const presence = snap.agent_presence.map((a) =>
        a.handle === p.handle
          ? { ...a, state: 'active' as const, active_task_id: p.task_id, active_branch: p.branch, last_activity_ms: ts }
          : a,
      );
      return {
        ...prev,
        snapshot: { ...snap, active_tasks: tasks, agent_presence: presence },
        lastEventTs: ts,
      };
    }

    case 'TASK_UNBLOCKED': {
      const p = env.payload;
      const tasks = snap.active_tasks.map((t) =>
        t.task_id === p.task_id ? { ...t, status: 'ready' as const, updated_at_ms: ts } : t,
      );
      return {
        ...prev,
        snapshot: { ...snap, active_tasks: tasks },
        lastEventTs: ts,
      };
    }

    case 'TASK_UPDATED': {
      const p = env.payload;
      const tasks = snap.active_tasks.map((t) =>
        t.task_id === p.task_id
          ? {
              ...t,
              status: p.status,
              assignee_handle:
                p.assignee_handle !== undefined ? p.assignee_handle : t.assignee_handle,
              reviewer_handle:
                p.reviewer_handle !== undefined ? p.reviewer_handle : t.reviewer_handle,
              pr_number: p.pr_number !== undefined ? p.pr_number : t.pr_number,
              pr_url: p.pr_url !== undefined ? p.pr_url : t.pr_url,
              branch: p.branch !== undefined ? p.branch : t.branch,
              ci_failure_count: p.ci_failure_count ?? t.ci_failure_count,
              updated_at_ms: ts,
            }
          : t,
      );
      return {
        ...prev,
        snapshot: { ...snap, active_tasks: tasks },
        lastEventTs: ts,
      };
    }

    case 'PARK_WAIT': {
      const p = env.payload;
      const presence = snap.agent_presence.map((a) =>
        a.handle === p.handle
          ? {
              ...a,
              state: 'parked_waiting' as const,
              waiting_on: p.wait_for_tags,
              last_read_seq: p.last_read_seq,
            }
          : a,
      );
      return {
        ...prev,
        snapshot: { ...snap, agent_presence: presence },
        lastEventTs: ts,
      };
    }

    case 'WAKE_SIGNAL': {
      const p = env.payload;
      let msgs = snap.board_messages;
      for (const m of p.delta) {
        msgs = upsertBoardMessage(msgs, m);
      }
      const presence = snap.agent_presence.map((a) =>
        a.handle === p.handle
          ? {
              ...a,
              state: 'active' as const,
              waiting_on: [],
              last_read_seq: p.head_seq,
              parked_ms: (a.parked_ms ?? 0) + p.parked_duration_ms,
              last_activity_ms: ts,
            }
          : a,
      );
      return {
        ...prev,
        snapshot: {
          ...snap,
          head_seq: Math.max(snap.head_seq, p.head_seq),
          board_messages: msgs,
          agent_presence: presence,
        },
        lastEventTs: ts,
      };
    }

    case 'CONFLICT_REPORT': {
      const p = env.payload;
      const pairKey = [p.source_ref, p.target_ref].sort().join('::');
      const entry: ConflictMatrixEntry = {
        pair_key: pairKey,
        source_ref: p.source_ref,
        target_ref: p.target_ref,
        source_handle: p.handle,
        target_handle: p.other_handle ?? null,
        status: p.status,
        conflicting_paths: p.conflicting_paths,
        hunk_previews: p.hunk_previews,
        checked_at_ms: p.checked_at_ms,
      };
      const exists = snap.conflict_matrix.some((e) => e.pair_key === pairKey);
      const matrix = exists
        ? snap.conflict_matrix.map((e) => (e.pair_key === pairKey ? entry : e))
        : [entry, ...snap.conflict_matrix];
      return {
        ...prev,
        snapshot: { ...snap, conflict_matrix: matrix },
        lastEventTs: ts,
      };
    }

    case 'CONFLICT_ALERT': {
      const p = env.payload;
      const pairKey = [p.source_ref, p.target_ref].sort().join('::');
      const entry: ConflictMatrixEntry = {
        pair_key: pairKey,
        source_ref: p.source_ref,
        target_ref: p.target_ref,
        source_handle: p.affected_handles[0] ?? null,
        target_handle: p.affected_handles[1] ?? null,
        status: 'conflict',
        conflicting_paths: p.conflicting_paths,
        hunk_previews: p.hunk_previews,
        checked_at_ms: p.detected_at_ms,
      };
      const exists = snap.conflict_matrix.some((e) => e.pair_key === pairKey);
      const matrix = exists
        ? snap.conflict_matrix.map((e) => (e.pair_key === pairKey ? entry : e))
        : [entry, ...snap.conflict_matrix];
      return {
        ...prev,
        snapshot: { ...snap, conflict_matrix: matrix },
        lastEventTs: ts,
      };
    }

    case 'CONTRACT_FROZEN': {
      const p = env.payload;
      const sprint = snap.sprint
        ? {
            ...snap.sprint,
            contracts_frozen: true,
            contract_branch: p.contract_branch,
            contract_base_sha: p.contract_base_sha,
            status: 'active' as const,
          }
        : snap.sprint;
      const rfcs = (snap.active_rfcs ?? []).map((r) =>
        r.rfc_id === p.rfc_id
          ? { ...r, status: 'frozen' as const, contract_base_sha: p.contract_base_sha, updated_at_ms: p.frozen_at_ms }
          : r,
      );
      return {
        ...prev,
        snapshot: { ...snap, sprint, active_rfcs: rfcs },
        lastEventTs: ts,
      };
    }

    case 'PR_STATE_CHANGED': {
      const p = env.payload;
      const tasks = p.task_id
        ? snap.active_tasks.map((t) => {
            if (t.task_id !== p.task_id) return t;
            const nextStatus: TaskRecord['status'] =
              p.state === 'merged'
                ? 'merged'
                : p.state === 'review_requested' || p.state === 'opened' || p.state === 'ci_green' || p.state === 'approved'
                  ? 'in_review'
                  : t.status;
            return {
              ...t,
              status: nextStatus,
              pr_number: p.pr_number,
              pr_url: p.pr_url ?? t.pr_url,
              reviewer_handle: p.reviewer_handle ?? t.reviewer_handle,
              ci_status: p.ci_status ?? t.ci_status,
              ci_failure_count: p.ci_failure_count ?? t.ci_failure_count,
              review_verdict: p.review_verdict ?? t.review_verdict,
              updated_at_ms: ts,
            };
          })
        : snap.active_tasks;

      const presence = snap.agent_presence.map((a) => {
        if (p.reviewer_handle && a.handle === p.reviewer_handle && p.state === 'review_requested') {
          return { ...a, state: 'reviewing' as const, last_activity_ms: ts };
        }
        return a;
      });
      return {
        ...prev,
        snapshot: { ...snap, active_tasks: tasks, agent_presence: presence },
        lastEventTs: ts,
      };
    }

    case 'MERGE_RIPPLE': {
      const p = env.payload;
      const unblocked = new Set(p.unblocked_task_ids);
      const tasks = snap.active_tasks.map((t) => {
        if (p.merged_task_id && t.task_id === p.merged_task_id) {
          return { ...t, status: 'merged' as const, updated_at_ms: p.pushed_at_ms };
        }
        if (unblocked.has(t.task_id)) {
          return { ...t, status: 'ready' as const, updated_at_ms: p.pushed_at_ms };
        }
        return t;
      });
      return {
        ...prev,
        mainHeadSha: p.head_sha,
        snapshot: { ...snap, active_tasks: tasks },
        lastEventTs: ts,
      };
    }

    case 'STALL_ALERT': {
      const p = env.payload;
      const freed = new Set(p.freed_paths ?? []);
      const leases = freed.size > 0 ? snap.leases.filter((l) => !freed.has(l.path)) : snap.leases;
      return {
        ...prev,
        snapshot: { ...snap, leases },
        lastEventTs: ts,
      };
    }

    case 'RETRO_SNAPSHOT': {
      const p = env.payload;
      const sprint = snap.sprint
        ? {
            ...snap.sprint,
            status: 'closed' as const,
            completed_story_points: p.completed_story_points,
            total_story_points: p.total_story_points,
            closed_at_ms: p.closed_at_ms,
          }
        : snap.sprint;
      return {
        ...prev,
        snapshot: { ...snap, sprint },
        lastEventTs: ts,
      };
    }

    case 'LEASE_REQUEST':
    case 'ERROR': {
      return {
        ...prev,
        lastEventTs: ts,
      };
    }
  }
}

export interface UseObserverRoomOptions {
  repo?: string;
  initialMode?: ObserverConnectionMode;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  tickIntervalMs?: number;
}

export interface ObserverRoomController {
  repo: string;
  mode: 'live' | 'simulation';
  connectionStatus: ObserverConnectionStatus;
  state: ObserverRoomState;
  analytics: AnalyticsResponse;
  gotchas: GotchaRecord[];
  nowMs: number;
  setMode: (next: 'live' | 'simulation') => void;
  reconnect: () => void;
  refreshGotchas: (params?: { scope?: string; q?: string }) => Promise<void>;
}

export function useObserverRoom(options: UseObserverRoomOptions = {}): ObserverRoomController {
  const repo = options.repo ?? DEFAULT_REPO;
  const initialMode = options.initialMode ?? 'auto';
  const tickIntervalMs = options.tickIntervalMs ?? 1000;

  const [mode, setModeState] = useState<'live' | 'simulation'>(
    initialMode === 'simulation' ? 'simulation' : 'live',
  );
  const autoFallbackRef = useRef<boolean>(initialMode === 'auto');
  const [connectionStatus, setConnectionStatus] = useState<ObserverConnectionStatus>(
    initialMode === 'simulation' ? 'simulated' : 'connecting',
  );
  const [state, setState] = useState<ObserverRoomState>(() =>
    createInitialObserverState(repo, initialMode === 'simulation'),
  );
  const [analytics, setAnalytics] = useState<AnalyticsResponse>(() =>
    createV2SimulationAnalytics(),
  );
  const [gotchas, setGotchas] = useState<GotchaRecord[]>(() => createV2SimulationGotchas());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [reconnectToken, setReconnectToken] = useState(0);

  const apiConfig: ObserverApiConfig = useMemo(
    () => ({
      baseUrl: options.apiBaseUrl,
      authToken: options.authToken,
      fetchImpl: options.fetchImpl,
    }),
    [options.apiBaseUrl, options.authToken, options.fetchImpl],
  );

  // Live 1s ticker for TTL countdowns and sprint elapsed clock
  useEffect(() => {
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, tickIntervalMs);
    return () => window.clearInterval(id);
  }, [tickIntervalMs]);

  const setMode = useCallback(
    (next: 'live' | 'simulation') => {
      autoFallbackRef.current = false;
      setModeState(next);
      if (next === 'simulation') {
        const now = Date.now();
        setConnectionStatus('simulated');
        setState(createInitialObserverState(repo, true, now));
        setAnalytics(createV2SimulationAnalytics(now));
        setGotchas(createV2SimulationGotchas(now));
      } else {
        setConnectionStatus('connecting');
        setReconnectToken((n) => n + 1);
      }
    },
    [repo],
  );

  const reconnect = useCallback(() => {
    if (mode !== 'live') {
      setMode('live');
      return;
    }
    setReconnectToken((n) => n + 1);
  }, [mode, setMode]);

  const refreshGotchas = useCallback(
    async (params: { scope?: string; q?: string } = {}) => {
      if (mode !== 'live') {
        const all = createV2SimulationGotchas(Date.now());
        const scope = params.scope?.trim().toLowerCase() ?? '';
        const q = params.q?.trim().toLowerCase() ?? '';
        setGotchas(
          all.filter((g) => {
            if (scope && !g.scope_path.toLowerCase().includes(scope) && !g.module.toLowerCase().includes(scope)) {
              return false;
            }
            if (
              q &&
              !g.discovery.toLowerCase().includes(q) &&
              !g.scope_path.toLowerCase().includes(q) &&
              !g.author_handle.toLowerCase().includes(q)
            ) {
              return false;
            }
            return true;
          }),
        );
        return;
      }
      try {
        const res = await fetchGotchas(repo, params, apiConfig);
        setGotchas(res.gotchas);
      } catch {
        // Keep last loaded gotchas on transient error
      }
    },
    [mode, repo, apiConfig],
  );

  // Read-only Observer WebSocket + GET bootstrap
  useEffect(() => {
    if (mode !== 'live') return;

    let cancelled = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;
    let receivedWsEvent = false;

    const enterSimulationFallback = () => {
      const now = Date.now();
      setModeState('simulation');
      setConnectionStatus('simulated');
      setState(createInitialObserverState(repo, true, now));
      setAnalytics(createV2SimulationAnalytics(now));
      setGotchas(createV2SimulationGotchas(now));
    };

    const bootstrapReadOnlyHttp = async () => {
      try {
        const [snap, anal, gotchaRes] = await Promise.all([
          fetchRoomState(repo, apiConfig),
          fetchAnalytics(repo, undefined, apiConfig).catch(() => null),
          fetchGotchas(repo, {}, apiConfig).catch(() => null),
        ]);
        if (cancelled) return;
        if (!receivedWsEvent) {
          setState((prev) =>
            applyV2EnvelopeToState(prev, {
              id: `http-snap-${Date.now()}`,
              type: 'ROOM_SNAPSHOT',
              ts: snap.snapshot_ts_ms,
              repo: snap.repo,
              sender_id: 'sprint-room-do',
              payload: snap,
            }),
          );
        }
        if (anal) setAnalytics(anal);
        if (gotchaRes) setGotchas(gotchaRes.gotchas);
      } catch {
        // WS connection may still deliver ROOM_SNAPSHOT
      }
    };

    const connect = () => {
      if (cancelled) return;
      setConnectionStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      const wsUrl = buildObserverWebSocketUrl(
        repo,
        options.wsBaseUrl ?? options.apiBaseUrl,
        options.authToken,
      );
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        if (autoFallbackRef.current) {
          enterSimulationFallback();
          return;
        }
        setConnectionStatus('disconnected');
        return;
      }

      let openedOnce = false;

      ws.onopen = () => {
        if (cancelled) return;
        openedOnce = true;
        attempt = 0;
        setConnectionStatus('connected');
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        try {
          const raw = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
          const parsed = EnvelopeSchema.safeParse(raw);
          if (!parsed.success) {
            setState((prev) => ({ ...prev, invalidFrameCount: prev.invalidFrameCount + 1 }));
            return;
          }
          receivedWsEvent = true;
          setState((prev) => applyV2EnvelopeToState(prev, parsed.data));
        } catch {
          setState((prev) => ({ ...prev, invalidFrameCount: prev.invalidFrameCount + 1 }));
        }
      };

      ws.onerror = () => {
        if (cancelled) return;
        if (!openedOnce && autoFallbackRef.current) {
          ws?.close();
          enterSimulationFallback();
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        if (!openedOnce && autoFallbackRef.current) {
          enterSimulationFallback();
          return;
        }
        setConnectionStatus('reconnecting');
        attempt += 1;
        const backoffMs = Math.min(
          15_000,
          Math.round(1000 * Math.pow(2, Math.min(attempt - 1, 4)) + Math.random() * 400),
        );
        retryTimer = window.setTimeout(connect, backoffMs);
      };
    };

    void bootstrapReadOnlyHttp();
    connect();

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [
    mode,
    repo,
    options.wsBaseUrl,
    options.apiBaseUrl,
    options.authToken,
    apiConfig,
    reconnectToken,
  ]);

  // Ambient read-only simulation heartbeat (keeps TTLs fresh & increments active line deltas)
  useEffect(() => {
    if (mode !== 'simulation') return;
    let tick = 0;

    const id = window.setInterval(() => {
      tick += 1;
      const now = Date.now();
      setState((prev) => {
        let next = prev;
        const expiring = prev.snapshot.leases.filter((l) => l.expires_at_ms - now < 25_000);
        if (expiring.length > 0) {
          const byHandle = new Map<AgentPresenceRecord['handle'], string[]>();
          for (const l of expiring) {
            const list = byHandle.get(l.handle) ?? [];
            list.push(l.lease_id);
            byHandle.set(l.handle, list);
          }
          for (const [handle, leaseIds] of byHandle) {
            const agent = next.snapshot.agent_presence.find((a) => a.handle === handle);
            if (!agent) continue;
            next = applyV2EnvelopeToState(next, {
              id: `sim-pres-${now}-${handle}`,
              type: 'AGENT_PRESENCE',
              ts: now,
              repo,
              sender_id: handle,
              payload: {
                handle,
                state: agent.state,
                renew_lease_ids: leaseIds,
                lines_added: agent.lines_added + 4 + (tick % 7),
                lines_deleted: agent.lines_deleted + (tick % 3),
                last_activity_ms: now,
              },
            });
          }
        }
        return next;
      });
    }, 6000);

    return () => window.clearInterval(id);
  }, [mode, repo]);

  return {
    repo,
    mode,
    connectionStatus,
    state,
    analytics,
    gotchas,
    nowMs,
    setMode,
    reconnect,
    refreshGotchas,
  };
}
