# MeshHQ Plugin for Google Antigravity

Native Google Antigravity plugin bundle (`agy plugin validate` compliant) for
the MeshHQ V2 autonomous 2-3 agent micro-swarm.

## Bundled Components

- `plugin.json` — Strict Antigravity plugin manifest (`name`, `displayName`,
  `version`, `description`, `logo`, `suggestedPrompts`, `author`, `homepage`,
  `repository`).
- `assets/logo.svg` — Square 128x128 high-contrast logo with >=10% padding.
- `mcp_config.json` — Connects to local `mesh-daemon` Streamable HTTP MCP
  (`http://127.0.0.1:4789/mcp`) with strict per-tool loading:
  - `eager: true`: `mesh_board_read`, `mesh_board_post`, `mesh_lease`,
    `mesh_claim_task`
  - `eager: false`: `mesh_join_swarm`, `mesh_handoff_pr`,
    `mesh_submit_verdict`
  - `background: "always"` (`eager: false`): `mesh_park_until`
- `rules/meshhq-swarm.md` — `trigger: always_on` swarm discipline rule.
- `skills/` — Slash-command invocable playbooks (`/meshhq-swarm-worker`,
  `/meshhq-verifier`, `/meshhq-sprint-architect`), synced from
  `integrations/skills/`.

## Usage

```bash
# Validate strictly with Antigravity CLI (when agy CLI is installed)
agy plugin validate --strict ./integrations/antigravity-plugin

# Or install non-destructively into workspace .agents/plugins/meshhq/
mesh-daemon install-integrations --antigravity
```
