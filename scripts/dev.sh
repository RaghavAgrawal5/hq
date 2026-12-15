#!/usr/bin/env bash
# Start the full MeshHQ V2 3-tier local development stack (macOS / Linux / WSL2):
#   1) Cloudflare Edge Worker + SQLite SprintRoomDO/@monitor & D1 (wrangler dev on :8787)
#   2) Go local mesh-daemon (8-tool MCP Streamable HTTP on :4789 + Unix Domain Socket IPC)
#   3) 100% Read-Only Meta Astryx Observability Console SPA (Vite dev server on :5173)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EDGE_DIR="${REPO_ROOT}/edge"
DAEMON_DIR="${REPO_ROOT}/daemon"
DASHBOARD_DIR="${REPO_ROOT}/dashboard"

D1_DATABASE_NAME="${D1_DATABASE_NAME:-meshhq-db}"
EDGE_PORT="${EDGE_PORT:-8787}"
MCP_ADDR="${MESHHQ_MCP_ADDR:-127.0.0.1:4789}"

PIDS=()
cleanup() {
  echo ""
  echo "[MeshHQ] Shutting down local dev stack..."
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT INT TERM

echo "[MeshHQ] Starting local development stack from ${REPO_ROOT}"

# 1. Edge: install deps, apply local D1 migrations, start wrangler dev
if [[ -f "${EDGE_DIR}/package.json" ]]; then
  (cd "${EDGE_DIR}" && [[ -d node_modules ]] || npm install)
  (cd "${EDGE_DIR}" && npx wrangler d1 migrations apply "${D1_DATABASE_NAME}" --local || true)
  echo "[MeshHQ] Launching Edge Worker (wrangler dev --port ${EDGE_PORT})..."
  (cd "${EDGE_DIR}" && npx wrangler dev --port "${EDGE_PORT}") &
  PIDS+=($!)
  sleep 2
fi

# 2. Daemon: build CGO_ENABLED=0 binary & start mesh-daemon run
if [[ -f "${DAEMON_DIR}/go.mod" ]]; then
  echo "[MeshHQ] Building mesh-daemon (CGO_ENABLED=0)..."
  mkdir -p "${DAEMON_DIR}/bin"
  (cd "${DAEMON_DIR}" && CGO_ENABLED=0 go build -o "${DAEMON_DIR}/bin/mesh-daemon" ./cmd/mesh-daemon)
  echo "[MeshHQ] Launching mesh-daemon run (MCP: http://${MCP_ADDR}/mcp)..."
  (cd "${REPO_ROOT}" && MESHHQ_EDGE_URL="http://127.0.0.1:${EDGE_PORT}" MESHHQ_MCP_ADDR="${MCP_ADDR}" "${DAEMON_DIR}/bin/mesh-daemon" run) &
  PIDS+=($!)
fi

# 3. Dashboard: install deps & start Vite dev server
if [[ -f "${DASHBOARD_DIR}/package.json" ]]; then
  (cd "${DASHBOARD_DIR}" && [[ -d node_modules ]] || npm install)
  echo "[MeshHQ] Launching Dashboard SPA (http://localhost:5173)..."
  cd "${DASHBOARD_DIR}"
  npm run dev
else
  wait
fi
