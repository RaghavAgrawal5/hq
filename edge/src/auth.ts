import {
  AgentRuntime,
  DaemonJwtClaims,
  DaemonJwtClaimsSchema,
  DaemonJwtHeaderSchema,
  Env,
  SessionClaims,
  SessionClaimsSchema,
} from "./types";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export const SESSION_COOKIE_NAME = "meshhq_session";
export const OAUTH_STATE_COOKIE_NAME = "meshhq_oauth_state";
export const MAX_JWT_TTL_SECONDS = 900; // Hard security invariant: <= 15 min
export const MAX_CLOCK_SKEW_SECONDS = 30;
export const DEVICE_CODE_TTL_MS = 600_000; // 10 minutes
export const DEVICE_POLL_INTERVAL_SECONDS = 5;

export type AuthPrincipal =
  | { kind: "observer"; user: SessionClaims }
  | { kind: "agent"; claims: DaemonJwtClaims }
  | { kind: "dev_bypass"; user: SessionClaims };

// ============================================================================
// Base64url & Constant-Time Helpers (pure Workers Web APIs)
// ============================================================================

export function base64UrlEncode(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(TEXT_ENCODER.encode(JSON.stringify(value)));
}

export function base64UrlDecode(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function constantTimeEqualString(a: string, b: string): boolean {
  return constantTimeEqual(TEXT_ENCODER.encode(a), TEXT_ENCODER.encode(b));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ============================================================================
// Read-Only Browser Session Cookie (`meshhq_session`, HMAC-SHA256)
// ============================================================================

async function importHmacKey(
  secret: string,
  usages: ("sign" | "verify")[]
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages
  );
}

export async function signHmacToken(
  payload: unknown,
  secret: string
): Promise<string> {
  const payloadB64 = base64UrlEncodeJson(payload);
  const key = await importHmacKey(secret, ["sign"]);
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    TEXT_ENCODER.encode(payloadB64)
  );
  return `${payloadB64}.${base64UrlEncode(sigBuf)}`;
}

async function verifyHmacTokenRaw(
  token: string,
  secret: string
): Promise<unknown | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const providedSig = base64UrlDecode(sigB64);
  if (!providedSig) return null;

  const key = await importHmacKey(secret, ["sign"]);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(payloadB64))
  );
  if (!constantTimeEqual(providedSig, expectedSig)) return null;

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) return null;

  try {
    return JSON.parse(TEXT_DECODER.decode(payloadBytes)) as unknown;
  } catch {
    return null;
  }
}

export async function signSessionCookie(
  claims: SessionClaims,
  secret: string
): Promise<string> {
  return signHmacToken(claims, secret);
}

export async function verifySessionCookie(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<SessionClaims | null> {
  const raw = await verifyHmacTokenRaw(token, secret);
  if (!raw) return null;
  const parsed = SessionClaimsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const claims = parsed.data;
  if (claims.exp <= nowSec - MAX_CLOCK_SKEW_SECONDS) return null;
  if (claims.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) return null;
  return claims;
}

// ============================================================================
// Cookie Utilities & GitHub OAuth Web Flow
// ============================================================================

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) {
      out[name] = decodeURIComponent(val);
    }
  }
  return out;
}

