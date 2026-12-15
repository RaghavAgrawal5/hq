import { z } from "zod";
import {
  base64UrlEncode,
  base64UrlEncodeJson,
  bytesToHex,
  constantTimeEqual,
  hexToBytes,
} from "./auth";
import { Env, ErrorCode, isSwarmHalted, sanitizeRepoPath } from "./types";

const TEXT_ENCODER = new TextEncoder();

// ============================================================================
// ASN.1 DER / PEM Utilities for RSA Private Keys (PKCS#8 & PKCS#1)
// ============================================================================

function encodeDerLength(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function wrapPkcs1ToPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const algorithmId = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ]);
  const privateKeyOctetString = concatBytes(
    new Uint8Array([0x04]),
    encodeDerLength(pkcs1Der.length),
    pkcs1Der
  );
  const inner = concatBytes(version, algorithmId, privateKeyOctetString);
  return concatBytes(new Uint8Array([0x30]), encodeDerLength(inner.length), inner);
}

function pemToDerBytes(pem: string): { der: Uint8Array; isPkcs1: boolean } {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
  const base64Body = normalized
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(base64Body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    der[i] = binary.charCodeAt(i);
  }
  return { der, isPkcs1 };
}

export async function importRsaPrivateKeyFromPem(pem: string): Promise<CryptoKey> {
  const { der, isPkcs1 } = pemToDerBytes(pem);
  const pkcs8Bytes = isPkcs1 ? wrapPkcs1ToPkcs8(der) : der;
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

// ============================================================================
// GitHub App RS256 JWT & Scoped 15-Min Installation Token Minter (V2 Autonomous)
// ============================================================================

export async function mintGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const privateKey = await importRsaPrivateKeyFromPem(privateKeyPem);
  const headerB64 = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
  const payloadB64 = base64UrlEncodeJson({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: appId,
  });
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBuf = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    privateKey,
    TEXT_ENCODER.encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(sigBuf)}`;
}

export interface PolicyGuardInput {
  repo: string;
  callerRepo: string;
  action: "push_branch" | "open_pr" | "review_pr" | "merge_pr";
  branch: string;
  defaultBranch: string;
  deleteTag: boolean;
  swarmHalted: boolean;
  touchedFiles: string[];
}

export type PolicyGuardResult =
  | { allowed: true; normalizedFiles: string[] }
  | {
      allowed: false;
      httpStatus: 400 | 403;
      code: ErrorCode;
      message: string;
      details?: Record<string, unknown>;
    };

/**
 * Autonomous V2 Policy Guard:
 * Refuses emergency MESHHQ_SWARM_HALT, cross-repo tokens, direct pushes to main/default,
 * tag deletions, and path traversal. Zero human approval gates!
 */
export function evaluateInstallationTokenPolicy(
  input: PolicyGuardInput
): PolicyGuardResult {
  if (input.swarmHalted) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "SWARM_HALTED",
      message: "Swarm mutations halted by MESHHQ_SWARM_HALT circuit breaker",
    };
  }

  if (input.callerRepo !== input.repo) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "FORBIDDEN",
      message: `Daemon token is scoped to ${input.callerRepo}, not ${input.repo}`,
    };
  }

  if (input.deleteTag) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "FORBIDDEN",
      message: "Tag deletion is strictly forbidden by MeshHQ policy",
    };
  }

  const cleanBranch = input.branch
    .trim()
    .replace(/^refs\/heads\//i, "")
    .toLowerCase();
  const protectedBranches = new Set([
    "main",
    "master",
    input.defaultBranch.trim().toLowerCase(),
  ]);
  if (input.action === "push_branch" && protectedBranches.has(cleanBranch)) {
    return {
      allowed: false,
      httpStatus: 403,
      code: "FORBIDDEN",
      message: `Direct push to protected branch '${input.branch}' is forbidden`,
      details: { branch: input.branch },
    };
  }

  const normalizedFiles: string[] = [];
  for (const rawFile of input.touchedFiles) {
    const clean = sanitizeRepoPath(rawFile);
    if (!clean) {
      return {
        allowed: false,
        httpStatus: 400,
        code: "INVALID_PATH",
        message: `Invalid or unsafe file path: ${rawFile}`,
        details: { path: rawFile },
      };
    }
    normalizedFiles.push(clean);
  }

  return { allowed: true, normalizedFiles };
}

export interface ScopedInstallationToken {
  token: string;
  expires_at: string;
  expires_at_ms: number;
  repo: string;
  permissions: {
    contents: "write";
    pull_requests: "write";
  };
}

export async function mintScopedInstallationToken(
  env: Env,
  repo: string,
  installationIdOverride?: number,
  fetchImpl: typeof fetch = fetch
): Promise<ScopedInstallationToken> {
  const apiBase = (env.GITHUB_API_BASE || "https://api.github.com").replace(
    /\/+$/,
    ""
  );
  const [owner, repoName] = repo.split("/");
  if (!owner || !repoName) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error("GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY must be configured");
  }

  const appJwt = await mintGitHubAppJwt(
    env.GITHUB_APP_ID,
    env.GITHUB_APP_PRIVATE_KEY
  );

  let installationId =
    installationIdOverride ??
    (env.GITHUB_INSTALLATION_ID
      ? Number.parseInt(env.GITHUB_INSTALLATION_ID, 10)
      : undefined);

  if (!installationId || !Number.isFinite(installationId)) {
    const instRes = await fetchImpl(`${apiBase}/repos/${owner}/${repoName}/installation`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${appJwt}`,
        "User-Agent": "MeshHQ-Edge/2.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!instRes.ok) {
      throw new Error(
        `Failed to resolve GitHub App installation for ${repo} (${instRes.status})`
      );
    }
    const instJson = (await instRes.json()) as { id?: number };
    if (typeof instJson.id !== "number") {
      throw new Error(`GitHub installation lookup missing id for ${repo}`);
    }
    installationId = instJson.id;
  }

  const tokenRes = await fetchImpl(
    `${apiBase}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${appJwt}`,
        "Content-Type": "application/json",
        "User-Agent": "MeshHQ-Edge/2.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        repositories: [repoName],
        permissions: {
          contents: "write",
          pull_requests: "write",
        },
      }),
    }
  );

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    throw new Error(
      `GitHub installation token mint failed (${tokenRes.status}): ${errText}`
    );
  }

  const tokenJson = (await tokenRes.json()) as {
    token?: string;
    expires_at?: string;
  };
  if (!tokenJson.token) {
    throw new Error("GitHub installation token response missing token");
  }

  const nowMs = Date.now();
  const maxScopedMs = nowMs + 15 * 60 * 1000;
  const ghExpiresMs = tokenJson.expires_at
    ? Date.parse(tokenJson.expires_at)
    : maxScopedMs;
  const effectiveExpiresMs = Number.isFinite(ghExpiresMs)
    ? Math.min(ghExpiresMs, maxScopedMs)
    : maxScopedMs;

  return {
    token: tokenJson.token,
    expires_at: new Date(effectiveExpiresMs).toISOString(),
    expires_at_ms: effectiveExpiresMs,
    repo,
    permissions: {
      contents: "write",
      pull_requests: "write",
    },
  };
}

