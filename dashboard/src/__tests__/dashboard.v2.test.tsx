import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { App } from '../App';
import { createV2SimulationSnapshot } from '../data/simulationFixtures';
import { buildAgentQueues, buildAttention } from '../queue';

const NOW = 1_800_000_000_000;

describe('buildAgentQueues', () => {
  const snap = createV2SimulationSnapshot(NOW);
  const queues = buildAgentQueues(snap);
  const byHandle = (h: string) => queues.find((q) => q.agent.handle === h)!;

  it('puts unread mentions past the read cursor into each agent inbox, never own posts', () => {
    // #6 is the PR #51 review request: it shows once, as the "Review PR #51" task.
    expect(byHandle('@verifier').inbox.map((m) => m.seq)).toEqual([8, 9]);
    expect(byHandle('@verifier').tasks.map((t) => t.reason)).toContain('Review PR #51');
    expect(byHandle('@builder-b').inbox.map((m) => m.seq)).toEqual([9, 10]);
    expect(byHandle('@builder-a').inbox.map((m) => m.seq)).toEqual([10]);
    for (const q of queues) {
      expect(q.inbox.every((m) => m.author_handle !== q.agent.handle)).toBe(true);
    }
  });

  it('shows current task and queued assigned work with a plain reason', () => {
    expect(byHandle('@builder-a').now?.task_id).toBe('T-204');
    expect(byHandle('@builder-a').tasks).toEqual([
      expect.objectContaining({ reason: 'Waiting on review by @verifier' }),
    ]);
    expect(byHandle('@verifier').tasks[0]!.reason).toMatch(/^Review PR #\d+$/);
    expect(byHandle('@builder-a').done).toBe(1);
  });

  it('drains the inbox once the agent reads past it', () => {
    const read = {
      ...snap,
      agent_presence: snap.agent_presence.map((a) => ({ ...a, last_read_seq: snap.head_seq })),
    };
    expect(buildAgentQueues(read).every((q) => q.inbox.length === 0)).toBe(true);
  });

  it('flags conflicts, CI failures and halts as attention; quiet room is all clear', () => {
    const quiet = {
      ...snap,
      conflict_matrix: [],
      wait_graph: [],
      board_messages: snap.board_messages.filter((m) => m.kind !== 'STALL_ALERT'),
    };
    expect(buildAttention(quiet, NOW)).toEqual([]);

    const noisy = {
      ...quiet,
      swarm_halted: true,
      conflict_matrix: [
        {
          pair_key: 'a::b',
          source_ref: 'refs/mesh/wip/a',
          target_ref: 'refs/mesh/wip/b',
          source_handle: '@builder-a' as const,
          target_handle: '@builder-b' as const,
          status: 'conflict' as const,
          conflicting_paths: ['edge/src/types.ts'],
          checked_at_ms: NOW,
        },
      ],
      active_tasks: quiet.active_tasks.map((t, i) => (i === 0 ? { ...t, status: 'in_review' as const, ci_failure_count: 2 } : t)),
    };
    const texts = buildAttention(noisy, NOW).map((a) => a.text);
    expect(texts[0]).toMatch(/Swarm halted/);
    expect(texts.some((t) => t.includes('Merge conflict @builder-a vs @builder-b'))).toBe(true);
    expect(texts.some((t) => /CI failing on .*2x/.test(t))).toBe(true);
  });
});

describe('Dashboard', () => {
  it('renders one calm page: sprint progress, agent queues, task columns', () => {
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    expect(screen.getByRole('progressbar', { name: 'Sprint progress' })).toBeInTheDocument();
    expect(screen.getByTestId('sprint-stats')).toHaveTextContent(/tasks done/);

    const verifier = screen.getByTestId('agent-@verifier');
    expect(within(verifier).getByText('Waiting')).toBeInTheDocument();
    expect(within(verifier).getByText(/Review PR #51/)).toBeInTheDocument();
    expect(within(verifier).getByText('Antigravity · MACBOOK-PRO-M4')).toBeInTheDocument();

    const a = screen.getByTestId('agent-@builder-a');
    expect(within(a).getByText('Working')).toBeInTheDocument();
    expect(within(a).getByText(/Waiting on review by @verifier/)).toBeInTheDocument();

    for (const col of ['To do', 'In progress', 'In review', 'Done']) {
      expect(screen.getByTestId(`col-${col}`)).toBeInTheDocument();
    }
  });

  it('has no steering controls: the only button connects to live data', () => {
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Connect live']);
  });
});

describe('buildAgentQueues after a verdict', () => {
  it('drops the review from the verifier and tells the author what happens next', () => {
    const snap = createV2SimulationSnapshot(NOW);
    const pr = snap.active_tasks.find((t) => t.reviewer_handle === '@verifier' && t.status === 'in_review')!;
    for (const [verdict, authorReason] of [
      ['approve', 'Approved, waiting to merge'],
      ['request_changes', 'Changes requested'],
    ] as const) {
      const after = {
        ...snap,
        active_tasks: snap.active_tasks.map((t) => (t === pr ? { ...t, review_verdict: verdict } : t)),
      };
      const qs = buildAgentQueues(after);
      const verifier = qs.find((q) => q.agent.handle === '@verifier')!;
      expect(verifier.tasks.some((q) => q.task.task_id === pr.task_id)).toBe(false);
      const author = qs.find((q) => q.agent.handle === pr.assignee_handle)!;
      const authored = [author.now, ...author.tasks.map((q) => q.task)].some((t) => t?.task_id === pr.task_id);
      expect(authored).toBe(true);
      if (author.now?.task_id !== pr.task_id) {
        expect(author.tasks.find((q) => q.task.task_id === pr.task_id)!.reason).toBe(authorReason);
      }
    }
  });
});
