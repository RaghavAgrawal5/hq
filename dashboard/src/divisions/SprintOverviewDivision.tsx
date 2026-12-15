import React from 'react';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Section } from '@astryxdesign/core/Section';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import {
  BurndownBurnupCharts,
  CumulativeFlowChart,
  VelocityLeadTimeChart,
} from '../components/TokenCharts';
import type { AgentPresenceRecord, AnalyticsResponse, SprintSummary } from '../types/protocol';
import {
  formatCompactNumber,
  formatDurationMs,
  formatRelativeTime,
  formatRuntimeLabel,
  handleTokenColor,
} from '../utils/format';

export interface SprintOverviewDivisionProps {
  sprint: SprintSummary | null | undefined;
  presence: AgentPresenceRecord[];
  analytics: AnalyticsResponse;
  nowMs: number;
}

function presenceDotVariant(state: AgentPresenceRecord['state']): 'success' | 'accent' | 'neutral' | 'warning' {
  switch (state) {
    case 'active':
      return 'success';
    case 'reviewing':
      return 'accent';
    case 'parked_waiting':
      return 'neutral';
    case 'offline':
      return 'warning';
  }
}

function presenceStateLabel(state: AgentPresenceRecord['state']): string {
  switch (state) {
    case 'active':
      return 'Active Coding';
    case 'reviewing':
      return 'Reviewing PR';
    case 'parked_waiting':
      return 'Parked (0 tok)';
    case 'offline':
      return 'Offline';
  }
}

