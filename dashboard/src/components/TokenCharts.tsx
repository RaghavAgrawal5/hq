import React, { useMemo } from 'react';
import { useTheme } from '@astryxdesign/core/theme';
import { Card } from '@astryxdesign/core/Card';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import type {
  AgentPresenceRecord,
  AnalyticsResponse,
  BoardMessage,
  LeaseRecord,
  SwarmHandle,
  SymbolClaimRecord,
  WaitGraphEdge,
} from '../types/protocol';
import {
  formatCompactNumber,
  formatDurationMs,
  formatRuntimeLabel,
  formatTtlSeconds,
} from '../utils/format';
import { layoutSquarifiedTreemap, type TreemapItem } from '../utils/treemap';

function useChartPalette() {
  const { tokens } = useTheme();
  return useMemo(
    () => ({
      textPrimary: tokens['--color-text-primary'] ?? 'currentColor',
      textSecondary: tokens['--color-text-secondary'] ?? 'currentColor',
      border: tokens['--color-border'] ?? 'currentColor',
      surface: tokens['--color-background-surface'] ?? 'transparent',
      mutedBg: tokens['--color-background-muted'] ?? 'transparent',
      blue: tokens['--color-data-categorical-blue'] ?? tokens['--color-accent'] ?? 'currentColor',
      orange: tokens['--color-data-categorical-orange'] ?? tokens['--color-warning'] ?? 'currentColor',
      green: tokens['--color-data-categorical-green'] ?? tokens['--color-success'] ?? 'currentColor',
      red: tokens['--color-data-categorical-red'] ?? tokens['--color-error'] ?? 'currentColor',
      teal: tokens['--color-data-categorical-teal'] ?? tokens['--color-info'] ?? 'currentColor',
      purple: tokens['--color-data-categorical-purple'] ?? 'currentColor',
      neutral: tokens['--color-data-neutral'] ?? 'currentColor',
      orangeSoft: tokens['--color-data-orange-1'] ?? tokens['--color-warning-muted'] ?? 'transparent',
      blueSoft: tokens['--color-data-blue-1'] ?? tokens['--color-info-muted'] ?? 'transparent',
      tealSoft: tokens['--color-data-teal-1'] ?? tokens['--color-success-muted'] ?? 'transparent',
      graySoft: tokens['--color-data-gray-1'] ?? tokens['--color-background-muted'] ?? 'transparent',
      monoFont:
        tokens['--font-family-code'] ??
        "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
    }),
    [tokens],
  );
}

/* ---------- 1. Sprint Burndown & Burnup ---------- */