// ============================================================================
// GitHub Webhook HMAC-SHA256 Signing & Timing-Safe Verification
// ============================================================================

export async function signGitHubWebhookPayload(
  rawBody: Uint8Array | string,
  secret: string
): Promise<string> {
  const bytes =
    typeof rawBody === "string" ? TEXT_ENCODER.encode(rawBody) : rawBody;
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return `sha256=${bytesToHex(sig)}`;
}

export async function verifyGitHubWebhookSignature(
  rawBody: Uint8Array | ArrayBuffer,
  signatureHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  if (!signatureHeader.startsWith("sha256=")) return false;

  const providedHex = signatureHeader.slice("sha256=".length).trim();
  const providedBytes = hexToBytes(providedHex);
  if (!providedBytes || providedBytes.length !== 32) return false;

  const bodyBytes =
    rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody);
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, bodyBytes)
  );
  return constantTimeEqual(providedBytes, expectedBytes);
}

// ============================================================================
// GitHub Webhook Zod Schemas (V2: issues + pull_request + review + check_suite + push)
// ============================================================================

const WebhookRepoSchema = z.object({
  full_name: z.string().min(3),
  default_branch: z.string().optional().default("main"),
});

const WebhookIssuesEventSchema = z.object({
  action: z.string().min(1),
  repository: WebhookRepoSchema,
  label: z.object({ name: z.string() }).optional(),
  issue: z.object({
    number: z.number().int().positive(),
    title: z.string().min(1),
    body: z.string().nullable().optional(),
    labels: z
      .array(z.object({ name: z.string() }))
      .optional()
      .default([]),
  }),
});

