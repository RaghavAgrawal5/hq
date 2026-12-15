import { describe, expect, it } from "vitest";
import {
  assignSwarmHandle,
  checkTaskUnblockable,
  countWords,
  DagTaskInput,
  evaluateContractRfcConsensus,
  evaluateTaskReadiness,
  findCircularWaitDeadlock,
  globsIntersect,
  matchGlob,
  ReviewerCandidate,
  selectCrossModelReviewer,
  validateTaskDag,
} from "../src/dag";

describe("V2 DAG, Glob Intersection, Deadlock Breaker, RFC Consensus & Micro-Swarm Roles", () => {
  it("rejects cyclic DAGs via Kahn's topological sort and orders valid DAGs deterministically", () => {
    const valid = validateTaskDag([
      { task_id: "T-3", depends_on: ["T-1", "T-2"], write_scope: ["edge/src/index.ts"] },
      { task_id: "T-2", depends_on: ["T-1"], write_scope: ["edge/src/github.ts"] },
      { task_id: "T-1", depends_on: [], write_scope: ["edge/src/types.ts"] },
    ]);
    expect(valid.valid).toBe(true);
    expect(valid.topologicalOrder).toEqual(["T-1", "T-2", "T-3"]);

    const cyclic = validateTaskDag([
      { task_id: "T-A", depends_on: ["T-C"], write_scope: ["a.ts"] },
      { task_id: "T-B", depends_on: ["T-A"], write_scope: ["b.ts"] },
      { task_id: "T-C", depends_on: ["T-B"], write_scope: ["c.ts"] },
    ]);
    expect(cyclic.valid).toBe(false);
    expect(cyclic.cyclePath?.length).toBeGreaterThanOrEqual(4);
  });

  it("handles exact glob matching and glob-to-glob intersections accurately", () => {
    expect(matchGlob("src/**/*.ts", "src/a/b/c.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(globsIntersect("src/**/*.ts", "src/auth/**")).toBe(true);
    expect(globsIntersect("src/**/*.ts", "src/**/*.go")).toBe(false);
    expect(globsIntersect("src/{auth,billing}/*.ts", "src/billing/pay.ts")).toBe(true);
    expect(globsIntersect("src/auth/**", "src/billing/**")).toBe(false);
  });

  it("serializes overlapping write_scope tasks until the in_progress task merges", () => {
    const tasks: DagTaskInput[] = [
      { task_id: "T-A", depends_on: [], write_scope: ["edge/src/auth/**"], status: "in_progress" },
      { task_id: "T-B", depends_on: [], write_scope: ["edge/src/**/*.ts"], status: "ready" },
      { task_id: "T-C", depends_on: [], write_scope: ["dashboard/src/**"], status: "backlog" },
    ];
    expect(checkTaskUnblockable(tasks[1]!, tasks)).toMatchObject({
      unblockable: false,
      reason: "write_scope_overlap",
      blockingTaskId: "T-A",
    });
    const res = evaluateTaskReadiness(tasks, true);
    expect(res.newlyReady).toEqual(["T-C"]);
    expect(res.newlySerialized).toEqual([{ task_id: "T-B", blocking_task_id: "T-A" }]);
  });

  it("assigns cross-model @verifier (including parked_waiting verifiers) with fallback only when solo family", () => {
    const candidates: ReviewerCandidate[] = [
      { agent_id: "@builder-a", model_family: "anthropic", status: "active", role: "builder" },
      { agent_id: "@builder-b", model_family: "google", status: "active", role: "builder" },
      { agent_id: "@verifier", model_family: "openai", status: "parked_waiting", role: "verifier" },
    ];
    const picked = selectCrossModelReviewer("@builder-a", "anthropic", candidates);
    expect(picked.cross_model).toBe(true);
    expect(picked.reviewer_agent_id).toBe("@verifier");
    expect(picked.reviewer_model_family).toBe("openai");

    const sameFamilyOnly: ReviewerCandidate[] = [
      { agent_id: "@builder-a", model_family: "anthropic", status: "active", role: "builder" },
      { agent_id: "@builder-b", model_family: "anthropic", status: "active", role: "builder" },
    ];
    const fallback = selectCrossModelReviewer("@builder-a", "anthropic", sameFamilyOnly);
    expect(fallback.cross_model).toBe(false);
    expect(fallback.fallback_used).toBe(true);
    expect(fallback.reviewer_agent_id).toBe("@builder-b");
  });

  it("detects and deterministically breaks 2-node and 3-node circular lease wait deadlocks (>30s)", () => {
    const now = 100_000;
    // Below 30s -> must NOT trigger
    const immature = findCircularWaitDeadlock(
      [
        { waiter_handle: "@builder-a", holder_handle: "@builder-b", path: "b.ts", lease_id: "l-b", waiting_since_ms: now - 15_000 },
        { waiter_handle: "@builder-b", holder_handle: "@builder-a", path: "a.ts", lease_id: "l-a", waiting_since_ms: now - 15_000 },
      ],
      now,
      30_000
    );
    expect(immature.detected).toBe(false);

    // 3-node cycle >= 30s: @builder-a -> @builder-b -> @verifier -> @builder-a
    const threeCycle = findCircularWaitDeadlock(
      [
        { waiter_handle: "@builder-a", holder_handle: "@builder-b", path: "b.ts", lease_id: "l-b", waiting_since_ms: now - 35_000, holder_task_priority: 20 },
        { waiter_handle: "@builder-b", holder_handle: "@verifier", path: "v.ts", lease_id: "l-v", waiting_since_ms: now - 35_000, holder_task_priority: 50 },
        { waiter_handle: "@verifier", holder_handle: "@builder-a", path: "a.ts", lease_id: "l-a", waiting_since_ms: now - 35_000, holder_task_priority: 10 },
      ],
      now,
      30_000
    );
    expect(threeCycle.detected).toBe(true);
    expect(threeCycle.cycle_handles).toEqual(["@builder-a", "@builder-b", "@verifier", "@builder-a"]);
    // @verifier has lowest priority (highest priority number = 50), so its lease l-v is chosen as victim!
    expect(threeCycle.victim_holder_handle).toBe("@verifier");
    expect(threeCycle.victim_path).toBe("v.ts");
    expect(threeCycle.unblocked_waiter_handle).toBe("@builder-b");
  });

  it("evaluates 2-of-3 CONTRACT_RFC consensus, 3-agent handle assignment, and word count limits", () => {
    expect(evaluateContractRfcConsensus({ "@builder-a": "approve" }, 3).status).toBe("pending");
    expect(
      evaluateContractRfcConsensus({ "@builder-a": "approve", "@builder-b": "approve" }, 3).status
    ).toBe("approved");
    expect(
      evaluateContractRfcConsensus({ "@builder-a": "approve", "@builder-b": "reject", "@verifier": "reject" }, 3).status
    ).toBe("rejected");

    const first = assignSwarmHandle(
      [],
      { device_id: "D1", agent_runtime: "claude_code", model_family: "anthropic" },
      true
    );
    expect(first).toEqual({ handle: "@builder-a", role: "architect" });

    const fourth = assignSwarmHandle(
      [
        { handle: "@builder-a", device_id: "D1", agent_runtime: "claude_code", model_family: "anthropic", role: "builder", state: "active" },
        { handle: "@builder-b", device_id: "D2", agent_runtime: "antigravity", model_family: "google", role: "builder", state: "active" },
        { handle: "@verifier", device_id: "D3", agent_runtime: "codex", model_family: "openai", role: "verifier", state: "parked_waiting" },
      ],
      { device_id: "D4", agent_runtime: "chatgpt", model_family: "openai" },
      false
    );
    expect(fourth).toBeNull();
    expect(countWords("one two   three\nfour")).toBe(4);
  });
});