export const BurndownBurnupCharts: React.FC<{ analytics: AnalyticsResponse }> = ({ analytics }) => {
  const pal = useChartPalette();

  const burndown = useMemo(() => {
    const w = 440;
    const h = 196;
    const padL = 36;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const pts = analytics.burndown;
    const maxY = Math.max(
      10,
      ...pts.map((p) => Math.max(p.ideal_remaining_sp, p.actual_remaining_sp)),
    );
    const xFor = (i: number) => padL + (pts.length > 1 ? (i / (pts.length - 1)) * plotW : plotW / 2);
    const yFor = (v: number) => padT + plotH - (v / maxY) * plotH;
    const idealPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(1)},${yFor(p.ideal_remaining_sp).toFixed(1)}`)
      .join(' ');
    const actualPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(1)},${yFor(p.actual_remaining_sp).toFixed(1)}`)
      .join(' ');
    return { w, h, padL, padT, plotW, plotH, maxY, xFor, yFor, idealPath, actualPath, pts };
  }, [analytics.burndown]);

  const burnup = useMemo(() => {
    const w = 440;
    const h = 196;
    const padL = 36;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const pts = analytics.burnup;
    const maxY = Math.max(10, ...pts.map((p) => Math.max(p.total_scope_sp, p.completed_sp)));
    const xFor = (i: number) => padL + (pts.length > 1 ? (i / (pts.length - 1)) * plotW : plotW / 2);
    const yFor = (v: number) => padT + plotH - (v / maxY) * plotH;
    const scopePath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(1)},${yFor(p.total_scope_sp).toFixed(1)}`)
      .join(' ');
    const completedPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(i).toFixed(1)},${yFor(p.completed_sp).toFixed(1)}`)
      .join(' ');
    const areaPath =
      pts.length > 0
        ? `${completedPath} L${xFor(pts.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L${xFor(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`
        : '';
    return { w, h, padL, padT, plotW, plotH, maxY, xFor, yFor, scopePath, completedPath, areaPath, pts };
  }, [analytics.burnup]);

  return (
    <Grid columns={{ minWidth: 340, max: 2 }} gap={4}>
      <Card padding={4}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={3}>Sprint Burndown</Heading>
            <HStack gap={3} vAlign="center">
              <HStack gap={1} vAlign="center">
                <StatusDot variant="neutral" label="Ideal line" />
                <Text type="supporting">Ideal</Text>
              </HStack>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="warning" label="Actual remaining" />
                <Text type="supporting">Remaining SP</Text>
              </HStack>
            </HStack>
          </HStack>
          <svg
            data-testid="chart-burndown-svg"
            viewBox={`0 0 ${burndown.w} ${burndown.h}`}
            width="100%"
            role="img"
            aria-label="Sprint Burndown comparing ideal versus actual remaining story points"
          >
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const y = burndown.padT + burndown.plotH * (1 - t);
              const val = Math.round(burndown.maxY * t);
              return (
                <g key={t}>
                  <line
                    x1={burndown.padL}
                    x2={burndown.padL + burndown.plotW}
                    y1={y}
                    y2={y}
                    stroke={pal.border}
                    strokeWidth={1}
                  />
                  <text
                    x={burndown.padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize={10}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {val}
                  </text>
                </g>
              );
            })}
            <path
              d={burndown.idealPath}
              fill="none"
              stroke={pal.neutral}
              strokeWidth={1.5}
              strokeDasharray="4 4"
            />
            <path d={burndown.actualPath} fill="none" stroke={pal.orange} strokeWidth={2.25} />
            {burndown.pts.map((p, i) => (
              <g key={p.date}>
                <circle
                  cx={burndown.xFor(i)}
                  cy={burndown.yFor(p.actual_remaining_sp)}
                  r={3.2}
                  fill={pal.orange}
                  stroke={pal.surface}
                  strokeWidth={1.5}
                />
                <text
                  x={burndown.xFor(i)}
                  y={burndown.h - 8}
                  textAnchor="middle"
                  fontSize={10}
                  fill={pal.textSecondary}
                  fontFamily={pal.monoFont}
                >
                  {p.date}
                </text>
              </g>
            ))}
          </svg>
        </VStack>
      </Card>

      <Card padding={4}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={3}>Sprint Burnup</Heading>
            <HStack gap={3} vAlign="center">
              <HStack gap={1} vAlign="center">
                <StatusDot variant="neutral" label="Total scope" />
                <Text type="supporting">Scope</Text>
              </HStack>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="accent" label="Completed story points" />
                <Text type="supporting">Completed SP</Text>
              </HStack>
            </HStack>
          </HStack>
          <svg
            data-testid="chart-burnup-svg"
            viewBox={`0 0 ${burnup.w} ${burnup.h}`}
            width="100%"
            role="img"
            aria-label="Sprint Burnup comparing completed story points against sprint scope"
          >
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const y = burnup.padT + burnup.plotH * (1 - t);
              const val = Math.round(burnup.maxY * t);
              return (
                <g key={t}>
                  <line
                    x1={burnup.padL}
                    x2={burnup.padL + burnup.plotW}
                    y1={y}
                    y2={y}
                    stroke={pal.border}
                    strokeWidth={1}
                  />
                  <text
                    x={burnup.padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize={10}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {val}
                  </text>
                </g>
              );
            })}
            <path d={burnup.areaPath} fill={pal.blue} fillOpacity={0.14} />
            <path
              d={burnup.scopePath}
              fill="none"
              stroke={pal.textSecondary}
              strokeWidth={1.5}
              strokeDasharray="5 3"
            />
            <path d={burnup.completedPath} fill="none" stroke={pal.blue} strokeWidth={2.25} />
            {burnup.pts.map((p, i) => (
              <g key={p.date}>
                <circle
                  cx={burnup.xFor(i)}
                  cy={burnup.yFor(p.completed_sp)}
                  r={3.2}
                  fill={pal.blue}
                  stroke={pal.surface}
                  strokeWidth={1.5}
                />
                <text
                  x={burnup.xFor(i)}
                  y={burnup.h - 8}
                  textAnchor="middle"
                  fontSize={10}
                  fill={pal.textSecondary}
                  fontFamily={pal.monoFont}
                >
                  {p.date}
                </text>
              </g>
            ))}
          </svg>
        </VStack>
      </Card>
    </Grid>
  );
};

/* ---------- 2. Cumulative Flow Diagram (CFD) ---------- */

