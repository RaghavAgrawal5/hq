import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  approveDeviceAuthorization,
  authenticateRequest,
  buildGitHubOAuthAuthorizeUrl,
  buildSetCookieHeader,
  constantTimeEqualString,
  DeviceAuthLookupRecord,
  exchangeGitHubOAuthCode,
  isHttpsRequest,
  lookupDeviceAuthorizationByUserCode,
  OAUTH_STATE_COOKIE_NAME,
  parseCookies,
  pollDeviceAuthorization,
  resolveSessionCookieSameSite,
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

function resolveWorkerOrigin(env: Env, requestUrl: string): string {
  const configured = env.WORKER_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(requestUrl).origin.replace(/\/+$/, "");
}

function resolveDashboardOrigin(env: Env): string {
  return (env.DASHBOARD_ORIGIN || "http://localhost:5173").replace(/\/+$/, "");
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedFormOrigin(request: Request, workerOrigin: string): boolean {
  const allowed = new Set<string>();
  const normWorker = normalizeOrigin(workerOrigin);
  if (normWorker) allowed.add(normWorker);
  const normReq = normalizeOrigin(request.url);
  if (normReq) allowed.add(normReq);

  const originHeader = request.headers.get("Origin");
  if (originHeader !== null) {
    const normOrigin = normalizeOrigin(originHeader.trim());
    return normOrigin !== null && allowed.has(normOrigin);
  }

  const refererHeader = request.headers.get("Referer");
  if (refererHeader !== null) {
    const normReferer = normalizeOrigin(refererHeader.trim());
    return normReferer !== null && allowed.has(normReferer);
  }

  return true;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function renderHtmlShell(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — MeshHQ</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --border: #d8dee4;
      --text: #14171a;
      --muted: #57606a;
      --subtle: #f0f2f5;
      --accent: #14171a;
      --accent-fg: #ffffff;
      --ok-bg: #eef7f0;
      --ok-border: #b7dfc2;
      --ok-text: #165b2c;
      --warn-bg: #fdf6e7;
      --warn-border: #ead29c;
      --warn-text: #6e4c0b;
      --err-bg: #fdeeee;
      --err-border: #f0b9b9;
      --err-text: #8b1e1e;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1014;
        --card: #151920;
        --border: #28303b;
        --text: #edf0f5;
        --muted: #98a2b0;
        --subtle: #1c222b;
        --accent: #edf0f5;
        --accent-fg: #0d1014;
        --ok-bg: #11261a;
        --ok-border: #235336;
        --ok-text: #8ae0a5;
        --warn-bg: #271f0f;
        --warn-border: #59441a;
        --warn-text: #f0c975;
        --err-bg: #2a1416;
        --err-border: #63282e;
        --err-text: #f59c9c;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }
    .card {
      width: 100%;
      max-width: 520px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 28px;
    }
    .eyebrow {
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted);
      margin: 0 0 6px;
    }
    h1 {
      font-size: 20px;
      font-weight: 600;
      margin: 0 0 8px;
      letter-spacing: -0.01em;
    }
    p { margin: 0 0 16px; color: var(--muted); }
    .meta {
      background: var(--subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      margin: 16px 0;
    }
    .meta dl {
      margin: 0;
      display: grid;
      grid-template-columns: 128px 1fr;
      gap: 8px 12px;
    }
    .meta dt { color: var(--muted); font-size: 12px; }
    .meta dd {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      color: var(--text);
      word-break: break-all;
    }
    .code-badge {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: 0.1em;
      color: var(--text);
    }
    .callout {
      border-radius: 8px;
      padding: 12px 14px;
      margin: 16px 0;
      border: 1px solid var(--border);
      font-size: 13px;
    }
    .callout.ok { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
    .callout.warn { background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-text); }
    .callout.err { background: var(--err-bg); border-color: var(--err-border); color: var(--err-text); }
    .callout pre, .callout code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }
    .callout pre {
      margin: 8px 0 0;
      padding: 10px 12px;
      border-radius: 6px;
      background: rgba(127, 127, 127, 0.12);
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-all;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 6px;
    }
    input[type="text"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 15px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      margin-bottom: 16px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 18px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 9px 16px;
      border-radius: 6px;
      border: 1px solid var(--border);
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      background: var(--subtle);
      color: var(--text);
    }
    .btn.primary {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: var(--accent);
    }
    .btn.danger {
      background: transparent;
      color: var(--err-text);
      border-color: var(--err-border);
    }
    .footer {
      margin-top: 20px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .footer a { color: var(--muted); }
  </style>
</head>
<body>
  <main class="card">
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderDeviceMetaBlock(
  userCode: string,
  device: DeviceAuthLookupRecord | null
): string {
  if (!userCode) return "";
  if (!device) {
    return `<div class="callout warn">
      No pending authorization request was found for code <code>${escapeHtml(userCode)}</code>. Check the code printed by <code>mesh-daemon login</code> or start a new login request.
    </div>`;
  }

  let statusBanner = "";
  if (device.status === "approved") {
    statusBanner = `<div class="callout ok">This device code has already been authorized.</div>`;
  } else if (device.status === "denied") {
    statusBanner = `<div class="callout err">This device code was denied.</div>`;
  } else if (device.expired) {
    statusBanner = `<div class="callout warn">This device code has expired. Re-run <code>mesh-daemon login</code> to generate a fresh code.</div>`;
  }

  const remainingMin = Math.max(
    0,
    Math.ceil((device.expires_at_ms - Date.now()) / 60_000)
  );
  const statusText =
    device.status === "pending" && !device.expired
      ? `pending (expires in ~${remainingMin}m)`
      : device.expired && device.status === "pending"
        ? "expired"
        : device.status;

  return `${statusBanner}
  <div class="meta">
    <dl>
      <dt>User Code</dt>
      <dd><span class="code-badge">${escapeHtml(device.user_code)}</span></dd>
      <dt>Device ID</dt>
      <dd>${escapeHtml(device.device_id)}</dd>
      <dt>Repository</dt>
      <dd>${escapeHtml(device.repo)}</dd>
      <dt>Agent Runtime</dt>
      <dd>${escapeHtml(device.agent_runtime)}</dd>
      <dt>Status</dt>
      <dd>${escapeHtml(statusText)}</dd>
    </dl>
  </div>`;
}

function renderDeviceVerifyPage(params: {
  userCode: string;
  device: DeviceAuthLookupRecord | null;
  oauthConfigured: boolean;
  authenticatedLogin: string | null;
  workerOrigin: string;
  dashboardOrigin: string;
}): string {
  const {
    userCode,
    device,
    oauthConfigured,
    authenticatedLogin,
    workerOrigin,
    dashboardOrigin,
  } = params;
  const callbackUrl = `${workerOrigin}/auth/github/callback`;
  const metaHtml = renderDeviceMetaBlock(userCode, device);
  const canSubmitPending = Boolean(
    device && device.status === "pending" && !device.expired
  );

  let mainSection = "";

  if (!authenticatedLogin && !oauthConfigured) {
    mainSection = `<div class="callout warn">
      <strong>GitHub OAuth is not configured on this Worker yet.</strong><br />
      To authorize devices in your browser, create a GitHub OAuth App with the exact callback URL below and upload both secrets to Cloudflare:
      <pre>Callback URL: ${escapeHtml(callbackUrl)}

npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET</pre>
    </div>`;
  } else if (!authenticatedLogin) {
    const redirectTarget = userCode
      ? `/auth/device?user_code=${encodeURIComponent(userCode)}`
      : "/auth/device";
    const loginHref = `/auth/github/login?redirect=${encodeURIComponent(redirectTarget)}`;
    mainSection = `<p>Sign in with your GitHub account to bind this device's Ed25519 key to the repository swarm.</p>
    <div class="actions">
      <a class="btn primary" href="${escapeHtml(loginHref)}">Sign in with GitHub to Authorize</a>
    </div>`;
  } else {
    const signedInBanner = `<div class="callout ok">Signed in as <strong>@${escapeHtml(authenticatedLogin)}</strong> (read-only observer session).</div>`;
    if (canSubmitPending && device) {
      mainSection = `${signedInBanner}
      <form method="POST" action="/auth/device/approve">
        <input type="hidden" name="user_code" value="${escapeHtml(device.user_code)}" />
        <div class="actions">
          <button type="submit" name="approve" value="true" class="btn primary">Approve Device</button>
          <button type="submit" name="approve" value="false" class="btn danger">Deny</button>
        </div>
      </form>`;
    } else {
      const prefill =
        userCode && !device ? escapeHtml(userCode) : "";
      mainSection = `${signedInBanner}
      <form method="POST" action="/auth/device/approve">
        <label for="user_code">Device User Code</label>
        <input id="user_code" name="user_code" type="text" placeholder="XXXX-XXXX" value="${prefill}" required autocomplete="off" spellcheck="false" />
        <div class="actions">
          <button type="submit" name="approve" value="true" class="btn primary">Approve Device</button>
          <button type="submit" name="approve" value="false" class="btn danger">Deny</button>
        </div>
      </form>`;
    }
  }

  return renderHtmlShell(
    "Device Authorization",
    `<p class="eyebrow">MeshHQ Edge · Device Pairing</p>
    <h1>Authorize CLI Device</h1>
    <p>Verify the code displayed by <code>mesh-daemon login</code> before registering the device's Ed25519 public key.</p>
    ${metaHtml}
    ${mainSection}
    <div class="footer">
      <span>Worker: ${escapeHtml(workerOrigin)}</span>
      <a href="${escapeHtml(dashboardOrigin)}">Open Read-Only Console</a>
    </div>`
  );
}

function renderDeviceResultPage(params: {
  title: string;
  heading: string;
  tone: "ok" | "warn" | "err";
  message: string;
  details?: { device_id?: string; repo?: string; approved_by?: string };
  workerOrigin: string;
  dashboardOrigin: string;
  retryHref?: string;
  retryLabel?: string;
}): string {
  const detailsRows: string[] = [];
  if (params.details?.device_id) {
    detailsRows.push(
      `<dt>Device ID</dt><dd>${escapeHtml(params.details.device_id)}</dd>`
    );
  }
  if (params.details?.repo) {
    detailsRows.push(
      `<dt>Repository</dt><dd>${escapeHtml(params.details.repo)}</dd>`
    );
  }
  if (params.details?.approved_by) {
    detailsRows.push(
      `<dt>Authorized By</dt><dd>${escapeHtml(params.details.approved_by)}</dd>`
    );
  }
  const detailsHtml =
    detailsRows.length > 0
      ? `<div class="meta"><dl>${detailsRows.join("")}</dl></div>`
      : "";
  const actionHtml = params.retryHref
    ? `<div class="actions"><a class="btn primary" href="${escapeHtml(params.retryHref)}">${escapeHtml(params.retryLabel ?? "Back to Device Verification")}</a></div>`
    : `<div class="actions"><a class="btn" href="${escapeHtml(params.dashboardOrigin)}">Open Read-Only Console</a></div>`;

  return renderHtmlShell(
    params.title,
    `<p class="eyebrow">MeshHQ Edge · Device Pairing</p>
    <h1>${escapeHtml(params.heading)}</h1>
    <div class="callout ${params.tone}">${escapeHtml(params.message)}</div>
    ${detailsHtml}
    ${actionHtml}
    <div class="footer">
      <span>Worker: ${escapeHtml(params.workerOrigin)}</span>
      <a href="/auth/device">Pair another device</a>
    </div>`
  );
}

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
  const sessionSameSite = resolveSessionCookieSameSite(
    c.env,
    c.req.url,
    secure
  );
  const sessionCookie = buildSetCookieHeader(SESSION_COOKIE_NAME, sessionToken, {
    maxAge: 86400,
    secure,
    httpOnly: true,
    sameSite: sessionSameSite,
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

  const rawRedirectPath = state.includes(":")
    ? state.slice(state.indexOf(":") + 1)
    : "/";
  const safeRedirectPath =
    rawRedirectPath.startsWith("/") && !rawRedirectPath.startsWith("//")
      ? rawRedirectPath
      : "/";
  const targetOrigin = safeRedirectPath.startsWith("/auth/")
    ? resolveWorkerOrigin(c.env, c.req.url)
    : resolveDashboardOrigin(c.env);
  headers.set("Location", `${targetOrigin}${safeRedirectPath}`);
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
  const sessionSameSite = resolveSessionCookieSameSite(
    c.env,
    c.req.url,
    secure
  );
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": buildSetCookieHeader(SESSION_COOKIE_NAME, "", {
        maxAge: 0,
        secure,
        httpOnly: true,
        sameSite: sessionSameSite,
      }),
    },
  });
});

