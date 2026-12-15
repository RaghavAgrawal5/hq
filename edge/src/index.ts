import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  approveDeviceAuthorization,
  authenticateRequest,
  buildGitHubOAuthAuthorizeUrl,
  buildSetCookieHeader,
  constantTimeEqualString,
  exchangeGitHubOAuthCode,
  isHttpsRequest,
  OAUTH_STATE_COOKIE_NAME,
  parseCookies,
  pollDeviceAuthorization,
  SESSION_COOKIE_NAME,
  signSessionCookie,
  startDeviceAuthorization,
} from "./auth";
import { validateTaskDag } from "./dag";
import {
  evaluateInstallationTokenPolicy,
  mintScopedInstallationToken,
  processGitHubWebhook,
  verifyGitHubWebhookSignature,
  writeAuditEvent,
} from "./github";
import { SprintRoomDO } from "./room_do";
import {
  AnalyticsResponse,
  CreateSprintRequestSchema,
  DeviceApproveRequestSchema,
  DeviceCodeRequestSchema,
  DeviceTokenRequestSchema,
  Env,
  ErrorCode,
  FreezeContractsRequestSchema,
  GotchaRecord,
  InstallationTokenRequestSchema,
  isSwarmHalted,
  jsonErrorBody,
  RepoSlugSchema,
  Severity,
  SprintKickoffRequestSchema,
  SprintSummary,
  SwarmHandle,
  TaskRecord,
} from "./types";

export { SprintRoomDO };

type AppVariables = {
  requestId: string;
};

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// ============================================================================
// Global Request ID, Read-Only CORS & Uniform Error Handlers
// ============================================================================

app.use("*", async (c, next) => {
  const reqId = `req_${crypto.randomUUID().slice(0, 12)}`;
  c.set("requestId", reqId);
  await next();
});