export const SprintOverviewDivision: React.FC<SprintOverviewDivisionProps> = ({
  sprint,
  presence,
  analytics,
  nowMs,
}) => {
  const { kpis } = analytics;
  const completionPct =
    kpis.total_story_points > 0
      ? Math.round((kpis.completed_story_points / kpis.total_story_points) * 100)
      : 0;

  const presenceColumns = [
    {
      key: 'handle',
      header: 'Handle',
      renderCell: (row: AgentPresenceRecord) => (
        <Token label={row.handle} color={handleTokenColor(row.handle)} size="sm" />
      ),
    },
    {
      key: 'runtime',
      header: 'Runtime & Device',
      renderCell: (row: AgentPresenceRecord) => (
        <VStack gap={0.5}>
          <Text weight="semibold">{formatRuntimeLabel(row.agent_runtime)}</Text>
          <Code>{row.device_id}</Code>
        </VStack>
      ),
    },
    {
      key: 'state',
      header: 'Swarm State',
      renderCell: (row: AgentPresenceRecord) => (
        <HStack gap={1.5} vAlign="center">
          <StatusDot variant={presenceDotVariant(row.state)} label={presenceStateLabel(row.state)} />
          <Text>{presenceStateLabel(row.state)}</Text>
        </HStack>
      ),
    },
    {
      key: 'work',
      header: 'Active Task / Branch',
      renderCell: (row: AgentPresenceRecord) => (
        <VStack gap={0.5}>
          <Text type="code" weight="semibold">
            {row.active_task_id ?? 'Unassigned'}
          </Text>
          {row.active_branch && <Text type="supporting">{row.active_branch}</Text>}
        </VStack>
      ),
    },
    {
      key: 'delta',
      header: 'Diff Delta',
      align: 'end' as const,
      renderCell: (row: AgentPresenceRecord) => (
        <Text type="code" hasTabularNumbers>
          +{row.lines_added} / -{row.lines_deleted}
        </Text>
      ),
    },
    {
      key: 'tokens',
      header: 'Tokens',
      align: 'end' as const,
      renderCell: (row: AgentPresenceRecord) => (
        <Text type="code" hasTabularNumbers>
          {formatCompactNumber(row.tokens_used)}
        </Text>
      ),
    },
    {
      key: 'cursor',
      header: 'Board Cursor',
      align: 'end' as const,
      renderCell: (row: AgentPresenceRecord) => (
        <Text type="code" color="secondary" hasTabularNumbers>
          #{row.last_read_seq} · {formatRelativeTime(row.last_activity_ms, nowMs)}
        </Text>
      ),
    },
  ];

  return (
    <VStack gap={5}>
      <VStack gap={1}>
        <Heading level={1}>Sprint Overview &amp; Scrum Analytics</Heading>
        <Text type="supporting">
          {sprint
            ? `${sprint.name} — ${sprint.spec_summary ?? 'Autonomous micro-swarm telemetry'}`
            : 'Read-only D1 sprint telemetry and real-time swarm health.'}
        </Text>
      </VStack>

      {/* Compact Horizontal Tabular KPI Strip */}
      <Grid columns={{ minWidth: 185, max: 5 }} gap={3}>
        <Card padding={3}>
          <VStack gap={1.5}>
            <Text type="label" color="secondary">
              Sprint Completion
            </Text>
            <Text size="2xl" weight="bold" hasTabularNumbers data-testid="kpi-completion">
              {completionPct}%
            </Text>
            <ProgressBar
              label="Sprint completion progress"
              isLabelHidden
              value={kpis.completed_story_points}
              max={Math.max(1, kpis.total_story_points)}
              variant="success"
            />
            <Text type="supporting" hasTabularNumbers>
              {kpis.completed_story_points} / {kpis.total_story_points} SP merged
            </Text>
          </VStack>
        </Card>

        <Card padding={3}>
          <VStack gap={1.5}>
            <Text type="label" color="secondary">
              Active Parallelism Ratio
            </Text>
            <Text size="2xl" weight="bold" hasTabularNumbers data-testid="kpi-parallelism">
              {kpis.parallelism_ratio_pct.toFixed(1)}%
            </Text>
            <ProgressBar
              label="Parallelism ratio"
              isLabelHidden
              value={kpis.parallelism_ratio_pct}
              max={100}
              variant="accent"
            />
            <Text type="supporting" hasTabularNumbers>
              {kpis.active_time_pct.toFixed(0)}% active · {kpis.parked_zero_token_pct.toFixed(0)}% parked
            </Text>
          </VStack>
        </Card>

        <Card padding={3}>
          <VStack gap={1.5}>
            <Text type="label" color="secondary">
              PR Cycle Time (Median)
            </Text>
            <Text size="2xl" weight="bold" hasTabularNumbers data-testid="kpi-pr-cycle">
              {formatDurationMs(kpis.pr_cycle_time_median_ms)}
            </Text>
            <Text type="supporting" hasTabularNumbers>
              1st-pass CI green {kpis.first_pass_ci_green_rate_pct.toFixed(1)}%
            </Text>
          </VStack>
        </Card>

        <Card padding={3}>
          <VStack gap={1.5}>
            <Text type="label" color="secondary">
              Conflict Avoidance Rate
            </Text>
            <Text size="2xl" weight="bold" hasTabularNumbers data-testid="kpi-conflict-avoidance">
              {kpis.conflict_avoidance_rate_pct.toFixed(1)}%
            </Text>
            <ProgressBar
              label="Conflict avoidance rate"
              isLabelHidden
              value={kpis.conflict_avoidance_rate_pct}
              max={100}
              variant="success"
            />
            <Text type="supporting" hasTabularNumbers>
              Rework churn {kpis.rework_churn_rate_pct.toFixed(1)}%
            </Text>
          </VStack>
        </Card>

        <Card padding={3}>
          <VStack gap={1.5}>
            <Text type="label" color="secondary">
              Token Burn / Merged SP
            </Text>
            <Text size="2xl" weight="bold" hasTabularNumbers data-testid="kpi-token-burn">
              {formatCompactNumber(kpis.tokens_per_story_point)}
            </Text>
            <Text type="supporting" hasTabularNumbers>
              {formatCompactNumber(kpis.total_tokens)} total tokens
            </Text>
          </VStack>
        </Card>
      </Grid>

      {/* Live 2-3 Agent Micro-Swarm Presence Table */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={2}>Live Micro-Swarm Presence</Heading>
            <Text type="supporting" hasTabularNumbers>
              {presence.filter((a) => a.state !== 'offline').length} of {presence.length} agents connected
            </Text>
          </HStack>
          <Table
            data={presence}
            columns={presenceColumns}
            idKey="handle"
            density="compact"
            dividers="rows"
            hasHover
            emptyState={
              <EmptyState
                title="No agents joined"
                description="Waiting for @builder-a, @builder-b, or @verifier to clock in."
                isCompact
              />
            }
          />
        </VStack>
      </Section>

      {/* Scrum Analytics SVG Suite */}
      <BurndownBurnupCharts analytics={analytics} />
      <CumulativeFlowChart analytics={analytics} />
      <VelocityLeadTimeChart analytics={analytics} />
    </VStack>
  );
};
