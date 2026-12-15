import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { App } from '../App';
import {
  createV2SimulationAnalytics,
  createV2SimulationGotchas,
  createV2SimulationSnapshot,
} from '../data/simulationFixtures';

function createGetOnlyFetchMock(recordedRequests: Array<{ method: string; url: string }>) {
  const now = Date.now();
  const snapshot = createV2SimulationSnapshot(now);
  const analytics = createV2SimulationAnalytics(now);
  const gotchas = createV2SimulationGotchas(now);

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    recordedRequests.push({ method, url });

    // Hard fail any mutating HTTP verb from the read-only console
    if (method !== 'GET') {
      throw new Error(`FORBIDDEN_READ_ONLY: dashboard attempted HTTP ${method} to ${url}`);
    }

    if (url.includes('/state')) {
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/analytics')) {
      return new Response(JSON.stringify(analytics), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/gotchas')) {
      const parsedUrl = new URL(url, 'http://127.0.0.1:8787');
      const q = (parsedUrl.searchParams.get('q') ?? '').toLowerCase();
      const filtered = q
        ? gotchas.filter(
            (g) =>
              g.discovery.toLowerCase().includes(q) ||
              g.scope_path.toLowerCase().includes(q),
          )
        : gotchas;
      return new Response(JSON.stringify({ repo: 'meshhq/meshhq', gotchas: filtered }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  return { fetchImpl, snapshot };
}

describe('MeshHQ V2 Read-Only Observer WebSocket Integration', () => {
  let wss: WebSocketServer;
  let port: number;
  let serverSocket: WsSocket | null = null;
  let connectedUrl = '';
  let receivedClientFrames: string[] = [];

  beforeEach(async () => {
    serverSocket = null;
    connectedUrl = '';
    receivedClientFrames = [];
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const address = wss.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local WebSocketServer');
    }
    port = address.port;

    wss.on('connection', (socket, req) => {
      serverSocket = socket;
      connectedUrl = req.url ?? '';
      socket.on('message', (raw) => {
        receivedClientFrames.push(raw.toString());
      });
    });
  });

  afterEach(async () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it('connects strictly as ?role=observer, stays passive, and projects live V2 DO events across divisions', async () => {
    const user = userEvent.setup();
    const recordedRequests: Array<{ method: string; url: string }> = [];
    const { fetchImpl, snapshot } = createGetOnlyFetchMock(recordedRequests);

    const { unmount } = render(
      <App
        repo="meshhq/meshhq"
        initialMode="live"
        apiBaseUrl="http://127.0.0.1:8787"
        wsBaseUrl={`ws://127.0.0.1:${port}`}
        fetchImpl={fetchImpl}
        tickIntervalMs={60_000}
      />,
    );

    // 1. Verify observer WebSocket handshake URL
    await waitFor(() => {
      expect(serverSocket).not.toBeNull();
      expect(connectedUrl).toBe('/ws/meshhq/meshhq?role=observer');
    });

    await waitFor(() => {
      expect(screen.getByText('Live WSS')).toBeInTheDocument();
    });

    // 2. Push ROOM_SNAPSHOT + invalid JSON frame (must ignore safely) + MERGE_RIPPLE + BOARD_POST + LEASE_YIELD
    const now = Date.now();
    await act(async () => {
      serverSocket!.send(
        JSON.stringify({
          id: 'env-snap-1',
          ts: now,
          repo: 'meshhq/meshhq',
          sender_id: 'sprint-room-do',
          type: 'ROOM_SNAPSHOT',
          payload: snapshot,
        }),
      );
      serverSocket!.send('{ malformed-json-frame');
      serverSocket!.send(
        JSON.stringify({
          id: 'env-ripple-1',
          ts: now + 100,
          repo: 'meshhq/meshhq',
          sender_id: 'github-webhook',
          type: 'MERGE_RIPPLE',
          payload: {
            default_branch: 'main',
            head_sha: 'deadbeef1234',
            merged_pr_number: 54,
            merged_task_id: 'T-203',
            changed_files: ['daemon/internal/git/worktree.go'],
            unblocked_task_ids: ['T-206'],
            pushed_at_ms: now + 100,
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          id: 'env-post-1',
          ts: now + 150,
          repo: 'meshhq/meshhq',
          sender_id: '@verifier',
          type: 'BOARD_POST',
          payload: {
            seq: 11,
            sprint_id: 'sprint-04',
            thread_id: 't-206-ready',
            author_handle: '@verifier',
            mentions: ['@builder-a', '@builder-b'],
            kind: 'VERIFY_VERDICT',
            summary: 'Live WS verdict: PR #54 merged cleanly and unlocked T-206',
            body: 'Cross-model review approved and CI passed on first pass.',
            refs: { task_id: 'T-203', pr_number: 54, outcome: 'APPROVE' },
            scrubbed: true,
            created_at_ms: now + 150,
          },
        }),
      );
      serverSocket!.send(
        JSON.stringify({
          id: 'env-yield-1',
          ts: now + 200,
          repo: 'meshhq/meshhq',
          sender_id: '@builder-a',
          type: 'LEASE_YIELD',
          payload: {
            from_handle: '@builder-a',
            to_handle: '@builder-b',
            paths: ['daemon/internal/ipc/server.go'],
            task_id: 'T-205',
            intent: 'Live WS atomic yield handoff',
            new_expires_at_ms: now + 90_000,
          },
        }),
      );
    });

    // Verify MERGE_RIPPLE updated top utility bar HEAD SHA
    await waitFor(() => {
      expect(screen.getByText('main@deadbee')).toBeInTheDocument();
    });

    // Verify BOARD_POST appears live in Division 3
    await user.click(screen.getByRole('button', { name: /Swarm Board/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/Live WS verdict: PR #54 merged cleanly and unlocked T-206/i),
      ).toBeInTheDocument();
    });

    // Verify LEASE_YIELD transferred ownership live in Division 4 (first lease ls-201 selected by default)
    await user.click(screen.getByRole('button', { name: /Ownership & Radar/i }));
    await waitFor(() => {
      expect(screen.getByText('Live WS atomic yield handoff')).toBeInTheDocument();
      expect(screen.getAllByText(/EXCLUSIVE · YIELDED/i).length).toBeGreaterThanOrEqual(2);
    });

    // Verify Division 5 gotcha search dispatches strictly GET /gotchas?q=alarm
    await user.click(screen.getByRole('button', { name: /Agent ROI & Gotchas/i }));
    const searchInput = screen.getByPlaceholderText(/Search gotchas, files, handles/i);
    await user.type(searchInput, 'alarm');

    await waitFor(() => {
      expect(
        recordedRequests.some(
          (r) => r.method === 'GET' && r.url.includes('/api/repos/meshhq/meshhq/gotchas?q=alarm'),
        ),
      ).toBe(true);
    });

    // Verify MESHHQ_SWARM_HALT circuit breaker banner renders live
    await act(async () => {
      serverSocket!.send(
        JSON.stringify({
          id: 'env-halt-1',
          ts: now + 300,
          repo: 'meshhq/meshhq',
          sender_id: 'sprint-room-do',
          type: 'ROOM_SNAPSHOT',
          payload: { ...snapshot, swarm_halted: true },
        }),
      );
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Swarm Circuit Breaker Engaged \(MESHHQ_SWARM_HALT=true\)/i),
      ).toBeInTheDocument();
    });

    // Verify ZERO mutating frames were ever sent over WebSocket and ALL HTTP calls were GET
    expect(receivedClientFrames).toEqual([]);
    expect(recordedRequests.length).toBeGreaterThan(0);
    expect(recordedRequests.every((r) => r.method === 'GET')).toBe(true);

    // Ensure filtered table matches live GET result
    const kbTable = screen.getByTestId('gotcha-kb-table');
    expect(within(kbTable).getByText(/alarm scheduling/i)).toBeInTheDocument();

    unmount();
  });
});