app.use(
  "*",
  cors({
    origin: (origin, c) => {
      const configured = (
        c.env.DASHBOARD_ORIGIN || "http://localhost:5173"
      ).replace(/\/+$/, "");
      if (!origin) return configured;
      const clean = origin.replace(/\/+$/, "");
      if (
        clean === configured ||
        clean === "http://localhost:5173" ||
        clean === "http://127.0.0.1:5173"
      ) {
        return origin;
      }
      return configured;
    },
    allowHeaders: ["Authorization", "Content-Type", "X-Mesh-Dev-Token"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    credentials: true,
    maxAge: 86400,
  })
);

app.onError((err, c) => {
  const reqId = c.get("requestId") ?? `req_${crypto.randomUUID().slice(0, 12)}`;
  return c.json(
    jsonErrorBody(
      "INTERNAL_ERROR",
      err instanceof Error ? err.message : "Unexpected server error",
      reqId
    ),
    500
  );
});

app.notFound((c) => {
  const reqId = c.get("requestId") ?? `req_${crypto.randomUUID().slice(0, 12)}`;
  return c.json(
    jsonErrorBody("TASK_NOT_FOUND", `Route not found: ${c.req.path}`, reqId),
    404
  );
});

// ============================================================================
// Helpers
// ============================================================================

async function readJsonBody(
  request: Request
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const data = await request.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

function getRoomStub(env: Env, repo: string): DurableObjectStub {
  return env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
}

function parseRepoSlug(owner: string, repoName: string): string | null {
  const slug = `${owner}/${repoName}`;
  const res = RepoSlugSchema.safeParse(slug);
  return res.success ? res.data : null;
}

function getSessionSecret(env: Env): string {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16) {
    throw new Error("SESSION_SECRET must be configured with at least 16 bytes");
  }
  return env.SESSION_SECRET;
}

function httpErrorStatus(code: ErrorCode): 400 | 401 | 403 | 404 | 409 | 429 | 500 {
  switch (code) {
    case "INVALID_ENVELOPE":
    case "INVALID_PATH":
    case "BOARD_LIMIT_EXCEEDED":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
    case "FORBIDDEN_READ_ONLY":
    case "SWARM_HALTED":
      return 403;
    case "TASK_NOT_FOUND":
      return 404;
    case "LEASE_CONFLICT":
    case "DAG_CYCLE":
    case "WRITE_SCOPE_OVERLAP":
    case "SWARM_FULL":
      return 409;
    case "RATE_LIMITED":
      return 429;
    default:
      return 500;
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]!);
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

// ============================================================================
// 4.1 100% Read-Only Health & Dashboard Observability Endpoints
// ============================================================================

app.get("/health", (c) => {
  return c.json({
    ok: true,
    service: "meshhq-edge",
    version: "2.0.0",
    swarm_halted: isSwarmHalted(c.env),
    ts: Date.now(),
  });
});

app.get("/api/repos/:owner/:repo/state", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(jsonErrorBody("UNAUTHORIZED", "Authentication required", reqId), 401);
  }

  const stub = getRoomStub(c.env, repo);
  const doRes = await stub.fetch("https://do.internal/internal/state", {
    headers: { "X-Mesh-Repo": repo },
  });
  return new Response(doRes.body, {
    status: doRes.status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
});

app.get("/api/repos/:owner/:repo/board", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(jsonErrorBody("UNAUTHORIZED", "Authentication required", reqId), 401);
  }

  const incomingUrl = new URL(c.req.url);
  const stub = getRoomStub(c.env, repo);
  const doRes = await stub.fetch(
    `https://do.internal/internal/board${incomingUrl.search}`,
    { headers: { "X-Mesh-Repo": repo } }
  );
  return new Response(doRes.body, {
    status: doRes.status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
});

app.get("/api/repos/:owner/:repo/analytics", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(jsonErrorBody("UNAUTHORIZED", "Authentication required", reqId), 401);
  }

  const requestedSprintId = c.req.query("sprint_id");
  const allSprintsRes = await c.env.DB.prepare(
    `SELECT sprint_id, name, total_story_points, completed_story_points, started_at_ms, target_end_ms
     FROM sprints WHERE repo = ? ORDER BY started_at_ms ASC`
  )
    .bind(repo)
    .all<{
      sprint_id: string;
      name: string;
      total_story_points: number;
      completed_story_points: number;
      started_at_ms: number;
      target_end_ms: number | null;
    }>();
  const allSprints = allSprintsRes.results ?? [];

  const sprintRow = requestedSprintId
    ? allSprints.find((s) => s.sprint_id === requestedSprintId) ?? null
    : allSprints[allSprints.length - 1] ?? null;

  const sprintId = sprintRow?.sprint_id ?? requestedSprintId ?? null;

  const cfdQuery = sprintId
    ? await c.env.DB.prepare(
        `SELECT * FROM cfd_snapshots WHERE repo = ? AND sprint_id = ? ORDER BY snapshot_ts_ms ASC`
      )
        .bind(repo, sprintId)
        .all<{
          snapshot_ts_ms: number;
          backlog_count: number;
          ready_count: number;
          in_progress_count: number;
          in_review_count: number;
          merged_count: number;
          active_agents_count: number;
          parked_agents_count: number;
          parallel_unblocked: number;
          total_sp: number;
          completed_sp: number;
        }>()
    : { results: [] };

  const telemetryQuery = sprintId
    ? await c.env.DB.prepare(
        `SELECT * FROM task_telemetry WHERE repo = ? AND sprint_id = ? ORDER BY merged_at_ms ASC`
      )
        .bind(repo, sprintId)
        .all<{
          task_id: string;
          title: string;
          category: string;
          story_points: number;
          author_runtime: string;
          author_model_family: string;
          first_pass_ci_green: number;
          rework_cycles: number;
          conflict_warnings_count: number;
          conflict_avoided: number;
          tokens_used: number;
          lead_time_ms: number;
          pr_cycle_time_ms: number;
          merged_at_ms: number;
        }>()
    : { results: [] };

  const allRepoTelemetry = await c.env.DB.prepare(
    `SELECT sprint_id, lead_time_ms FROM task_telemetry WHERE repo = ?`
  )
    .bind(repo)
    .all<{ sprint_id: string; lead_time_ms: number }>();

  // Fetch active_ms vs parked_ms summary from SprintRoomDO (0 D1 reads/writes)
  const stub = getRoomStub(c.env, repo);
  const presenceRes = await stub.fetch(
    "https://do.internal/internal/presence-summary",
    { headers: { "X-Mesh-Repo": repo } }
  );
  const presenceData = presenceRes.ok
    ? ((await presenceRes.json()) as {
        presence: Array<{
          handle: string;
          agent_runtime: string;
          model_family: string;
          active_ms: number;
          parked_ms: number;
          tokens_used: number;
        }>;
      })
    : { presence: [] };

  const snapshots = cfdQuery.results ?? [];
  const telemetry = telemetryQuery.results ?? [];
  const totalSp =
    sprintRow?.total_story_points ??
    snapshots[snapshots.length - 1]?.total_sp ??
    0;
  const completedSp =
    sprintRow?.completed_story_points ??
    telemetry.reduce((acc, t) => acc + t.story_points, 0);

  const startMs =
    sprintRow?.started_at_ms ?? snapshots[0]?.snapshot_ts_ms ?? Date.now();
  const endMs = sprintRow?.target_end_ms ?? startMs + 7 * 24 * 60 * 60 * 1000;
  const durationMs = Math.max(1, endMs - startMs);

  const burndown = snapshots.map((s) => {
    const progress = Math.min(
      1,
      Math.max(0, (s.snapshot_ts_ms - startMs) / durationMs)
    );
    const idealRemaining = Math.max(
      0,
      Math.round(totalSp * (1 - progress) * 10) / 10
    );
    return {
      date: new Date(s.snapshot_ts_ms).toISOString().slice(0, 10),
      ts_ms: s.snapshot_ts_ms,
      ideal_remaining_sp: idealRemaining,
      actual_remaining_sp: Math.max(0, s.total_sp - s.completed_sp),
    };
  });

  const burnup = snapshots.map((s) => ({
    date: new Date(s.snapshot_ts_ms).toISOString().slice(0, 10),
    ts_ms: s.snapshot_ts_ms,
    total_scope_sp: s.total_sp,
    completed_sp: s.completed_sp,
  }));

  const cfd = snapshots.map((s, idx) => ({
    ts_ms: s.snapshot_ts_ms,
    label: `T${idx + 1}`,
    backlog: s.backlog_count,
    ready: s.ready_count,
    in_progress: s.in_progress_count,
    in_review: s.in_review_count,
    merged: s.merged_count,
  }));

  const leadTimesBySprint = new Map<string, number[]>();
  for (const row of allRepoTelemetry.results ?? []) {
    let arr = leadTimesBySprint.get(row.sprint_id);
    if (!arr) {
      arr = [];
      leadTimesBySprint.set(row.sprint_id, arr);
    }
    arr.push(row.lead_time_ms);
  }

  const velocityHistory = allSprints.map((s) => ({
    sprint_id: s.sprint_id,
    sprint_name: s.name,
    committed_sp: s.total_story_points,
    completed_sp: s.completed_story_points,
    median_lead_time_ms: median(leadTimesBySprint.get(s.sprint_id) ?? []),
  }));

  const leadTimeHistory = telemetry.map((t) => ({
    task_id: t.task_id,
    title: t.title,
    category: t.category,
    story_points: t.story_points,
    lead_time_ms: t.lead_time_ms,
    pr_cycle_time_ms: t.pr_cycle_time_ms,
    merged_at_ms: t.merged_at_ms,
  }));

  const parallelismRatioPct =
    snapshots.length > 0
      ? Math.round(
          (snapshots.filter((s) => s.parallel_unblocked === 1).length /
            snapshots.length) *
            1000
        ) / 10
      : 0;

  const taskCount = telemetry.length;
  const prCycleMedian = median(telemetry.map((t) => t.pr_cycle_time_ms));
  const conflictAvoidancePct =
    taskCount > 0
      ? Math.round(
          (telemetry.filter((t) => t.conflict_avoided === 1).length / taskCount) *
            1000
        ) / 10
      : 100;
  const reworkChurnPct =
    taskCount > 0
      ? Math.round(
          (telemetry.filter((t) => t.rework_cycles > 0).length / taskCount) *
            1000
        ) / 10
      : 0;
  const firstPassCiPct =
    taskCount > 0
      ? Math.round(
          (telemetry.filter((t) => t.first_pass_ci_green === 1).length /
            taskCount) *
            1000
        ) / 10
      : 100;

  const totalTokens = telemetry.reduce((sum, t) => sum + t.tokens_used, 0);
  const tokensPerSp =
    completedSp > 0 ? Math.round(totalTokens / completedSp) : 0;

  const totalActiveMs = presenceData.presence.reduce(
    (acc, p) => acc + p.active_ms,
    0
  );
  const totalParkedMs = presenceData.presence.reduce(
    (acc, p) => acc + p.parked_ms,
    0
  );
  const totalPresenceMs = totalActiveMs + totalParkedMs;
  const activeTimePct =
    totalPresenceMs > 0
      ? Math.round((totalActiveMs / totalPresenceMs) * 1000) / 10
      : 100;
  const parkedZeroTokenPct =
    totalPresenceMs > 0
      ? Math.round((totalParkedMs / totalPresenceMs) * 1000) / 10
      : 0;

  const timeByRuntimeFamily = new Map<
    string,
    { active_ms: number; parked_ms: number }
  >();
  for (const p of presenceData.presence) {
    const k = `${p.agent_runtime}::${p.model_family}`;
    const prev = timeByRuntimeFamily.get(k) ?? { active_ms: 0, parked_ms: 0 };
    timeByRuntimeFamily.set(k, {
      active_ms: prev.active_ms + p.active_ms,
      parked_ms: prev.parked_ms + p.parked_ms,
    });
  }

  const roiGroups = new Map<
    string,
    {
      agent_runtime: string;
      model_family: string;
      category: string;
      tasks_merged: number;
      story_points: number;
      tokens_used: number;
      first_pass_hits: number;
      first_review_hits: number;
      rework_sum: number;
    }
  >();

  for (const t of telemetry) {
    const key = `${t.author_runtime}::${t.author_model_family}::${t.category}`;
    let g = roiGroups.get(key);
    if (!g) {
      g = {
        agent_runtime: t.author_runtime,
        model_family: t.author_model_family,
        category: t.category,
        tasks_merged: 0,
        story_points: 0,
        tokens_used: 0,
        first_pass_hits: 0,
        first_review_hits: 0,
        rework_sum: 0,
      };
      roiGroups.set(key, g);
    }
    g.tasks_merged++;
    g.story_points += t.story_points;
    g.tokens_used += t.tokens_used;
    if (t.first_pass_ci_green === 1) g.first_pass_hits++;
    if (t.rework_cycles === 0) g.first_review_hits++;
    g.rework_sum += t.rework_cycles;
  }

  const modelRoi = [...roiGroups.values()].map((g) => {
    const time = timeByRuntimeFamily.get(
      `${g.agent_runtime}::${g.model_family}`
    ) ?? { active_ms: 0, parked_ms: 0 };
    return {
      agent_runtime: g.agent_runtime,
      model_family: g.model_family,
      category: g.category,
      tasks_merged: g.tasks_merged,
      story_points: g.story_points,
      tokens_used: g.tokens_used,
      tokens_per_sp:
        g.story_points > 0 ? Math.round(g.tokens_used / g.story_points) : 0,
      first_pass_ci_green_pct:
        g.tasks_merged > 0
          ? Math.round((g.first_pass_hits / g.tasks_merged) * 1000) / 10
          : 0,
      first_review_verifier_approval_pct:
        g.tasks_merged > 0
          ? Math.round((g.first_review_hits / g.tasks_merged) * 1000) / 10
          : 0,
      avg_rework_cycles:
        g.tasks_merged > 0
          ? Math.round((g.rework_sum / g.tasks_merged) * 100) / 100
          : 0,
      active_ms: time.active_ms,
      parked_ms: time.parked_ms,
    };
  });

  const response: AnalyticsResponse = {
    repo,
    sprint_id: sprintId,
    burndown,
    burnup,
    cfd,
    velocity_history: velocityHistory,
    lead_time_history: leadTimeHistory,
    kpis: {
      parallelism_ratio_pct: parallelismRatioPct,
      pr_cycle_time_median_ms: prCycleMedian,
      conflict_avoidance_rate_pct: conflictAvoidancePct,
      rework_churn_rate_pct: reworkChurnPct,
      first_pass_ci_green_rate_pct: firstPassCiPct,
      total_story_points: totalSp,
      completed_story_points: completedSp,
      total_tokens: totalTokens,
      tokens_per_story_point: tokensPerSp,
      active_time_pct: activeTimePct,
      parked_zero_token_pct: parkedZeroTokenPct,
    },
    model_roi: modelRoi,
  };

  return c.json(response, 200);
});