export function buildSetCookieHeader(
  name: string,
  value: string,
  options: {
    maxAge: number;
    secure: boolean;
    httpOnly?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    path?: string;
  }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? "/"}`,
    `SameSite=${options.sameSite ?? "Lax"}`,
    `Max-Age=${options.maxAge}`,
  ];
  if (options.httpOnly !== false) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function isHttpsRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveSessionCookieSameSite(
  env: Pick<Env, "DASHBOARD_ORIGIN" | "WORKER_ORIGIN">,
  requestUrl: string,
  secure: boolean
): "None" | "Lax" {
  if (!secure) return "Lax";
  try {
    const dashboardHost = new URL(
      env.DASHBOARD_ORIGIN || "http://localhost:5173"
    ).host.toLowerCase();
    const workerHost = new URL(
      env.WORKER_ORIGIN || requestUrl
    ).host.toLowerCase();
    return dashboardHost !== workerHost ? "None" : "Lax";
  } catch {
    return "Lax";
  }
}

export function buildGitHubOAuthAuthorizeUrl(env: Env, state: string): string {
  const oauthBase = (env.GITHUB_OAUTH_BASE || "https://github.com").replace(/\/+$/, "");
  const workerOrigin = (env.WORKER_ORIGIN || "http://localhost:8787").replace(/\/+$/, "");
  const url = new URL(`${oauthBase}/login/oauth/authorize`);
  url.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID ?? "");
  url.searchParams.set("redirect_uri", `${workerOrigin}/auth/github/callback`);
  url.searchParams.set("scope", "read:user");
  url.searchParams.set("state", state);
  return url.toString();
}

export interface GitHubOAuthUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
}

export async function exchangeGitHubOAuthCode(
  env: Env,
  code: string,
  fetchImpl: typeof fetch = fetch
): Promise<GitHubOAuthUser> {
  const oauthBase = (env.GITHUB_OAUTH_BASE || "https://github.com").replace(/\/+$/, "");
  const apiBase = (env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
  const workerOrigin = (env.WORKER_ORIGIN || "http://localhost:8787").replace(/\/+$/, "");

  const tokenRes = await fetchImpl(`${oauthBase}/login/oauth/access_token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "MeshHQ-Edge/2.0",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID ?? "",
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET ?? "",
      code,
      redirect_uri: `${workerOrigin}/auth/github/callback`,
    }),
  });

  if (!tokenRes.ok) {
    throw new Error(`GitHub OAuth token exchange failed (${tokenRes.status})`);
  }

  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenJson.access_token) {
    throw new Error(
      `GitHub OAuth error: ${tokenJson.error_description ?? tokenJson.error ?? "missing access_token"}`
    );
  }

  const userRes = await fetchImpl(`${apiBase}/user`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokenJson.access_token}`,
      "User-Agent": "MeshHQ-Edge/2.0",
    },
  });
  if (!userRes.ok) {
    throw new Error(`GitHub user lookup failed (${userRes.status})`);
  }

  const user = (await userRes.json()) as Partial<GitHubOAuthUser>;
  if (typeof user.id !== "number" || typeof user.login !== "string") {
    throw new Error("GitHub user response missing id or login");
  }

  return {
    id: user.id,
    login: user.login,
    name: typeof user.name === "string" ? user.name : user.login,
    avatar_url: typeof user.avatar_url === "string" ? user.avatar_url : "",
  };
}

// ============================================================================
// Ed25519 Web Crypto API (Standard "Ed25519" with NODE-ED25519 fallback)
// ============================================================================

interface ImportedEd25519Key {
  key: CryptoKey;
  verifyAlgo: { name: string };
}

export async function importEd25519PublicKey(
  pubkeyBase64Url: string
): Promise<ImportedEd25519Key | null> {
  const rawBytes = base64UrlDecode(pubkeyBase64Url);
  if (!rawBytes || rawBytes.length !== 32) return null;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      rawBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return { key, verifyAlgo: { name: "Ed25519" } };
  } catch {
    try {
      const key = await crypto.subtle.importKey(
        "raw",
        rawBytes,
        { name: "NODE-ED25519", namedCurve: "NODE-ED25519" },
        false,
        ["verify"]
      );
      return { key, verifyAlgo: { name: "NODE-ED25519" } };
    } catch {
      return null;
    }
  }
}

export async function generateEd25519Keypair(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeyBase64Url: string;
}> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer
  );
  return {
    publicKey: kp.publicKey,
    privateKey: kp.privateKey,
    publicKeyBase64Url: base64UrlEncode(rawPub),
  };
}

export async function signDaemonEd25519Jwt(
  claims: DaemonJwtClaims,
  privateKey: CryptoKey
): Promise<string> {
  const header = {
    alg: "EdDSA",
    typ: "JWT",
    kid: claims.device_id,
  };
  const headerB64 = base64UrlEncodeJson(header);
  const payloadB64 = base64UrlEncodeJson(claims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBuf = await crypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    TEXT_ENCODER.encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(sigBuf)}`;
}

