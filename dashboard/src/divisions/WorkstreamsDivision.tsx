import React, { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Card } from '@astryxdesign/core/Card';
import { ClickableCard } from '@astryxdesign/core/ClickableCard';
import { Code } from '@astryxdesign/core/Code';
import { Divider } from '@astryxdesign/core/Divider';
import { Drawer, DrawerHeader } from '@astryxdesign/core/Drawer';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Section } from '@astryxdesign/core/Section';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VStack } from '@astryxdesign/core/VStack';
import type { BoardMessage, TaskRecord } from '../types/protocol';
import { formatRelativeTime, handleTokenColor } from '../utils/format';

export interface WorkstreamsDivisionProps {
  tasks: TaskRecord[];
  boardMessages: BoardMessage[];
  nowMs: number;
}

interface KanbanColumn {
  id: string;
  label: string;
  statuses: TaskRecord['status'][];
}

const KANBAN_COLUMNS: KanbanColumn[] = [
  { id: 'ready', label: 'Ready', statuses: ['ready', 'backlog', 'blocked'] },
  { id: 'in_progress', label: 'In Progress', statuses: ['in_progress'] },
  { id: 'in_review', label: 'In Review', statuses: ['in_review'] },
  { id: 'merged', label: 'Merged', statuses: ['merged'] },
];

function ciStatusDot(ci?: TaskRecord['ci_status']): {
  variant: 'success' | 'warning' | 'error' | 'neutral';
  label: string;
} {
  switch (ci) {
    case 'success':
      return { variant: 'success', label: 'CI Green' };
    case 'failure':
      return { variant: 'error', label: 'CI Failed' };
    case 'pending':
      return { variant: 'warning', label: 'CI Pending' };
    default:
      return { variant: 'neutral', label: 'CI Idle' };
  }
}

function computeDagWaves(tasks: TaskRecord[]): { waves: TaskRecord[][]; criticalIds: Set<string> } {
  const byId = new Map<string, TaskRecord>();
  for (const t of tasks) byId.set(t.task_id, t);

  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const getDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const task = byId.get(id);
    let d = 0;
    if (task && task.depends_on.length > 0) {
      d = 1 + Math.max(...task.depends_on.map((dep) => (byId.has(dep) ? getDepth(dep) : 0)));
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };

  for (const t of tasks) getDepth(t.task_id);

  const maxDepth = Math.max(0, ...Array.from(depth.values()));
  const waves: TaskRecord[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const t of tasks) {
    const d = depth.get(t.task_id) ?? 0;
    waves[d]?.push(t);
  }

  // Highlight tasks on longest dependency chain as critical path
  const criticalIds = new Set<string>();
  const terminalTasks = tasks.filter((t) => (depth.get(t.task_id) ?? 0) === maxDepth);
  const stack = [...terminalTasks];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (criticalIds.has(cur.task_id)) continue;
    criticalIds.add(cur.task_id);
    for (const depId of cur.depends_on) {
      const depTask = byId.get(depId);
      if (depTask) stack.push(depTask);
    }
  }

  return { waves, criticalIds };
}

