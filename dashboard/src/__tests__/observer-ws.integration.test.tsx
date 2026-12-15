import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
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

  it('connects as ?role=observer, stays passive, and updates agent queues live', async () => {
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

    await waitFor(() => {
      expect(serverSocket).not.toBeNull();
      expect(connectedUrl).toBe('/ws/meshhq/meshhq?role=observer');
    });
    await waitFor(() => expect(screen.getByText('Live')).toBeInTheDocument());

    const now = Date.now();
    const send = (type: string, payload: unknown, ts = now) =>
      serverSocket!.send(
        JSON.stringify({ id: `env-${type}-${ts}`, ts, repo: 'meshhq/meshhq', sender_id: 'sprint-room-do', type, payload }),
      );

    // Snapshot + malformed frame (ignored) + a new prompt for @builder-a
    await act(async () => {
      send('ROOM_SNAPSHOT', snapshot);
      serverSocket!.send('{ malformed-json-frame');
      send(
        'BOARD_POST',
        {
          seq: 11,
          sprint_id: 'sprint-04',
          thread_id: 't-206',
          author_handle: '@verifier',
          mentions: ['@builder-a'],
          kind: 'VERIFY_VERDICT',
          summary: 'Changes requested on PR #52: missing timeout test',
          body: 'Add a test for the 90s TTL path.',
          created_at_ms: now + 100,
        },
        now + 100,
      );
    });

    const cardA = () => screen.getByTestId('agent-@builder-a');
    await waitFor(() =>
      expect(within(cardA()).getByText(/Changes requested on PR #52/)).toBeInTheDocument(),
    );

    // Agent reads the board: cursor advances, queue drains live
    await act(async () => {
      send('AGENT_PRESENCE', { handle: '@builder-a', state: 'active', last_read_seq: 11 }, now + 200);
    });
    await waitFor(() =>
      expect(within(cardA()).queryByText(/Changes requested on PR #52/)).not.toBeInTheDocument(),
    );

    // Circuit breaker surfaces as attention item
    await act(async () => {
      send('ROOM_SNAPSHOT', { ...snapshot, swarm_halted: true }, now + 300);
    });
    await waitFor(() => expect(screen.getByTestId('attention')).toHaveTextContent(/Swarm halted/));

    // Strictly read-only: zero WS frames sent, only GET over HTTP
    expect(receivedClientFrames).toEqual([]);
    expect(recordedRequests.length).toBeGreaterThan(0);
    expect(recordedRequests.every((r) => r.method === 'GET')).toBe(true);

    unmount();
  });
});