const WebhookPullRequestEventSchema = z.object({
  action: z.string().min(1),
  number: z.number().int().positive().optional(),
  installation: z.object({ id: z.number().int().positive() }).optional(),
  repository: WebhookRepoSchema,
  pull_request: z.object({
    number: z.number().int().positive(),
    title: z.string().default(""),
    body: z.string().nullable().optional(),
    html_url: z.string().optional(),
    state: z.string().optional(),
    merged: z.boolean().optional(),
    merge_commit_sha: z.string().nullable().optional(),
    head: z.object({
      ref: z.string().min(1),
      sha: z.string().min(7),
    }),
    base: z.object({
      ref: z.string().min(1),
    }),
    user: z.object({ login: z.string() }).optional(),
  }),
  changed_files: z.array(z.string()).optional(),
});

const WebhookPullRequestReviewEventSchema = z.object({
  action: z.string().min(1),
  installation: z.object({ id: z.number().int().positive() }).optional(),
  repository: WebhookRepoSchema,
  review: z.object({
    id: z.number().int().optional(),
    state: z.string().min(1),
    body: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).optional(),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    title: z.string().optional(),
    html_url: z.string().optional(),
    head: z.object({
      ref: z.string().min(1),
      sha: z.string().min(7),
    }),
    base: z.object({ ref: z.string().min(1) }).optional(),
  }),
});

const WebhookCheckSuiteEventSchema = z.object({
  action: z.string().min(1),
  installation: z.object({ id: z.number().int().positive() }).optional(),
  repository: WebhookRepoSchema,
  check_suite: z.object({
    id: z.number().int().optional(),
    status: z.string().optional(),
    conclusion: z.string().nullable().optional(),
    head_branch: z.string().nullable().optional(),
    head_sha: z.string().min(7),
    pull_requests: z
      .array(
        z.object({
          number: z.number().int().positive(),
          head: z
            .object({
              ref: z.string().optional(),
              sha: z.string().optional(),
            })
            .optional(),
        })
      )
      .optional()
      .default([]),
  }),
});

const WebhookPushEventSchema = z.object({
  ref: z.string().min(1),
  before: z.string().optional(),
  after: z.string().min(7),
  repository: WebhookRepoSchema,
  commits: z
    .array(
      z.object({
        added: z.array(z.string()).optional(),
        modified: z.array(z.string()).optional(),
        removed: z.array(z.string()).optional(),
      })
    )
    .optional()
    .default([]),
});

// ============================================================================
// Autonomous Merge Execution, D1 Telemetry Writer & Sprint Auto-Close
// ============================================================================

export interface DoMergeCandidate {
  merge_decision: "squash_merge" | "wait";
  ci_rollback_triggered?: boolean;
  pr_number?: number;
  task_id?: string | null;
  sprint_id?: string | null;
  branch?: string;
  title?: string;
  default_branch?: string;
  changed_files?: string[];
}

