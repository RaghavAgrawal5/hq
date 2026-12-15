# MeshHQ Plugin for Claude Code & Claude Desktop

Native Claude Code and Claude Desktop plugin bundle for the MeshHQ V2
autonomous 2-3 agent micro-swarm.

## Bundled Components

- `.claude-plugin/plugin.json` — Plugin manifest registering the MCP server,
  lifecycle hooks, and all 3 MeshHQ skills.
- `.mcp.json` — Local `mesh-daemon` MCP endpoints:
  - `meshhq` (Streamable HTTP `http://127.0.0.1:4789/mcp`) for shared
    multi-agent sessions in Claude Code.
  - `meshhq-stdio` (`mesh-daemon run --stdio --no-http`) for standalone stdio
    sessions in Claude Desktop.
- `hooks/hooks.json` — Deterministic lifecycle enforcement over local IPC:
  - `PreToolUse` (`Edit|Write|MultiEdit`): invokes
    `mesh-daemon check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE" --hook-stdin`
    in `<5ms`, exiting non-zero with active holder + `LEASE_NEGOTIATE` hint if
    unleased.
  - `PostToolUse` (`Edit|Write|MultiEdit`): async `mesh-daemon record-edit`
    for AST symbol indexing and shadow-WIP snapshots.
  - `Stop`: flushes pending board cursor/state via `mesh-daemon`.
- `skills/` — Synced copies of `meshhq-swarm-worker`, `meshhq-verifier`, and
  `meshhq-sprint-architect`.

## Usage

```bash
# Test directly with Claude Code
claude --plugin-dir ./integrations/claude-plugin

# Validate manifest
claude plugin validate ./integrations/claude-plugin

# Or install non-destructively via MeshHQ daemon
mesh-daemon install-integrations --claude
```