export async function verifyDaemonJwt(
  token: string,
  db: D1Database,
  expectedRepo?: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{ valid: true; claims: DaemonJwtClaims } | { valid: false; reason: string }> {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "malformed_jwt" };
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    return { valid: false, reason: "malformed_jwt" };
  }

  const headerBytes = base64UrlDecode(headerB64);
  const payloadBytes = base64UrlDecode(payloadB64);
  const sigBytes = base64UrlDecode(sigB64);
  if (!headerBytes || !payloadBytes || !sigBytes || sigBytes.length !== 64) {
    return { valid: false, reason: "invalid_jwt_encoding" };
  }

  let headerJson: unknown;
  let payloadJson: unknown;
  try {
    headerJson = JSON.parse(TEXT_DECODER.decode(headerBytes));
    payloadJson = JSON.parse(TEXT_DECODER.decode(payloadBytes));
  } catch {
    return { valid: false, reason: "invalid_jwt_json" };
  }

  const parsedHeader = DaemonJwtHeaderSchema.safeParse(headerJson);
  if (!parsedHeader.success) return { valid: false, reason: "invalid_jwt_header" };
  const parsedClaims = DaemonJwtClaimsSchema.safeParse(payloadJson);
  if (!parsedClaims.success) return { valid: false, reason: "invalid_jwt_claims" };

  const header = parsedHeader.data;
  const claims = parsedClaims.data;

  if (header.kid !== claims.device_id) {
    return { valid: false, reason: "kid_device_id_mismatch" };
  }
  if (claims.exp <= claims.iat) {
    return { valid: false, reason: "invalid_exp_range" };
  }
  if (claims.exp - claims.iat > MAX_JWT_TTL_SECONDS) {
    return { valid: false, reason: "jwt_ttl_exceeds_900s" };
  }
  if (claims.exp <= nowSec - MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: "jwt_expired" };
  }
  if (claims.iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, reason: "jwt_not_yet_valid" };
  }
  if (expectedRepo && claims.repo !== expectedRepo) {
    return { valid: false, reason: "repo_scope_mismatch" };
  }

  const keyRow = await db
    .prepare(
      `SELECT device_id, repo, user_login, pubkey_ed25519 FROM device_keys WHERE device_id = ?`
    )
    .bind(claims.device_id)
    .first<{
      device_id: string;
      repo: string;
      user_login: string;
      pubkey_ed25519: string;
    }>();

  if (!keyRow) return { valid: false, reason: "unknown_device_key" };
  if (keyRow.repo !== claims.repo) {
    return { valid: false, reason: "device_not_authorized_for_repo" };
  }

  const imported = await importEd25519PublicKey(keyRow.pubkey_ed25519);
  if (!imported) return { valid: false, reason: "corrupt_registered_pubkey" };

  const signingInput = TEXT_ENCODER.encode(`${headerB64}.${payloadB64}`);
  const ok = await crypto.subtle.verify(
    imported.verifyAlgo,
    imported.key,
    sigBytes,
    signingInput
  );
  if (!ok) return { valid: false, reason: "invalid_ed25519_signature" };

  return { valid: true, claims };
}

// ============================================================================
// OAuth 2.0 Device Authorization Grant + Ed25519 Key Registration (D1)
// ============================================================================

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateUserCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += "-";
    out += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length]!;
  }
  return out;
}

function generateOpaqueToken(byteLen = 32): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function startDeviceAuthorization(
  db: D1Database,
  input: {
    device_id: string;
    pubkey_ed25519: string;
    repo: string;
    agent_runtime: AgentRuntime;
  },
  workerOrigin: string,
  nowMs = Date.now()
): Promise<
  | {
      ok: true;
      data: {
        device_code: string;
        user_code: string;
        verification_uri: string;
        verification_uri_complete: string;
        expires_in: number;
        interval: number;
      };
    }
  | { ok: false; reason: string }