export const CumulativeFlowChart: React.FC<{ analytics: AnalyticsResponse }> = ({ analytics }) => {
  const pal = useChartPalette();

  const cfd = useMemo(() => {
    const w = 880;
    const h = 205;
    const padL = 36;
    const padR = 16;
    const padT = 16;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const pts = analytics.cfd;
    const maxY = Math.max(
      4,
      ...pts.map((p) => p.merged + p.in_review + p.in_progress + p.ready + p.backlog),
    );
    const xFor = (i: number) => padL + (pts.length > 1 ? (i / (pts.length - 1)) * plotW : plotW / 2);
    const yFor = (v: number) => padT + plotH - (v / maxY) * plotH;

    const layers: Array<{
      key: string;
      label: string;
      color: string;
      tokenColor: 'green' | 'blue' | 'orange' | 'teal' | 'gray';
      getVal: (p: (typeof pts)[number]) => number;
    }> = [
      { key: 'merged', label: 'Merged', color: pal.green, tokenColor: 'green', getVal: (p) => p.merged },
      { key: 'in_review', label: 'In Review', color: pal.blue, tokenColor: 'blue', getVal: (p) => p.in_review },
      { key: 'in_progress', label: 'In Progress', color: pal.orange, tokenColor: 'orange', getVal: (p) => p.in_progress },
      { key: 'ready', label: 'Ready', color: pal.teal, tokenColor: 'teal', getVal: (p) => p.ready },
      { key: 'backlog', label: 'Backlog', color: pal.neutral, tokenColor: 'gray', getVal: (p) => p.backlog },
    ];

    const bands = layers.map((layer, lIdx) => {
      const tops: [number, number][] = [];
      const bottoms: [number, number][] = [];
      pts.forEach((p, idx) => {
        const prevSum = layers.slice(0, lIdx).reduce((acc, l) => acc + l.getVal(p), 0);
        const topSum = prevSum + layer.getVal(p);
        const x = xFor(idx);
        tops.push([x, yFor(topSum)]);
        bottoms.push([x, yFor(prevSum)]);
      });
      const d =
        tops.length > 0
          ? [
              ...tops.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`),
              ...[...bottoms].reverse().map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`),
              'Z',
            ].join(' ')
          : '';
      return { ...layer, d };
    });

    return { w, h, padL, padT, plotW, plotH, maxY, xFor, pts, bands };
  }, [analytics.cfd, pal]);

  return (
    <Card padding={4}>
      <VStack gap={3}>
        <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
          <VStack gap={0.5}>
            <Heading level={3}>Cumulative Flow Diagram</Heading>
            <Text type="supporting">
              D1 snapshot progression from Backlog through Ready, In Progress, In Review, and Merged.
            </Text>
          </VStack>
          <HStack gap={1.5} wrap="wrap" vAlign="center">
            {cfd.bands.map((b) => (
              <Token key={b.key} label={b.label} color={b.tokenColor} size="sm" />
            ))}
          </HStack>
        </HStack>

        <svg
          data-testid="chart-cfd-svg"
          viewBox={`0 0 ${cfd.w} ${cfd.h}`}
          width="100%"
          role="img"
          aria-label="Cumulative Flow Diagram across Backlog, Ready, In Progress, In Review, and Merged"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const y = cfd.padT + cfd.plotH * (1 - t);
            const val = Math.round(cfd.maxY * t);
            return (
              <g key={t}>
                <line
                  x1={cfd.padL}
                  x2={cfd.padL + cfd.plotW}
                  y1={y}
                  y2={y}
                  stroke={pal.border}
                  strokeWidth={1}
                />
                <text
                  x={cfd.padL - 8}
                  y={y + 3}
                  textAnchor="end"
                  fontSize={10}
                  fill={pal.textSecondary}
                  fontFamily={pal.monoFont}
                >
                  {val}
                </text>
              </g>
            );
          })}
          {cfd.bands.map((band) => (
            <path
              key={band.key}
              d={band.d}
              fill={band.color}
              fillOpacity={0.22}
              stroke={band.color}
              strokeWidth={1.5}
            />
          ))}
          {cfd.pts.map((p, i) => (
            <text
              key={`${p.label}-${i}`}
              x={cfd.xFor(i)}
              y={cfd.h - 8}
              textAnchor="middle"
              fontSize={10}
              fill={pal.textSecondary}
              fontFamily={pal.monoFont}
            >
              {p.label}
            </text>
          ))}
        </svg>
      </VStack>
    </Card>
  );
};

/* ---------- 3. Velocity & Lead Time Distribution ---------- */

