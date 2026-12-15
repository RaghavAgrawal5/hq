import React, { useMemo } from 'react';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Code } from '@astryxdesign/core/Code';
import { Grid } from '@astryxdesign/core/Grid';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { Theme } from '@astryxdesign/core/theme';
import { TopNav, TopNavHeading } from '@astryxdesign/core/TopNav';
import { VStack } from '@astryxdesign/core/VStack';
import { themes, defaultThemeSlug } from './astryx-themes';
import { DEFAULT_REPO } from './data/simulationFixtures';
import { useObserverRoom, type ObserverConnectionMode } from './hooks/useObserverRoom';
import { buildAgentQueues, buildAttention, KIND_LABEL, type AgentQueue } from './queue';
import type { AgentPresenceRecord, BoardMessage, TaskRecord, TaskStatus } from './types/protocol';
import { formatElapsedSince, formatRelativeTime } from './utils/format';

export interface AppProps {
  repo?: string;
  initialMode?: ObserverConnectionMode;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  tickIntervalMs?: number;
}

type Dot = 'success' | 'warning' | 'error' | 'accent' | 'neutral';

const RUNTIME: Record<AgentPresenceRecord['agent_runtime'], string> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  chatgpt: 'ChatGPT',
  antigravity: 'Antigravity',
};

function agentStatus(q: AgentQueue): { label: string; dot: Dot } {
  switch (q.agent.state) {
    case 'offline':
      return { label: 'Offline', dot: 'neutral' };
    case 'parked_waiting':
      return { label: 'Waiting', dot: 'warning' };
    case 'reviewing':
      // The room keeps "reviewing" after the last verdict; with no open review it is idle.
      if (q.now) return { label: 'Reviewing', dot: 'accent' };
      return { label: 'Idle', dot: 'neutral' };
    default:
      return q.now ? { label: 'Working', dot: 'success' } : { label: 'Idle', dot: 'neutral' };
  }
}

const COLUMNS: Array<{ title: string; statuses: TaskStatus[] }> = [
  { title: 'To do', statuses: ['backlog', 'ready', 'blocked'] },
  { title: 'In progress', statuses: ['in_progress'] },
  { title: 'In review', statuses: ['in_review'] },
  { title: 'Done', statuses: ['merged'] },
];

const taskLabel = (t: TaskRecord) => `${t.task_id} · ${t.title}`;

const MessageRow: React.FC<{ msg: BoardMessage; nowMs: number }> = ({ msg, nowMs }) => (
  <ListItem
    align="first-line"
    startContent={<Badge label={KIND_LABEL[msg.kind]} />}
    label={msg.summary}
    description={
      <Text type="supporting">
        {msg.author_handle} · {formatRelativeTime(msg.created_at_ms, nowMs)}
      </Text>
    }
  />
);

const AgentCard: React.FC<{ q: AgentQueue; nowMs: number }> = ({ q, nowMs }) => {
  const status = agentStatus(q);
  const pending = q.inbox.length + q.tasks.length;
  return (
    <div data-testid={`agent-${q.agent.handle}`}>
      <Card padding={5}>
        <VStack gap={4}>
          <HStack gap={2} vAlign="start">
            <VStack gap={0.5}>
              <Heading level={3}>{q.agent.handle}</Heading>
              <Text type="supporting">
                {RUNTIME[q.agent.agent_runtime]} · {q.agent.device_id}
              </Text>
            </VStack>
            <div style={{ marginInlineStart: 'auto' }}>
              <HStack gap={1.5} vAlign="center">
                <StatusDot variant={status.dot} label={status.label} />
                <Text size="sm" weight="medium">
                  {status.label}
                </Text>
              </HStack>
            </div>
          </HStack>

          <VStack gap={1}>
            <Text type="label" color="secondary">
              Now
            </Text>
            <Text>{q.now ? taskLabel(q.now) : 'Nothing in progress'}</Text>
          </VStack>

          <VStack gap={1}>
            <Text type="label" color="secondary">
              Queue · {pending}
            </Text>
            {pending === 0 ? (
              <Text type="supporting">Empty</Text>
            ) : (
              <List density="compact" edge="flush">
                {q.inbox.map((m) => (
                  <MessageRow key={`m${m.seq}`} msg={m} nowMs={nowMs} />
                ))}
                {q.tasks.map(({ task, reason }) => (
                  <ListItem
                    key={`t${task.task_id}`}
                    startContent={<Badge label="Task" />}
                    label={taskLabel(task)}
                    description={<Text type="supporting">{reason}</Text>}
                  />
                ))}
              </List>
            )}
          </VStack>

          <Text type="supporting">
            {q.done} done · last seen {formatRelativeTime(q.agent.last_activity_ms, nowMs)}
          </Text>
        </VStack>
      </Card>
    </div>
  );
};