export interface DoTaskMergedResult {
  ok: boolean;
  already_merged?: boolean;
  unblocked_task_ids: string[];
  all_tasks_merged?: boolean;
  sprint_closed_at_ms?: number | null;
  telemetry?: {
    sprint_id: string;
    repo: string;
    task_id: string;
    title: string;
    category: string;
    story_points: number;
    author_handle: string;
    author_runtime: string;
    author_model_family: string;
    verifier_handle: string | null;
    verifier_model_family: string | null;
    pr_number: number | null;
    merge_sha: string;
    first_pass_ci_green: number;
    rework_cycles: number;
    conflict_warnings_count: number;
    conflict_avoided: number;
    tokens_used: number;
    lead_time_ms: number;
    pr_cycle_time_ms: number;
    merged_at_ms: number;
  };
  cfd?: {
    repo: string;
    sprint_id: string;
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
}

export async function writeAuditEvent(
  db: D1Database,
  repo: string,
  eventType: string,
  actorHandle: string,
  summary: string,
  nowMs = Date.now()
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_log (repo, event_type, actor_handle, summary, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(repo, eventType, actorHandle, summary, nowMs)
    .run();
}

export async function persistMergedTaskToD1(
  db: D1Database,
  result: DoTaskMergedResult
): Promise<void> {
  if (result.telemetry) {
    const t = result.telemetry;
    await db
      .prepare(
        `INSERT INTO task_telemetry (
          sprint_id, repo, task_id, title, category, story_points,
          author_handle, author_runtime, author_model_family,
          verifier_handle, verifier_model_family,
          pr_number, merge_sha, first_pass_ci_green, rework_cycles,
          conflict_warnings_count, conflict_avoided, tokens_used,
          lead_time_ms, pr_cycle_time_ms, merged_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo, sprint_id, task_id) DO UPDATE SET
          merge_sha = excluded.merge_sha,
          verifier_handle = excluded.verifier_handle,
          verifier_model_family = excluded.verifier_model_family,
          first_pass_ci_green = excluded.first_pass_ci_green,
          rework_cycles = excluded.rework_cycles,
          conflict_warnings_count = excluded.conflict_warnings_count,
          conflict_avoided = excluded.conflict_avoided,
          tokens_used = excluded.tokens_used,
          lead_time_ms = excluded.lead_time_ms,
          pr_cycle_time_ms = excluded.pr_cycle_time_ms,
          merged_at_ms = excluded.merged_at_ms`
      )
      .bind(
        t.sprint_id,
        t.repo,
        t.task_id,
        t.title,
        t.category,
        t.story_points,
        t.author_handle,
        t.author_runtime,
        t.author_model_family,
        t.verifier_handle,
        t.verifier_model_family,
        t.pr_number,
        t.merge_sha,
        t.first_pass_ci_green,
        t.rework_cycles,
        t.conflict_warnings_count,
        t.conflict_avoided,
        t.tokens_used,
        t.lead_time_ms,
        t.pr_cycle_time_ms,
        t.merged_at_ms
      )
      .run();

    await writeAuditEvent(
      db,
      t.repo,
      "TASK_MERGED",
      t.author_handle,
      `Merged ${t.task_id} (PR #${t.pr_number ?? 0}, ${t.story_points} SP, verifier ${t.verifier_handle ?? "none"})`,
      t.merged_at_ms
    );
  }

  if (result.cfd) {
    const c = result.cfd;
    if (result.all_tasks_merged && result.sprint_closed_at_ms) {
      await db
        .prepare(
          `UPDATE sprints
           SET status = 'closed', completed_story_points = ?, closed_at_ms = ?
           WHERE sprint_id = ? AND repo = ?`
        )
        .bind(c.completed_sp, result.sprint_closed_at_ms, c.sprint_id, c.repo)
        .run();

      await writeAuditEvent(
        db,
        c.repo,
        "SPRINT_AUTO_CLOSED",
        "@monitor",
        `Sprint ${c.sprint_id} auto-closed (${c.completed_sp}/${c.total_sp} SP merged)`,
        result.sprint_closed_at_ms
      );
    } else {
      await db
        .prepare(
          `UPDATE sprints SET completed_story_points = ? WHERE sprint_id = ? AND repo = ?`
        )
        .bind(c.completed_sp, c.sprint_id, c.repo)
        .run();
    }

    await db
      .prepare(
        `INSERT INTO cfd_snapshots (
          repo, sprint_id, snapshot_ts_ms,
          backlog_count, ready_count, in_progress_count, in_review_count,
          merged_count, active_agents_count, parked_agents_count,
          parallel_unblocked, total_sp, completed_sp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        c.repo,
        c.sprint_id,
        c.snapshot_ts_ms,
        c.backlog_count,
        c.ready_count,
        c.in_progress_count,
        c.in_review_count,
        c.merged_count,
        c.active_agents_count,
        c.parked_agents_count,
        c.parallel_unblocked,
        c.total_sp,
        c.completed_sp
      )
      .run();
  }
}

export async function executeAutonomousSquashMerge(
  env: Env,
  repo: string,
  candidate: {
    pr_number: number;
    task_id?: string | null;
    title?: string;
    default_branch?: string;
    changed_files?: string[];
  },
  installationId?: number,
  fetchImpl: typeof fetch = fetch
): Promise<{
  merged: boolean;
  halted?: boolean;
  merge_sha?: string;
  unblocked_task_ids: string[];
  sprint_closed?: boolean;
  error?: string;
}> {
  if (isSwarmHalted(env)) {
    return {
      merged: false,
      halted: true,
      unblocked_task_ids: [],
      error: "SWARM_HALTED",
    };
  }

  const apiBase = (env.GITHUB_API_BASE || "https://api.github.com").replace(
    /\/+$/,
    ""
  );
  const [owner, repoName] = repo.split("/");
  if (!owner || !repoName) {
    return { merged: false, unblocked_task_ids: [], error: "Invalid repo slug" };
  }

  let authHeader = "Bearer meshhq-internal-merge";
  if (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) {
    const scoped = await mintScopedInstallationToken(
      env,
      repo,
      installationId,
      fetchImpl
    );
    authHeader = `Bearer ${scoped.token}`;
  }

  const mergeRes = await fetchImpl(
    `${apiBase}/repos/${owner}/${repoName}/pulls/${candidate.pr_number}/merge`,
    {
      method: "PUT",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: authHeader,
        "Content-Type": "application/json",
        "User-Agent": "MeshHQ-Edge/2.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        merge_method: "squash",
        commit_title: candidate.title
          ? `${candidate.title} (#${candidate.pr_number})`
          : `Merge PR #${candidate.pr_number}`,
      }),
    }
  );

  if (!mergeRes.ok) {
    const errText = await mergeRes.text().catch(() => "");
    return {
      merged: false,
      unblocked_task_ids: [],
      error: `GitHub squash-merge failed (${mergeRes.status}): ${errText}`,
    };
  }

  const mergeJson = (await mergeRes.json()) as {
    sha?: string;
    merged?: boolean;
  };
  const mergeSha =
    mergeJson.sha ?? `merged${candidate.pr_number}${Date.now().toString(16)}`;

  const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
  const doRes = await stub.fetch("https://do.internal/internal/github/task-merged", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
    body: JSON.stringify({
      pr_number: candidate.pr_number,
      task_id: candidate.task_id ?? null,
      merge_sha: mergeSha,
      default_branch: candidate.default_branch ?? "main",
      changed_files: candidate.changed_files ?? [],
    }),
  });

