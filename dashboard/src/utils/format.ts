import type { AgentRuntime, ModelFamily, SwarmHandle } from '../types/protocol';

/**
 * Deterministic formatting helpers for MeshHQ V2 tabular telemetry.
 */

export function formatTtlSeconds(expiresAtMs: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
  if (remainingSec <= 0) return '00s';
  if (remainingSec < 60) return `${String(remainingSec).padStart(2, '0')}s`;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

export function formatDurationMs(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatElapsedSince(startMs: number | undefined, nowMs: number): string {
  if (!startMs) return '--:--';
  const elapsedSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hrs = Math.floor(elapsedSec / 3600);
  const mins = Math.floor((elapsedSec % 3600) / 60);
  const secs = elapsedSec % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  return `${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}

export function formatRelativeTime(tsMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function formatCompactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '-------';
  return sha.slice(0, 7);
}

export function formatRuntimeLabel(runtime: AgentRuntime): string {
  switch (runtime) {
    case 'claude_code':
      return 'Claude Code';
    case 'codex':
      return 'OpenAI Codex';
    case 'chatgpt':
      return 'ChatGPT / Codex';
    case 'antigravity':
      return 'Antigravity';
  }
}

export function formatModelFamilyLabel(family: ModelFamily): string {
  switch (family) {
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'google':
      return 'Google';
  }
}

export function shortRefLabel(ref: string): string {
  if (ref === 'main' || ref === 'master') return ref;
  const prefix = 'refs/mesh/wip/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

export function handleTokenColor(
  handle: SwarmHandle,
): 'orange' | 'blue' | 'teal' | 'gray' {
  switch (handle) {
    case '@builder-a':
      return 'orange';
    case '@builder-b':
      return 'blue';
    case '@verifier':
      return 'teal';
    case '@monitor':
      return 'gray';
  }
}