export const WorkstreamsDivision: React.FC<WorkstreamsDivisionProps> = ({
  tasks,
  boardMessages,
  nowMs,
}) => {
  const [viewMode, setViewMode] = useState<'kanban' | 'dag'>('kanban');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.task_id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const relatedMessages = useMemo(() => {
    if (!selectedTask) return [];
    return boardMessages.filter(
      (m) =>
        m.refs?.task_id === selectedTask.task_id ||
        (selectedTask.pr_number != null && m.refs?.pr_number === selectedTask.pr_number) ||
        m.summary.includes(selectedTask.task_id) ||
        m.body.includes(selectedTask.task_id),
    );
  }, [boardMessages, selectedTask]);

  const dag = useMemo(() => computeDagWaves(tasks), [tasks]);

  const renderTaskCard = (task: TaskRecord, isCritical = false) => {
    const ci = ciStatusDot(task.ci_status);
    return (
      <ClickableCard
        key={task.task_id}
        data-testid={`task-card-${task.task_id}`}
        label={`Inspect task ${task.task_id}: ${task.title}`}
        padding={3}
        onClick={() => setSelectedTaskId(task.task_id)}
      >
        <VStack gap={2}>
          <HStack hAlign="between" vAlign="center" gap={2}>
            <HStack gap={1.5} vAlign="center">
              <Text type="code" weight="bold">
                {task.task_id}
              </Text>
              {isCritical && <Token label="Critical Path" color="orange" size="sm" />}
              {task.status === 'blocked' && <Badge label="Blocked" variant="error" />}
            </HStack>
            <Text type="code" color="secondary" hasTabularNumbers>
              {task.story_points ?? 1} SP
            </Text>
          </HStack>

          <Text weight="semibold">{task.title}</Text>

          <HStack gap={1} wrap="wrap">
            {task.write_scope.map((glob) => (
              <Code key={glob}>{glob}</Code>
            ))}
          </HStack>

          <HStack hAlign="between" vAlign="center" wrap="wrap" gap={1.5}>
            <HStack gap={1} vAlign="center" wrap="wrap">
              {task.assignee_handle ? (
                <Token
                  label={task.assignee_handle}
                  color={handleTokenColor(task.assignee_handle)}
                  size="sm"
                />
              ) : (
                <Text type="supporting">Unclaimed</Text>
              )}
              {task.reviewer_handle && (
                <Token
                  label={`Rev: ${task.reviewer_handle}`}
                  color={handleTokenColor(task.reviewer_handle)}
                  size="sm"
                />
              )}
            </HStack>

            <HStack gap={1.5} vAlign="center">
              {task.pr_number && (
                <Text type="code" color="accent" hasTabularNumbers>
                  PR #{task.pr_number}
                </Text>
              )}
              <StatusDot variant={ci.variant} label={ci.label} />
            </HStack>
          </HStack>

          {task.depends_on.length > 0 && (
            <Text type="supporting">Depends on: {task.depends_on.join(', ')}</Text>
          )}
        </VStack>
      </ClickableCard>
    );
  };

  return (
    <VStack gap={5}>
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={3}>
        <VStack gap={1}>
          <Heading level={1}>Workstreams &amp; Scrum Board</Heading>
          <Text type="supporting">
            Read-only autonomous sprint Kanban and topological Task Dependency DAG. Select any task to inspect its Context Capsule and board trail.
          </Text>
        </VStack>

        <SegmentedControl
          label="Workstreams layout view"
          size="sm"
          value={viewMode}
          onChange={(val) => setViewMode(val === 'dag' ? 'dag' : 'kanban')}
        >
          <SegmentedControlItem value="kanban" label="Kanban Board" />
          <SegmentedControlItem value="dag" label="Dependency DAG" />
        </SegmentedControl>
      </HStack>

      {viewMode === 'kanban' ? (
        <Grid columns={{ minWidth: 260, max: 4 }} gap={3} data-testid="workstreams-kanban">
          {KANBAN_COLUMNS.map((col) => {
            const colTasks = tasks.filter((t) => col.statuses.includes(t.status));
            return (
              <Section key={col.id} padding={3} dividers={['top', 'bottom']}>
                <VStack gap={3}>
                  <HStack hAlign="between" vAlign="center">
                    <Heading level={3}>{col.label}</Heading>
                    <Badge label={String(colTasks.length)} variant="neutral" />
                  </HStack>
                  {colTasks.length === 0 ? (
                    <EmptyState title={`No ${col.label.toLowerCase()} tasks`} isCompact />
                  ) : (
                    <VStack gap={2}>{colTasks.map((t) => renderTaskCard(t, false))}</VStack>
                  )}
                </VStack>
              </Section>
            );
          })}
        </Grid>
      ) : (
        <VStack gap={4} data-testid="workstreams-dag">
          {dag.waves.map((wave, waveIdx) => (
            <Card key={waveIdx} padding={4}>
              <VStack gap={3}>
                <HStack hAlign="between" vAlign="center">
                  <Heading level={3}>
                    Topological Wave {waveIdx + 1}
                    {waveIdx === 0 ? ' (Root Unblocked)' : ''}
                  </Heading>
                  <Badge label={String(wave.length)} variant="neutral" />
                </HStack>
                <Grid columns={{ minWidth: 280, max: 3 }} gap={3}>
                  {wave.map((t) => renderTaskCard(t, dag.criticalIds.has(t.task_id)))}
                </Grid>
              </VStack>
            </Card>
          ))}
        </VStack>
      )}

      {/* Strictly Read-Only Task Inspection Drawer */}
      <Drawer
        isOpen={selectedTask !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setSelectedTaskId(null);
        }}
        label={selectedTask ? `Inspect task ${selectedTask.task_id}` : 'Task inspector'}
        width={520}
      >
        {selectedTask && (
          <Layout
            header={
              <DrawerHeader
                title={`${selectedTask.task_id} — ${selectedTask.title}`}
                subtitle={`Read-only Context Capsule · ${selectedTask.status.toUpperCase()}`}
                onOpenChange={(isOpen) => {
                  if (!isOpen) setSelectedTaskId(null);
                }}
                hasDivider
              />
            }
            content={
              <LayoutContent padding={4}>
                <VStack gap={4} data-testid="task-inspector-drawer">
                  <Text>{selectedTask.description || 'No description provided.'}</Text>

                  <MetadataList columns="multi">
                    <MetadataListItem label="Assignee">
                      {selectedTask.assignee_handle ? (
                        <Token
                          label={selectedTask.assignee_handle}
                          color={handleTokenColor(selectedTask.assignee_handle)}
                          size="sm"
                        />
                      ) : (
                        <Text color="secondary">Unassigned</Text>
                      )}
                    </MetadataListItem>
                    <MetadataListItem label="Verifier">
                      {selectedTask.reviewer_handle ? (
                        <Token
                          label={selectedTask.reviewer_handle}
                          color={handleTokenColor(selectedTask.reviewer_handle)}
                          size="sm"
                        />
                      ) : (
                        <Text color="secondary">Pending handoff</Text>
                      )}
                    </MetadataListItem>
                    <MetadataListItem label="Story Points">
                      <Text type="code" hasTabularNumbers>
                        {selectedTask.story_points ?? 1} SP
                      </Text>
                    </MetadataListItem>
                    <MetadataListItem label="PR & CI">
                      <HStack gap={1.5} vAlign="center">
                        <Text type="code" hasTabularNumbers>
                          {selectedTask.pr_number ? `PR #${selectedTask.pr_number}` : 'No PR yet'}
                        </Text>
                        <StatusDot
                          variant={ciStatusDot(selectedTask.ci_status).variant}
                          label={ciStatusDot(selectedTask.ci_status).label}
                        />
                        <Text type="supporting">{ciStatusDot(selectedTask.ci_status).label}</Text>
                      </HStack>
                    </MetadataListItem>
                    <MetadataListItem label="Branch">
                      <Code>{selectedTask.branch ?? 'Not checked out'}</Code>
                    </MetadataListItem>
                    <MetadataListItem label="Review Verdict">
                      <Text type="code">{selectedTask.review_verdict ?? 'pending'}</Text>
                    </MetadataListItem>
                  </MetadataList>

                  <Divider />

                  <VStack gap={2}>
                    <Heading level={4}>Write Scope &amp; Frozen Contracts</Heading>
                    <HStack gap={1.5} wrap="wrap">
                      {selectedTask.write_scope.map((p) => (
                        <Code key={p}>{p}</Code>
                      ))}
                    </HStack>
                    {(selectedTask.read_only_contracts?.length ?? 0) > 0 && (
                      <Text type="supporting">
                        Read-only contracts: {selectedTask.read_only_contracts?.join(', ')}
                      </Text>
                    )}
                  </VStack>

                  {(selectedTask.definition_of_done?.length ?? 0) > 0 && (
                    <VStack gap={2}>
                      <Heading level={4}>Definition of Done Verification</Heading>
                      <List density="compact" hasDividers>
                        {selectedTask.definition_of_done!.map((item, idx) => (
                          <ListItem
                            key={idx}
                            label={item}
                            startContent={
                              <StatusDot
                                variant={selectedTask.status === 'merged' ? 'success' : 'neutral'}
                                label={selectedTask.status === 'merged' ? 'Passed' : 'Pending'}
                              />
                            }
                          />
                        ))}
                      </List>
                    </VStack>
                  )}

                  <Divider />

                  <VStack gap={2}>
                    <Heading level={4}>
                      Task-Filtered Board Trail ({relatedMessages.length})
                    </Heading>
                    {relatedMessages.length === 0 ? (
                      <EmptyState title="No board posts referencing this task yet" isCompact />
                    ) : (
                      <List density="compact" hasDividers>
                        {relatedMessages.map((msg) => (
                          <ListItem
                            key={msg.seq}
                            label={
                              <HStack gap={1.5} vAlign="center" wrap="wrap">
                                <Text type="code" color="secondary" hasTabularNumbers>
                                  #{msg.seq}
                                </Text>
                                <Token
                                  label={msg.author_handle}
                                  color={handleTokenColor(msg.author_handle)}
                                  size="sm"
                                />
                                <Token label={msg.kind} size="sm" />
                                <Text weight="semibold">{msg.summary}</Text>
                              </HStack>
                            }
                            description={
                              <VStack gap={1}>
                                <Text type="supporting">{msg.body}</Text>
                                <Text type="code" color="secondary" hasTabularNumbers>
                                  {formatRelativeTime(msg.created_at_ms, nowMs)}
                                </Text>
                              </VStack>
                            }
                          />
                        ))}
                      </List>
                    )}
                  </VStack>
                </VStack>
              </LayoutContent>
            }
          />
        )}
      </Drawer>
    </VStack>
  );
};
