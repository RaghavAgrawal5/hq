import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { SprintRoomDO } from "../src/room_do";
import { makeEnvelope } from "../src/types";
import {
  connectAgentWs,
  connectObserverWs,
  joinSwarmAgent,
  mintObserverSessionCookie,
  pairDeviceAndMintJwt,
} from "./helpers";

describe("V2 Gate 1: Autonomous Micro-Swarm, Shared Board, Parked Waits, Deadlock Breaker & Read-Only Observer", () => {
  it("verifies ZERO human steering endpoints exist and role=observer WS rejects mutating frames with FORBIDDEN_READ_ONLY", async () => {
    const repo = "meshhq/v2-readonly";
    const obsCookie = await mintObserverSessionCookie("obs-v2");

    // All V1 human steering & approval endpoints MUST be permanently deleted (404)
    const deletedRoutes = [
      `/api/repos/${repo}/agents/claude-01/pause`,
      `/api/repos/${repo}/agents/claude-01/resume`,
      `/api/repos/${repo}/agents/claude-01/steer`,
      `/api/repos/${repo}/leases/revoke`,
      `/api/repos/${repo}/tasks/T-1/reassign`,
      `/api/repos/${repo}/approvals`,
    ];
    for (const path of deletedRoutes) {
      const res = await SELF.fetch(`http://localhost:8787${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: obsCookie },
        body: JSON.stringify({}),
      });
      expect(res.status, `Deleted V1 route ${path} must return 404`).toBe(404);
    }

    // Observer browser cookie CANNOT mutate sprints even on kickoff/sprints endpoints
    const obsKickoff = await SELF.fetch(
      `http://localhost:8787/api/repos/${repo}/sprints/kickoff`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: obsCookie },
        body: JSON.stringify({ name: "Nope", spec_markdown: "Observer blocked" }),
      }
    );
    expect(obsKickoff.status).toBe(403);
    expect(((await obsKickoff.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_READ_ONLY"
    );

    // Observer WebSocket (?role=observer) receives ROOM_SNAPSHOT but rejects any mutating frame!
    const wsObs = await connectObserverWs(repo, obsCookie);
    const errP = wsObs.waitFor((m) => m.type === "ERROR");
    wsObs.send(
      makeEnvelope("BOARD_POST", repo, "@builder-a", {
        thread_id: "t1",
        mentions: ["@all"],
        kind: "BRIEF",
        summary: "Illegal observer mutation",
        body: "Observers cannot post to board",
        scrubbed: true,
      })
    );
    const errFrame = await errP;
    expect(errFrame.type).toBe("ERROR");
    if (errFrame.type === "ERROR") {
      expect(errFrame.payload.code).toBe("FORBIDDEN_READ_ONLY");
    }

    wsObs.close();
  });

  it("enforces MESHHQ_SWARM_HALT=true circuit breaker on mutations while preserving read-only views", async () => {
    const repo = "meshhq/v2-halt";
    const obsCookie = await mintObserverSessionCookie("obs-halt");
    const builderCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "DEV-HALT-1",
      handle: "@builder-a",
      agentRuntime: "claude_code",
      observerCookie: obsCookie,
    });
    const wsA = await connectAgentWs(repo, builderCreds.jwt);
    await joinSwarmAgent({
      ws: wsA,
      repo,
      deviceId: "DEV-HALT-1",
      runtime: "claude_code",
      modelFamily: "anthropic",
    });

    const mutableEnv = env as unknown as Record<string, string>;
    const prev = mutableEnv.MESHHQ_SWARM_HALT;
    mutableEnv.MESHHQ_SWARM_HALT = "true";
    try {
      // Health reflects swarm_halted: true
      const health = (await (
        await SELF.fetch("http://localhost:8787/health")
      ).json()) as { swarm_halted: boolean; version: string };
      expect(health.swarm_halted).toBe(true);
      expect(health.version).toBe("2.0.0");

      // Read-only endpoints & observer WS remain 100% operational!
      const stateRes = await SELF.fetch(
        `http://localhost:8787/api/repos/${repo}/state`,
        { headers: { Cookie: obsCookie } }
      );
      expect(stateRes.status).toBe(200);
      expect(((await stateRes.json()) as { swarm_halted: boolean }).swarm_halted).toBe(true);

      const boardRes = await SELF.fetch(
        `http://localhost:8787/api/repos/${repo}/board`,
        { headers: { Cookie: obsCookie } }
      );
      expect(boardRes.status).toBe(200);

      // Mutating REST endpoints return 403 SWARM_HALTED
      const kickoffRes = await SELF.fetch(
        `http://localhost:8787/api/repos/${repo}/sprints/kickoff`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${builderCreds.jwt}`,
          },
          body: JSON.stringify({ name: "Halted", spec_markdown: "Should fail" }),
        }
      );
      expect(kickoffRes.status).toBe(403);
      expect(((await kickoffRes.json()) as { error: { code: string } }).error.code).toBe(
        "SWARM_HALTED"
      );

      // Mutating WS LEASE_REQUEST returns LEASE_DENIED(SWARM_HALTED)
      const denyP = wsA.waitFor(
        (m) => m.type === "LEASE_DENIED" && m.payload.request_id === "req-halted"
      );
      wsA.send(
        makeEnvelope("LEASE_REQUEST", repo, "@builder-a", {
          request_id: "req-halted",
          handle: "@builder-a",
          paths: ["edge/src/index.ts"],
          intent: "Try while halted",
          ttl_seconds: 90,
          lock_type: "exclusive",
        })
      );
      const deny = await denyP;
      expect(deny.type).toBe("LEASE_DENIED");
      if (deny.type === "LEASE_DENIED") {
        expect(deny.payload.reason).toBe("SWARM_HALTED");
      }
    } finally {
      mutableEnv.MESHHQ_SWARM_HALT = prev ?? "false";
    }

    wsA.close();
  });

  it("runs autonomous LEASE_NEGOTIATE -> LEASE_YIELD, zero-token parked @verifier silence until HANDOFF_PR, 2-of-3 CONTRACT_RFC -> CONTRACT_FROZEN, and board limits", async () => {
    const repo = "meshhq/v2-autonomous";
    const obsCookie = await mintObserverSessionCookie("obs-auto");

    // Pair 3 cross-model agents: @builder-a (Claude), @builder-b (Antigravity), @verifier (Codex)
    const aCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "DESKTOP-WSL2",
      handle: "@builder-a",
      agentRuntime: "claude_code",
      observerCookie: obsCookie,
    });
    const bCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "MACBOOK-PRO",
      handle: "@builder-b",
      agentRuntime: "antigravity",
      observerCookie: obsCookie,
    });
    const vCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "LINUX-VERIFIER",
      handle: "@verifier",
      agentRuntime: "codex",
      observerCookie: obsCookie,
    });

    // Kickoff sprint first so first joining agent assumes ephemeral architect role!
    const kickoffRes = await SELF.fetch(
      `http://localhost:8787/api/repos/${repo}/sprints/kickoff`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aCreds.jwt}`,
        },
        body: JSON.stringify({
          sprint_id: "sprint-v2",
          name: "Autonomous V2 Micro-Swarm",
          spec_markdown: "Build board + deadlock breaker + read-only console.",
        }),
      }
    );
    expect(kickoffRes.status).toBe(201);

    const wsObs = await connectObserverWs(repo, obsCookie);
    const wsA = await connectAgentWs(repo, aCreds.jwt);
    const wsB = await connectAgentWs(repo, bCreds.jwt);
    const wsV = await connectAgentWs(repo, vCreds.jwt);

    const joinA = await joinSwarmAgent({
      ws: wsA,
      repo,
      deviceId: "DESKTOP-WSL2",
      runtime: "claude_code",
      modelFamily: "anthropic",
    });
    expect(joinA).toEqual({ handle: "@builder-a", role: "architect" });

    const joinB = await joinSwarmAgent({
      ws: wsB,
      repo,
      deviceId: "MACBOOK-PRO",
      runtime: "antigravity",
      modelFamily: "google",
    });
    expect(joinB).toEqual({ handle: "@builder-b", role: "builder" });

    const joinV = await joinSwarmAgent({
      ws: wsV,
      repo,
      deviceId: "LINUX-VERIFIER",
      runtime: "codex",
      modelFamily: "openai",
      preferredRole: "verifier",
    });
    expect(joinV).toEqual({ handle: "@verifier", role: "verifier" });

    // Load DAG tasks (unfrozen initially so RFC consensus will freeze & unblock!)
    const sprintRes = await SELF.fetch(
      `http://localhost:8787/api/repos/${repo}/sprints`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aCreds.jwt}`,
        },
        body: JSON.stringify({
          sprint_id: "sprint-v2",
          name: "Autonomous V2 Micro-Swarm",
          contract_paths: ["contracts/protocol.schema.json"],
          tasks: [
            {
              task_id: "T-201",
              title: "Shared board",
              story_points: 3,
              write_scope: ["edge/src/room_do.ts"],
              depends_on: [],
            },
            {
              task_id: "T-202",
              title: "Dashboard replay",
              story_points: 3,
              write_scope: ["dashboard/src/**"],
              depends_on: [],
            },
          ],
        }),
      }
    );
    expect(sprintRes.status).toBe(201);

    // 1. Park @verifier waiting ONLY on ["HANDOFF_PR", "@verifier"]
    const verifierMsgCountAtPark = wsV.messages.length;
    const headBeforePark = (
      (await (
        await SELF.fetch(`http://localhost:8787/api/repos/${repo}/board`, {
          headers: { Cookie: obsCookie },
        })
      ).json()) as { head_seq: number }
    ).head_seq;

    wsV.send(
      makeEnvelope("PARK_WAIT", repo, "@verifier", {
        handle: "@verifier",
        task_token: "mcp-task-verify-01",
        wait_for_tags: ["HANDOFF_PR", "@verifier"],
        last_read_seq: headBeforePark,
        timeout_sec: 600,
      })
    );
    await wsObs.waitFor(
      (m) =>
        m.type === "AGENT_PRESENCE" &&
        m.payload.handle === "@verifier" &&
        m.payload.state === "parked_waiting"
    );

    // 2. Enforce BOARD_LIMIT_EXCEEDED (>160 words rejected!)
    const limitErrP = wsA.waitFor((m) => m.type === "ERROR");
    wsA.send(
      makeEnvelope("BOARD_POST", repo, "@builder-a", {
        thread_id: "bad-limit",
        mentions: ["@builder-b"],
        kind: "BRIEF",
        summary: "Too many words",
        body: Array.from({ length: 165 }, (_, i) => `w${i}`).join(" "),
        scrubbed: true,
      })
    );
    const limitErr = await limitErrP;
    expect(limitErr.type).toBe("ERROR");
    if (limitErr.type === "ERROR") {
      expect(limitErr.payload.code).toBe("BOARD_LIMIT_EXCEEDED");
    }

    // 3. Autonomous LEASE_NEGOTIATE -> LEASE_YIELD between @builder-a and @builder-b
    const grantAP = wsA.waitFor(
      (m) => m.type === "LEASE_GRANTED" && m.payload.request_id === "req-a-1"
    );
    wsA.send(
      makeEnvelope("LEASE_REQUEST", repo, "@builder-a", {
        request_id: "req-a-1",
        handle: "@builder-a",
        task_id: "T-201",
        paths: ["edge/src/room_do.ts"],
        intent: "Add board_messages table",
        ttl_seconds: 90,
        lock_type: "exclusive",
      })
    );
    await grantAP;

    const denyBP = wsB.waitFor(
      (m) => m.type === "LEASE_DENIED" && m.payload.request_id === "req-b-1"
    );
    wsB.send(
      makeEnvelope("LEASE_REQUEST", repo, "@builder-b", {
        request_id: "req-b-1",
        handle: "@builder-b",
        task_id: "T-202",
        paths: ["edge/src/room_do.ts"],
        intent: "Need shared schema export",
        ttl_seconds: 90,
        lock_type: "exclusive",
      })
    );
    const denyB = await denyBP;
    expect(denyB.type).toBe("LEASE_DENIED");
    if (denyB.type === "LEASE_DENIED") {
      expect(denyB.payload.conflicts[0]?.holder).toBe("@builder-a");
      expect(denyB.payload.negotiation_hint).toContain("@builder-a");
    }

    // @builder-b posts LEASE_NEGOTIATE to @builder-a
    const negOnAP = wsA.waitFor(
      (m) => m.type === "BOARD_POST" && m.payload.kind === "LEASE_NEGOTIATE"
    );
    wsB.send(
      makeEnvelope("BOARD_POST", repo, "@builder-b", {
        thread_id: "lease:room_do",
        mentions: ["@builder-a"],
        kind: "LEASE_NEGOTIATE",
        summary: "Requesting yield on edge/src/room_do.ts",
        body: "@builder-a can you yield edge/src/room_do.ts after saving your table edit?",
        refs: { paths: ["edge/src/room_do.ts"] },
        scrubbed: true,
      })
    );
    await negOnAP;

    // @builder-a yields atomically to @builder-b
    const yieldOnBP = wsB.waitFor((m) => m.type === "LEASE_YIELD");
    wsA.send(
      makeEnvelope("LEASE_YIELD", repo, "@builder-a", {
        from_handle: "@builder-a",
        to_handle: "@builder-b",
        paths: ["edge/src/room_do.ts"],
        task_id: "T-202",
        intent: "Yielded after saving schema",
        thread_id: "lease:room_do",
        reason: "Done with table DDL; yielding cleanly",
      })
    );
    const yieldFrame = await yieldOnBP;
    expect(yieldFrame.type).toBe("LEASE_YIELD");
    if (yieldFrame.type === "LEASE_YIELD") {
      expect(yieldFrame.payload.to_handle).toBe("@builder-b");
      expect(yieldFrame.payload.new_lease_ids?.length).toBe(1);
    }

    // Also post a GOTCHA (persists to D1!) while @verifier is STILL parked
    const gotchaObsP = wsObs.waitFor(
      (m) => m.type === "BOARD_POST" && m.payload.kind === "GOTCHA"
    );
    wsA.send(
      makeEnvelope("BOARD_POST", repo, "@builder-a", {
        thread_id: "gotcha:sqlite",
        mentions: ["@builder-b"],
        kind: "GOTCHA",
        summary: "DO SQLite transactionSync must stay synchronous",
        body: "Never await inside ctx.storage.transactionSync.",
        refs: { scope_path: "edge/src/room_do.ts", module: "edge", severity: "critical" },
        scrubbed: true,
      })
    );
    await gotchaObsP;

    // 4. VERIFY PARKED @verifier RECEIVED ZERO FRAMES DURING ALL BUILDER ACTIVITY!
    expect(wsV.messages.length).toBe(verifierMsgCountAtPark);

    // 5. Now @builder-a posts HANDOFF_PR mentioning @verifier -> MUST wake @verifier with <400-tok WAKE_SIGNAL!
    const wakeP = wsV.waitFor((m) => m.type === "WAKE_SIGNAL");
    wsA.send(
      makeEnvelope("BOARD_POST", repo, "@builder-a", {
        thread_id: "pr:77",
        mentions: ["@verifier"],
        kind: "HANDOFF_PR",
        summary: "PR #77 ready for cross-model verification",
        body: "@verifier PR #77 implements shared board and passes all tests.",
        refs: { pr_number: 77, task_id: "T-201" },
        scrubbed: true,
      })
    );
    const wakeFrame = await wakeP;
    expect(wakeFrame.type).toBe("WAKE_SIGNAL");
    if (wakeFrame.type === "WAKE_SIGNAL") {
      expect(wakeFrame.payload.handle).toBe("@verifier");
      expect(wakeFrame.payload.task_token).toBe("mcp-task-verify-01");
      expect(wakeFrame.payload.estimated_tokens).toBeLessThanOrEqual(400);
      expect(wakeFrame.payload.delta.some((m) => m.kind === "HANDOFF_PR")).toBe(true);
    }

    // 6. Autonomous 2-of-3 CONTRACT_RFC consensus -> CONTRACT_FROZEN + TASK_UNBLOCKED!
    const rfcOpenP = wsB.waitFor(
      (m) => m.type === "BOARD_POST" && m.payload.kind === "CONTRACT_RFC"
    );
    wsA.send(
      makeEnvelope("BOARD_POST", repo, "@builder-a", {
        thread_id: "rfc:v2-board",
        mentions: ["@all"],
        kind: "CONTRACT_RFC",
        summary: "RFC-01: Freeze board_messages v2 schema",
        body: "Proposing frozen v2 board_messages schema for Sprint V2.",
        refs: {
          rfc_id: "rfc-01",
          paths: ["contracts/protocol.schema.json"],
          contract_base_sha: "bbbfe61123456",
        },
        scrubbed: true,
      })
    );
    await rfcOpenP;

    const frozenP = wsObs.waitFor((m) => m.type === "CONTRACT_FROZEN");
    const unblockedP = wsObs.waitFor(
      (m) => m.type === "TASK_UNBLOCKED" && m.payload.task_id === "T-202"
    );
    // Second distinct handle approves -> hits 2-of-3 consensus -> auto-freezes!
    wsB.send(
      makeEnvelope("BOARD_POST", repo, "@builder-b", {
        thread_id: "rfc:v2-board",
        mentions: ["@all"],
        kind: "CONTRACT_RFC",
        summary: "Approve RFC-01",
        body: "Schema matches dashboard replay consumer. Approved.",
        refs: { rfc_id: "rfc-01", outcome: "APPROVE" },
        scrubbed: true,
      })
    );
    const frozenFrame = await frozenP;
    expect(frozenFrame.type).toBe("CONTRACT_FROZEN");
    if (frozenFrame.type === "CONTRACT_FROZEN") {
      expect(frozenFrame.payload.rfc_id).toBe("rfc-01");
      expect(frozenFrame.payload.approved_by_handles.sort()).toEqual([
        "@builder-a",
        "@builder-b",
      ]);
      expect(frozenFrame.payload.contract_base_sha).toBe("bbbfe61123456");
    }
    await unblockedP;

    // 7. Verify read-only GET /board pagination + GET /gotchas?scope=&q= search + ZERO D1 lease/presence tables!
    const boardPage = (await (
      await SELF.fetch(
        `http://localhost:8787/api/repos/${repo}/board?kind=GOTCHA`,
        { headers: { Cookie: obsCookie } }
      )
    ).json()) as { messages: Array<{ kind: string }> };
    expect(boardPage.messages).toHaveLength(1);

    const gotchaSearch = (await (
      await SELF.fetch(
        `http://localhost:8787/api/repos/${repo}/gotchas?scope=edge/src/&q=transactionSync`,
        { headers: { Cookie: obsCookie } }
      )
    ).json()) as { total: number; gotchas: Array<{ author_handle: string }> };
    expect(gotchaSearch.total).toBe(1);
    expect(gotchaSearch.gotchas[0]?.author_handle).toBe("@builder-a");

    const d1Tables = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'`
    ).all<{ name: string }>();
    const names = (d1Tables.results ?? []).map((t) => t.name);
    expect(names).not.toContain("leases");
    expect(names).not.toContain("agent_presence");
    expect(names).not.toContain("board_messages");

    wsA.close();
    wsB.close();
    wsV.close();
    wsObs.close();
  });

  it("breaks induced 3-node circular lease deadlock (>30s), evicts stale leases after hibernation, and fires 5-min TOTAL_SWARM_STALL via @monitor DO Alarm", async () => {
    const repo = "meshhq/v2-monitor-watchdog";
    const obsCookie = await mintObserverSessionCookie("obs-mon");

    const aCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "MON-A",
      handle: "@builder-a",
      agentRuntime: "claude_code",
      observerCookie: obsCookie,
    });
    const bCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "MON-B",
      handle: "@builder-b",
      agentRuntime: "antigravity",
      observerCookie: obsCookie,
    });
    const vCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "MON-V",
      handle: "@verifier",
      agentRuntime: "codex",
      observerCookie: obsCookie,
    });

    await SELF.fetch(`http://localhost:8787/api/repos/${repo}/sprints`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aCreds.jwt}`,
      },
      body: JSON.stringify({
        sprint_id: "sprint-mon",
        name: "Monitor Watchdog Test",
        auto_freeze_contracts: true,
        contract_base_sha: "abc1234",
        tasks: [
          { task_id: "T-A", title: "Task A", priority: 10, write_scope: ["a.ts"], depends_on: [] },
          { task_id: "T-B", title: "Task B", priority: 20, write_scope: ["b.ts"], depends_on: [] },
          { task_id: "T-V", title: "Task V", priority: 50, write_scope: ["v.ts"], depends_on: [] },
        ],
      }),
    });

    const wsObs = await connectObserverWs(repo, obsCookie);
    const wsA = await connectAgentWs(repo, aCreds.jwt);
    const wsB = await connectAgentWs(repo, bCreds.jwt);
    const wsV = await connectAgentWs(repo, vCreds.jwt);

    await joinSwarmAgent({ ws: wsA, repo, deviceId: "MON-A", runtime: "claude_code", modelFamily: "anthropic" });
    await joinSwarmAgent({ ws: wsB, repo, deviceId: "MON-B", runtime: "antigravity", modelFamily: "google" });
    await joinSwarmAgent({ ws: wsV, repo, deviceId: "MON-V", runtime: "codex", modelFamily: "openai", preferredRole: "verifier" });

    // Induce 3-node circular lease deadlock:
    // @builder-a holds a.ts, wants b.ts
    // @builder-b holds b.ts, wants v.ts
    // @verifier  holds v.ts, wants a.ts
    const g1 = wsA.waitFor((m) => m.type === "LEASE_GRANTED" && m.payload.request_id === "hold-a");
    wsA.send(makeEnvelope("LEASE_REQUEST", repo, "@builder-a", { request_id: "hold-a", handle: "@builder-a", task_id: "T-A", paths: ["a.ts"], intent: "Edit a", ttl_seconds: 90, lock_type: "exclusive" }));
    await g1;

    const g2 = wsB.waitFor((m) => m.type === "LEASE_GRANTED" && m.payload.request_id === "hold-b");
    wsB.send(makeEnvelope("LEASE_REQUEST", repo, "@builder-b", { request_id: "hold-b", handle: "@builder-b", task_id: "T-B", paths: ["b.ts"], intent: "Edit b", ttl_seconds: 90, lock_type: "exclusive" }));
    await g2;

    const g3 = wsV.waitFor((m) => m.type === "LEASE_GRANTED" && m.payload.request_id === "hold-v");
    wsV.send(makeEnvelope("LEASE_REQUEST", repo, "@verifier", { request_id: "hold-v", handle: "@verifier", task_id: "T-V", paths: ["v.ts"], intent: "Edit v", ttl_seconds: 90, lock_type: "exclusive" }));
    await g3;

    // Now create circular waits
    const d1 = wsA.waitFor((m) => m.type === "LEASE_DENIED" && m.payload.request_id === "wait-a-b");
    wsA.send(makeEnvelope("LEASE_REQUEST", repo, "@builder-a", { request_id: "wait-a-b", handle: "@builder-a", task_id: "T-A", paths: ["b.ts"], intent: "Need b", ttl_seconds: 90, lock_type: "exclusive" }));
    await d1;

    const d2 = wsB.waitFor((m) => m.type === "LEASE_DENIED" && m.payload.request_id === "wait-b-v");
    wsB.send(makeEnvelope("LEASE_REQUEST", repo, "@builder-b", { request_id: "wait-b-v", handle: "@builder-b", task_id: "T-B", paths: ["v.ts"], intent: "Need v", ttl_seconds: 90, lock_type: "exclusive" }));
    await d2;

    const d3 = wsV.waitFor((m) => m.type === "LEASE_DENIED" && m.payload.request_id === "wait-v-a");
    wsV.send(makeEnvelope("LEASE_REQUEST", repo, "@verifier", { request_id: "wait-v-a", handle: "@verifier", task_id: "T-V", paths: ["a.ts"], intent: "Need a", ttl_seconds: 90, lock_type: "exclusive" }));
    await d3;

    // Hibernation resilience: evict DO, then trigger scheduled 30s deadlock alarm!
    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    await evictDurableObject(stub, { webSockets: "hibernate" });

    const deadlockAlertP = wsObs.waitFor(
      (m) => m.type === "STALL_ALERT" && m.payload.cause === "CIRCULAR_DEADLOCK_BROKEN"
    );
    const brokenLeaseP = wsObs.waitFor(
      (m) => m.type === "LEASE_EXPIRED" && m.payload.reason === "BROKEN_DEADLOCK"
    );
    const ranDeadlock = await runDurableObjectAlarm(stub);
    expect(ranDeadlock).toBe(true);

    const deadlockAlert = await deadlockAlertP;
    const brokenLease = await brokenLeaseP;
    expect(deadlockAlert.type).toBe("STALL_ALERT");
    if (deadlockAlert.type === "STALL_ALERT") {
      expect(deadlockAlert.payload.detector).toBe("@monitor");
      expect(deadlockAlert.payload.freed_paths).toEqual(["v.ts"]);
      expect(deadlockAlert.payload.cycle_handles?.length).toBe(4);
    }
    expect(brokenLease.type).toBe("LEASE_EXPIRED");
    if (brokenLease.type === "LEASE_EXPIRED") {
      expect(brokenLease.payload.handle).toBe("@verifier");
      expect(brokenLease.payload.broken_by).toBe("@monitor");
    }

    // Next alarm(s) fire at 90s TTL -> evict all remaining stale leases (a.ts & b.ts)!
    const staleAlertP = wsObs.waitFor(
      (m) => m.type === "STALL_ALERT" && m.payload.cause === "STALE_LEASE_EVICTED"
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await staleAlertP;
    // Drain second lease expiry if b.ts was acquired a few ms after a.ts
    await runDurableObjectAlarm(stub);

    // Now test 5-minute TOTAL_SWARM_STALL alert: park all 3 agents & age last_activity_ms by >5m
    const parkTime = Date.now() - 310_000;
    await runInDurableObject(stub, async (_instance: SprintRoomDO, state) => {
      state.storage.sql.exec(`DELETE FROM leases`);
      state.storage.sql.exec(
        `UPDATE agent_presence SET state = 'parked_waiting', waiting_on = '["HANDOFF_PR"]', parked_since_ms = ?, last_activity_ms = ?`,
        parkTime,
        parkTime
      );
      state.storage.sql.exec(`DELETE FROM room_meta WHERE key = 'scheduled_alarm_ms'`);
      await state.storage.setAlarm(Date.now() + 100);
    });

    const totalStallP = wsObs.waitFor(
      (m) => m.type === "STALL_ALERT" && m.payload.cause === "TOTAL_SWARM_STALL"
    );
    const wokeA = wsA.waitFor((m) => m.type === "WAKE_SIGNAL");
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const totalStall = await totalStallP;
    expect(totalStall.type).toBe("STALL_ALERT");
    if (totalStall.type === "STALL_ALERT") {
      expect(totalStall.payload.detector).toBe("@monitor");
      expect(totalStall.payload.blocking_task_ids).toContain("T-A");
    }
    await wokeA;

    wsA.close();
    wsB.close();
    wsV.close();
    wsObs.close();
  });

  it("enforces SWARM_FULL on 4th live agent, atomic batch contention, 2-node circular deadlock breaking, and CONFLICT_REPORT -> CONFLICT_ALERT", async () => {
    const repo = "meshhq/v2-edge-cases";
    const obsCookie = await mintObserverSessionCookie("obs-ec");

    const creds = await Promise.all([
      pairDeviceAndMintJwt({ repo, deviceId: "EC-1", handle: "@builder-a", agentRuntime: "claude_code", observerCookie: obsCookie }),
      pairDeviceAndMintJwt({ repo, deviceId: "EC-2", handle: "@builder-b", agentRuntime: "antigravity", observerCookie: obsCookie }),
      pairDeviceAndMintJwt({ repo, deviceId: "EC-3", handle: "@verifier", agentRuntime: "codex", observerCookie: obsCookie }),
      pairDeviceAndMintJwt({ repo, deviceId: "EC-4", handle: "@builder-a", agentRuntime: "chatgpt", observerCookie: obsCookie }),
    ]);

    const wsObs = await connectObserverWs(repo, obsCookie);
    const [ws1, ws2, ws3, ws4] = await Promise.all(
      creds.map((c) => connectAgentWs(repo, c.jwt))
    );

    await joinSwarmAgent({ ws: ws1!, repo, deviceId: "EC-1", runtime: "claude_code", modelFamily: "anthropic" });
    await joinSwarmAgent({ ws: ws2!, repo, deviceId: "EC-2", runtime: "antigravity", modelFamily: "google" });
    await joinSwarmAgent({ ws: ws3!, repo, deviceId: "EC-3", runtime: "codex", modelFamily: "openai", preferredRole: "verifier" });

    // 4th distinct agent MUST be rejected with SWARM_FULL
    const fullErrP = ws4!.waitFor((m) => m.type === "ERROR");
    ws4!.send(
      makeEnvelope("AGENT_JOIN", repo, "EC-4", {
        agent_runtime: "chatgpt",
        model_family: "openai",
        device_id: "EC-4",
        protocol_version: "2.0.0",
      })
    );
    const fullErr = await fullErrP;
    expect(fullErr.type).toBe("ERROR");
    if (fullErr.type === "ERROR") {
      expect(fullErr.payload.code).toBe("SWARM_FULL");
    }

    // Simultaneous 3-way LEASE_REQUEST on exact same path -> EXACTLY 1 granted, 2 denied
    const racePromises = [
      { ws: ws1!, handle: "@builder-a" as const, reqId: "race-1" },
      { ws: ws2!, handle: "@builder-b" as const, reqId: "race-2" },
      { ws: ws3!, handle: "@verifier" as const, reqId: "race-3" },
    ].map(({ ws, handle, reqId }) => {
      const p = ws.waitFor(
        (m) =>
          (m.type === "LEASE_GRANTED" && m.payload.request_id === reqId) ||
          (m.type === "LEASE_DENIED" && m.payload.request_id === reqId)
      );
      ws.send(
        makeEnvelope("LEASE_REQUEST", repo, handle, {
          request_id: reqId,
          handle,
          paths: ["shared/contested.ts"],
          intent: `Race by ${handle}`,
          ttl_seconds: 90,
          lock_type: "exclusive",
        })
      );
      return p;
    });
    const raceResults = await Promise.all(racePromises);
    expect(raceResults.filter((r) => r.type === "LEASE_GRANTED")).toHaveLength(1);
    expect(raceResults.filter((r) => r.type === "LEASE_DENIED")).toHaveLength(2);

    // Atomic batch all-or-nothing: requesting [free.ts, shared/contested.ts] by a loser acquires NEITHER
    const winner = raceResults.find((r) => r.type === "LEASE_GRANTED")!;
    const winnerHandle = winner.type === "LEASE_GRANTED" ? winner.payload.handle : "@builder-a";
    const loserWs = winnerHandle === "@builder-a" ? ws2! : ws1!;
    const loserHandle = winnerHandle === "@builder-a" ? "@builder-b" : "@builder-a";

    const batchDenyP = loserWs.waitFor(
      (m) => m.type === "LEASE_DENIED" && m.payload.request_id === "batch-fail"
    );
    loserWs.send(
      makeEnvelope("LEASE_REQUEST", repo, loserHandle, {
        request_id: "batch-fail",
        handle: loserHandle,
        paths: ["shared/free.ts", "shared/contested.ts"],
        intent: "Atomic batch test",
        ttl_seconds: 90,
        lock_type: "exclusive",
      })
    );
    await batchDenyP;

    // Now loser acquires shared/free.ts cleanly and winner waits on shared/free.ts -> 2-node deadlock!
    const freeGrantP = loserWs.waitFor(
      (m) => m.type === "LEASE_GRANTED" && m.payload.request_id === "free-ok"
    );
    loserWs.send(
      makeEnvelope("LEASE_REQUEST", repo, loserHandle, {
        request_id: "free-ok",
        handle: loserHandle,
        paths: ["shared/free.ts"],
        intent: "Hold free.ts",
        ttl_seconds: 90,
        lock_type: "exclusive",
      })
    );
    await freeGrantP;

    const winnerWs = winnerHandle === "@builder-a" ? ws1! : winnerHandle === "@builder-b" ? ws2! : ws3!;
    const wDenyP = winnerWs.waitFor(
      (m) => m.type === "LEASE_DENIED" && m.payload.request_id === "wait-2node"
    );
    winnerWs.send(
      makeEnvelope("LEASE_REQUEST", repo, winnerHandle, {
        request_id: "wait-2node",
        handle: winnerHandle,
        paths: ["shared/free.ts"],
        intent: "Need free.ts",
        ttl_seconds: 90,
        lock_type: "exclusive",
      })
    );
    await wDenyP;

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    const twoNodeAlertP = wsObs.waitFor(
      (m) => m.type === "STALL_ALERT" && m.payload.cause === "CIRCULAR_DEADLOCK_BROKEN"
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const twoNodeAlert = await twoNodeAlertP;
    if (twoNodeAlert.type === "STALL_ALERT") {
      expect(twoNodeAlert.payload.cycle_handles?.length).toBe(3);
    }

    // CONFLICT_REPORT -> CONFLICT_ALERT + conflict_matrix update
    const conflictAlertP = wsObs.waitFor((m) => m.type === "CONFLICT_ALERT");
    ws1!.send(
      makeEnvelope("CONFLICT_REPORT", repo, "@builder-a", {
        handle: "@builder-a",
        other_handle: "@builder-b",
        source_ref: "refs/mesh/wip/@builder-a/T-1",
        target_ref: "refs/mesh/wip/@builder-b/T-2",
        status: "conflict",
        conflicting_paths: ["edge/src/types.ts"],
        hunk_previews: [
          { path: "edge/src/types.ts", unified_diff: "@@ -1 +1 @@\n-a\n+b", encrypted: false },
        ],
        checked_at_ms: Date.now(),
      })
    );
    const conflictAlert = await conflictAlertP;
    expect(conflictAlert.type).toBe("CONFLICT_ALERT");

    ws1!.close();
    ws2!.close();
    ws3!.close();
    ws4!.close();
    wsObs.close();
  });
  it("keeps one presence slot when a joined socket re-joins with a new device_id (daemon bootstrap then MCP join)", async () => {
    const repo = "meshhq/v2-rejoin";
    const obsCookie = await mintObserverSessionCookie("obs-rejoin");
    const cred = await pairDeviceAndMintJwt({ repo, deviceId: "dev_LAPTOP", handle: "@builder-a", agentRuntime: "claude_code", observerCookie: obsCookie });
    const ws = await connectAgentWs(repo, cred.jwt);

    const first = await joinSwarmAgent({ ws, repo, deviceId: "dev_LAPTOP", runtime: "claude_code", modelFamily: "anthropic" });
    const again = await joinSwarmAgent({ ws, repo, deviceId: "DESKTOP-WSL2", runtime: "claude_code", modelFamily: "anthropic" });
    expect(again.handle).toBe(first.handle);

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    const handles = await runInDurableObject(stub, async (_inst: SprintRoomDO, state) =>
      state.storage.sql.exec<{ handle: string; device_id: string }>(`SELECT handle, device_id FROM agent_presence`).toArray()
    );
    expect(handles).toEqual([{ handle: first.handle, device_id: "DESKTOP-WSL2" }]);
    ws.close();
  });
  it("does not mark a peer's unread request as read when the author posts after it", async () => {
    const repo = "meshhq/v2-cursor";
    const obsCookie = await mintObserverSessionCookie("obs-cursor");
    const [ca, cb] = await Promise.all([
      pairDeviceAndMintJwt({ repo, deviceId: "CUR-A", handle: "@builder-a", agentRuntime: "claude_code", observerCookie: obsCookie }),
      pairDeviceAndMintJwt({ repo, deviceId: "CUR-B", handle: "@builder-b", agentRuntime: "codex", observerCookie: obsCookie }),
    ]);
    const [wa, wb] = await Promise.all([connectAgentWs(repo, ca.jwt), connectAgentWs(repo, cb.jwt)]);
    await joinSwarmAgent({ ws: wa, repo, deviceId: "CUR-A", runtime: "claude_code", modelFamily: "anthropic" });
    await joinSwarmAgent({ ws: wb, repo, deviceId: "CUR-B", runtime: "codex", modelFamily: "openai" });

    const post = async (ws: typeof wa, author: "@builder-a" | "@builder-b", mention: "@builder-a" | "@builder-b", summary: string) => {
      const seen = ws.waitFor((m) => m.type === "BOARD_POST" && m.payload.summary === summary);
      ws.send(makeEnvelope("BOARD_POST", repo, author, { thread_id: "t", mentions: [mention], kind: "LEASE_NEGOTIATE", summary, body: summary, scrubbed: true }));
      await seen;
    };
    await post(wb, "@builder-b", "@builder-a", "B asks A for a file");
    await post(wa, "@builder-a", "@builder-b", "A posts something else");

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    const cursorA = await runInDurableObject(stub, async (_i: SprintRoomDO, state) =>
      state.storage.sql.exec<{ last_read_seq: number }>(`SELECT last_read_seq FROM agent_presence WHERE handle = '@builder-a'`).one().last_read_seq
    );
    expect(cursorA).toBe(0);
    wa.close();
    wb.close();
  });
});
