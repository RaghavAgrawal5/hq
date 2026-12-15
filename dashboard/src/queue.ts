import type {
  AgentPresenceRecord,
  BoardMessage,
  BoardMessageKind,
  RoomSnapshotPayload,
  SwarmHandle,
  TaskRecord,
} from './types/protocol';

/** Plain-language label for each board kind, for humans skimming the dashboard. */
export const KIND_LABEL: Record<BoardMessageKind, string> = {
  BRIEF: 'Brief',
  LEASE_NEGOTIATE: 'File request',
  CONTRACT_RFC: 'Contract vote',
  CONFLICT_ALERT: 'Conflict',
  GOTCHA: 'Heads-up',
  HANDOFF_PR: 'Review request',
  VERIFY_VERDICT: 'Review result',
  MERGE_RIPPLE: 'Merged',
  STALL_ALERT: 'Stall',
  RETRO_SNAPSHOT: 'Retro',
};

export interface QueueTask {
  task: TaskRecord;
  /** Why this task sits in the agent's queue, in plain words. */
  reason: string;
}

export interface AgentQueue {
  agent: AgentPresenceRecord;
  /** Task the agent is working on right now (coding or reviewing). */
  now: TaskRecord | null;
  /** Board messages addressed to this agent that it has not read yet, oldest first. */
  inbox: BoardMessage[];
  /** Other assigned work waiting on this agent or on someone else, in order. */
  tasks: QueueTask[];
  done: number;
}

function addressedTo(msg: BoardMessage, handle: SwarmHandle): boolean {
  return msg.author_handle !== handle && (msg.mentions.includes(handle) || msg.mentions.includes('@all'));
}

/**
 * Derives each agent's prompt queue from the room snapshot alone:
 * inbox = board messages that mention the agent with seq > its read cursor,
 * tasks = what is assigned to it (or awaiting its review) but not active.
 * ponytail: bounded by the snapshot's board window (latest 100-250 messages);
 * a dedicated DO query is the upgrade if agents fall that far behind.
 */
export function buildAgentQueues(snapshot: RoomSnapshotPayload): AgentQueue[] {
  const tasks = snapshot.active_tasks;
  return snapshot.agent_presence
    .filter((a) => a.handle !== '@monitor')
    .map((agent) => {
      const h = agent.handle;
      const isVerifier = agent.role === 'verifier';
      // A verifier only "has" a review once it is actively reviewing; until then it is queued.
      const now = isVerifier
        ? agent.state === 'reviewing'
          ? (tasks.find((t) => t.task_id === agent.active_task_id && t.status === 'in_review') ?? null)
          : null
        : (tasks.find((t) => t.task_id === agent.active_task_id && t.status !== 'merged') ??
          tasks.find((t) => t.assignee_handle === h && t.status === 'in_progress') ??
          null);

      const queued: QueueTask[] = [];
      for (const t of tasks) {
        if (t === now || t.status === 'merged') continue;
        if (t.reviewer_handle === h && t.status === 'in_review') {
          // Once the verdict is in, the review is no longer this agent's to do.
          if (t.review_verdict === 'pending') {
            queued.push({ task: t, reason: t.pr_number ? `Review PR #${t.pr_number}` : 'Review' });
          }
        } else if (t.assignee_handle === h) {
          if (t.status === 'in_review') {
            queued.push({
              task: t,
              reason:
                t.review_verdict === 'request_changes'
                  ? 'Changes requested'
                  : t.review_verdict === 'approve'
                    ? 'Approved, waiting to merge'
                    : `Waiting on review${t.reviewer_handle ? ` by ${t.reviewer_handle}` : ''}`,
            });
          } else if (t.status === 'blocked') {
            queued.push({ task: t, reason: 'Blocked' });
          } else {
            queued.push({ task: t, reason: 'Up next' });
          }
        }
      }
      // Reviews and requested changes first: they unblock others.
      const rank = (q: QueueTask) => (q.reason.startsWith('Review') || q.reason === 'Changes requested' ? 0 : 1);
      queued.sort((a, b) => rank(a) - rank(b));

      // A review request already listed as a "Review PR #N" task would show twice.
      const queuedPrs = new Set(queued.filter((q) => q.reason.startsWith('Review')).map((q) => q.task.pr_number));
      const duplicate = (m: BoardMessage) => m.kind === 'HANDOFF_PR' && queuedPrs.has(Number(m.refs?.pr_number));

      return {
        agent,
        now,
        inbox: snapshot.board_messages.filter((m) => m.seq > agent.last_read_seq && addressedTo(m, h) && !duplicate(m)),
        tasks: queued,
        done: tasks.filter(
          (t) => t.status === 'merged' && (t.assignee_handle === h || t.reviewer_handle === h),
        ).length,
      };
    });
}

export type AttentionLevel = 'warn' | 'critical';
export interface AttentionItem {
  level: AttentionLevel;
  text: string;
}

/** The few things a human might actually need to look at. Empty list = all good. */
export function buildAttention(snapshot: RoomSnapshotPayload, nowMs: number): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (snapshot.swarm_halted) {
    items.push({ level: 'critical', text: 'Swarm halted (MESHHQ_SWARM_HALT=true). Agents cannot write.' });
  }
  for (const c of snapshot.conflict_matrix) {
    if (c.status === 'conflict') {
      items.push({
        level: 'critical',
        text: `Merge conflict ${c.source_handle ?? c.source_ref} vs ${c.target_handle ?? c.target_ref}: ${c.conflicting_paths.join(', ')}`,
      });
    }
  }
  for (const t of snapshot.active_tasks) {
    if ((t.ci_failure_count ?? 0) >= 2 && t.status !== 'merged') {
      items.push({ level: 'warn', text: `CI failing on ${t.task_id}${t.pr_number ? ` (PR #${t.pr_number})` : ''}, ${t.ci_failure_count}x` });
    }
  }
  for (const w of snapshot.wait_graph) {
    const mins = Math.floor((nowMs - w.since_ms) / 60_000);
    if (mins >= 2) {
      items.push({ level: 'warn', text: `${w.waiter_handle} waiting ${mins}m on ${w.holder_handle} for ${w.path}` });
    }
  }
  const lastStall = [...snapshot.board_messages].reverse().find((m) => m.kind === 'STALL_ALERT');
  if (lastStall && nowMs - lastStall.created_at_ms < 10 * 60_000) {
    items.push({ level: 'warn', text: `Watchdog: ${lastStall.summary}` });
  }
  return items;
}
