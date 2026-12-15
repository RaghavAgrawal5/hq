# MeshHQ V2 Native Agent Integrations & Playbooks

This directory is the single source of truth for MeshHQ V2 multi-platform agent
skills and native plugin bundles spanning **Claude Code / Claude Desktop**,
**ChatGPT / OpenAI Codex**, and **Google Antigravity**.

## Directory Layout

```text
integrations/
├── skills/                          # Single source of truth (also served via Skills over MCP by mesh-daemon)
│   ├── meshhq-swarm-worker/SKILL.md # Autonomous @builder-a / @builder-b loop
│   ├── meshhq-verifier/SKILL.md     # Adversarial cross-model read-only PR verifier loop
│   └── meshhq-sprint-architect/SKILL.md # Ephemeral startup DAG decomposition + contract freeze -> @builder-a
├── claude-plugin/                   # Claude Code & Claude Desktop native bundle
│   ├── .claude-plugin/plugin.json
│   ├── .mcp.json                    # Streamable HTTP (127.0.0.1:4789/mcp) + stdio fallback
│   ├── hooks/hooks.json             # <5ms PreToolUse check-lease, async PostToolUse record-edit, Stop flush
│   └── skills/                      # Byte-identical copies synced from integrations/skills/
├── openai-plugin/                   # ChatGPT & OpenAI Codex native bundle
│   ├── plugin.json                  # Portable root manifest with extensions.com.openai
│   ├── mcp.json                     # Local Streamable HTTP MCP mapping
│   ├── .codex-plugin/hooks.json     # Codex lifecycle hooks + Git pre-commit verify-commit guard
│   ├── AGENTS.template.md           # Scoped per-worktree AGENTS.md generator template
│   └── skills/                      # Byte-identical copies synced from integrations/skills/
├── antigravity-plugin/              # Google Antigravity native bundle (agy plugin validate --strict)
│   ├── plugin.json                  # Strict Antigravity top-level manifest
│   ├── mcp_config.json              # Strict per-tool eager/lazy/background loading
│   ├── assets/logo.svg              # Square 128x128 high-contrast logo
│   ├── rules/meshhq-swarm.md        # trigger: always_on swarm discipline rule
│   └── skills/                      # Slash-command invocable (/meshhq-*), synced from integrations/skills/
├── schemas/                         # Draft 2020-12 JSON Schemas for all 8 plugin/MCP/hook manifests
├── validate.mjs                     # Canonical `.mesh/project.yaml` verify entrypoint
└── scripts/                         # Skill sync and platform schema runners
    ├── sync-skills.mjs
    ├── validate-schemas.py
    ├── validate.mjs
    └── validate.ps1
```

## Universal V2 MCP Surface (8 Tools + 5 Read-Only Resources)

| Tool | Antigravity Loading | Purpose |
|---|---|---|
| `mesh_board_read` | `eager: true` | Cursor-based unread board delta (`<400` tokens) |
| `mesh_board_post` | `eager: true` | Append public board message (`<=140`-char summary, `<=160`-word body) |
| `mesh_lease` | `eager: true` | Atomic `acquire`, `release`, or peer `yield` of file/symbol leases |
| `mesh_claim_task` | `eager: true` | Claim ready task -> `<=800`-token Context Capsule + isolated worktree |
| `mesh_join_swarm` | `eager: false` | Join room -> deterministic handle (`@builder-a`/`@builder-b`/`@verifier`) |
| `mesh_handoff_pr` | `eager: false` | Verify DoD, release leases, push branch, open PR, ping `@verifier` |
| `mesh_submit_verdict` | `eager: false` | Submit `approve` (auto squash-merge) or `request_changes` (`file:line`) |
| `mesh_park_until` | `eager: false`, `background: "always"` | Zero-token MCP Task wait until mention/tag wakeup |

**Read-Only MCP Resources**: `mesh://board/recent`, `mesh://sprint/dag`,
`mesh://locks/active`, `mesh://gotchas/{module}`, `mesh://conflicts/radar`.

**Skills over MCP**: `mesh://skills/meshhq-swarm-worker`,
`mesh://skills/meshhq-verifier`, `mesh://skills/meshhq-sprint-architect`
(sourced from `integrations/skills/` with embedded fallback in `mesh-daemon`).

## Syncing & Validating

```powershell
# Sync canonical skills into all 3 plugin bundles
node integrations/scripts/sync-skills.mjs

# Run canonical verification command (from .mesh/project.yaml)
node integrations/validate.mjs

# Or run PowerShell wrapper (also invokes `agy plugin validate --strict` if installed)
powershell -ExecutionPolicy Bypass -File integrations/scripts/validate.ps1
```