app.get("/api/repos/:owner/:repo/gotchas", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(jsonErrorBody("UNAUTHORIZED", "Authentication required", reqId), 401);
  }

  const scopeFilter = c.req.query("scope")?.trim() || null;
  const qFilter = c.req.query("q")?.trim() || null;
  const moduleFilter = c.req.query("module")?.trim() || null;
  const severityFilter = c.req.query("severity")?.trim() || null;
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "50", 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(200, rawLimit))
    : 50;

  const conditions = ["repo = ?"];
  const bindings: unknown[] = [repo];
  if (scopeFilter) {
    const cleanScope = scopeFilter.replace(/\*+$/, "");
    conditions.push("scope_path LIKE ?");
    bindings.push(`${cleanScope}%`);
  }
  if (qFilter) {
    conditions.push("(LOWER(discovery) LIKE ? OR LOWER(scope_path) LIKE ?)");
    const like = `%${qFilter.toLowerCase()}%`;
    bindings.push(like, like);
  }
  if (moduleFilter) {
    conditions.push("module = ?");
    bindings.push(moduleFilter);
  }
  if (severityFilter && ["info", "warn", "critical"].includes(severityFilter)) {
    conditions.push("severity = ?");
    bindings.push(severityFilter);
  }

  const countRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM gotchas WHERE ${conditions.join(" AND ")}`
  )
    .bind(...bindings)
    .first<{ cnt: number }>();

  const rows = await c.env.DB.prepare(
    `SELECT gotcha_id, sprint_id, author_handle, scope_path, module, severity, discovery, board_seq, scrubbed, encrypted, created_at_ms
     FROM gotchas WHERE ${conditions.join(" AND ")}
     ORDER BY created_at_ms DESC LIMIT ?`
  )
    .bind(...bindings, limit)
    .all<{
      gotcha_id: string;
      sprint_id: string | null;
      author_handle: string;
      scope_path: string;
      module: string;
      severity: string;
      discovery: string;
      board_seq: number | null;
      scrubbed: number;
      encrypted: number;
      created_at_ms: number;
    }>();

  const gotchas: GotchaRecord[] = (rows.results ?? []).map((g) => ({
    gotcha_id: g.gotcha_id,
    sprint_id: g.sprint_id,
    author_handle: g.author_handle as SwarmHandle,
    scope_path: g.scope_path,
    module: g.module,
    severity: g.severity as Severity,
    discovery: g.discovery,
    board_seq: g.board_seq,
    scrubbed: g.scrubbed === 1,
    encrypted: g.encrypted === 1,
    created_at_ms: g.created_at_ms,
  }));

  return c.json(
    {
      repo,
      total: countRow?.cnt ?? gotchas.length,
      gotchas,
    },
    200
  );
});

// ============================================================================
// 4.2 Read-Only Browser OAuth Session & Device Pairing Auth
// ============================================================================

app.get("/auth/github/login", (c) => {
  const reqId = c.get("requestId");
  if (!c.env.GITHUB_OAUTH_CLIENT_ID) {
    return c.json(
      jsonErrorBody(
        "INTERNAL_ERROR",
        "GITHUB_OAUTH_CLIENT_ID is not configured",
        reqId
      ),
      500
    );
  }

  const redirect = c.req.query("redirect") ?? "/";
  const safeRedirect =
    redirect.startsWith("/") && !redirect.startsWith("//") ? redirect : "/";
  const stateNonce = crypto.randomUUID().replace(/-/g, "");
  const stateValue = `${stateNonce}:${safeRedirect}`;
  const secure = isHttpsRequest(c.req.raw);

  const authorizeUrl = buildGitHubOAuthAuthorizeUrl(c.env, stateValue);
  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizeUrl,
      "Set-Cookie": buildSetCookieHeader(OAUTH_STATE_COOKIE_NAME, stateValue, {
        maxAge: 600,
        secure,
        httpOnly: true,
        sameSite: "Lax",
      }),
    },
  });
});

app.get("/auth/github/callback", async (c) => {
  const reqId = c.get("requestId");
  const code = c.req.query("code");
  const state = c.req.query("state");
  const cookies = parseCookies(c.req.header("Cookie") ?? null);
  const expectedState = cookies[OAUTH_STATE_COOKIE_NAME];

  if (
    !code ||
    !state ||
    !expectedState ||
    !constantTimeEqualString(state, expectedState)
  ) {
    return c.json(
      jsonErrorBody(
        "UNAUTHORIZED",
        "Invalid or expired OAuth state parameter",
        reqId
      ),
      401
    );
  }

  let ghUser;
  try {
    ghUser = await exchangeGitHubOAuthCode(c.env, code);
  } catch (err) {
    return c.json(
      jsonErrorBody(
        "UNAUTHORIZED",
        err instanceof Error ? err.message : "GitHub OAuth exchange failed",
        reqId
      ),
      401
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    sub: `github:${ghUser.id}`,
    login: ghUser.login,
    name: ghUser.name ?? ghUser.login,
    avatar_url: ghUser.avatar_url,
    role: "observer" as const,
    iat: nowSec,
    exp: nowSec + 86400,
  };

  const sessionToken = await signSessionCookie(claims, getSessionSecret(c.env));
  const secure = isHttpsRequest(c.req.raw);
  const sessionCookie = buildSetCookieHeader(SESSION_COOKIE_NAME, sessionToken, {
    maxAge: 86400,
    secure,
    httpOnly: true,
    sameSite: "Lax",
  });
  const clearStateCookie = buildSetCookieHeader(OAUTH_STATE_COOKIE_NAME, "", {
    maxAge: 0,
    secure,
    httpOnly: true,
    sameSite: "Lax",
  });

  const accept = c.req.header("Accept") ?? "";
  const headers = new Headers();
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", clearStateCookie);

  if (accept.includes("application/json")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(
      JSON.stringify({
        authenticated: true,
        user: {
          sub: claims.sub,
          login: claims.login,
          name: claims.name,
          avatar_url: claims.avatar_url,
          role: claims.role,
        },
      }),
      { status: 200, headers }
    );
  }

  const redirectPath = state.includes(":")
    ? state.slice(state.indexOf(":") + 1)
    : "/";
  const dashboardOrigin = (
    c.env.DASHBOARD_ORIGIN || "http://localhost:5173"
  ).replace(/\/+$/, "");
  headers.set(
    "Location",
    `${dashboardOrigin}${redirectPath.startsWith("/") ? redirectPath : "/"}`
  );
  return new Response(null, { status: 302, headers });
});

app.get("/auth/me", async (c) => {
  const reqId = c.get("requestId");
  const principal = await authenticateRequest(c.req.raw, c.env);
  if (!principal || (principal.kind !== "observer" && principal.kind !== "dev_bypass")) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Not authenticated with a browser session", reqId),
      401
    );
  }
  const u = principal.user;
  return c.json({
    authenticated: true,
    user: {
      sub: u.sub,
      login: u.login,
      name: u.name,
      avatar_url: u.avatar_url,
      role: "observer",
    },
  });
});

app.post("/auth/logout", (c) => {
  const secure = isHttpsRequest(c.req.raw);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": buildSetCookieHeader(SESSION_COOKIE_NAME, "", {
        maxAge: 0,
        secure,
        httpOnly: true,
        sameSite: "Lax",
      }),
    },
  });
});

app.post("/auth/device/code", async (c) => {
  const reqId = c.get("requestId");
  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = DeviceCodeRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Invalid device code request", reqId, {
        issues: parsed.error.issues,
      }),
      400
    );
  }

  const started = await startDeviceAuthorization(
    c.env.DB,
    parsed.data,
    c.env.DASHBOARD_ORIGIN || "http://localhost:5173"
  );
  if (!started.ok) {
    return c.json(jsonErrorBody("INVALID_ENVELOPE", started.reason, reqId), 400);
  }

  return c.json(started.data, 200);
});

app.post("/auth/device/approve", async (c) => {
  const reqId = c.get("requestId");
  const principal = await authenticateRequest(c.req.raw, c.env);
  if (!principal) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Browser session required to bind device key", reqId),
      401
    );
  }
  if (principal.kind !== "observer" && principal.kind !== "dev_bypass") {
    return c.json(
      jsonErrorBody("FORBIDDEN", "Only an authenticated user session can bind devices", reqId),
      403
    );
  }

  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = DeviceApproveRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Invalid device approve payload", reqId, {
        issues: parsed.error.issues,
      }),
      400
    );
  }

  const res = await approveDeviceAuthorization(
    c.env.DB,
    parsed.data.user_code,
    parsed.data.approve,
    principal.user.login
  );
  if (!res.ok) {
    const code: ErrorCode =
      res.status === 404 ? "TASK_NOT_FOUND" : "INVALID_ENVELOPE";
    return c.json(jsonErrorBody(code, res.message, reqId), res.status);
  }

  return c.json(
    {
      approved: res.approved,
      device_id: res.device_id,
      repo: res.repo,
      approved_by: res.approved_by,
    },
    200
  );
});

app.post("/auth/device/token", async (c) => {
  const reqId = c.get("requestId");
  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = DeviceTokenRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Invalid device token poll payload", reqId, {
        issues: parsed.error.issues,
      }),
      400
    );
  }

  const polled = await pollDeviceAuthorization(
    c.env.DB,
    parsed.data.device_code,
    c.env.WORKER_ORIGIN || new URL(c.req.url).origin
  );
  return c.json(polled.body, polled.httpStatus);
});

// ============================================================================
// Autonomous GitHub App Token Minter & Webhooks
// ============================================================================

app.post("/api/github/installation-token", async (c) => {
  const reqId = c.get("requestId");
  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = InstallationTokenRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody(
        "INVALID_ENVELOPE",
        "Invalid installation-token request payload",
        reqId,
        { issues: parsed.error.issues }
      ),
      400
    );
  }

  const principal = await authenticateRequest(c.req.raw, c.env);
  if (!principal) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Valid Ed25519 daemon JWT required", reqId),
      401
    );
  }
  if (principal.kind === "observer") {
    return c.json(
      jsonErrorBody("FORBIDDEN_READ_ONLY", "Observer sessions cannot mint GitHub tokens", reqId),
      403
    );
  }

  const callerRepo =
    principal.kind === "agent" ? principal.claims.repo : parsed.data.repo;

  const stub = getRoomStub(c.env, parsed.data.repo);
  const policyRes = await stub.fetch("https://do.internal/internal/policy-check", {
    headers: { "X-Mesh-Repo": parsed.data.repo },
  });
  const roomPolicy = (await policyRes.json()) as {
    default_branch: string;
    swarm_halted: boolean;
  };

  const guard = evaluateInstallationTokenPolicy({
    repo: parsed.data.repo,
    callerRepo,
    action: parsed.data.action,
    branch: parsed.data.branch,
    defaultBranch: roomPolicy.default_branch,
    deleteTag: parsed.data.delete_tag,
    swarmHalted: isSwarmHalted(c.env) || roomPolicy.swarm_halted,
    touchedFiles: parsed.data.touched_files,
  });

  if (!guard.allowed) {
    return c.json(
      jsonErrorBody(guard.code, guard.message, reqId, guard.details),
      guard.httpStatus
    );
  }

  try {
    const minted = await mintScopedInstallationToken(
      c.env,
      parsed.data.repo,
      parsed.data.installation_id
    );
    return c.json(minted, 200);
  } catch (err) {
    return c.json(
      jsonErrorBody(
        "INTERNAL_ERROR",
        err instanceof Error
          ? err.message
          : "Failed to mint GitHub installation token",
        reqId
      ),
      500
    );
  }
});

app.post("/webhooks/github", async (c) => {
  const reqId = c.get("requestId");
  const rawBuf = await c.req.arrayBuffer();
  const signature = c.req.header("X-Hub-Signature-256") ?? null;
  const webhookSecret = c.env.GITHUB_WEBHOOK_SECRET ?? "";

  const sigOk = await verifyGitHubWebhookSignature(
    rawBuf,
    signature,
    webhookSecret
  );
  if (!sigOk) {
    return c.json(
      jsonErrorBody(
        "UNAUTHORIZED",
        "Invalid or missing X-Hub-Signature-256",
        reqId
      ),
      401
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(new Uint8Array(rawBuf)));
  } catch {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Webhook body must be valid JSON", reqId),
      400
    );
  }

  const event = c.req.header("X-GitHub-Event") ?? "unknown";
  const result = await processGitHubWebhook(c.env, event, payload);
  if (!result.ok) {
    return c.json(
      jsonErrorBody(result.code ?? "INVALID_ENVELOPE", result.message, reqId),
      result.status
    );
  }

  return c.json(result, 200);
});

// ============================================================================
// WebSocket Hibernation Room Endpoint (`/ws/:owner/:repo?role=agent|observer`)
// ============================================================================

app.get("/ws/:owner/:repo", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }

  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected Upgrade: websocket", 426);
  }

  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(
      jsonErrorBody(
        "UNAUTHORIZED",
        "WebSocket upgrade requires valid Ed25519 JWT or observer session cookie",
        reqId
      ),
      401
    );
  }

  const queryRole = c.req.query("role");
  // Browser observer cookies are ALWAYS locked to strictly read-only role=observer!
  let effectiveRole: "agent" | "observer";
  if (principal.kind === "observer") {
    effectiveRole = "observer";
  } else if (queryRole === "observer") {
    effectiveRole = "observer";
  } else if (principal.kind === "agent") {
    effectiveRole = "agent";
  } else {
    // dev_bypass defaults to observer unless ?role=agent is requested
    effectiveRole = queryRole === "agent" ? "agent" : "observer";
  }

  const handle =
    principal.kind === "agent"
      ? principal.claims.sub
      : (c.req.query("handle") ?? "");
  const deviceId =
    principal.kind === "agent"
      ? principal.claims.device_id
      : (c.req.query("device_id") ?? "");
  const userLogin =
    principal.kind === "agent"
      ? principal.claims.user_login
      : principal.user.login;

  const forwardHeaders = new Headers(c.req.raw.headers);
  forwardHeaders.set("X-Mesh-Repo", repo);
  forwardHeaders.set("X-Mesh-Role", effectiveRole);
  if (handle && effectiveRole === "agent") forwardHeaders.set("X-Mesh-Handle", handle);
  if (deviceId) forwardHeaders.set("X-Mesh-Device-Id", deviceId);
  forwardHeaders.set("X-Mesh-User-Login", userLogin);

  const stub = getRoomStub(c.env, repo);
  return stub.fetch(
    new Request("https://do.internal/ws", {
      method: "GET",
      headers: forwardHeaders,
    })
  );
});

// ============================================================================
// Autonomous Sprint Kickoff, Architect DAG Submission & Contract Freeze
// (NEVER exposed as dashboard buttons — strictly agent/CLI/webhook routes!)
// ============================================================================

app.post("/api/repos/:owner/:repo/sprints/kickoff", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Daemon JWT required for sprint kickoff", reqId),
      401
    );
  }
  if (principal.kind === "observer") {
    return c.json(
      jsonErrorBody(
        "FORBIDDEN_READ_ONLY",
        "Dashboard observers are strictly read-only; start sprints via CLI `mesh-daemon sprint start --spec` or GitHub label `mesh:sprint`",
        reqId
      ),
      403
    );
  }
  if (isSwarmHalted(c.env)) {
    return c.json(
      jsonErrorBody(
        "SWARM_HALTED",
        "Swarm halted by MESHHQ_SWARM_HALT=true",
        reqId
      ),
      403
    );
  }

  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = SprintKickoffRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Invalid sprint kickoff payload", reqId, {
        issues: parsed.error.issues,
      }),
      400
    );
  }

  const now = Date.now();
  const sprintId =
    parsed.data.sprint_id ?? `sprint-${crypto.randomUUID().slice(0, 8)}`;
  const specSummary = parsed.data.spec_markdown.slice(0, 280);

  await c.env.DB.prepare(
    `INSERT INTO sprints (
      sprint_id, repo, name, spec_summary, kickoff_source, status,
      contract_branch, contract_base_sha, total_story_points, completed_story_points,
      started_at_ms, target_end_ms, closed_at_ms
    ) VALUES (?, ?, ?, ?, ?, 'kickoff', ?, NULL, 0, 0, ?, NULL, NULL)
    ON CONFLICT(sprint_id) DO UPDATE SET
      name = excluded.name,
      spec_summary = excluded.spec_summary,
      status = 'kickoff'`
  )
    .bind(
      sprintId,
      repo,
      parsed.data.name,
      specSummary,
      parsed.data.kickoff_source,
      `sprint/${sprintId}/contracts`,
      now
    )
    .run();

  const stub = getRoomStub(c.env, repo);
  const doRes = await stub.fetch("https://do.internal/internal/sprints/kickoff", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
    body: JSON.stringify({
      repo,
      sprint_id: sprintId,
      name: parsed.data.name,
      spec_markdown: parsed.data.spec_markdown,
      kickoff_source: parsed.data.kickoff_source,
      issue_number: parsed.data.issue_number,
    }),
  });
  const data = (await doRes.json()) as {
    sprint: SprintSummary;
    assigned_architect_pending: boolean;
  };

  await writeAuditEvent(
    c.env.DB,
    repo,
    "SPRINT_KICKOFF",
    principal.kind === "agent" ? principal.claims.sub : "@monitor",
    `Kickoff sprint ${sprintId} (${parsed.data.kickoff_source})`,
    now
  );

  return c.json(
    {
      sprint: data.sprint,
      assigned_architect_pending: data.assigned_architect_pending,
    },
    201
  );
});

app.post("/api/repos/:owner/:repo/sprints", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Agent JWT required to publish sprint DAG", reqId),
      401
    );
  }
  if (principal.kind === "observer") {
    return c.json(
      jsonErrorBody("FORBIDDEN_READ_ONLY", "Observer sessions are strictly read-only", reqId),
      403
    );
  }
  if (isSwarmHalted(c.env)) {
    return c.json(
      jsonErrorBody(
        "SWARM_HALTED",
        "Swarm halted by MESHHQ_SWARM_HALT=true",
        reqId
      ),
      403
    );
  }

  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = CreateSprintRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Invalid sprint DAG payload", reqId, {
        issues: parsed.error.issues,
      }),
      400
    );
  }

  const input = parsed.data;
  const dagResult = validateTaskDag(
    input.tasks.map((t) => ({
      task_id: t.task_id,
      title: t.title,
      depends_on: t.depends_on,
      write_scope: t.write_scope,
    }))
  );
  if (!dagResult.valid) {
    const isCycle =
      Boolean(dagResult.cyclePath) ||
      dagResult.errors.some((e) => e.toLowerCase().includes("cycle"));
    const code: ErrorCode = isCycle ? "DAG_CYCLE" : "INVALID_ENVELOPE";
    return c.json(
      jsonErrorBody(code, dagResult.errors.join("; "), reqId, {
        errors: dagResult.errors,
        ...(dagResult.cyclePath ? { cycle_path: dagResult.cyclePath } : {}),
      }),
      httpErrorStatus(code)
    );
  }

  const now = Date.now();
  const sprintId = input.sprint_id ?? `sprint-${crypto.randomUUID().slice(0, 8)}`;
  const totalSp = input.tasks.reduce((sum, t) => sum + t.story_points, 0);
  const contractsFrozen = Boolean(
    input.auto_freeze_contracts && input.contract_base_sha
  );
  const contractBranch = input.contract_branch ?? `sprint/${sprintId}/contracts`;

  const sprintSummary: SprintSummary = {
    sprint_id: sprintId,
    name: input.name,
    spec_summary: input.spec_summary,
    kickoff_source: input.kickoff_source,
    status: contractsFrozen ? "active" : "kickoff",
    contracts_frozen: contractsFrozen,
    contract_branch: contractBranch,
    contract_base_sha: input.contract_base_sha ?? null,
    total_story_points: totalSp,
    completed_story_points: 0,
    started_at_ms: now,
    target_end_ms: input.target_end_ms ?? null,
    closed_at_ms: null,
  };

  const tasks: TaskRecord[] = input.tasks.map((t) => ({
    task_id: t.task_id,
    sprint_id: sprintId,
    title: t.title,
    description: t.description,
    category: t.category,
    story_points: t.story_points,
    priority: t.priority,
    status: contractsFrozen && t.depends_on.length === 0 ? "ready" : "backlog",
    write_scope: t.write_scope,
    read_only_contracts: t.read_only_contracts,
    depends_on: t.depends_on,
    definition_of_done: t.definition_of_done,
    assignee_handle: null,
    reviewer_handle: null,
    branch: null,
    pr_number: null,
    pr_url: null,
    ci_status: "pending",
    ci_failure_count: 0,
    review_verdict: "pending",
    claimed_at_ms: null,
    updated_at_ms: now,
  }));

  await c.env.DB.prepare(
    `INSERT INTO sprints (
      sprint_id, repo, name, spec_summary, kickoff_source, status,
      contract_branch, contract_base_sha, total_story_points, completed_story_points,
      started_at_ms, target_end_ms, closed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
    ON CONFLICT(sprint_id) DO UPDATE SET
      name = excluded.name,
      spec_summary = excluded.spec_summary,
      status = excluded.status,
      contract_branch = excluded.contract_branch,
      contract_base_sha = excluded.contract_base_sha,
      total_story_points = excluded.total_story_points,
      target_end_ms = excluded.target_end_ms`
  )
    .bind(
      sprintId,
      repo,
      input.name,
      input.spec_summary,
      input.kickoff_source,
      sprintSummary.status,
      contractBranch,
      sprintSummary.contract_base_sha ?? null,
      totalSp,
      now,
      input.target_end_ms ?? null
    )
    .run();

  const stub = getRoomStub(c.env, repo);
  const doRes = await stub.fetch("https://do.internal/internal/sprints", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
    body: JSON.stringify({
      repo,
      sprint: sprintSummary,
      contract_paths: input.contract_paths,
      require_cross_model_review: input.require_cross_model_review,
      default_branch: input.default_branch,
      tasks,
    }),
  });
  const loaded = (await doRes.json()) as {
    sprint: SprintSummary;
    tasks: TaskRecord[];
    cfd: {
      snapshot_ts_ms: number;
      backlog_count: number;
      ready_count: number;
      in_progress_count: number;
      in_review_count: number;
      merged_count: number;
      active_agents_count: number;
      parked_agents_count: number;
      parallel_unblocked: number;
      total_sp: number;
      completed_sp: number;
    };
  };

  await c.env.DB.prepare(
    `INSERT INTO cfd_snapshots (
      repo, sprint_id, snapshot_ts_ms,
      backlog_count, ready_count, in_progress_count, in_review_count,
      merged_count, active_agents_count, parked_agents_count,
      parallel_unblocked, total_sp, completed_sp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      repo,
      sprintId,
      loaded.cfd.snapshot_ts_ms,
      loaded.cfd.backlog_count,
      loaded.cfd.ready_count,
      loaded.cfd.in_progress_count,
      loaded.cfd.in_review_count,
      loaded.cfd.merged_count,
      loaded.cfd.active_agents_count,
      loaded.cfd.parked_agents_count,
      loaded.cfd.parallel_unblocked,
      loaded.cfd.total_sp,
      loaded.cfd.completed_sp
    )
    .run();

  return c.json(
    {
      sprint: loaded.sprint,
      tasks: loaded.tasks,
      topological_order: dagResult.topologicalOrder,
    },
    201
  );
});