app.get("/auth/device", async (c) => {
  const workerOrigin = resolveWorkerOrigin(c.env, c.req.url);
  const dashboardOrigin = resolveDashboardOrigin(c.env);
  const userCode = (c.req.query("user_code") ?? "").trim().toUpperCase();
  const device = userCode
    ? await lookupDeviceAuthorizationByUserCode(c.env.DB, userCode)
    : null;
  const principal = await authenticateRequest(c.req.raw, c.env);
  const authenticatedLogin =
    principal &&
    (principal.kind === "observer" || principal.kind === "dev_bypass")
      ? principal.user.login
      : null;

  const html = renderDeviceVerifyPage({
    userCode,
    device,
    oauthConfigured: Boolean(
      c.env.GITHUB_OAUTH_CLIENT_ID?.trim() &&
        c.env.GITHUB_OAUTH_CLIENT_SECRET?.trim()
    ),
    authenticatedLogin,
    workerOrigin,
    dashboardOrigin,
  });
  return htmlResponse(html, 200);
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
    resolveWorkerOrigin(c.env, c.req.url)
  );
  if (!started.ok) {
    return c.json(jsonErrorBody("INVALID_ENVELOPE", started.reason, reqId), 400);
  }

  return c.json(started.data, 200);
});

app.post("/auth/device/approve", async (c) => {
  const reqId = c.get("requestId");
  const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
  const isForm = contentType.includes("application/x-www-form-urlencoded");
  const workerOrigin = resolveWorkerOrigin(c.env, c.req.url);
  const dashboardOrigin = resolveDashboardOrigin(c.env);

  if (isForm && !isAllowedFormOrigin(c.req.raw, workerOrigin)) {
    return htmlResponse(
      renderDeviceResultPage({
        title: "Forbidden",
        heading: "Cross-Origin Request Blocked",
        tone: "err",
        message:
          "Device authorization form submissions must originate from this MeshHQ Worker.",
        workerOrigin,
        dashboardOrigin,
        retryHref: "/auth/device",
      }),
      403
    );
  }

  const principal = await authenticateRequest(c.req.raw, c.env);
  if (!principal) {
    if (isForm) {
      return htmlResponse(
        renderDeviceResultPage({
          title: "Sign In Required",
          heading: "Authentication Required",
          tone: "warn",
          message:
            "Your browser session has expired or is missing. Sign in with GitHub to authorize this device.",
          workerOrigin,
          dashboardOrigin,
          retryHref: "/auth/device",
          retryLabel: "Return to Device Verification",
        }),
        401
      );
    }
    return c.json(
      jsonErrorBody("UNAUTHORIZED", "Browser session required to bind device key", reqId),
      401
    );
  }
  if (principal.kind !== "observer" && principal.kind !== "dev_bypass") {
    if (isForm) {
      return htmlResponse(
        renderDeviceResultPage({
          title: "Forbidden",
          heading: "Browser Session Required",
          tone: "err",
          message: "Only an authenticated user session can bind devices.",
          workerOrigin,
          dashboardOrigin,
          retryHref: "/auth/device",
        }),
        403
      );
    }
    return c.json(
      jsonErrorBody("FORBIDDEN", "Only an authenticated user session can bind devices", reqId),
      403
    );
  }

  let candidateBody: unknown;
  if (isForm) {
    const rawText = await c.req.text();
    const formParams = new URLSearchParams(rawText);
    const rawUserCode = (formParams.get("user_code") ?? "").trim();
    const rawApprove = (formParams.get("approve") ?? "").trim().toLowerCase();
    let approveValue: boolean | undefined;
    if (rawApprove === "true" || rawApprove === "1" || rawApprove === "yes") {
      approveValue = true;
    } else if (rawApprove === "false" || rawApprove === "0" || rawApprove === "no") {
      approveValue = false;
    }
    candidateBody = { user_code: rawUserCode, approve: approveValue };
  } else {
    const raw = await readJsonBody(c.req.raw);
    if (!raw.ok) {
      return c.json(
        jsonErrorBody("INVALID_ENVELOPE", "Request body must be valid JSON", reqId),
        400
      );
    }
    candidateBody = raw.data;
  }

  const parsed = DeviceApproveRequestSchema.safeParse(candidateBody);
  if (!parsed.success) {
    if (isForm) {
      return htmlResponse(
        renderDeviceResultPage({
          title: "Invalid Request",
          heading: "Invalid Device Code",
          tone: "err",
          message:
            "Please provide a valid user code and choose Approve Device or Deny.",
          workerOrigin,
          dashboardOrigin,
          retryHref: "/auth/device",
        }),
        400
      );
    }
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
    if (isForm) {
      return htmlResponse(
        renderDeviceResultPage({
          title: "Authorization Failed",
          heading: "Could Not Complete Authorization",
          tone: "err",
          message: res.message,
          workerOrigin,
          dashboardOrigin,
          retryHref: "/auth/device",
        }),
        res.status
      );
    }
    const code: ErrorCode =
      res.status === 404 ? "TASK_NOT_FOUND" : "INVALID_ENVELOPE";
    return c.json(jsonErrorBody(code, res.message, reqId), res.status);
  }

  if (isForm) {
    if (res.approved) {
      return htmlResponse(
        renderDeviceResultPage({
          title: "Device Authorized",
          heading: "Device Authorized",
          tone: "ok",
          message:
            "You can close this tab; mesh-daemon login will finish automatically.",
          details: {
            device_id: res.device_id,
            repo: res.repo,
            approved_by: res.approved_by,
          },
          workerOrigin,
          dashboardOrigin,
        }),
        200
      );
    }
    return htmlResponse(
      renderDeviceResultPage({
        title: "Device Denied",
        heading: "Device Denied",
        tone: "warn",
        message:
          "Authorization was denied. No device key was registered for this machine.",
        details: {
          device_id: res.device_id,
          repo: res.repo,
          approved_by: res.approved_by,
        },
        workerOrigin,
        dashboardOrigin,
      }),
      200
    );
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