  if (!doRes.ok) {
    return {
      merged: false,
      merge_sha: mergeSha,
      unblocked_task_ids: [],
      error: `DO task-merged finalization failed (${doRes.status})`,
    };
  }

  const finalized = (await doRes.json()) as DoTaskMergedResult;
  if (!finalized.already_merged) {
    await persistMergedTaskToD1(env.DB, finalized);
  }

  return {
    merged: true,
    merge_sha: mergeSha,
    unblocked_task_ids: finalized.unblocked_task_ids ?? [],
    sprint_closed: Boolean(finalized.all_tasks_merged),
  };
}

async function fetchPrChangedFilesIfPossible(
  env: Env,
  repo: string,
  prNumber: number,
  installationId?: number,
  fetchImpl: typeof fetch = fetch
): Promise<string[]> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return [];
  try {
    const scoped = await mintScopedInstallationToken(
      env,
      repo,
      installationId,
      fetchImpl
    );
    const apiBase = (env.GITHUB_API_BASE || "https://api.github.com").replace(
      /\/+$/,
      ""
    );
    const res = await fetchImpl(
      `${apiBase}/repos/${repo}/pulls/${prNumber}/files?per_page=100`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${scoped.token}`,
          "User-Agent": "MeshHQ-Edge/2.0",
        },
      }
    );
    if (!res.ok) return [];
    const items = (await res.json()) as Array<{ filename?: string }>;
    return items
      .map((f) => f.filename)
      .filter((f): f is string => typeof f === "string" && f.length > 0);
  } catch {
    return [];
  }
}

export async function processGitHubWebhook(
  env: Env,
  event: string,
  rawPayload: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<
  | { ok: true; event: string; actions_taken: string[] }
  | { ok: false; status: 400 | 403; code?: ErrorCode; message: string }
> {
  const actionsTaken: string[] = [];

  if (event === "issues") {
    const parsed = WebhookIssuesEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, message: "Invalid issues webhook payload" };
    }
    const data = parsed.data;
    const hasSprintLabel =
      data.label?.name === "mesh:sprint" ||
      data.issue.labels.some((l) => l.name === "mesh:sprint");

    if (
      !hasSprintLabel ||
      (data.action !== "labeled" && data.action !== "opened")
    ) {
      return { ok: true, event, actions_taken: ["ignored_issue_event"] };
    }
    if (isSwarmHalted(env)) {
      return {
        ok: false,
        status: 403,
        code: "SWARM_HALTED",
        message: "Swarm kickoff halted by MESHHQ_SWARM_HALT",
      };
    }

    const repo = data.repository.full_name;
    const now = Date.now();
    const sprintId = `sprint-issue-${data.issue.number}`;
    const specMarkdown = data.issue.body?.trim() || data.issue.title;
    const specSummary = specMarkdown.slice(0, 280);

    await env.DB.prepare(
      `INSERT INTO sprints (
        sprint_id, repo, name, spec_summary, kickoff_source, status,
        contract_branch, contract_base_sha, total_story_points, completed_story_points,
        started_at_ms, target_end_ms, closed_at_ms
      ) VALUES (?, ?, ?, ?, 'github_issue', 'kickoff', NULL, NULL, 0, 0, ?, NULL, NULL)
      ON CONFLICT(sprint_id) DO UPDATE SET
        name = excluded.name,
        spec_summary = excluded.spec_summary`
    )
      .bind(sprintId, repo, data.issue.title, specSummary, now)
      .run();

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    await stub.fetch("https://do.internal/internal/sprints/kickoff", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
      body: JSON.stringify({
        repo,
        sprint_id: sprintId,
        name: data.issue.title,
        spec_markdown: specMarkdown,
        kickoff_source: "github_issue",
        issue_number: data.issue.number,
      }),
    });

    await writeAuditEvent(
      env.DB,
      repo,
      "SPRINT_KICKOFF",
      "@monitor",
      `Kickoff sprint ${sprintId} from GitHub issue #${data.issue.number}`,
      now
    );

    actionsTaken.push(`sprint_kickoff:${sprintId}`);
    return { ok: true, event, actions_taken: actionsTaken };
  }

  if (event === "pull_request") {
    const parsed = WebhookPullRequestEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, message: "Invalid pull_request webhook payload" };
    }
    const data = parsed.data;
    const repo = data.repository.full_name;
    const pr = data.pull_request;
    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));

    const changedFiles =
      data.changed_files ??
      (data.action === "opened" || data.action === "synchronize"
        ? await fetchPrChangedFilesIfPossible(
            env,
            repo,
            pr.number,
            data.installation?.id,
            fetchImpl
          )
        : []);

    if (data.action === "closed" && pr.merged) {
      const doRes = await stub.fetch(
        "https://do.internal/internal/github/task-merged",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
          body: JSON.stringify({
            pr_number: pr.number,
            branch: pr.head.ref,
            merge_sha: pr.merge_commit_sha ?? pr.head.sha,
            default_branch: pr.base.ref || data.repository.default_branch,
            changed_files: changedFiles,
          }),
        }
      );
      if (doRes.ok) {
        const finalized = (await doRes.json()) as DoTaskMergedResult;
        if (!finalized.already_merged) {
          await persistMergedTaskToD1(env.DB, finalized);
          actionsTaken.push(
            `task_merged:pr#${pr.number}`,
            ...finalized.unblocked_task_ids.map((id) => `task_unblocked:${id}`)
          );
          if (finalized.all_tasks_merged) {
            actionsTaken.push("sprint_auto_closed:retro_snapshot");
          }
        }
      }
      return { ok: true, event, actions_taken: actionsTaken };
    }

    const doRes = await stub.fetch(
      "https://do.internal/internal/github/pull-request",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
        body: JSON.stringify({
          action: data.action,
          pr_number: pr.number,
          pr_url: pr.html_url ?? "",
          title: pr.title,
          body: pr.body ?? "",
          branch: pr.head.ref,
          head_sha: pr.head.sha,
          base_branch: pr.base.ref,
          author_login: pr.user?.login ?? "",
          changed_files: changedFiles,
        }),
      }
    );
    if (doRes.ok) {
      const info = (await doRes.json()) as { reviewer_handle?: string | null };
      actionsTaken.push(`pr_${data.action}:#${pr.number}`);
      if (info.reviewer_handle) {
        actionsTaken.push(`reviewer_assigned:${info.reviewer_handle}`);
      }
    }
    return { ok: true, event, actions_taken: actionsTaken };
  }

  if (event === "check_suite") {
    const parsed = WebhookCheckSuiteEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, message: "Invalid check_suite webhook payload" };
    }
    const data = parsed.data;
    const repo = data.repository.full_name;
    const cs = data.check_suite;
    if (data.action !== "completed") {
      return { ok: true, event, actions_taken: ["ignored_non_completed_check_suite"] };
    }

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    const prNumber = cs.pull_requests[0]?.number ?? null;
    const branch = cs.head_branch ?? cs.pull_requests[0]?.head?.ref ?? null;

    const doRes = await stub.fetch(
      "https://do.internal/internal/github/check-suite",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
        body: JSON.stringify({
          pr_number: prNumber,
          branch,
          head_sha: cs.head_sha,
          conclusion: cs.conclusion ?? "neutral",
        }),
      }
    );
    if (doRes.ok) {
      const candidate = (await doRes.json()) as DoMergeCandidate;
      actionsTaken.push(`ci_${cs.conclusion ?? "neutral"}`);
      if (candidate.ci_rollback_triggered) {
        actionsTaken.push(`ci_retry_rollback:${candidate.task_id ?? prNumber ?? "unknown"}`);
      } else if (
        candidate.merge_decision === "squash_merge" &&
        candidate.pr_number
      ) {
        const merged = await executeAutonomousSquashMerge(
          env,
          repo,
          {
            pr_number: candidate.pr_number,
            task_id: candidate.task_id,
            title: candidate.title,
            default_branch:
              candidate.default_branch ?? data.repository.default_branch,
            changed_files: candidate.changed_files,
          },
          data.installation?.id,
          fetchImpl
        );
        if (merged.halted) {
          actionsTaken.push("merge_halted:SWARM_HALTED");
        } else if (merged.merged) {
          actionsTaken.push(
            `auto_squash_merged:pr#${candidate.pr_number}`,
            ...merged.unblocked_task_ids.map((id) => `task_unblocked:${id}`)
          );
          if (merged.sprint_closed) {
            actionsTaken.push("sprint_auto_closed:retro_snapshot");
          }
        } else if (merged.error) {
          actionsTaken.push(`auto_merge_error:${merged.error}`);
        }
      }
    }
    return { ok: true, event, actions_taken: actionsTaken };
  }

  if (event === "pull_request_review") {
    const parsed = WebhookPullRequestReviewEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        message: "Invalid pull_request_review webhook payload",
      };
    }
    const data = parsed.data;
    const repo = data.repository.full_name;
    if (data.action !== "submitted") {
      return { ok: true, event, actions_taken: ["ignored_non_submitted_review"] };
    }

    const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
    const doRes = await stub.fetch(
      "https://do.internal/internal/github/pull-request-review",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
        body: JSON.stringify({
          pr_number: data.pull_request.number,
          branch: data.pull_request.head.ref,
          state: data.review.state.toLowerCase(),
          reviewer_login: data.review.user?.login ?? "",
          review_body: data.review.body ?? "",
        }),
      }
    );

    if (doRes.ok) {
      const candidate = (await doRes.json()) as DoMergeCandidate;
      actionsTaken.push(
        `review_${data.review.state.toLowerCase()}:pr#${data.pull_request.number}`
      );
      if (candidate.merge_decision === "squash_merge" && candidate.pr_number) {
        const merged = await executeAutonomousSquashMerge(
          env,
          repo,
          {
            pr_number: candidate.pr_number,
            task_id: candidate.task_id,
            title: candidate.title,
            default_branch:
              candidate.default_branch ?? data.repository.default_branch,
            changed_files: candidate.changed_files,
          },
          data.installation?.id,
          fetchImpl
        );
        if (merged.halted) {
          actionsTaken.push("merge_halted:SWARM_HALTED");
        } else if (merged.merged) {
          actionsTaken.push(
            `auto_squash_merged:pr#${candidate.pr_number}`,
            ...merged.unblocked_task_ids.map((id) => `task_unblocked:${id}`)
          );
          if (merged.sprint_closed) {
            actionsTaken.push("sprint_auto_closed:retro_snapshot");
          }
        } else if (merged.error) {
          actionsTaken.push(`auto_merge_error:${merged.error}`);
        }
      }
    }
    return { ok: true, event, actions_taken: actionsTaken };
  }

  if (event === "push") {
    const parsed = WebhookPushEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return { ok: false, status: 400, message: "Invalid push webhook payload" };
    }
    const data = parsed.data;
    const repo = data.repository.full_name;
    const defaultBranch = data.repository.default_branch || "main";
    if (data.ref === `refs/heads/${defaultBranch}`) {
      const changed = new Set<string>();
      for (const c of data.commits) {
        for (const f of c.added ?? []) changed.add(f);
        for (const f of c.modified ?? []) changed.add(f);
        for (const f of c.removed ?? []) changed.add(f);
      }
      const stub = env.SPRINT_ROOM.get(env.SPRINT_ROOM.idFromName(repo));
      await stub.fetch("https://do.internal/internal/github/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mesh-Repo": repo },
        body: JSON.stringify({
          default_branch: defaultBranch,
          head_sha: data.after,
          previous_sha: data.before ?? null,
          changed_files: [...changed],
        }),
      });
      actionsTaken.push(`merge_ripple:${data.after.slice(0, 7)}`);
    } else {
      actionsTaken.push(`ignored_non_default_push:${data.ref}`);
    }
    return { ok: true, event, actions_taken: actionsTaken };
  }

  return { ok: true, event, actions_taken: [`ignored_event:${event}`] };
}