> {
  const imported = await importEd25519PublicKey(input.pubkey_ed25519);
  if (!imported) {
    return {
      ok: false,
      reason: "pubkey_ed25519 must be a valid base64url-encoded 32-byte Ed25519 public key",
    };
  }

  const deviceCode = generateOpaqueToken(32);
  const userCode = generateUserCode();
  const expiresAtMs = nowMs + DEVICE_CODE_TTL_MS;

  await db
    .prepare(
      `INSERT INTO device_auth_codes
       (device_code, user_code, device_id, repo, pubkey_ed25519, agent_runtime, status, approved_by, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
    )
    .bind(
      deviceCode,
      userCode,
      input.device_id,
      input.repo,
      input.pubkey_ed25519,
      input.agent_runtime,
      expiresAtMs,
      nowMs
    )
    .run();

  const base = workerOrigin.replace(/\/+$/, "");
  const verificationUri = `${base}/auth/device`;
  return {
    ok: true,
    data: {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
      expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
      interval: DEVICE_POLL_INTERVAL_SECONDS,
    },
  };
}

export interface DeviceAuthLookupRecord {
  user_code: string;
  device_id: string;
  repo: string;
  agent_runtime: string;
  status: string;
  approved_by: string | null;
  expires_at_ms: number;
  created_at_ms: number;
  expired: boolean;
}

export async function lookupDeviceAuthorizationByUserCode(
  db: D1Database,
  userCode: string,
  nowMs = Date.now()
): Promise<DeviceAuthLookupRecord | null> {
  const normalizedCode = userCode.trim().toUpperCase();
  if (!normalizedCode) return null;
  const row = await db
    .prepare(
      `SELECT user_code, device_id, repo, agent_runtime, status, approved_by, expires_at_ms, created_at_ms
       FROM device_auth_codes WHERE user_code = ?`
    )
    .bind(normalizedCode)
    .first<{
      user_code: string;
      device_id: string;
      repo: string;
      agent_runtime: string;
      status: string;
      approved_by: string | null;
      expires_at_ms: number;
      created_at_ms: number;
    }>();

  if (!row) return null;
  return {
    ...row,
    expired: row.expires_at_ms <= nowMs,
  };
}

export async function approveDeviceAuthorization(
  db: D1Database,
  userCode: string,
  approve: boolean,
  approverLogin: string,
  nowMs = Date.now()
): Promise<
  | {
      ok: true;
      approved: boolean;
      device_id: string;
      repo: string;
      approved_by: string;
    }
  | { ok: false; status: 404 | 410 | 409; message: string }
> {
  const normalizedCode = userCode.trim().toUpperCase();
  const row = await db
    .prepare(
      `SELECT device_code, user_code, device_id, repo, pubkey_ed25519, agent_runtime, status, expires_at_ms
       FROM device_auth_codes WHERE user_code = ?`
    )
    .bind(normalizedCode)
    .first<{
      device_code: string;
      user_code: string;
      device_id: string;
      repo: string;
      pubkey_ed25519: string;
      agent_runtime: string;
      status: string;
      expires_at_ms: number;
    }>();

  if (!row) return { ok: false, status: 404, message: "Unknown user_code" };
  if (row.expires_at_ms <= nowMs) {
    return { ok: false, status: 410, message: "Device authorization code has expired" };
  }
  if (row.status !== "pending") {
    return {
      ok: false,
      status: 409,
      message: `Device authorization code already ${row.status}`,
    };
  }

  const approvedBy = approverLogin.startsWith("human:")
    ? approverLogin
    : `human:${approverLogin}`;
  const newStatus = approve ? "approved" : "denied";

  await db
    .prepare(`UPDATE device_auth_codes SET status = ?, approved_by = ? WHERE device_code = ?`)
    .bind(newStatus, approvedBy, row.device_code)
    .run();

  if (approve) {
    const cleanLogin = approvedBy.replace(/^human:/, "");
    await db
      .prepare(
        `INSERT INTO device_keys (device_id, repo, user_login, pubkey_ed25519, agent_runtime, created_at_ms, last_used_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           repo = excluded.repo,
           user_login = excluded.user_login,
           pubkey_ed25519 = excluded.pubkey_ed25519,
           agent_runtime = excluded.agent_runtime,
           last_used_ms = excluded.last_used_ms`
      )
      .bind(
        row.device_id,
        row.repo,
        cleanLogin,
        row.pubkey_ed25519,
        row.agent_runtime,
        nowMs,
        nowMs
      )
      .run();
  }

  return {
    ok: true,
    approved: approve,
    device_id: row.device_id,
    repo: row.repo,
    approved_by: approvedBy,
  };
}

export async function pollDeviceAuthorization(
  db: D1Database,
  deviceCode: string,
  workerOrigin: string,
  nowMs = Date.now()
): Promise<
  | {
      httpStatus: 200;
      body: {
        status: "approved";
        device_id: string;
        repo: string;
        user_login: string;
        pubkey_registered: true;
        ws_url: string;
      };
    }
  | { httpStatus: 202; body: { status: "authorization_pending"; interval: number } }
  | { httpStatus: 403; body: { status: "access_denied" } }
  | { httpStatus: 410; body: { status: "expired_token" } }
> {
  const row = await db
    .prepare(
      `SELECT device_code, device_id, repo, status, approved_by, expires_at_ms
       FROM device_auth_codes WHERE device_code = ?`
    )
    .bind(deviceCode)
    .first<{
      device_code: string;
      device_id: string;
      repo: string;
      status: string;
      approved_by: string | null;
      expires_at_ms: number;
    }>();

  if (!row || row.expires_at_ms <= nowMs) {
    return { httpStatus: 410, body: { status: "expired_token" } };
  }
  if (row.status === "pending") {
    return {
      httpStatus: 202,
      body: { status: "authorization_pending", interval: DEVICE_POLL_INTERVAL_SECONDS },
    };
  }
  if (row.status === "denied") {
    return { httpStatus: 403, body: { status: "access_denied" } };
  }

  const wsBase = workerOrigin
    .replace(/\/+$/, "")
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  const userLogin = (row.approved_by ?? "human:observer").replace(/^human:/, "");

  return {
    httpStatus: 200,
    body: {
      status: "approved",
      device_id: row.device_id,
      repo: row.repo,
      user_login: userLogin,
      pubkey_registered: true,
      ws_url: `${wsBase}/ws/${row.repo}`,
    },
  };
}

// ============================================================================
// Unified Request Authentication (Observer Cookie, Ed25519 JWT, Dev Bypass)
// ============================================================================

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  try {
    const url = new URL(request.url);
    const qToken = url.searchParams.get("token");
    if (qToken && qToken.trim()) return qToken.trim();
  } catch {
    // ignore malformed URL
  }
  return null;
}

export async function authenticateRequest(
  request: Request,
  env: Env,
  expectedRepo?: string
): Promise<AuthPrincipal | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  const bearer = extractBearerToken(request);
  const devHeader = request.headers.get("X-Mesh-Dev-Token")?.trim() ?? null;

  // 1. Optional dev/test bypass token (ONLY active when MESHHQ_DEV_BYPASS_TOKEN is non-empty)
  if (env.MESHHQ_DEV_BYPASS_TOKEN && env.MESHHQ_DEV_BYPASS_TOKEN.length > 0) {
    const candidate = devHeader ?? bearer;
    if (candidate && constantTimeEqualString(candidate, env.MESHHQ_DEV_BYPASS_TOKEN)) {
      return {
        kind: "dev_bypass",
        user: {
          sub: "github:dev-observer",
          login: "dev-observer",
          name: "Dev Observer",
          avatar_url: "",
          role: "observer",
          iat: nowSec,
          exp: nowSec + 86400,
        },
      };
    }
  }

  // 2. Read-only Dashboard HMAC-signed session cookie (`meshhq_session`)
  if (env.SESSION_SECRET) {
    const cookies = parseCookies(request.headers.get("Cookie"));
    const sessionToken = cookies[SESSION_COOKIE_NAME];
    if (sessionToken) {
      const session = await verifySessionCookie(sessionToken, env.SESSION_SECRET, nowSec);
      if (session) {
        return { kind: "observer", user: session };
      }
    }
  }

  // 3. Daemon Ed25519 JWT (`Authorization: Bearer <jwt>` or `?token=<jwt>`)
  if (bearer) {
    const verified = await verifyDaemonJwt(bearer, env.DB, expectedRepo, nowSec);
    if (verified.valid) {
      return { kind: "agent", claims: verified.claims };
    }
  }

  return null;
}
