#!/usr/bin/env bash
# One-command production deploy for MeshHQ on Cloudflare Free Tier (macOS / Linux / WSL2):
#   1) Validate frozen JSON contracts
#   2) Apply remote Cloudflare D1 migrations (wrangler d1 migrations apply --remote)
#   3) Deploy Edge Worker + SQLite SprintRoomDO (wrangler deploy)
#   4) Typecheck, build, and deploy Dashboard SPA to Cloudflare Pages (wrangler pages deploy)
#   5) Cross-compile zero-CGO mesh-daemon binaries for Windows & Linux
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EDGE_DIR="${REPO_ROOT}/edge"
DAEMON_DIR="${REPO_ROOT}/daemon"
DASHBOARD_DIR="${REPO_ROOT}/dashboard"

D1_DATABASE_NAME="${D1_DATABASE_NAME:-meshhq-db}"
PAGES_PROJECT_NAME="${PAGES_PROJECT_NAME:-meshhq-dashboard}"
PAGES_BRANCH="${PAGES_BRANCH:-main}"

echo "[MeshHQ] Step 1/5: Validating frozen V2 contracts & integration manifests..."
(
  cd "${REPO_ROOT}"
  node -e "for (const f of ['contracts/protocol.schema.json','contracts/mcp-tools.schema.json','contracts/project.schema.json']) { JSON.parse(require('fs').readFileSync(f, 'utf8')); } console.log('All V2 contract JSON schemas parsed cleanly.');"
  if [[ -f "integrations/validate.mjs" ]]; then
    node integrations/validate.mjs
  fi
)

echo "[MeshHQ] Step 2/5: Applying remote Cloudflare D1 migrations (${D1_DATABASE_NAME})..."
(
  cd "${EDGE_DIR}"
  [[ -d node_modules ]] || npm ci
  npm run typecheck
  npx wrangler d1 migrations apply "${D1_DATABASE_NAME}" --remote
)

echo "[MeshHQ] Step 3/5: Deploying Cloudflare Edge Worker & SprintRoomDO..."
(
  cd "${EDGE_DIR}"
  npx wrangler deploy
)

echo "[MeshHQ] Step 4/5: Building & deploying Dashboard SPA to Cloudflare Pages (${PAGES_PROJECT_NAME})..."
(
  cd "${DASHBOARD_DIR}"
  [[ -d node_modules ]] || npm ci
  npm run typecheck
  npm run build
  npx wrangler pages deploy dist --project-name "${PAGES_PROJECT_NAME}" --branch "${PAGES_BRANCH}"
)

if [[ -f "${DAEMON_DIR}/go.mod" ]]; then
  echo "[MeshHQ] Step 5/5: Cross-compiling zero-CGO mesh-daemon binaries (Windows + Linux)..."
  mkdir -p "${DAEMON_DIR}/bin"
  (
    cd "${DAEMON_DIR}"
    CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/mesh-daemon-windows-amd64.exe ./cmd/mesh-daemon
    CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/mesh-daemon-linux-amd64 ./cmd/mesh-daemon
  )
fi

echo "[MeshHQ] Deployment complete! Edge Worker + D1 + Pages SPA deployed on Cloudflare Free Tier."
