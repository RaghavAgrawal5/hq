import React, { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Code } from '@astryxdesign/core/Code';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Section } from '@astryxdesign/core/Section';
import { Selector } from '@astryxdesign/core/Selector';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import { CausalInteractionChart } from '../components/TokenCharts';
import type {
  AgentPresenceRecord,
  BoardMessage,
  BoardMessageKind,
  SwarmHandle,
} from '../types/protocol';
import { formatRelativeTime, handleTokenColor } from '../utils/format';

export interface SwarmBoardDivisionProps {
  messages: BoardMessage[];
  presence: AgentPresenceRecord[];
  headSeq: number;
  nowMs: number;
}

const ALL_KINDS: BoardMessageKind[] = [
  'BRIEF',
  'LEASE_NEGOTIATE',
  'CONTRACT_RFC',
  'CONFLICT_ALERT',
  'GOTCHA',
  'HANDOFF_PR',
  'VERIFY_VERDICT',
  'MERGE_RIPPLE',
  'STALL_ALERT',
  'RETRO_SNAPSHOT',
];

const ALL_HANDLES: SwarmHandle[] = ['@builder-a', '@builder-b', '@verifier', '@monitor'];

function kindTokenColor(
  kind: BoardMessageKind,
): 'orange' | 'blue' | 'green' | 'red' | 'gray' | 'teal' {
  switch (kind) {
    case 'CONFLICT_ALERT':
    case 'STALL_ALERT':
      return 'red';
    case 'LEASE_NEGOTIATE':
    case 'CONTRACT_RFC':
    case 'GOTCHA':
      return 'orange';
    case 'HANDOFF_PR':
    case 'VERIFY_VERDICT':
      return 'blue';
    case 'MERGE_RIPPLE':
    case 'RETRO_SNAPSHOT':
      return 'green';
    case 'BRIEF':
      return 'teal';
  }
}

export const SwarmBoardDivision: React.FC<SwarmBoardDivisionProps> = ({
  messages,
  presence,
  headSeq,
  nowMs,
}) => {
  const [handleFilter, setHandleFilter] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [threadFilter, setThreadFilter] = useState<string>('all');

  const threads = useMemo(
    () => Array.from(new Set(messages.map((m) => m.thread_id))),
    [messages],
  );

  const filteredMessages = useMemo(() => {
    return [...messages]
      .filter((m) => {
        if (handleFilter !== 'all' && m.author_handle !== handleFilter) return false;
        if (kindFilter !== 'all' && m.kind !== kindFilter) return false;
        if (threadFilter !== 'all' && m.thread_id !== threadFilter) return false;
        return true;
      })
      .sort((a, b) => b.seq - a.seq);
  }, [messages, handleFilter, kindFilter, threadFilter]);

  return (
    <VStack gap={5}>
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
        <VStack gap={1}>
          <Heading level={1}>Swarm Board &amp; Message Replay</Heading>
          <Text type="supporting">
            Single shared chronological message board (zero private DMs, strictly read-only replay).
          </Text>
        </VStack>
        <HStack gap={2} vAlign="center">
          <Text type="code" color="secondary" hasTabularNumbers>
            HEAD SEQ #{headSeq}
          </Text>
          <Badge label={String(filteredMessages.length)} variant="neutral" />
        </HStack>
      </HStack>

      {/* Causal Interaction & Zero-Token Park Graph */}
      <CausalInteractionChart messages={messages} presence={presence} />

      {/* Read-Only Filter Bar */}
      <Section padding={4} dividers={['top', 'bottom']}>
        <VStack gap={3}>
          <HStack gap={3} wrap="wrap" vAlign="center">
            <Selector
              label="Filter by author handle"
              size="sm"
              value={handleFilter}
              onChange={(val) => setHandleFilter(val ?? 'all')}
              options={[
                { value: 'all', label: 'All handles' },
                ...ALL_HANDLES.map((h) => ({ value: h, label: h })),
              ]}
            />
            <Selector
              label="Filter by board message kind"
              size="sm"
              value={kindFilter}
              onChange={(val) => setKindFilter(val ?? 'all')}
              options={[
                { value: 'all', label: 'All 10 kinds' },
                ...ALL_KINDS.map((k) => ({ value: k, label: k })),
              ]}
            />
            <Selector
              label="Filter by thread ID"
              size="sm"
              value={threadFilter}
              onChange={(val) => setThreadFilter(val ?? 'all')}
              options={[
                { value: 'all', label: `All threads (${threads.length})` },
                ...threads.map((th) => ({ value: th, label: th })),
              ]}
            />
          </HStack>

          {/* Quick Kind Filter Chips */}
          <HStack gap={1.5} wrap="wrap">
            <Token
              label="All"
              size="sm"
              color={kindFilter === 'all' ? 'blue' : 'default'}
              onClick={() => setKindFilter('all')}
            />
            {ALL_KINDS.map((kind) => (
              <Token
                key={kind}
                label={kind}
                size="sm"
                color={kindFilter === kind ? kindTokenColor(kind) : 'default'}
                onClick={() => setKindFilter(kindFilter === kind ? 'all' : kind)}
              />
            ))}
          </HStack>

          {/* Chronological Message Feed */}
          {filteredMessages.length === 0 ? (
            <EmptyState
              title="No board messages match active filters"
              description="Reset handle, kind, or thread filters to inspect the full chronological swarm log."
              isCompact
            />
          ) : (
            <List hasDividers density="compact" data-testid="swarm-board-list">
              {filteredMessages.map((msg) => (
                <ListItem
                  key={msg.seq}
                  align="start"
                  startContent={
                    <Text type="code" color="secondary" hasTabularNumbers>
                      #{String(msg.seq).padStart(3, '0')}
                    </Text>
                  }
                  label={
                    <HStack gap={1.5} vAlign="center" wrap="wrap">
                      <Token
                        label={msg.author_handle}
                        color={handleTokenColor(msg.author_handle)}
                        size="sm"
                      />
                      <Token label={msg.kind} color={kindTokenColor(msg.kind)} size="sm" />
                      {msg.refs?.outcome && (
                        <Token label={msg.refs.outcome} color="green" size="sm" />
                      )}
                      <Text weight="semibold">{msg.summary}</Text>
                    </HStack>
                  }
                  description={
                    <VStack gap={1.5}>
                      <Text type="supporting">{msg.body}</Text>
                      <HStack gap={2} wrap="wrap" vAlign="center">
                        <Code>thread:{msg.thread_id}</Code>
                        {msg.mentions.length > 0 && (
                          <Text type="code" color="accent">
                            to {msg.mentions.join(' ')}
                          </Text>
                        )}
                        {msg.refs?.pr_number && (
                          <Text type="code" hasTabularNumbers>
                            PR #{msg.refs.pr_number}
                          </Text>
                        )}
                        {msg.refs?.task_id && <Code>{msg.refs.task_id}</Code>}
                        {msg.scrubbed !== false && (
                          <HStack gap={1} vAlign="center">
                            <StatusDot variant="success" label="Secret scrubber verified" />
                            <Text type="supporting">Scrubbed</Text>
                          </HStack>
                        )}
                      </HStack>
                    </VStack>
                  }
                  endContent={
                    <Text type="code" color="secondary" hasTabularNumbers>
                      {formatRelativeTime(msg.created_at_ms, nowMs)}
                    </Text>
                  }
                />
              ))}
            </List>
          )}
        </VStack>
      </Section>
    </VStack>
  );
};
