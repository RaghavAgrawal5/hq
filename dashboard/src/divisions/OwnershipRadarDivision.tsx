import React, { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { LeaseTreemapSvg } from '../components/TokenCharts';
import type {
  ConflictMatrixEntry,
  LeaseRecord,
  SymbolClaimRecord,
  WaitGraphEdge,
} from '../types/protocol';
import {
  formatRelativeTime,
  formatTtlSeconds,
  handleTokenColor,
  shortRefLabel,
} from '../utils/format';

export interface OwnershipRadarDivisionProps {
  leases: LeaseRecord[];
  symbolClaims: SymbolClaimRecord[];
  waitGraph: WaitGraphEdge[];
  conflictMatrix: ConflictMatrixEntry[];
  nowMs: number;
}

export const OwnershipRadarDivision: React.FC<OwnershipRadarDivisionProps> = ({
  leases,
  symbolClaims,
  waitGraph,
  conflictMatrix,
  nowMs,
}) => {
  const [selectedLeaseId, setSelectedLeaseId] = useState<string | null>(null);
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);

  const symbolsByPath = useMemo(() => {
    const m = new Map<string, SymbolClaimRecord[]>();
    for (const s of symbolClaims) {
      const list = m.get(s.file_path) ?? [];
      list.push(s);
      m.set(s.file_path, list);
    }
    return m;
  }, [symbolClaims]);

  const selectedLease =
    leases.find((l) => l.lease_id === selectedLeaseId) ?? leases[0] ?? null;

  const { refs, pairMap, conflictCount } = useMemo(() => {
    const refSet = new Set<string>(['main']);
    const map = new Map<string, ConflictMatrixEntry>();
    let conflicts = 0;
    for (const entry of conflictMatrix) {
      refSet.add(entry.source_ref);
      refSet.add(entry.target_ref);
      map.set(`${entry.source_ref}::${entry.target_ref}`, entry);
      map.set(`${entry.target_ref}::${entry.source_ref}`, entry);
      if (entry.status === 'conflict') conflicts += 1;
    }
    const sorted = Array.from(refSet).sort((a, b) => {
      if (a === 'main') return -1;
      if (b === 'main') return 1;
      return a.localeCompare(b);
    });
    return { refs: sorted, pairMap: map, conflictCount: conflicts };
  }, [conflictMatrix]);

  const selectedConflict =
    conflictMatrix.find((c) => c.pair_key === selectedPairKey) ??
    conflictMatrix.find((c) => c.status === 'conflict') ??
    conflictMatrix[0] ??
    null;

  const leaseColumns = [
    {
      key: 'path',
      header: 'File Path',
      renderCell: (row: LeaseRecord) => <Code>{row.path}</Code>,
    },
    {
      key: 'handle',
      header: 'Owner',
      renderCell: (row: LeaseRecord) => (
        <Token label={row.handle} color={handleTokenColor(row.handle)} size="sm" />
      ),
    },
    {
      key: 'device',
      header: 'Host Device',
      renderCell: (row: LeaseRecord) => (
        <Text type="code" color="secondary">
          {row.device_id ?? '—'}
        </Text>
      ),
    },
    {
      key: 'state',
      header: 'Lock / State',
      renderCell: (row: LeaseRecord) => (
        <HStack gap={1.5} vAlign="center">
          <StatusDot
            variant={row.lock_type === 'exclusive' ? 'warning' : 'accent'}
            label={`${row.lock_type} ${row.state}`}
          />
          <Text type="code">
            {row.lock_type.toUpperCase()} · {row.state}
          </Text>
        </HStack>
      ),
    },
    {
      key: 'symbols',
      header: 'AST Symbols',
      renderCell: (row: LeaseRecord) => {
        const syms = symbolsByPath.get(row.path) ?? [];
        if (syms.length === 0) return <Text color="secondary">—</Text>;
        return (
          <HStack gap={1} wrap="wrap">
            {syms.map((s) => (
              <Code key={s.claim_id}>{s.symbol_name}</Code>
            ))}
          </HStack>
        );
      },
    },
    {
      key: 'ttl',
      header: 'TTL',
      align: 'end' as const,
      renderCell: (row: LeaseRecord) => (
        <Text type="code" weight="semibold" hasTabularNumbers>
          {formatTtlSeconds(row.expires_at_ms, nowMs)}
        </Text>
      ),
    },
  ];

  return (
    <VStack gap={5}>
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
        <VStack gap={1}>
          <Heading level={1}>Codebase Ownership, Leases &amp; Conflict Radar</Heading>
          <Text type="supporting">
            Read-only linearizable SprintRoomDO file leases, AST symbol claims, wait-for graph, and speculative merge-tree radar.
          </Text>
        </VStack>
        <HStack gap={2} vAlign="center">
          <Badge
            label={`${leases.length} ${leases.length === 1 ? 'Lease' : 'Leases'}`}
            variant="orange"
          />
          <Badge
            label={`${conflictCount} ${conflictCount === 1 ? 'Conflict' : 'Conflicts'}`}
            variant={conflictCount > 0 ? 'error' : 'success'}
          />
        </HStack>
      </HStack>

      {waitGraph.length > 0 && (
        <Banner
          status="warning"
          title={`Active Lease Wait-Graph (${waitGraph.length} queued peer)`}
          description={waitGraph
            .map(
              (w) =>
                `${w.waiter_handle} waiting on ${w.holder_handle} for ${w.path} (@monitor breaks circular deadlocks >30s automatically)`,
            )
            .join(' · ')}
        />
      )}

      {/* Spatial Directory Treemap + Selected Lease Inspector */}
      <Grid columns={{ minWidth: 420, max: 2 }} gap={4}>
        <Card padding={4}>
          <VStack gap={3}>
            <Heading level={3}>Directory Lock Treemap</Heading>
            {leases.length === 0 ? (
              <EmptyState title="Zero active file leases" isCompact />
            ) : (
              <LeaseTreemapSvg
                leases={leases}
                symbolClaims={symbolClaims}
                waitGraph={waitGraph}
                nowMs={nowMs}
                selectedLeaseId={selectedLease?.lease_id ?? null}
                onSelectLease={(id) => setSelectedLeaseId(id)}
              />
            )}
          </VStack>
        </Card>

        <Card padding={4}>
          <VStack gap={3}>
            <Heading level={3}>Selected Lease Metadata</Heading>
            {selectedLease ? (
              <MetadataList columns="single">
                <MetadataListItem label="Path">
                  <Code>{selectedLease.path}</Code>
                </MetadataListItem>
                <MetadataListItem label="Holder">
                  <Token
                    label={selectedLease.handle}
                    color={handleTokenColor(selectedLease.handle)}
                    size="sm"
                  />
                </MetadataListItem>
                <MetadataListItem label="Host Device">
                  <Text type="code">{selectedLease.device_id ?? '—'}</Text>
                </MetadataListItem>
                <MetadataListItem label="TTL Countdown">
                  <Text type="code" weight="bold" hasTabularNumbers>
                    {formatTtlSeconds(selectedLease.expires_at_ms, nowMs)}
                  </Text>
                </MetadataListItem>
                <MetadataListItem label="State">
                  <Text type="code">
                    {selectedLease.lock_type.toUpperCase()} · {selectedLease.state}
                  </Text>
                </MetadataListItem>
                <MetadataListItem label="Intent">
                  <Text>{selectedLease.intent}</Text>
                </MetadataListItem>
                <MetadataListItem label="AST Symbols">
                  {(symbolsByPath.get(selectedLease.path) ?? []).length > 0 ? (
                    <HStack gap={1} wrap="wrap">
                      {(symbolsByPath.get(selectedLease.path) ?? []).map((s) => (
                        <Code key={s.claim_id}>
                          {s.symbol_kind} {s.symbol_name}
                        </Code>
                      ))}
                    </HStack>
                  ) : (
                    <Text color="secondary">None claimed</Text>
                  )}
                </MetadataListItem>
              </MetadataList>
            ) : (
              <EmptyState title="Select a treemap tile" isCompact />
            )}
          </VStack>
        </Card>
      </Grid>

      {/* Active File & AST Symbol Lease Table */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={3}>
          <Heading level={2}>Active File &amp; AST Symbol Leases</Heading>
          <Table
            data={leases}
            columns={leaseColumns}
            idKey="lease_id"
            density="compact"
            dividers="rows"
            hasHover
            emptyState={<EmptyState title="All files unlocked" isCompact />}
          />
        </VStack>
      </Section>

      {/* Speculative Conflict Radar Matrix + Read-Only Unified Diff Preview */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={4}>
          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
            <VStack gap={0.5}>
              <Heading level={2}>Speculative Conflict Radar Matrix</Heading>
              <Text type="supporting">
                Continuous in-memory git merge-tree --write-tree checks across main and refs/mesh/wip/* refs.
              </Text>
            </VStack>
            <Text type="code" color="secondary" hasTabularNumbers>
              {refs.length} ACTIVE REFS
            </Text>
          </HStack>

          <Table density="compact" dividers="grid" data-testid="conflict-radar-table">
            <TableHeader>
              <TableRow isHeaderRow>
                <TableHeaderCell scope="col">Source \ Target</TableHeaderCell>
                {refs.map((ref) => (
                  <TableHeaderCell key={ref} scope="col">
                    <Code>{shortRefLabel(ref)}</Code>
                  </TableHeaderCell>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {refs.map((rowRef) => (
                <TableRow key={rowRef}>
                  <TableHeaderCell scope="row">
                    <Code>{shortRefLabel(rowRef)}</Code>
                  </TableHeaderCell>
                  {refs.map((colRef) => {
                    if (rowRef === colRef) {
                      return (
                        <TableCell key={colRef}>
                          <Text color="secondary">—</Text>
                        </TableCell>
                      );
                    }
                    const entry = pairMap.get(`${rowRef}::${colRef}`);
                    if (!entry) {
                      return (
                        <TableCell key={colRef}>
                          <Text type="supporting">Pending</Text>
                        </TableCell>
                      );
                    }
                    const isConflict = entry.status === 'conflict';
                    return (
                      <TableCell key={colRef}>
                        <Button
                          data-testid={`radar-cell-${entry.status}`}
                          size="sm"
                          variant={isConflict ? 'destructive' : 'ghost'}
                          label={
                            isConflict
                              ? `CONFLICT (${entry.conflicting_paths.length})`
                              : 'CLEAN'
                          }
                          onClick={() => setSelectedPairKey(entry.pair_key)}
                        />
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {/* Expandable Read-Only Unified Diff Hunk Preview */}
          <Card padding={4} data-testid="conflict-hunk-panel">
            <VStack gap={3}>
              <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
                <Heading level={3}>Unified Diff Hunk Preview (Read-Only)</Heading>
                {selectedConflict && (
                  <Text type="code" color="secondary" hasTabularNumbers>
                    {shortRefLabel(selectedConflict.source_ref)} &lt;-&gt;{' '}
                    {shortRefLabel(selectedConflict.target_ref)} · checked{' '}
                    {formatRelativeTime(selectedConflict.checked_at_ms, nowMs)}
                  </Text>
                )}
              </HStack>

              {!selectedConflict ? (
                <EmptyState title="No merge-tree evaluations yet" isCompact />
              ) : selectedConflict.status === 'clean' ? (
                <HStack gap={2} vAlign="center">
                  <StatusDot variant="success" label="Merge-tree clean" />
                  <Text>
                    Zero textual merge conflicts between{' '}
                    <Code>{selectedConflict.source_ref}</Code> and{' '}
                    <Code>{selectedConflict.target_ref}</Code>.
                  </Text>
                </HStack>
              ) : (
                <VStack gap={3}>
                  <HStack gap={1.5} wrap="wrap" vAlign="center">
                    <StatusDot variant="error" label="Merge conflict detected" />
                    <Text weight="semibold">Conflicting paths:</Text>
                    {selectedConflict.conflicting_paths.map((p) => (
                      <Code key={p}>{p}</Code>
                    ))}
                  </HStack>
                  {(selectedConflict.hunk_previews ?? []).map((hunk) => (
                    <CodeBlock
                      key={hunk.path}
                      title={hunk.path}
                      code={hunk.unified_diff}
                      isDiff
                      hasLineNumbers
                      width="100%"
                      size="sm"
                    />
                  ))}
                </VStack>
              )}
            </VStack>
          </Card>
        </VStack>
      </Section>
    </VStack>
  );
};
