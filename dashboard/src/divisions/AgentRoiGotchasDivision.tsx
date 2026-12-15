import React, { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Code } from '@astryxdesign/core/Code';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Section } from '@astryxdesign/core/Section';
import { Selector } from '@astryxdesign/core/Selector';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { ModelRoiComparisonChart } from '../components/TokenCharts';
import type { AnalyticsResponse, GotchaRecord, ModelRoiRow } from '../types/protocol';
import {
  formatCompactNumber,
  formatModelFamilyLabel,
  formatRelativeTime,
  formatRuntimeLabel,
  handleTokenColor,
} from '../utils/format';

export interface AgentRoiGotchasDivisionProps {
  analytics: AnalyticsResponse;
  gotchas: GotchaRecord[];
  nowMs: number;
  onFilterGotchas: (params: { scope?: string; q?: string }) => Promise<void>;
}

function severityDotVariant(sev: GotchaRecord['severity']): 'error' | 'warning' | 'accent' {
  if (sev === 'critical') return 'error';
  if (sev === 'warn') return 'warning';
  return 'accent';
}

export const AgentRoiGotchasDivision: React.FC<AgentRoiGotchasDivisionProps> = ({
  analytics,
  gotchas,
  nowMs,
  onFilterGotchas,
}) => {
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [gotchaQuery, setGotchaQuery] = useState<string>('');
  const [gotchaScope, setGotchaScope] = useState<string>('all');

  const categories = useMemo(
    () => Array.from(new Set(analytics.model_roi.map((r) => r.category))),
    [analytics.model_roi],
  );

  const filteredRoi = useMemo(
    () =>
      categoryFilter === 'all'
        ? analytics.model_roi
        : analytics.model_roi.filter((r) => r.category === categoryFilter),
    [analytics.model_roi, categoryFilter],
  );

  const modules = useMemo(
    () => Array.from(new Set(gotchas.map((g) => g.module))),
    [gotchas],
  );

  const handleQueryChange = (nextQ: string) => {
    setGotchaQuery(nextQ);
    void onFilterGotchas({
      scope: gotchaScope === 'all' ? undefined : gotchaScope,
      q: nextQ || undefined,
    });
  };

  const handleScopeChange = (nextScope: string | null) => {
    const val = nextScope ?? 'all';
    setGotchaScope(val);
    void onFilterGotchas({
      scope: val === 'all' ? undefined : val,
      q: gotchaQuery || undefined,
    });
  };

  const roiColumns = [
    {
      key: 'runtime',
      header: 'Agent Runtime',
      renderCell: (row: ModelRoiRow) => (
        <VStack gap={0.5}>
          <Text weight="semibold">{formatRuntimeLabel(row.agent_runtime)}</Text>
          <Text type="supporting">{formatModelFamilyLabel(row.model_family)}</Text>
        </VStack>
      ),
    },
    {
      key: 'category',
      header: 'Category',
      renderCell: (row: ModelRoiRow) => <Code>{row.category}</Code>,
    },
    {
      key: 'merged',
      header: 'Tasks / SP Merged',
      align: 'end' as const,
      renderCell: (row: ModelRoiRow) => (
        <Text type="code" hasTabularNumbers>
          {row.tasks_merged} PRs · {row.story_points} SP
        </Text>
      ),
    },
    {
      key: 'ci',
      header: '1st-Pass CI Green',
      align: 'end' as const,
      renderCell: (row: ModelRoiRow) => (
        <Text type="code" weight="semibold" hasTabularNumbers>
          {row.first_pass_ci_green_pct.toFixed(1)}%
        </Text>
      ),
    },
    {
      key: 'approval',
      header: '1st-Review Approval',
      align: 'end' as const,
      renderCell: (row: ModelRoiRow) => (
        <Text type="code" weight="semibold" hasTabularNumbers>
          {row.first_review_verifier_approval_pct.toFixed(1)}%
        </Text>
      ),
    },
    {
      key: 'activeParked',
      header: 'Active vs 0-Tok Parked',
      align: 'end' as const,
      renderCell: (row: ModelRoiRow) => {
        const total = Math.max(1, row.active_ms + row.parked_ms);
        const activePct = Math.round((row.active_ms / total) * 100);
        const parkedPct = 100 - activePct;
        return (
          <Text type="code" hasTabularNumbers>
            {activePct}% / {parkedPct}%
          </Text>
        );
      },
    },
    {
      key: 'tokensPerSp',
      header: 'Tokens / SP',
      align: 'end' as const,
      renderCell: (row: ModelRoiRow) => (
        <Text type="code" weight="semibold" hasTabularNumbers>
          {formatCompactNumber(row.tokens_per_sp)}
        </Text>
      ),
    },
  ];

  const gotchaColumns = [
    {
      key: 'severity',
      header: 'Severity',
      renderCell: (row: GotchaRecord) => (
        <HStack gap={1.5} vAlign="center">
          <StatusDot variant={severityDotVariant(row.severity)} label={row.severity} />
          <Text type="code">{row.severity.toUpperCase()}</Text>
        </HStack>
      ),
    },
    {
      key: 'scope',
      header: 'Scope & Module',
      renderCell: (row: GotchaRecord) => (
        <VStack gap={0.5}>
          <Code>{row.scope_path}</Code>
          <Text type="supporting">module: {row.module}</Text>
        </VStack>
      ),
    },
    {
      key: 'author',
      header: 'Author',
      renderCell: (row: GotchaRecord) => (
        <Token label={row.author_handle} color={handleTokenColor(row.author_handle)} size="sm" />
      ),
    },
    {
      key: 'discovery',
      header: 'Discovery (Scrubbed Institutional Memory)',
      renderCell: (row: GotchaRecord) => (
        <VStack gap={1}>
          <Text>{row.discovery}</Text>
          <HStack gap={2} vAlign="center">
            {row.scrubbed && (
              <HStack gap={1} vAlign="center">
                <StatusDot variant="success" label="Secret scrubber verified" />
                <Text type="supporting">Scrubber Verified</Text>
              </HStack>
            )}
            <Text type="code" color="secondary" hasTabularNumbers>
              {formatRelativeTime(row.created_at_ms, nowMs)}
            </Text>
          </HStack>
        </VStack>
      ),
    },
  ];

  return (
    <VStack gap={5}>
      <VStack gap={1}>
        <Heading level={1}>Agent Performance, Model ROI &amp; Gotcha Base</Heading>
        <Text type="supporting">
          Comparative multi-model telemetry across Claude Code, OpenAI Codex, and Antigravity, plus searchable scrubbed institutional gotchas.
        </Text>
      </VStack>

      <ModelRoiComparisonChart analytics={analytics} />

      {/* Comparative Model ROI Matrix Table */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <Heading level={2}>Model ROI &amp; Verification Efficiency Matrix</Heading>
            <Selector
              label="Filter ROI matrix by task category"
              size="sm"
              value={categoryFilter}
              onChange={(val) => setCategoryFilter(val ?? 'all')}
              options={[
                { value: 'all', label: 'All categories' },
                ...categories.map((c) => ({ value: c, label: c })),
              ]}
            />
          </HStack>

          <Table
            data={filteredRoi}
            columns={roiColumns}
            idKey={(row) => `${row.agent_runtime}-${row.category}`}
            density="compact"
            dividers="rows"
            hasHover
            data-testid="model-roi-table"
            emptyState={<EmptyState title="No D1 telemetry rows yet" isCompact />}
          />
        </VStack>
      </Section>

      {/* Searchable Read-Only Gotcha Knowledge Base */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={3}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <HStack gap={2} vAlign="center">
              <Heading level={2}>Gotcha Knowledge Base</Heading>
              <Badge label={String(gotchas.length)} variant="neutral" />
            </HStack>
            <HStack gap={2} wrap="wrap" vAlign="center">
              <TextInput
                type="search"
                label="Search gotcha discoveries"
                isLabelHidden
                size="sm"
                startIcon="search"
                hasClear
                width={260}
                placeholder="Search gotchas, files, handles..."
                value={gotchaQuery}
                onChange={handleQueryChange}
              />
              <Selector
                label="Filter gotchas by module"
                size="sm"
                value={gotchaScope}
                onChange={handleScopeChange}
                options={[
                  { value: 'all', label: 'All modules' },
                  ...modules.map((m) => ({ value: m, label: m })),
                ]}
              />
            </HStack>
          </HStack>

          <Table
            data={gotchas}
            columns={gotchaColumns}
            idKey="gotcha_id"
            density="compact"
            dividers="rows"
            hasHover
            data-testid="gotcha-kb-table"
            emptyState={
              <EmptyState
                title="No matching gotchas"
                description="Adjust search terms or module scope to browse scrubbed swarm learnings."
                isCompact
              />
            }
          />
        </VStack>
      </Section>
    </VStack>
  );
};
