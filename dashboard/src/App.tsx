import React, { useEffect, useMemo, useState } from 'react';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { HStack } from '@astryxdesign/core/HStack';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { SideNav, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { Theme } from '@astryxdesign/core/theme';
import { TopNav, TopNavHeading } from '@astryxdesign/core/TopNav';
import { VStack } from '@astryxdesign/core/VStack';
import { DEFAULT_REPO } from './data/simulationFixtures';
import { AgentRoiGotchasDivision } from './divisions/AgentRoiGotchasDivision';
import { OwnershipRadarDivision } from './divisions/OwnershipRadarDivision';
import { SprintOverviewDivision } from './divisions/SprintOverviewDivision';
import { SwarmBoardDivision } from './divisions/SwarmBoardDivision';
import { WorkstreamsDivision } from './divisions/WorkstreamsDivision';
import {
  useObserverRoom,
  type ObserverConnectionMode,
  type ObserverConnectionStatus,
} from './hooks/useObserverRoom';
import { meshhqTheme } from './themes/meshhqTheme';
import { formatElapsedSince, shortSha } from './utils/format';

export type DivisionId = 'overview' | 'workstreams' | 'board' | 'ownership' | 'roi';
export type ColorMode = 'light' | 'dark';

export interface AppProps {
  repo?: string;
  initialMode?: ObserverConnectionMode;
  initialDivision?: DivisionId;
  initialColorMode?: ColorMode;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  tickIntervalMs?: number;
}

const DIVISION_TITLES: Record<DivisionId, string> = {
  overview: 'Sprint Overview & Scrum Analytics',
  workstreams: 'Workstreams & Scrum Board',
  board: 'Swarm Board & Replay',
  ownership: 'Ownership, Leases & Conflict Radar',
  roi: 'Agent ROI & Gotcha Knowledge Base',
};

function parseInitialDivision(fallback: DivisionId): DivisionId {
  if (typeof window === 'undefined') return fallback;
  const param = new URLSearchParams(window.location.search).get('division');
  if (
    param === 'overview' ||
    param === 'workstreams' ||
    param === 'board' ||
    param === 'ownership' ||
    param === 'roi'
  ) {
    return param;
  }
  return fallback;
}

function parseInitialColorMode(fallback: ColorMode): ColorMode {
  if (typeof window === 'undefined') return fallback;
  const param = new URLSearchParams(window.location.search).get('mode');
  if (param === 'light' || param === 'dark') {
    return param;
  }
  return fallback;
}

function connectionDotVariant(
  status: ObserverConnectionStatus,
): 'success' | 'accent' | 'warning' | 'error' | 'neutral' {
  switch (status) {
    case 'connected':
      return 'success';
    case 'simulated':
      return 'accent';
    case 'connecting':
    case 'reconnecting':
      return 'warning';
    case 'disconnected':
      return 'error';
  }
}

function connectionStatusLabel(status: ObserverConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Live WSS';
    case 'simulated':
      return 'Simulation';
    case 'connecting':
      return 'Connecting';
    case 'reconnecting':
      return 'Reconnecting';
    case 'disconnected':
      return 'Offline';
  }
}

