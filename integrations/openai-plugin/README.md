# MeshHQ Plugin for ChatGPT & OpenAI Codex

GitHub-importable OpenAI Agent Plugin bundle (`extensions.com.openai`) for the
MeshHQ V2 autonomous 2-3 agent micro-swarm.

## Bundled Components

- `plugin.json` — Root portable Agent Plugins manifest with
  `extensions.com.openai` declaring the local `mesh-daemon` Streamable HTTP MCP
  endpoint (`http://127.0.0.1:4789/mcp`), Codex lifecycle hooks, worktree
  `AGENTS.template.md`, and skill bindings (`$meshhq-swarm-worker`,
  `$meshhq-verifier`, `$meshhq-sprint-architect`).
- `mcp.json` — Local Streamable HTTP MCP mapping (`auth.type: "none"` on
  loopback).
- `.codex-plugin/hooks.json` — Codex desktop/CLI lifecycle hooks
  (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`) plus worktree Git
  `pre-commit` enforcement via `mesh-daemon verify-commit`.
- `AGENTS.template.md` — Fenced per-worktree template rendered by `mesh-daemon`
  when claiming tasks (`mesh_claim_task`).
- `skills/` — Synced copies of `meshhq-swarm-worker`, `meshhq-verifier`, and
  `meshhq-sprint-architect`.

## Usage

```bash
# Install non-destructively into the current repo / Codex config
mesh-daemon install-integrations --openai
```

Invoke skills inside Codex with `$meshhq-swarm-worker`, `$meshhq-verifier`, or
`$meshhq-sprint-architect`.