export const App: React.FC<AppProps> = ({
  repo = DEFAULT_REPO,
  initialMode = 'auto',
  apiBaseUrl,
  wsBaseUrl,
  authToken,
  fetchImpl,
  tickIntervalMs = 1000,
}) => {
  const room = useObserverRoom({ repo, initialMode, apiBaseUrl, wsBaseUrl, authToken, fetchImpl, tickIntervalMs });
  const { snapshot } = room.state;
  const { sprint, active_tasks: tasks } = snapshot;
  const nowMs = room.nowMs;

  const queues = useMemo(() => buildAgentQueues(snapshot), [snapshot]);
  const attention = useMemo(() => buildAttention(snapshot, nowMs), [snapshot, nowMs]);
  const activity = useMemo(() => [...snapshot.board_messages].reverse().slice(0, 8), [snapshot.board_messages]);

  const merged = tasks.filter((t) => t.status === 'merged');
  const totalPts = tasks.reduce((s, t) => s + (t.story_points ?? 1), 0);
  const donePts = merged.reduce((s, t) => s + (t.story_points ?? 1), 0);
  const pct = totalPts ? Math.round((donePts / totalPts) * 100) : 0;

  const live = room.connectionStatus === 'connected';
  const sim = room.mode === 'simulation';
  const conn = sim ? 'Demo data' : live ? 'Live' : room.connectionStatus === 'disconnected' ? 'Offline' : 'Connecting';

  const topNav = (
    <TopNav
      label="MeshHQ"
      heading={<TopNavHeading heading="MeshHQ" subheading={room.repo} />}
      endContent={
        <HStack gap={3} vAlign="center">
          <HStack gap={1.5} vAlign="center">
            <StatusDot variant={live ? 'success' : sim ? 'accent' : 'warning'} label={conn} />
            <Text size="sm">{conn}</Text>
          </HStack>
          {sim ? (
            <Button label="Connect live" variant="secondary" size="sm" onClick={() => room.setMode('live')} />
          ) : (
            !live && <Button label="Retry" variant="secondary" size="sm" onClick={room.reconnect} />
          )}
        </HStack>
      }
    />
  );

  return (
    <Theme theme={themes[defaultThemeSlug]} mode="system">
      <AppShell topNav={topNav} contentPadding={6} height="fill">
        <div style={{ maxWidth: 1120, marginInline: 'auto' }}>
          <VStack gap={8}>
            <VStack gap={3}>
              <Heading level={1}>{sprint ? sprint.name : 'No active sprint'}</Heading>
              {sprint?.spec_summary && <Text color="secondary">{sprint.spec_summary}</Text>}
              {sprint ? (
                <>
                  <ProgressBar label="Sprint progress" value={pct} isLabelHidden variant="success" />
                  <Text type="supporting" hasTabularNumbers data-testid="sprint-stats">
                    {pct}% · {merged.length}/{tasks.length} tasks done · {donePts}/{totalPts} pts ·{' '}
                    {tasks.filter((t) => t.status === 'in_review').length} in review · running{' '}
                    {formatElapsedSince(sprint.started_at_ms, nowMs)}
                  </Text>
                </>
              ) : (
                <Text color="secondary">
                  Start one with <Code>mesh-daemon sprint start --spec SPEC.md</Code>
                </Text>
              )}
            </VStack>

            <section aria-label="Needs attention">
              {attention.length === 0 ? (
                <HStack gap={1.5} vAlign="center" data-testid="all-clear">
                  <StatusDot variant="success" label="All clear" />
                  <Text color="secondary">All clear. Nothing needs you.</Text>
                </HStack>
              ) : (
                <div data-testid="attention">
                  <VStack gap={2}>
                    {attention.map((a, i) => (
                      <Banner key={i} status={a.level === 'critical' ? 'error' : 'warning'} title={a.text} />
                    ))}
                  </VStack>
                </div>
              )}
            </section>

            <VStack gap={3}>
              <Heading level={2}>Agents</Heading>
              {queues.length === 0 ? (
                <Text color="secondary">
                  No agents yet. Agents join with <Code>mesh_join_swarm</Code>.
                </Text>
              ) : (
                <Grid columns={{ minWidth: 320 }} gap={4}>
                  {queues.map((q) => (
                    <AgentCard key={q.agent.handle} q={q} nowMs={nowMs} />
                  ))}
                </Grid>
              )}
            </VStack>

            <VStack gap={3}>
              <Heading level={2}>Tasks</Heading>
              <Grid columns={{ minWidth: 220 }} gap={4}>
                {COLUMNS.map((col) => {
                  const list = tasks.filter((t) => col.statuses.includes(t.status));
                  return (
                    <div key={col.title} data-testid={`col-${col.title}`}>
                      <Card variant="muted" padding={4}>
                        <VStack gap={2}>
                          <Text type="label" color="secondary">
                            {col.title} · {list.length}
                          </Text>
                          {list.length > 0 && (
                            <List density="compact" edge="flush">
                              {list.map((t) => (
                                <ListItem
                                  key={t.task_id}
                                  label={t.title}
                                  description={
                                    <Text type="supporting">
                                      {t.task_id}
                                      {t.assignee_handle ? ` · ${t.assignee_handle}` : t.status === 'ready' ? ' · unclaimed' : ''}
                                      {t.status === 'blocked' ? ' · blocked' : ''}
                                      {t.pr_number != null ? ` · PR #${t.pr_number}` : ''}
                                    </Text>
                                  }
                                  href={t.pr_url ?? undefined}
                                  target={t.pr_url ? '_blank' : undefined}
                                />
                              ))}
                            </List>
                          )}
                        </VStack>
                      </Card>
                    </div>
                  );
                })}
              </Grid>
            </VStack>

            <VStack gap={3}>
              <Heading level={2}>Recent activity</Heading>
              {activity.length === 0 ? (
                <Text color="secondary">No messages yet.</Text>
              ) : (
                <Card padding={2}>
                  <List hasDividers>
                    {activity.map((m) => (
                      <MessageRow key={m.seq} msg={m} nowMs={nowMs} />
                    ))}
                  </List>
                </Card>
              )}
            </VStack>
          </VStack>
        </div>
      </AppShell>
    </Theme>
  );
};

export default App;