export const VelocityLeadTimeChart: React.FC<{ analytics: AnalyticsResponse }> = ({ analytics }) => {
  const pal = useChartPalette();

  const vel = useMemo(() => {
    const w = 440;
    const h = 190;
    const padL = 36;
    const padR = 16;
    const padT = 16;
    const padB = 30;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const pts = analytics.velocity_history;
    const maxSp = Math.max(10, ...pts.map((p) => Math.max(p.committed_sp, p.completed_sp)));
    const slotW = pts.length > 0 ? plotW / pts.length : plotW;
    return { w, h, padL, padT, plotW, plotH, maxSp, slotW, pts };
  }, [analytics.velocity_history]);

  const lead = useMemo(() => {
    const w = 440;
    const h = 190;
    const padL = 62;
    const padR = 54;
    const padT = 12;
    const padB = 18;
    const pts = analytics.lead_time_history;
    const maxMs = Math.max(60_000, ...pts.map((p) => p.lead_time_ms));
    const plotW = w - padL - padR;
    const rowH = pts.length > 0 ? Math.min(34, (h - padT - padB) / pts.length) : 34;
    return { w, h, padL, padT, plotW, maxMs, rowH, pts };
  }, [analytics.lead_time_history]);

  return (
    <Grid columns={{ minWidth: 340, max: 2 }} gap={4}>
      <Card padding={4}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={3}>Sprint Velocity History</Heading>
            <HStack gap={3}>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="neutral" label="Committed SP" />
                <Text type="supporting">Committed</Text>
              </HStack>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="success" label="Completed SP" />
                <Text type="supporting">Completed</Text>
              </HStack>
            </HStack>
          </HStack>
          <svg
            data-testid="chart-velocity-svg"
            viewBox={`0 0 ${vel.w} ${vel.h}`}
            width="100%"
            role="img"
            aria-label="Historical sprint velocity comparing committed versus completed story points"
          >
            {[0, 0.5, 1].map((t) => {
              const y = vel.padT + vel.plotH * (1 - t);
              return (
                <g key={t}>
                  <line
                    x1={vel.padL}
                    x2={vel.padL + vel.plotW}
                    y1={y}
                    y2={y}
                    stroke={pal.border}
                    strokeWidth={1}
                  />
                  <text
                    x={vel.padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize={10}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {Math.round(vel.maxSp * t)}
                  </text>
                </g>
              );
            })}
            {vel.pts.map((p, i) => {
              const cx = vel.padL + i * vel.slotW + vel.slotW / 2;
              const barW = Math.min(24, vel.slotW * 0.28);
              const hCommit = (p.committed_sp / vel.maxSp) * vel.plotH;
              const hComp = (p.completed_sp / vel.maxSp) * vel.plotH;
              return (
                <g key={p.sprint_id}>
                  <rect
                    x={cx - barW - 2}
                    y={vel.padT + vel.plotH - hCommit}
                    width={barW}
                    height={hCommit}
                    rx={2}
                    fill={pal.neutral}
                    fillOpacity={0.35}
                  />
                  <rect
                    x={cx + 2}
                    y={vel.padT + vel.plotH - hComp}
                    width={barW}
                    height={hComp}
                    rx={2}
                    fill={pal.green}
                  />
                  <text
                    x={cx}
                    y={vel.h - 10}
                    textAnchor="middle"
                    fontSize={10}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {p.sprint_name}
                  </text>
                </g>
              );
            })}
          </svg>
        </VStack>
      </Card>

      <Card padding={4}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={3}>Task Lead Time &amp; PR Cycle</Heading>
            <HStack gap={3}>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="accent" label="Total lead time" />
                <Text type="supporting">Lead Time</Text>
              </HStack>
              <HStack gap={1} vAlign="center">
                <StatusDot variant="warning" label="PR review cycle time" />
                <Text type="supporting">PR Cycle</Text>
              </HStack>
            </HStack>
          </HStack>
          <svg
            data-testid="chart-leadtime-svg"
            viewBox={`0 0 ${lead.w} ${lead.h}`}
            width="100%"
            role="img"
            aria-label="Lead time and PR cycle time distribution for merged sprint tasks"
          >
            {lead.pts.map((p, i) => {
              const y = lead.padT + i * lead.rowH + 6;
              const totalW = Math.max(4, (p.lead_time_ms / lead.maxMs) * lead.plotW);
              const prW = Math.max(2, (p.pr_cycle_time_ms / lead.maxMs) * lead.plotW);
              return (
                <g key={p.task_id}>
                  <text
                    x={lead.padL - 8}
                    y={y + 12}
                    textAnchor="end"
                    fontSize={11}
                    fontWeight={600}
                    fill={pal.textPrimary}
                    fontFamily={pal.monoFont}
                  >
                    {p.task_id}
                  </text>
                  <rect
                    x={lead.padL}
                    y={y}
                    width={lead.plotW}
                    height={16}
                    rx={2}
                    fill={pal.border}
                    fillOpacity={0.3}
                  />
                  <rect
                    x={lead.padL}
                    y={y}
                    width={totalW}
                    height={16}
                    rx={2}
                    fill={pal.blue}
                    fillOpacity={0.82}
                  />
                  <rect
                    x={lead.padL + Math.max(0, totalW - prW)}
                    y={y}
                    width={prW}
                    height={16}
                    rx={2}
                    fill={pal.orange}
                  />
                  <text
                    x={lead.padL + lead.plotW + 6}
                    y={y + 12}
                    textAnchor="start"
                    fontSize={10}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {formatDurationMs(p.lead_time_ms)}
                  </text>
                </g>
              );
            })}
          </svg>
        </VStack>
      </Card>
    </Grid>
  );
};

/* ---------- 4. Causal Interaction Graph (Division 3) ---------- */

export const CausalInteractionChart: React.FC<{
  messages: BoardMessage[];
  presence: AgentPresenceRecord[];
}> = ({ messages, presence }) => {
  const pal = useChartPalette();

  const graph = useMemo(() => {
    const lanes: SwarmHandle[] = ['@builder-a', '@builder-b', '@verifier', '@monitor'];
    const w = 880;
    const padL = 104;
    const padR = 24;
    const padT = 24;
    const laneH = 44;
    const h = padT + lanes.length * laneH + 20;
    const plotW = w - padL - padR;

    const recent = messages.slice(-14);
    const xForIdx = (idx: number) =>
      padL + (recent.length > 1 ? (idx / (recent.length - 1)) * plotW : plotW / 2);
    const yForHandle = (handle: SwarmHandle) => {
      const idx = lanes.indexOf(handle);
      return padT + (idx >= 0 ? idx : 0) * laneH + laneH / 2;
    };

    const colorForKind = (kind: BoardMessage['kind']) => {
      switch (kind) {
        case 'CONFLICT_ALERT':
        case 'STALL_ALERT':
          return pal.red;
        case 'LEASE_NEGOTIATE':
        case 'GOTCHA':
        case 'CONTRACT_RFC':
          return pal.orange;
        case 'VERIFY_VERDICT':
        case 'HANDOFF_PR':
          return pal.blue;
        case 'MERGE_RIPPLE':
        case 'RETRO_SNAPSHOT':
          return pal.green;
        default:
          return pal.neutral;
      }
    };

    return { lanes, w, h, padL, padT, laneH, plotW, recent, xForIdx, yForHandle, colorForKind };
  }, [messages, pal]);

  const presenceMap = useMemo(() => {
    const m = new Map<SwarmHandle, AgentPresenceRecord>();
    for (const p of presence) m.set(p.handle, p);
    return m;
  }, [presence]);

  return (
    <Card padding={4}>
      <VStack gap={3}>
        <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
          <VStack gap={0.5}>
            <Heading level={3}>Causal Interaction &amp; Zero-Token Park Timeline</Heading>
            <Text type="supporting">
              Visualizes public board handoffs, autonomous lease yields, and shaded zero-token parked windows.
            </Text>
          </VStack>
          <HStack gap={3} wrap="wrap">
            <HStack gap={1} vAlign="center">
              <StatusDot variant="warning" label="Negotiation or RFC" />
              <Text type="supporting">Lease / RFC</Text>
            </HStack>
            <HStack gap={1} vAlign="center">
              <StatusDot variant="accent" label="PR handoff or verdict" />
              <Text type="supporting">PR / Verdict</Text>
            </HStack>
            <HStack gap={1} vAlign="center">
              <StatusDot variant="success" label="Merge ripple" />
              <Text type="supporting">Merge</Text>
            </HStack>
            <HStack gap={1} vAlign="center">
              <StatusDot variant="error" label="Conflict or stall alert" />
              <Text type="supporting">Conflict / Stall</Text>
            </HStack>
          </HStack>
        </HStack>

        <svg
          data-testid="causal-interaction-svg"
          viewBox={`0 0 ${graph.w} ${graph.h}`}
          width="100%"
          role="img"
          aria-label="Causal interaction swimlanes across @builder-a, @builder-b, @verifier, and @monitor"
        >
          <defs>
            <marker
              id="mesh-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill={pal.textSecondary} />
            </marker>
          </defs>

          {graph.lanes.map((handle, i) => {
            const y = graph.padT + i * graph.laneH + graph.laneH / 2;
            const agent = presenceMap.get(handle);
            const isParked = agent?.state === 'parked_waiting';
            return (
              <g key={handle}>
                {isParked && (
                  <rect
                    x={graph.padL}
                    y={y - 14}
                    width={graph.plotW}
                    height={28}
                    rx={3}
                    fill={pal.neutral}
                    fillOpacity={0.1}
                    stroke={pal.border}
                    strokeDasharray="3 3"
                  />
                )}
                <line
                  x1={graph.padL}
                  x2={graph.padL + graph.plotW}
                  y1={y}
                  y2={y}
                  stroke={pal.border}
                  strokeWidth={1}
                />
                <text
                  x={graph.padL - 10}
                  y={y + 4}
                  textAnchor="end"
                  fontSize={11}
                  fontWeight={600}
                  fill={pal.textPrimary}
                  fontFamily={pal.monoFont}
                >
                  {handle}
                </text>
              </g>
            );
          })}

          {graph.recent.map((msg, idx) => {
            const x = graph.xForIdx(idx);
            const y1 = graph.yForHandle(msg.author_handle);
            const color = graph.colorForKind(msg.kind);
            const explicitTargets = msg.mentions.filter(
              (m): m is SwarmHandle => m !== '@all' && m !== msg.author_handle,
            );
            return (
              <g key={msg.seq}>
                {explicitTargets.map((target) => {
                  const y2 = graph.yForHandle(target);
                  return (
                    <line
                      key={`${msg.seq}-${target}`}
                      x1={x}
                      y1={y1}
                      x2={x}
                      y2={y2 > y1 ? y2 - 8 : y2 + 8}
                      stroke={pal.textSecondary}
                      strokeWidth={1.25}
                      strokeOpacity={0.65}
                      markerEnd="url(#mesh-arrow)"
                    />
                  );
                })}
                <circle
                  cx={x}
                  cy={y1}
                  r={6}
                  fill={color}
                  stroke={pal.surface}
                  strokeWidth={1.75}
                />
                <text
                  x={x}
                  y={graph.h - 4}
                  textAnchor="middle"
                  fontSize={9.5}
                  fill={pal.textSecondary}
                  fontFamily={pal.monoFont}
                >
                  #{msg.seq}
                </text>
              </g>
            );
          })}
        </svg>
      </VStack>
    </Card>
  );
};

/* ---------- 5. Squarified Directory Lock Treemap SVG (Division 4) ---------- */

interface TreemapTileData {
  lease: LeaseRecord;
  symbolCount: number;
  waiters: WaitGraphEdge[];
  ttlLabel: string;
  ttlPct: number;
}

export const LeaseTreemapSvg: React.FC<{
  leases: LeaseRecord[];
  symbolClaims: SymbolClaimRecord[];
  waitGraph: WaitGraphEdge[];
  nowMs: number;
  selectedLeaseId: string | null;
  onSelectLease: (leaseId: string) => void;
}> = ({ leases, symbolClaims, waitGraph, nowMs, selectedLeaseId, onSelectLease }) => {
  const pal = useChartPalette();

  const rects = useMemo(() => {
    const symMap = new Map<string, number>();
    for (const s of symbolClaims) {
      symMap.set(s.file_path, (symMap.get(s.file_path) ?? 0) + 1);
    }
    const waitMap = new Map<string, WaitGraphEdge[]>();
    for (const w of waitGraph) {
      const list = waitMap.get(w.path) ?? [];
      list.push(w);
      waitMap.set(w.path, list);
    }

    const items: TreemapItem<TreemapTileData>[] = leases.map((lease) => {
      const symbolCount = symMap.get(lease.path) ?? 0;
      const waiters = waitMap.get(lease.path) ?? [];
      const dur = Math.max(15_000, lease.expires_at_ms - lease.acquired_at_ms);
      const rem = Math.max(0, lease.expires_at_ms - nowMs);
      const ttlPct = Math.min(100, Math.round((rem / dur) * 100));
      const weight =
        18 + (lease.lock_type === 'exclusive' ? 12 : 4) + symbolCount * 7 + waiters.length * 14;
      return {
        id: lease.lease_id,
        weight,
        data: {
          lease,
          symbolCount,
          waiters,
          ttlLabel: formatTtlSeconds(lease.expires_at_ms, nowMs),
          ttlPct,
        },
      };
    });

    return layoutSquarifiedTreemap(items, 580, 320);
  }, [leases, symbolClaims, waitGraph, nowMs]);

  const colorsForHandle = (handle: SwarmHandle) => {
    switch (handle) {
      case '@builder-a':
        return { fill: pal.orangeSoft, stroke: pal.orange };
      case '@builder-b':
        return { fill: pal.blueSoft, stroke: pal.blue };
      case '@verifier':
        return { fill: pal.tealSoft, stroke: pal.teal };
      default:
        return { fill: pal.graySoft, stroke: pal.neutral };
    }
  };

  return (
    <svg
      data-testid="lease-treemap-svg"
      viewBox="0 0 580 320"
      width="100%"
      role="img"
      aria-label="Squarified directory treemap of active file leases colored by swarm handle"
    >
      {rects.map((rect) => {
        const { lease, symbolCount, waiters, ttlLabel, ttlPct } = rect.data;
        const { fill, stroke } = colorsForHandle(lease.handle);
        const isContested = waiters.length > 0;
        const isSelected = selectedLeaseId === lease.lease_id;
        const parts = lease.path.split('/');
        const baseName = parts[parts.length - 1] ?? lease.path;
        const dirName = parts.slice(0, -1).join('/');
        const pad = 3;
        const rw = Math.max(10, rect.w - pad * 2);
        const rh = Math.max(10, rect.h - pad * 2);

        const clipId = `treemap-clip-${lease.lease_id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const maxBottomChars = Math.max(8, Math.floor((rw - 16) / 6.2));
        const bottomRaw = `${lease.handle} · ${ttlLabel}${symbolCount > 0 ? ` · ${symbolCount}s` : ''}`;
        const bottomText =
          bottomRaw.length > maxBottomChars
            ? `${bottomRaw.slice(0, maxBottomChars - 1)}…`
            : bottomRaw;

        return (
          <g
            key={rect.id}
            data-testid={`treemap-tile-${lease.lease_id}`}
            data-owner={lease.handle}
            data-contested={isContested ? 'true' : 'false'}
            role="button"
            tabIndex={0}
            aria-label={`Inspect lease on ${lease.path} held by ${lease.handle}, TTL ${ttlLabel}`}
            onClick={() => onSelectLease(lease.lease_id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectLease(lease.lease_id);
              }
            }}
          >
            <defs>
              <clipPath id={clipId}>
                <rect x={rect.x + pad + 2} y={rect.y + pad + 2} width={Math.max(4, rw - 4)} height={Math.max(4, rh - 4)} rx={3} />
              </clipPath>
            </defs>
            <rect
              x={rect.x + pad}
              y={rect.y + pad}
              width={rw}
              height={rh}
              rx={4}
              fill={fill}
              fillOpacity={0.65}
              stroke={isContested ? pal.red : isSelected ? pal.textPrimary : stroke}
              strokeWidth={isSelected || isContested ? 2.25 : 1.25}
              strokeDasharray={isContested ? '5 2' : undefined}
            />
            {rw > 90 && rh > 42 && (
              <g clipPath={`url(#${clipId})`}>
                <text
                  x={rect.x + pad + 8}
                  y={rect.y + pad + 18}
                  fontSize={11}
                  fontWeight={700}
                  fill={pal.textPrimary}
                  fontFamily={pal.monoFont}
                >
                  {baseName.slice(0, Math.floor((rw - (isContested ? 54 : 16)) / 7))}
                </text>
                {isContested && rw > 110 && (
                  <text
                    x={rect.x + pad + rw - 8}
                    y={rect.y + pad + 17}
                    textAnchor="end"
                    fontSize={9}
                    fontWeight={700}
                    fill={pal.red}
                    fontFamily={pal.monoFont}
                  >
                    WAIT
                  </text>
                )}
                {rh > 62 && dirName && (
                  <text
                    x={rect.x + pad + 8}
                    y={rect.y + pad + 32}
                    fontSize={9.5}
                    fill={pal.textSecondary}
                    fontFamily={pal.monoFont}
                  >
                    {dirName.slice(0, Math.floor((rw - 16) / 6))}
                  </text>
                )}
                <text
                  x={rect.x + pad + 8}
                  y={rect.y + pad + rh - 14}
                  fontSize={9.5}
                  fontWeight={600}
                  fill={pal.textPrimary}
                  fontFamily={pal.monoFont}
                >
                  {bottomText}
                </text>
                <rect
                  x={rect.x + pad + 8}
                  y={rect.y + pad + rh - 8}
                  width={Math.max(4, ((rw - 16) * ttlPct) / 100)}
                  height={3}
                  rx={1.5}
                  fill={isContested ? pal.red : stroke}
                />
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
};

/* ---------- 6. Model ROI Comparative Bar Chart (Division 5) ---------- */

export const ModelRoiComparisonChart: React.FC<{ analytics: AnalyticsResponse }> = ({
  analytics,
}) => {
  const pal = useChartPalette();

  const summary = useMemo(() => {
    const groups = new Map<
      string,
      {
        runtime: AnalyticsResponse['model_roi'][number]['agent_runtime'];
        label: string;
        storyPoints: number;
        tokensUsed: number;
        ciWeighted: number;
        reviewWeighted: number;
        tasks: number;
        activeMs: number;
        parkedMs: number;
      }
    >();

    for (const r of analytics.model_roi) {
      const cur = groups.get(r.agent_runtime) ?? {
        runtime: r.agent_runtime,
        label: formatRuntimeLabel(r.agent_runtime),
        storyPoints: 0,
        tokensUsed: 0,
        ciWeighted: 0,
        reviewWeighted: 0,
        tasks: 0,
        activeMs: 0,
        parkedMs: 0,
      };
      cur.storyPoints += r.story_points;
      cur.tokensUsed += r.tokens_used;
      cur.ciWeighted += r.first_pass_ci_green_pct * Math.max(1, r.tasks_merged);
      cur.reviewWeighted += r.first_review_verifier_approval_pct * Math.max(1, r.tasks_merged);
      cur.tasks += r.tasks_merged;
      cur.activeMs += r.active_ms;
      cur.parkedMs += r.parked_ms;
      groups.set(r.agent_runtime, cur);
    }

    return Array.from(groups.values()).map((g) => {
      const totalMs = Math.max(1, g.activeMs + g.parkedMs);
      return {
        runtime: g.runtime,
        label: g.label,
        storyPoints: g.storyPoints,
        tasks: g.tasks,
        tokensPerSp: g.storyPoints > 0 ? Math.round(g.tokensUsed / g.storyPoints) : 0,
        ciPct: g.tasks > 0 ? Number((g.ciWeighted / g.tasks).toFixed(1)) : 0,
        reviewPct: g.tasks > 0 ? Number((g.reviewWeighted / g.tasks).toFixed(1)) : 0,
        activePct: Math.round((g.activeMs / totalMs) * 100),
        parkedPct: Math.round((g.parkedMs / totalMs) * 100),
      };
    });
  }, [analytics.model_roi]);

  const maxTok = Math.max(1, ...summary.map((s) => s.tokensPerSp));

  return (
    <Grid columns={{ minWidth: 260, max: 3 }} gap={4}>
      {summary.map((item) => (
        <Card key={item.runtime} padding={4}>
          <VStack gap={3}>
            <HStack hAlign="between" vAlign="center">
              <Heading level={4}>{item.label}</Heading>
              <Text type="code" color="secondary" hasTabularNumbers>
                {item.storyPoints} SP · {item.tasks} PRs
              </Text>
            </HStack>

            <svg
              viewBox="0 0 280 96"
              width="100%"
              role="img"
              aria-label={`${item.label} telemetry comparison bars`}
            >
              {/* 1st-Pass CI Green */}
              <text x={0} y={11} fontSize={10} fill={pal.textSecondary}>
                1st-Pass CI Green
              </text>
              <text
                x={280}
                y={11}
                textAnchor="end"
                fontSize={10}
                fontWeight={600}
                fill={pal.blue}
                fontFamily={pal.monoFont}
              >
                {item.ciPct.toFixed(1)}%
              </text>
              <rect x={0} y={16} width={280} height={6} rx={2} fill={pal.border} fillOpacity={0.35} />
              <rect x={0} y={16} width={(280 * item.ciPct) / 100} height={6} rx={2} fill={pal.blue} />

              {/* 1st-Review Approval */}
              <text x={0} y={40} fontSize={10} fill={pal.textSecondary}>
                1st-Review Verifier Approval
              </text>
              <text
                x={280}
                y={40}
                textAnchor="end"
                fontSize={10}
                fontWeight={600}
                fill={pal.green}
                fontFamily={pal.monoFont}
              >
                {item.reviewPct.toFixed(1)}%
              </text>
              <rect x={0} y={45} width={280} height={6} rx={2} fill={pal.border} fillOpacity={0.35} />
              <rect
                x={0}
                y={45}
                width={(280 * item.reviewPct) / 100}
                height={6}
                rx={2}
                fill={pal.green}
              />

              {/* Active vs Zero-Token Parked Split */}
              <text x={0} y={69} fontSize={10} fill={pal.textSecondary}>
                Active Coding vs 0-Token Parked
              </text>
              <text
                x={280}
                y={69}
                textAnchor="end"
                fontSize={10}
                fontWeight={600}
                fill={pal.textPrimary}
                fontFamily={pal.monoFont}
              >
                {item.activePct}% / {item.parkedPct}%
              </text>
              <rect x={0} y={74} width={280} height={6} rx={2} fill={pal.neutral} fillOpacity={0.28} />
              <rect
                x={0}
                y={74}
                width={(280 * item.activePct) / 100}
                height={6}
                rx={2}
                fill={pal.orange}
              />

              {/* Token burn ratio footnote */}
              <text x={0} y={94} fontSize={9.5} fill={pal.textSecondary} fontFamily={pal.monoFont}>
                Burn/SP: {formatCompactNumber(item.tokensPerSp)} ({Math.round((item.tokensPerSp / maxTok) * 100)}% of peak)
              </text>
            </svg>
          </VStack>
        </Card>
      ))}
    </Grid>
  );
};
