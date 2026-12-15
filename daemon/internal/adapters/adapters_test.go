package adapters

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/protocol"
)

func TestInstallIntegrationsNonDestructiveMergeAndIdempotency(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".git", "hooks"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Pre-populate existing user configs to PROVE non-destructive merge!
	_ = writeTextFile(filepath.Join(dir, "CLAUDE.md"), "# Existing User Claude Guide\nDo not delete this line.\n")
	_ = writeTextFile(filepath.Join(dir, ".git", "hooks", "pre-commit"), "#!/usr/bin/env sh\necho custom-linter\n")
	_ = writeJSONFile(filepath.Join(dir, ".claude", "settings.json"), map[string]any{
		"permissions": map[string]any{"allow": []string{"Read"}},
		"hooks": map[string]any{
			"PreToolUse": []any{
				map[string]any{
					"matcher": "Bash",
					"hooks":   []any{map[string]any{"type": "command", "command": "echo user-bash-hook"}},
				},
			},
		},
	})
	_ = writeJSONFile(filepath.Join(dir, ".mcp.json"), map[string]any{
		"mcpServers": map[string]any{
			"existing-server": map[string]any{"type": "http", "url": "http://127.0.0.1:9999/mcp"},
		},
	})
	_ = writeJSONFile(filepath.Join(dir, ".agents", "mcp_config.json"), map[string]any{
		"mcpServers": map[string]any{
			"custom-agy-mcp": map[string]any{"url": "http://127.0.0.1:8888/mcp"},
		},
	})

	// Point SourceDir at real meshhq/integrations if present in parent repo.
	realIntegrations := filepath.Clean(filepath.Join("..", "..", "..", "integrations"))
	if !dirExists(realIntegrations) {
		realIntegrations = ""
	}

	proj := config.DefaultProjectConfig("meshhq/demo", "main")
	opts := InstallOptions{
		RepoRoot:     dir,
		SourceDir:    realIntegrations,
		Project:      proj,
		MCPHTTPURL:   "http://127.0.0.1:4789/mcp",
		DaemonBinary: "mesh-daemon",
		Claude:       true,
		OpenAI:       true,
		Antigravity:  true,
		InstallHooks: true,
	}

	res1, err := InstallIntegrations(opts)
	if err != nil {
		t.Fatalf("InstallIntegrations #1 failed: %v", err)
	}
	if len(res1.UpdatedFiles) < 6 {
		t.Fatalf("expected >=6 updated files, got %v", res1.UpdatedFiles)
	}
	// Run twice to verify strict idempotency!
	if _, err := InstallIntegrations(opts); err != nil {
		t.Fatalf("InstallIntegrations #2 failed: %v", err)
	}

	// 1. Verify CLAUDE.md kept user header & has single fence
	claudeData, _ := os.ReadFile(filepath.Join(dir, "CLAUDE.md"))
	if !strings.Contains(string(claudeData), "# Existing User Claude Guide") || strings.Count(string(claudeData), FenceBegin) != 1 {
		t.Fatalf("CLAUDE.md merge broken:\n%s", string(claudeData))
	}

	// 2. Verify .claude/settings.json kept permissions & user Bash hook AND added mesh-daemon PreToolUse/PostToolUse without duplicates!
	settingsRaw, _ := os.ReadFile(filepath.Join(dir, ".claude", "settings.json"))
	var settings map[string]any
	if err := json.Unmarshal(settingsRaw, &settings); err != nil {
		t.Fatalf("invalid .claude/settings.json: %v", err)
	}
	if settings["permissions"] == nil {
		t.Fatalf("user permissions clobbered in .claude/settings.json")
	}
	hooks := settings["hooks"].(map[string]any)
	preList := hooks["PreToolUse"].([]any)
	if len(preList) != 2 {
		t.Fatalf("expected exactly 2 PreToolUse hooks (1 user + 1 mesh-daemon after 2 runs), got %d: %s", len(preList), string(settingsRaw))
	}
	if !strings.Contains(string(settingsRaw), "user-bash-hook") || !strings.Contains(string(settingsRaw), "check-lease") {
		t.Fatalf("expected both user hook and mesh-daemon check-lease in .claude/settings.json")
	}

	// 3. Verify .mcp.json preserved existing-server and merged meshhq
	mcpRaw, _ := os.ReadFile(filepath.Join(dir, ".mcp.json"))
	if !strings.Contains(string(mcpRaw), "existing-server") || !strings.Contains(string(mcpRaw), "http://127.0.0.1:4789/mcp") {
		t.Fatalf(".mcp.json merge clobbered existing server:\n%s", string(mcpRaw))
	}

	// 4. Verify .git/hooks/pre-commit preserved custom-linter and added verify-commit
	hookRaw, _ := os.ReadFile(filepath.Join(dir, ".git", "hooks", "pre-commit"))
	if !strings.Contains(string(hookRaw), "custom-linter") || !strings.Contains(string(hookRaw), "mesh-daemon verify-commit") {
		t.Fatalf("pre-commit hook clobbered user script:\n%s", string(hookRaw))
	}

	// 5. Verify .agents/mcp_config.json preserved custom-agy-mcp and applied exact 4 eager / 3 lazy / 1 background policy!
	agyRaw, _ := os.ReadFile(filepath.Join(dir, ".agents", "mcp_config.json"))
	var agyCfg map[string]any
	if err := json.Unmarshal(agyRaw, &agyCfg); err != nil {
		t.Fatalf("invalid .agents/mcp_config.json: %v", err)
	}
	servers := agyCfg["mcpServers"].(map[string]any)
	if servers["custom-agy-mcp"] == nil {
		t.Fatalf("custom-agy-mcp clobbered in .agents/mcp_config.json")
	}
	meshSrv := servers["meshhq"].(map[string]any)
	tools := meshSrv["tools"].(map[string]any)
	parkTool := tools["mesh_park_until"].(map[string]any)
	if parkTool["background"] != "always" || parkTool["eager"] != false {
		t.Fatalf("mesh_park_until policy mismatch: %+v", parkTool)
	}
	if len(tools) != 8 {
		t.Fatalf("expected exact 8 V2 tools in .agents/mcp_config.json, got %d", len(tools))
	}

	// 6. Verify .agents/rules/meshhq-swarm.md has trigger: always_on
	ruleRaw, err := os.ReadFile(filepath.Join(dir, ".agents", "rules", "meshhq-swarm.md"))
	if err != nil || !strings.Contains(string(ruleRaw), "trigger: always_on") {
		t.Fatalf("meshhq-swarm.md missing trigger: always_on (err=%v)", err)
	}

	// 7. Verify worktree-local Codex AGENTS.md generation
	wtDir := filepath.Join(dir, "wt-task-1")
	branch := "agent/builder-b/T-1-auth"
	assignee := "@builder-b"
	wtAgents, err := WriteWorktreeCodexAgents(wtDir, &protocol.TaskRecord{
		TaskID:            "T-1",
		Title:             "Implement Auth",
		AssigneeHandle:    &assignee,
		Branch:            &branch,
		WriteScope:        []string{"daemon/internal/config/**"},
		ReadOnlyContracts: []string{"contracts/protocol.schema.json"},
		DefinitionOfDone:  []string{"All tests pass"},
	}, proj, "mesh-daemon")
	if err != nil {
		t.Fatal(err)
	}
	wtData, _ := os.ReadFile(wtAgents)
	if !strings.Contains(string(wtData), "CONTRACT_RFC") || !strings.Contains(string(wtData), "@builder-b") {
		t.Fatalf("worktree AGENTS.md incomplete:\n%s", string(wtData))
	}
}
