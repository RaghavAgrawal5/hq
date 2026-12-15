import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateInstallationTokenPolicy,
  mintGitHubAppJwt,
  signGitHubWebhookPayload,
} from "../src/github";
import { makeEnvelope } from "../src/types";
import {
  connectAgentWs,
  connectObserverWs,
  generateTestRsaPkcs8Pem,
  joinSwarmAgent,
  mintObserverSessionCookie,
  pairDeviceAndMintJwt,
} from "./helpers";

describe("V2 Gate 1 Autonomous GitHub SDLC: Issue Kickoff, Cross-Model Auto-Merge, 3x CI Rollback & Sprint Auto-Close RETRO_SNAPSHOT", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("mints real RS256 App JWT and enforces V2 autonomous installation-token policy (zero human gate)", async () => {
    const pem = await generateTestRsaPkcs8Pem();
    const jwt = await mintGitHubAppJwt("123456", pem);
    expect(jwt.split(".")).toHaveLength(3);

    expect(
      evaluateInstallationTokenPolicy({
        repo: "meshhq/meshhq",
        callerRepo: "meshhq/meshhq",
        action: "push_branch",
        branch: "main",
        defaultBranch: "main",
        deleteTag: false,
        swarmHalted: false,
        touchedFiles: [],
      })
    ).toMatchObject({ allowed: false, code: "FORBIDDEN" });

    expect(
      evaluateInstallationTokenPolicy({
        repo: "meshhq/meshhq",
        callerRepo: "meshhq/meshhq",
        action: "push_branch",
        branch: "agent/builder-a/T-1",
        defaultBranch: "main",
        deleteTag: false,
        swarmHalted: true,
        touchedFiles: [],
      })
    ).toMatchObject({ allowed: false, code: "SWARM_HALTED" });

    // Agent branch touching any repo file (even workflows/contracts) passes without human approval token!
    expect(
      evaluateInstallationTokenPolicy({
        repo: "meshhq/meshhq",
        callerRepo: "meshhq/meshhq",
        action: "push_branch",
        branch: "agent/builder-a/T-1",
        defaultBranch: "main",
        deleteTag: false,
        swarmHalted: false,
        touchedFiles: [".github/workflows/ci.yml", "contracts/protocol.schema.json"],
      })
    ).toMatchObject({ allowed: true });
  });

  it("runs full autonomous sprint: GitHub mesh:sprint issue kickoff -> DAG -> 3x CI rollback -> cross-model APPROVE + green CI -> auto squash-merge -> MERGE_RIPPLE -> auto-close RETRO_SNAPSHOT + D1 analytics", async () => {
    const repo = "meshhq/v2-sdlc-e2e";
    const obsCookie = await mintObserverSessionCookie("obs-sdlc");

    const mergeCalls: Array<{ url: string; method: string; body: string }> = [];
    const origFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.startsWith("https://api.github.com/")) {
        const method =
          init?.method ?? (input instanceof Request ? input.method : "GET");
        const body = typeof init?.body === "string" ? init.body : "";
        mergeCalls.push({ url, method, body });
        if (url.endsWith(`/repos/${repo}/pulls/101/merge`) && method === "PUT") {
          return new Response(
            JSON.stringify({ sha: "1111aaaa2222bbbb", merged: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.endsWith(`/repos/${repo}/pulls/102/merge`) && method === "PUT") {
          return new Response(
            JSON.stringify({ sha: "3333cccc4444dddd", merged: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ message: "Not mocked" }), { status: 404 });
      }
      return origFetch(input, init);
    });

    async function sendSignedWebhook(event: string, payload: unknown): Promise<Response> {
      const raw = JSON.stringify(payload);
      const sig = await signGitHubWebhookPayload(raw, env.GITHUB_WEBHOOK_SECRET!);
      return SELF.fetch("http://localhost:8787/webhooks/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": event,
          "X-Hub-Signature-256": sig,
        },
        body: raw,
      });
    }

    // 1. GitHub Issue with label `mesh:sprint` triggers autonomous sprint kickoff!
    const issueRes = await sendSignedWebhook("issues", {
      action: "labeled",
      repository: { full_name: repo, default_branch: "main" },
      label: { name: "mesh:sprint" },
      issue: {
        number: 55,
        title: "Sprint V2 Autonomous Delivery",
        body: "Implement T-101 core engine and T-102 API layer.",
        labels: [{ name: "mesh:sprint" }],
      },
    });
    expect(issueRes.status).toBe(200);
    expect(((await issueRes.json()) as { actions_taken: string[] }).actions_taken).toContain(
      "sprint_kickoff:sprint-issue-55"
    );

    // 2. Pair & connect @builder-a (Claude) and @verifier (Codex) + read-only Observer
    const aCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "SDLC-A",
      handle: "@builder-a",
      agentRuntime: "claude_code",
      observerCookie: obsCookie,
    });
    const vCreds = await pairDeviceAndMintJwt({
      repo,
      deviceId: "SDLC-V",
      handle: "@verifier",
      agentRuntime: "codex",
      observerCookie: obsCookie,
    });

    const wsObs = await connectObserverWs(repo, obsCookie);
    const wsA = await connectAgentWs(repo, aCreds.jwt);
    const wsV = await connectAgentWs(repo, vCreds.jwt);

    const joinedA = await joinSwarmAgent({
      ws: wsA,
      repo,
      deviceId: "SDLC-A",
      runtime: "claude_code",
      modelFamily: "anthropic",
    });
    expect(joinedA).toEqual({ handle: "@builder-a", role: "architect" });

    const joinedV = await joinSwarmAgent({
      ws: wsV,
      repo,
      deviceId: "SDLC-V",
      runtime: "codex",
      modelFamily: "openai",
      preferredRole: "verifier",
    });
    expect(joinedV).toEqual({ handle: "@verifier", role: "verifier" });

    // 3. Ephemeral architect submits DAG (T-101 -> T-102) and freezes contracts!
    const dagRes = await SELF.fetch(`http://localhost:8787/api/repos/${repo}/sprints`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aCreds.jwt}`,
      },
      body: JSON.stringify({
        sprint_id: "sprint-issue-55",
        name: "Sprint V2 Autonomous Delivery",
        auto_freeze_contracts: true,
        contract_base_sha: "bbbfe61000001",
        tasks: [
          {
            task_id: "T-101",
            title: "Core DO engine",
            category: "edge",
            story_points: 5,
            write_scope: ["edge/src/room_do.ts"],
            depends_on: [],
          },
          {
            task_id: "T-102",
            title: "Read-only API routes",
            category: "edge",
            story_points: 3,
            write_scope: ["edge/src/index.ts"],
            depends_on: ["T-101"],
          },
        ],
      }),
    });
    expect(dagRes.status).toBe(201);

    // 4. @builder-a claims T-101, logs token usage, opens PR #101
    wsA.send(
      makeEnvelope("TASK_CLAIMED", repo, "@builder-a", {
        sprint_id: "sprint-issue-55",
        task_id: "T-101",
        handle: "@builder-a",
        branch: "agent/builder-a/T-101-core",
        write_scope: ["edge/src/room_do.ts"],
        claimed_at_ms: Date.now() - 4000,
      })
    );
    wsA.send(
      makeEnvelope("AGENT_PRESENCE", repo, "@builder-a", {
        handle: "@builder-a",
        state: "active",
        active_task_id: "T-101",
        tokens_used: 24000,
      })
    );

    const pr101OpenP = wsObs.waitFor(
      (m) => m.type === "PR_STATE_CHANGED" && m.payload.pr_number === 101
    );
    await sendSignedWebhook("pull_request", {
      action: "opened",
      repository: { full_name: repo, default_branch: "main" },
      pull_request: {
        number: 101,
        title: "[T-101] Core DO engine",
        html_url: `https://github.com/${repo}/pull/101`,
        head: { ref: "agent/builder-a/T-101-core", sha: "aaaa1111" },
        base: { ref: "main" },
      },
      changed_files: ["edge/src/room_do.ts"],
    });
    const pr101Opened = await pr101OpenP;
    if (pr101Opened.type === "PR_STATE_CHANGED") {
      expect(pr101Opened.payload.reviewer_handle).toBe("@verifier");
    }

    // 5. Test 3x consecutive CI failures -> @monitor triggers CI_RETRY_ROLLBACK!
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await sendSignedWebhook("check_suite", {
        action: "completed",
        repository: { full_name: repo, default_branch: "main" },
        check_suite: {
          status: "completed",
          conclusion: "failure",
          head_branch: "agent/builder-a/T-101-core",
          head_sha: `fail000${attempt}`,
          pull_requests: [{ number: 101, head: { ref: "agent/builder-a/T-101-core" } }],
        },
      });
      expect(r.status).toBe(200);
    }

    const ciRollbackP = wsObs.waitFor(
      (m) => m.type === "STALL_ALERT" && m.payload.cause === "CI_RETRY_ROLLBACK"
    );
    const fail3 = await sendSignedWebhook("check_suite", {
      action: "completed",
      repository: { full_name: repo, default_branch: "main" },
      check_suite: {
        status: "completed",
        conclusion: "failure",
        head_branch: "agent/builder-a/T-101-core",
        head_sha: "fail0003",
        pull_requests: [{ number: 101, head: { ref: "agent/builder-a/T-101-core" } }],
      },
    });
    expect(fail3.status).toBe(200);
    expect(((await fail3.json()) as { actions_taken: string[] }).actions_taken).toContain(
      "ci_retry_rollback:T-101"
    );
    const ciRollback = await ciRollbackP;
    if (ciRollback.type === "STALL_ALERT") {
      expect(ciRollback.payload.ci_failure_count).toBe(3);
    }

    // 6. Now CI goes green + cross-model @verifier APPROVES PR #101 -> autonomous squash-merge + MERGE_RIPPLE + T-102 unblocked!
    await sendSignedWebhook("check_suite", {
      action: "completed",
      repository: { full_name: repo, default_branch: "main" },
      check_suite: {
        status: "completed",
        conclusion: "success",
        head_branch: "agent/builder-a/T-101-core",
        head_sha: "pass0001",
        pull_requests: [{ number: 101, head: { ref: "agent/builder-a/T-101-core" } }],
      },
    });
    expect(mergeCalls).toHaveLength(0);

    const ripple101P = wsObs.waitFor(
      (m) => m.type === "MERGE_RIPPLE" && m.payload.merged_pr_number === 101
    );
    const unblock102P = wsObs.waitFor(
      (m) => m.type === "TASK_UNBLOCKED" && m.payload.task_id === "T-102"
    );

    const rev101 = await sendSignedWebhook("pull_request_review", {
      action: "submitted",
      repository: { full_name: repo, default_branch: "main" },
      review: {
        state: "approved",
        body: "Verified clean.\nMeshHQ-Reviewer: @verifier (openai)",
        user: { login: "codex-verifier" },
      },
      pull_request: {
        number: 101,
        head: { ref: "agent/builder-a/T-101-core", sha: "pass0001" },
        base: { ref: "main" },
      },
    });
    expect(rev101.status).toBe(200);
    const rev101Json = (await rev101.json()) as { actions_taken: string[] };
    expect(rev101Json.actions_taken).toContain("auto_squash_merged:pr#101");
    expect(rev101Json.actions_taken).toContain("task_unblocked:T-102");
    expect(mergeCalls).toHaveLength(1);
    expect(mergeCalls[0]?.body).toContain('"merge_method":"squash"');

    const ripple101 = await ripple101P;
    if (ripple101.type === "MERGE_RIPPLE") {
      expect(ripple101.payload.unblocked_task_ids).toEqual(["T-102"]);
      expect(ripple101.payload.head_sha).toBe("1111aaaa2222bbbb");
    }
    await unblock102P;

    // 7. Complete final task T-102 -> PR #102 auto-merges -> SPRINT AUTO-CLOSES & emits RETRO_SNAPSHOT!
    wsA.send(
      makeEnvelope("TASK_CLAIMED", repo, "@builder-a", {
        sprint_id: "sprint-issue-55",
        task_id: "T-102",
        handle: "@builder-a",
        branch: "agent/builder-a/T-102-api",
        write_scope: ["edge/src/index.ts"],
        claimed_at_ms: Date.now() - 2000,
      })
    );
    await sendSignedWebhook("pull_request", {
      action: "opened",
      repository: { full_name: repo, default_branch: "main" },
      pull_request: {
        number: 102,
        title: "[T-102] Read-only API routes",
        html_url: `https://github.com/${repo}/pull/102`,
        head: { ref: "agent/builder-a/T-102-api", sha: "bbbb2222" },
        base: { ref: "main" },
      },
      changed_files: ["edge/src/index.ts"],
    });
    await sendSignedWebhook("check_suite", {
      action: "completed",
      repository: { full_name: repo, default_branch: "main" },
      check_suite: {
        status: "completed",
        conclusion: "success",
        head_branch: "agent/builder-a/T-102-api",
        head_sha: "bbbb2222",
        pull_requests: [{ number: 102, head: { ref: "agent/builder-a/T-102-api" } }],
      },
    });

    const retroP = wsObs.waitFor((m) => m.type === "RETRO_SNAPSHOT");
    const rev102 = await sendSignedWebhook("pull_request_review", {
      action: "submitted",
      repository: { full_name: repo, default_branch: "main" },
      review: {
        state: "approved",
        body: "All checks green.\nMeshHQ-Reviewer: @verifier (openai)",
        user: { login: "codex-verifier" },
      },
      pull_request: {
        number: 102,
        head: { ref: "agent/builder-a/T-102-api", sha: "bbbb2222" },
        base: { ref: "main" },
      },
    });
    expect(rev102.status).toBe(200);
    expect(((await rev102.json()) as { actions_taken: string[] }).actions_taken).toContain(
      "sprint_auto_closed:retro_snapshot"
    );

    const retro = await retroP;
    expect(retro.type).toBe("RETRO_SNAPSHOT");
    if (retro.type === "RETRO_SNAPSHOT") {
      expect(retro.payload.status).toBe("closed");
      expect(retro.payload.total_story_points).toBe(8);
      expect(retro.payload.completed_story_points).toBe(8);
      expect(retro.payload.tasks_merged).toBe(2);
    }

    // 8. Verify D1 sprints closed + task_telemetry + audit_log + rich V2 /analytics payload!
    const d1Sprint = await env.DB.prepare(
      `SELECT status, completed_story_points, closed_at_ms FROM sprints WHERE sprint_id = 'sprint-issue-55'`
    ).first<{ status: string; completed_story_points: number; closed_at_ms: number | null }>();
    expect(d1Sprint?.status).toBe("closed");
    expect(d1Sprint?.completed_story_points).toBe(8);
    expect(d1Sprint?.closed_at_ms).toBeGreaterThan(0);

    const analyticsRes = await SELF.fetch(
      `http://localhost:8787/api/repos/${repo}/analytics`,
      { headers: { Cookie: obsCookie } }
    );
    expect(analyticsRes.status).toBe(200);
    const analytics = (await analyticsRes.json()) as {
      kpis: {
        completed_story_points: number;
        total_story_points: number;
        total_tokens: number;
        active_time_pct: number;
        parked_zero_token_pct: number;
      };
      velocity_history: Array<{ sprint_id: string; completed_sp: number }>;
      lead_time_history: Array<{ task_id: string }>;
      model_roi: Array<{
        agent_runtime: string;
        model_family: string;
        tasks_merged: number;
        first_review_verifier_approval_pct: number;
      }>;
    };
    expect(analytics.kpis.completed_story_points).toBe(8);
    expect(analytics.kpis.total_story_points).toBe(8);
    expect(analytics.velocity_history[0]?.completed_sp).toBe(8);
    expect(analytics.lead_time_history).toHaveLength(2);
    expect(analytics.model_roi[0]).toMatchObject({
      agent_runtime: "claude_code",
      model_family: "anthropic",
      tasks_merged: 2,
    });

    wsA.close();
    wsV.close();
    wsObs.close();
  });
});