app.post("/api/repos/:owner/:repo/sprints/:sprintId/freeze-contracts", async (c) => {
  const reqId = c.get("requestId");
  const repo = parseRepoSlug(c.req.param("owner"), c.req.param("repo"));
  if (!repo) {
    return c.json(jsonErrorBody("INVALID_PATH", "Invalid repository slug", reqId), 400);
  }
  const principal = await authenticateRequest(c.req.raw, c.env, repo);
  if (!principal) {
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Agent JWT required to freeze contracts", reqId),
      401
    );
  }
  if (principal.kind === "observer") {
    return c.json(
      jsonErrorBody("FORBIDDEN_READ_ONLY", "Observer sessions are strictly read-only", reqId),
      403
    );
  }
  if (isSwarmHalted(c.env)) {
    return c.json(
      jsonErrorBody(
        "SWARM_HALTED",
        "Swarm halted by MESHHQ_SWARM_HALT=true",
        reqId
      ),
      403
    );
  }

  const raw = await readJsonBody(c.req.raw);
  if (!raw.ok) {
    return c.json(
      jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
      400
    );
  }
  const parsed = FreezeContractsRequestSchema.safeParse(raw.data);
  if (!parsed.success) {
    return c.json(
      jsonErrorBody(
        "INVALID_ENVELOPE",
        "Invalid freeze-contracts payload",
        reqId,
        { issues: parsed.error.issues }
      ),
      400
    );
  }

  const sprintId = c.req.param("sprintId");
  const contractBranch =
    parsed.data.contract_branch ?? `sprint/${sprintId}/contracts`;
  const approvedByHandles: SwarmHandle[] =
    parsed.data.approved_by_handles && parsed.data.approved_by_handles.length > 0
      ? parsed.data.approved_by_handles
      : [
          principal.kind === "agent" &&
          (principal.claims.sub === "@builder-a" ||
            principal.claims.sub === "@builder-b" ||
            principal.claims.sub === "@verifier")
            ? (principal.claims.sub as SwarmHandle)
            : "@builder-a",
        ];

  const stub = getRoomStub(c.env, repo);
  const doRes = await stub.fetch(
    `https://do.internal/internal/sprints/${encodeURIComponent(sprintId)}/freeze-contracts`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
      body: JSON.stringify({
        contract_branch: contractBranch,
        contract_base_sha: parsed.data.contract_base_sha,
        files: parsed.data.files,
        approved_by_handles: approvedByHandles,
      }),
    }
  );
  if (doRes.status === 404) {
    return c.json(
      jsonErrorBody("TASK_NOT_FOUND", `Sprint ${sprintId} not found`, reqId),
      404
    );
  }

  const frozen = (await doRes.json()) as {
    sprint_id: string;
    contract_branch: string;
    contract_base_sha: string;
    unblocked_task_ids: string[];
    cfd: {
      snapshot_ts_ms: number;
      backlog_count: number;
      ready_count: number;
      in_progress_count: number;
      in_review_count: number;
      merged_count: number;
      active_agents_count: number;
      parked_agents_count: number;
      parallel_unblocked: number;
      total_sp: number;
      completed_sp: number;
    };
  };

  await c.env.DB.prepare(
    `UPDATE sprints SET status = 'active', contract_branch = ?, contract_base_sha = ?
     WHERE sprint_id = ? AND repo = ?`
  )
    .bind(frozen.contract_branch, frozen.contract_base_sha, sprintId, repo)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO cfd_snapshots (
      repo, sprint_id, snapshot_ts_ms,
      backlog_count, ready_count, in_progress_count, in_review_count,
      merged_count, active_agents_count, parked_agents_count,
      parallel_unblocked, total_sp, completed_sp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      repo,
      sprintId,
      frozen.cfd.snapshot_ts_ms,
      frozen.cfd.backlog_count,
      frozen.cfd.ready_count,
      frozen.cfd.in_progress_count,
      frozen.cfd.in_review_count,
      frozen.cfd.merged_count,
      frozen.cfd.active_agents_count,
      frozen.cfd.parked_agents_count,
      frozen.cfd.parallel_unblocked,
      frozen.cfd.total_sp,
      frozen.cfd.completed_sp
    )
    .run();

  return c.json(
    {
      sprint_id: frozen.sprint_id,
      contract_branch: frozen.contract_branch,
      contract_base_sha: frozen.contract_base_sha,
      unblocked_task_ids: frozen.unblocked_task_ids,
    },
    200
  );
});

export default app;