export const App: React.FC<AppProps> = ({
  repo = DEFAULT_REPO,
  initialMode = 'auto',
  initialDivision = 'overview',
  initialColorMode = 'light',
  apiBaseUrl,
  wsBaseUrl,
  authToken,
  fetchImpl,
  tickIntervalMs = 1000,
}) => {
  const [division, setDivision] = useState<DivisionId>(() =>
    parseInitialDivision(initialDivision),
  );
  const [colorMode, setColorMode] = useState<ColorMode>(() =>
    parseInitialColorMode(initialColorMode),
  );

  const room = useObserverRoom({
    repo,
    initialMode,
    apiBaseUrl,
    wsBaseUrl,
    authToken,
    fetchImpl,
    tickIntervalMs,
  });

  const { snapshot, mainHeadSha } = room.state;
  const sprint = snapshot.sprint;

  useEffect(() => {
    document.title = `MeshHQ — ${DIVISION_TITLES[division]}`;
  }, [division]);

  const onlineAgentCount = useMemo(
    () => snapshot.agent_presence.filter((a) => a.state !== 'offline').length,
    [snapshot.agent_presence],
  );

  const activeConflictCount = useMemo(
    () => snapshot.conflict_matrix.filter((c) => c.status === 'conflict').length,
    [snapshot.conflict_matrix],
  );

  const topNav = (
    <TopNav
      label="MeshHQ observability utility bar"
      heading={
        <TopNavHeading
          heading="MeshHQ"
          subheading={sprint ? sprint.name : 'Observability Console'}
        />
      }
      startContent={
        <HStack gap={2} vAlign="center" wrap="wrap">
          <Code>{room.repo}</Code>
          <Text type="code" size="sm" color="secondary" hasTabularNumbers>
            main@{shortSha(mainHeadSha)}
          </Text>
          <Badge variant="neutral" label="Read-Only" />
        </HStack>
      }
      endContent={
        <HStack gap={3} vAlign="center" wrap="wrap">
          <HStack gap={1.5} vAlign="center">
            <StatusDot
              variant={connectionDotVariant(room.connectionStatus)}
              label={connectionStatusLabel(room.connectionStatus)}
            />
            <Text size="sm" weight="medium">
              {connectionStatusLabel(room.connectionStatus)}
            </Text>
          </HStack>

          <Text size="sm" color="secondary" hasTabularNumbers>
            {onlineAgentCount}/{snapshot.agent_presence.length} online
          </Text>

          <Text type="code" size="sm" color="secondary" hasTabularNumbers>
            {formatElapsedSince(sprint?.started_at_ms, room.nowMs)}
          </Text>

          <SegmentedControl
            value={room.mode}
            onChange={(next) => room.setMode(next === 'live' ? 'live' : 'simulation')}
            label="Telemetry data source"
            size="sm"
          >
            <SegmentedControlItem value="live" label="Live" />
            <SegmentedControlItem value="simulation" label="Sim" />
          </SegmentedControl>

          <Button
            label={colorMode === 'light' ? 'Dark' : 'Light'}
            variant="secondary"
            size="sm"
            onClick={() => setColorMode((prev) => (prev === 'light' ? 'dark' : 'light'))}
          />
        </HStack>
      }
    />
  );

  const sideNav = (
    <SideNav
      collapsible
      footer={
        <VStack gap={1.5}>
          <HStack gap={1.5} vAlign="center">
            <StatusDot
              variant={sprint?.contracts_frozen ? 'success' : 'warning'}
              label={sprint?.contracts_frozen ? 'Contracts frozen' : 'Contracts negotiating'}
            />
            <Text size="sm" weight="medium">
              {sprint?.contracts_frozen ? 'Contracts Frozen' : 'Contracts Negotiating'}
            </Text>
          </HStack>
          <Text type="supporting" size="sm" hasTabularNumbers>
            Base {shortSha(sprint?.contract_base_sha ?? mainHeadSha)} · Seq #{snapshot.head_seq}
          </Text>
          {room.mode === 'live' && room.connectionStatus !== 'connected' && (
            <Button
              label="Retry Live WSS"
              variant="secondary"
              size="sm"
              onClick={room.reconnect}
            />
          )}
        </VStack>
      }
    >
      <SideNavSection title="Console Divisions">
        <SideNavItem
          label="Sprint Overview"
          icon="viewColumns"
          isSelected={division === 'overview'}
          onClick={() => setDivision('overview')}
        />
        <SideNavItem
          label="Workstreams & DAG"
          icon="calendar"
          isSelected={division === 'workstreams'}
          onClick={() => setDivision('workstreams')}
          endContent={
            <Text type="code" size="sm" color="secondary" hasTabularNumbers>
              {snapshot.active_tasks.length}
            </Text>
          }
        />
        <SideNavItem
          label="Swarm Board"
          icon="menu"
          isSelected={division === 'board'}
          onClick={() => setDivision('board')}
          endContent={
            <Text type="code" size="sm" color="secondary" hasTabularNumbers>
              #{snapshot.head_seq}
            </Text>
          }
        />
        <SideNavItem
          label="Ownership & Radar"
          icon="warning"
          isSelected={division === 'ownership'}
          onClick={() => setDivision('ownership')}
          endContent={
            activeConflictCount > 0 ? (
              <Badge variant="error" label={`${activeConflictCount}`} />
            ) : (
              <Text type="code" size="sm" color="secondary" hasTabularNumbers>
                {snapshot.leases.length}
              </Text>
            )
          }
        />
        <SideNavItem
          label="Agent ROI & Gotchas"
          icon="search"
          isSelected={division === 'roi'}
          onClick={() => setDivision('roi')}
          endContent={
            <Text type="code" size="sm" color="secondary" hasTabularNumbers>
              {room.gotchas.length}
            </Text>
          }
        />
      </SideNavSection>
    </SideNav>
  );

  const haltBanner = snapshot.swarm_halted ? (
    <Banner
      status="error"
      container="section"
      title="Swarm Circuit Breaker Engaged (MESHHQ_SWARM_HALT=true)"
      description="All swarm write leases and task claims are halted by operator environment configuration. Console remains in passive read-only observation mode."
    />
  ) : undefined;

  return (
    <Theme theme={meshhqTheme} mode={colorMode}>
      <AppShell
        topNav={topNav}
        sideNav={sideNav}
        banner={haltBanner}
        contentPadding={5}
        variant="surface"
        height="fill"
      >
        {division === 'overview' && (
          <SprintOverviewDivision
            sprint={sprint}
            presence={snapshot.agent_presence}
            analytics={room.analytics}
            nowMs={room.nowMs}
          />
        )}

        {division === 'workstreams' && (
          <WorkstreamsDivision
            tasks={snapshot.active_tasks}
            boardMessages={snapshot.board_messages}
            nowMs={room.nowMs}
          />
        )}

        {division === 'board' && (
          <SwarmBoardDivision
            messages={snapshot.board_messages}
            presence={snapshot.agent_presence}
            headSeq={snapshot.head_seq}
            nowMs={room.nowMs}
          />
        )}

        {division === 'ownership' && (
          <OwnershipRadarDivision
            leases={snapshot.leases}
            symbolClaims={snapshot.symbol_claims}
            waitGraph={snapshot.wait_graph}
            conflictMatrix={snapshot.conflict_matrix}
            nowMs={room.nowMs}
          />
        )}

        {division === 'roi' && (
          <AgentRoiGotchasDivision
            analytics={room.analytics}
            gotchas={room.gotchas}
            nowMs={room.nowMs}
            onFilterGotchas={room.refreshGotchas}
          />
        )}
      </AppShell>
    </Theme>
  );
};

export default App;
