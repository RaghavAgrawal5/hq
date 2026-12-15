import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as apiClient from '../api/client';
import { App } from '../App';

const FORBIDDEN_MUTATING_CONTROL_PATTERN =
  /\b(pause|resume|inject|steer|steering|revoke|reassign|approve|launch sprint|god mode)\b/i;

describe('MeshHQ V2 Read-Only Meta Astryx Observability Console', () => {
  it('defaults to crisp Light mode and toggles cleanly between Light and Dark mode', async () => {
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    // Default Light mode renders "Dark" toggle button
    const darkToggle = screen.getByRole('button', { name: 'Dark' });
    expect(darkToggle).toBeInTheDocument();

    await user.click(darkToggle);
    const lightToggle = screen.getByRole('button', { name: 'Light' });
    expect(lightToggle).toBeInTheDocument();

    await user.click(lightToggle);
    expect(screen.getByRole('button', { name: 'Dark' })).toBeInTheDocument();
  });

  it('renders Division 1 (Sprint Overview & Scrum Analytics) KPIs, presence table, and SVG charts', () => {
    render(<App initialMode="simulation" initialDivision="overview" tickIntervalMs={60_000} />);

    expect(
      screen.getByRole('heading', { level: 1, name: /Sprint Overview & Scrum Analytics/i }),
    ).toBeInTheDocument();

    // Tabular KPI strip (18 / 29 SP = 62%, median PR cycle 147.5s = 2m 28s)
    expect(screen.getByTestId('kpi-completion')).toHaveTextContent('62%');
    expect(screen.getByTestId('kpi-parallelism')).toHaveTextContent('86.4%');
    expect(screen.getByTestId('kpi-pr-cycle')).toHaveTextContent('2m 28s');
    expect(screen.getByTestId('kpi-conflict-avoidance')).toHaveTextContent('97.4%');
    expect(screen.getByTestId('kpi-token-burn')).toHaveTextContent('14.4k');

    // Live Micro-Swarm Presence Table
    expect(screen.getByText('@builder-a')).toBeInTheDocument();
    expect(screen.getByText('@builder-b')).toBeInTheDocument();
    expect(screen.getByText('@verifier')).toBeInTheDocument();
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText('OpenAI Codex')).toBeInTheDocument();
    expect(screen.getByText('Antigravity')).toBeInTheDocument();

    // All 5 Scrum Analytics SVGs rendered
    expect(screen.getByTestId('chart-burndown-svg')).toBeInTheDocument();
    expect(screen.getByTestId('chart-burnup-svg')).toBeInTheDocument();
    expect(screen.getByTestId('chart-cfd-svg')).toBeInTheDocument();
    expect(screen.getByTestId('chart-velocity-svg')).toBeInTheDocument();
    expect(screen.getByTestId('chart-leadtime-svg')).toBeInTheDocument();
  });

  it('renders Division 2 (Workstreams Kanban & Dependency DAG) and opens read-only task inspection Drawer', async () => {
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    await user.click(screen.getByRole('button', { name: /Workstreams & DAG/i }));
    expect(
      screen.getByRole('heading', { level: 1, name: /Workstreams & Scrum Board/i }),
    ).toBeInTheDocument();

    // Kanban columns present
    expect(screen.getByRole('heading', { level: 3, name: 'Ready' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'In Progress' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'In Review' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Merged' })).toBeInTheDocument();

    // Click task T-204 to open read-only inspection drawer
    await user.click(screen.getByTestId('task-card-T-204'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Read-only Context Capsule/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Write Scope & Frozen Contracts/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Definition of Done Verification/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Task-Filtered Board Trail/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/daemon\/internal\/ipc\/\*\*/i)).toBeInTheDocument();

    // Close drawer, then toggle to Dependency DAG
    await user.keyboard('{Escape}');
    const dagRadio = screen.getByRole('radio', { name: 'Dependency DAG' });
    await user.click(dagRadio);
    expect(screen.getByTestId('workstreams-dag')).toBeInTheDocument();
    expect(screen.getByText(/Topological Wave 1/i)).toBeInTheDocument();
  });

  it('renders Division 3 (Swarm Board & Replay) causal graph and filters 10 board kinds', async () => {
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    await user.click(screen.getByRole('button', { name: /Swarm Board/i }));
    expect(
      screen.getByRole('heading', { level: 1, name: /Swarm Board & Message Replay/i }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('causal-interaction-svg')).toBeInTheDocument();

    const boardList = screen.getByTestId('swarm-board-list');
    expect(within(boardList).getByText(/RFC-012: expose wait_graph/i)).toBeInTheDocument();
    expect(within(boardList).getByText(/Evicted stale 90s lease/i)).toBeInTheDocument();
    expect(within(boardList).getByText(/PR #50 APPROVED/i)).toBeInTheDocument();

    // Filter by STALL_ALERT token chip
    const stallButtons = screen.getAllByRole('button', { name: 'STALL_ALERT' });
    await user.click(stallButtons[0]!);
    expect(within(screen.getByTestId('swarm-board-list')).getByText(/Evicted stale 90s lease/i)).toBeInTheDocument();
    expect(within(screen.getByTestId('swarm-board-list')).queryByText(/RFC-012: expose wait_graph/i)).not.toBeInTheDocument();
  });

  it('renders Division 4 (Ownership, Leases & Conflict Radar) treemap, lease table, and unified diff hunk preview', async () => {
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    await user.click(screen.getByRole('button', { name: /Ownership & Radar/i }));
    expect(
      screen.getByRole('heading', { level: 1, name: /Codebase Ownership, Leases & Conflict Radar/i }),
    ).toBeInTheDocument();

    // Wait-graph banner & treemap SVG
    expect(screen.getByText(/Active Lease Wait-Graph/i)).toBeInTheDocument();
    expect(screen.getByTestId('lease-treemap-svg')).toBeInTheDocument();

    // Conflict radar matrix with CLEAN and CONFLICT cells
    const radarTable = screen.getByTestId('conflict-radar-table');
    const conflictButtons = within(radarTable).getAllByTestId('radar-cell-conflict');
    const cleanButtons = within(radarTable).getAllByTestId('radar-cell-clean');
    expect(conflictButtons.length).toBeGreaterThan(0);
    expect(cleanButtons.length).toBeGreaterThan(0);

    // Click CONFLICT cell -> verify unified diff hunk preview
    await user.click(conflictButtons[0]!);
    const hunkPanel = screen.getByTestId('conflict-hunk-panel');
    expect(within(hunkPanel).getByText('edge/src/types.ts')).toBeInTheDocument();
    expect(within(hunkPanel).getByText(/FORBIDDEN_READ_ONLY/)).toBeInTheDocument();

    // Click CLEAN cell -> verify zero conflict message
    await user.click(cleanButtons[0]!);
    expect(within(hunkPanel).getByText(/Zero textual merge conflicts/i)).toBeInTheDocument();
  });

  it('renders Division 5 (Agent ROI & Gotcha Knowledge Base) and supports read-only gotcha search', async () => {
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    await user.click(screen.getByRole('button', { name: /Agent ROI & Gotchas/i }));
    expect(
      screen.getByRole('heading', { level: 1, name: /Agent Performance, Model ROI & Gotcha Base/i }),
    ).toBeInTheDocument();

    expect(
      screen.getAllByRole('img', { name: /telemetry comparison bars/i }).length,
    ).toBeGreaterThan(0);
    const roiTable = screen.getByTestId('model-roi-table');
    expect(within(roiTable).getAllByText('Anthropic').length).toBeGreaterThan(0);
    expect(within(roiTable).getAllByText('OpenAI').length).toBeGreaterThan(0);
    expect(within(roiTable).getAllByText('Google').length).toBeGreaterThan(0);

    // Search gotcha KB
    const searchInput = screen.getByPlaceholderText(/Search gotchas, files, handles/i);
    await user.type(searchInput, 'alarm');

    const kbTable = screen.getByTestId('gotcha-kb-table');
    expect(within(kbTable).getByText(/alarm scheduling/i)).toBeInTheDocument();
    expect(within(kbTable).queryByText(/Windows named pipes/i)).not.toBeInTheDocument();
  });

  it('enforces the 100% read-only invariant across the API client and all 5 divisions', async () => {
    // 1. API client exports strictly GET-only + observer URL helpers
    const clientKeys = Object.keys(apiClient);
    for (const key of clientKeys) {
      expect(key).not.toMatch(/pause|resume|steer|revoke|reassign|approve|post|delete|patch|put/i);
    }
    expect(apiClient.buildObserverWebSocketUrl('meshhq/meshhq', 'https://edge.meshhq.dev')).toBe(
      'wss://edge.meshhq.dev/ws/meshhq/meshhq?role=observer',
    );

    // 2. Zero mutating buttons exist in DOM across all 5 divisions
    const user = userEvent.setup();
    render(<App initialMode="simulation" tickIntervalMs={60_000} />);

    const navLabels = [
      /Sprint Overview/i,
      /Workstreams & DAG/i,
      /Swarm Board/i,
      /Ownership & Radar/i,
      /Agent ROI & Gotchas/i,
    ];

    for (const label of navLabels) {
      await user.click(screen.getByRole('button', { name: label }));
      const buttons = screen.getAllByRole('button');
      for (const btn of buttons) {
        const text = `${btn.textContent ?? ''} ${btn.getAttribute('aria-label') ?? ''}`;
        expect(text).not.toMatch(FORBIDDEN_MUTATING_CONTROL_PATTERN);
      }
    }
  });
});
