import { z } from 'zod';
import {
  AnalyticsResponseSchema,
  ApiErrorEnvelopeSchema,
  BoardReplayResponseSchema,
  GotchasResponseSchema,
  HealthResponseSchema,
  RepoSlugSchema,
  RoomSnapshotPayloadSchema,
  type AnalyticsResponse,
  type BoardMessageKind,
  type BoardReplayResponse,
  type GotchasResponse,
  type HealthResponse,
  type RoomSnapshotPayload,
  type Severity,
  type SwarmHandle,
} from '../types/protocol';

/**
 * MeshHQ V2 Strictly Read-Only Observer REST & WebSocket Client.
 * Every HTTP call is `GET`-only and every WebSocket connects strictly with `role=observer`.
 * Zero mutating endpoints exist in this client.
 */

export interface ObserverApiConfig {
  baseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
}

export class MeshObserverApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string | null;

  constructor(status: number, code: string, message: string, requestId?: string | null) {
    super(message);
    this.name = 'MeshObserverApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

function splitRepoSlug(repo: string): [string, string] {
  const parsed = RepoSlugSchema.parse(repo);
  const idx = parsed.indexOf('/');
  return [parsed.slice(0, idx), parsed.slice(idx + 1)];
}

function repoBasePath(repo: string): string {
  const [owner, name] = splitRepoSlug(repo);
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function normalizeBaseUrl(baseUrl?: string): string {
  if (!baseUrl) return '';
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
}

async function getJson<TOut>(
  path: string,
  responseSchema: z.ZodType<TOut, z.ZodTypeDef, unknown>,
  config: ObserverApiConfig = {},
): Promise<TOut> {
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const headers = new Headers();
  headers.set('Accept', 'application/json');
  if (config.authToken) {
    headers.set('Authorization', `Bearer ${config.authToken}`);
  }

  const url = `${normalizeBaseUrl(config.baseUrl)}${path}`;
  const res = await fetchFn(url, {
    method: 'GET',
    headers,
    credentials: 'include',
  });

  const text = await res.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new MeshObserverApiError(
        res.status,
        'INVALID_ENVELOPE',
        `Expected JSON response (HTTP ${res.status})`,
      );
    }
  }

  if (!res.ok) {
    const errParsed = ApiErrorEnvelopeSchema.safeParse(json);
    if (errParsed.success) {
      throw new MeshObserverApiError(
        res.status,
        errParsed.data.error.code,
        errParsed.data.error.message,
        errParsed.data.error.request_id,
      );
    }
    throw new MeshObserverApiError(res.status, 'INTERNAL_ERROR', `HTTP ${res.status}`);
  }

  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) {
    throw new MeshObserverApiError(
      502,
      'INVALID_ENVELOPE',
      `Read-only contract validation failed: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    );
  }
  return parsed.data;
}

export async function fetchHealth(config: ObserverApiConfig = {}): Promise<HealthResponse> {
  return getJson('/health', HealthResponseSchema, config);
}

export async function fetchRoomState(
  repo: string,
  config: ObserverApiConfig = {},
): Promise<RoomSnapshotPayload> {
  return getJson(`${repoBasePath(repo)}/state`, RoomSnapshotPayloadSchema, config);
}

export async function fetchBoardMessages(
  repo: string,
  params: {
    since_seq?: number;
    handle?: SwarmHandle;
    kind?: BoardMessageKind;
    thread_id?: string;
    limit?: number;
  } = {},
  config: ObserverApiConfig = {},
): Promise<BoardReplayResponse> {
  const sp = new URLSearchParams();
  if (params.since_seq !== undefined) sp.set('since_seq', String(params.since_seq));
  if (params.handle) sp.set('handle', params.handle);
  if (params.kind) sp.set('kind', params.kind);
  if (params.thread_id) sp.set('thread_id', params.thread_id);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  return getJson(`${repoBasePath(repo)}/board${qs}`, BoardReplayResponseSchema, config);
}

export async function fetchAnalytics(
  repo: string,
  sprintId?: string | null,
  config: ObserverApiConfig = {},
): Promise<AnalyticsResponse> {
  const qs = sprintId ? `?sprint_id=${encodeURIComponent(sprintId)}` : '';
  return getJson(`${repoBasePath(repo)}/analytics${qs}`, AnalyticsResponseSchema, config);
}

export async function fetchGotchas(
  repo: string,
  params: {
    scope?: string;
    q?: string;
    module?: string;
    severity?: Severity;
    limit?: number;
  } = {},
  config: ObserverApiConfig = {},
): Promise<GotchasResponse> {
  const sp = new URLSearchParams();
  if (params.scope) sp.set('scope', params.scope);
  if (params.q) sp.set('q', params.q);
  if (params.module) sp.set('module', params.module);
  if (params.severity) sp.set('severity', params.severity);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  return getJson(`${repoBasePath(repo)}/gotchas${qs}`, GotchasResponseSchema, config);
}

export function buildObserverWebSocketUrl(
  repo: string,
  baseUrl?: string,
  authToken?: string,
): string {
  const [owner, name] = splitRepoSlug(repo);
  const path = `/ws/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const params = new URLSearchParams({ role: 'observer' });
  if (authToken) {
    params.set('token', authToken);
  }

  if (baseUrl) {
    const trimmed = normalizeBaseUrl(baseUrl);
    if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
      return `${trimmed}${path}?${params.toString()}`;
    }
    if (trimmed.startsWith('https://')) {
      return `wss://${trimmed.slice('https://'.length)}${path}?${params.toString()}`;
    }
    if (trimmed.startsWith('http://')) {
      return `ws://${trimmed.slice('http://'.length)}${path}?${params.toString()}`;
    }
  }

  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${path}?${params.toString()}`;
  }
  return `ws://127.0.0.1:8787${path}?${params.toString()}`;
}
