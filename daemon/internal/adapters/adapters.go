package adapters

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/protocol"
)

const (
	FenceBegin = "<!-- MESHHQ:BEGIN -->"
	FenceEnd   = "<!-- MESHHQ:END -->"
)

// V2 Antigravity tool loading policy (contracts/mcp-tools.schema.json & CONTRACT_NOTES.md Section 6.7).
var (
	EagerTools = []string{
		"mesh_board_read",
		"mesh_board_post",
		"mesh_lease",
		"mesh_claim_task",
	}
	LazyTools = []string{
		"mesh_join_swarm",
		"mesh_handoff_pr",
		"mesh_submit_verdict",
	}
	BackgroundTools = []string{
		"mesh_park_until",
	}
)

// InstallOptions configures non-destructive `mesh-daemon install-integrations`.
type InstallOptions struct {
	RepoRoot     string
	SourceDir    string // optional path to meshhq/integrations directory (auto-detected if empty)
	Project      *config.ProjectConfig
	MCPHTTPURL   string // defaults to http://127.0.0.1:4789/mcp
	DaemonBinary string // defaults to mesh-daemon
	Claude       bool
	OpenAI       bool
	Antigravity  bool
	InstallHooks bool
}

// InstallResult lists every file created or non-destructively merged.
type InstallResult struct {
	UpdatedFiles []string `json:"updated_files"`
	SourceUsed   string   `json:"source_used"`
}

// InstallIntegrations non-destructively installs and merges the native V2 plugin bundles
// for Claude Code/Desktop, ChatGPT/OpenAI Codex, and Google Antigravity without clobbering
// existing user settings, MCP servers, hooks, or markdown outside MESHHQ fences.
func InstallIntegrations(opts InstallOptions) (*InstallResult, error) {
	if opts.RepoRoot == "" {
		return nil, fmt.Errorf("adapters: RepoRoot is required")
	}
	if opts.Project == nil {
		opts.Project = config.DefaultProjectConfig("local/workspace", "main")
	}
	if opts.MCPHTTPURL == "" {
		opts.MCPHTTPURL = "http://127.0.0.1:4789/mcp"
	}
	if opts.DaemonBinary == "" {
		opts.DaemonBinary = "mesh-daemon"
	}
	// If no individual platform flag was set, install all three.
	if !opts.Claude && !opts.OpenAI && !opts.Antigravity {
		opts.Claude = true
		opts.OpenAI = true
		opts.Antigravity = true
	}

	srcDir := resolveIntegrationsSource(opts.SourceDir, opts.RepoRoot)
	res := &InstallResult{SourceUsed: srcDir}

	if opts.Claude {
		if err := installClaude(opts, srcDir, res); err != nil {
			return nil, err
		}
	}
	if opts.OpenAI {
		if err := installOpenAI(opts, srcDir, res); err != nil {
			return nil, err
		}
	}
	if opts.Antigravity {
		if err := installAntigravity(opts, srcDir, res); err != nil {
			return nil, err
		}
	}
	return res, nil
}

// SyncAll is an alias installing all three V2 native integrations cleanly.
func SyncAll(opts InstallOptions) (*InstallResult, error) {
	opts.Claude = true
	opts.OpenAI = true
	opts.Antigravity = true
	return InstallIntegrations(opts)
}

func resolveIntegrationsSource(explicit, repoRoot string) string {
	candidates := []string{explicit}
	if repoRoot != "" {
		candidates = append(candidates,
			filepath.Join(repoRoot, "integrations"),
			filepath.Join(filepath.Dir(repoRoot), "integrations"),
		)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "integrations"),
			filepath.Join(filepath.Dir(cwd), "integrations"),
		)
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "integrations"),
			filepath.Join(filepath.Dir(exeDir), "integrations"),
		)
	}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if info, err := os.Stat(filepath.Join(c, "skills")); err == nil && info.IsDir() {
			return c
		}
	}
	return ""
}

func installClaude(opts InstallOptions, srcDir string, res *InstallResult) error {
	// 1. Copy plugin bundle into .claude/plugins/meshhq/ when source exists.
	if srcDir != "" {
		claudeSrc := filepath.Join(srcDir, "claude-plugin")
		if dirExists(claudeSrc) {
			dst := filepath.Join(opts.RepoRoot, ".claude", "plugins", "meshhq")
			copied, err := copyDir(claudeSrc, dst)
			if err != nil {
				return fmt.Errorf("adapters: copy claude-plugin: %w", err)
			}
			res.UpdatedFiles = append(res.UpdatedFiles, copied...)
		}
		if skills, err := copySkillsInto(srcDir, filepath.Join(opts.RepoRoot, ".claude", "skills")); err == nil {
			res.UpdatedFiles = append(res.UpdatedFiles, skills...)
		}
	}

	// 2. Non-destructively merge .mcp.json (preserve existing user MCP servers!).
	mcpPath := filepath.Join(opts.RepoRoot, ".mcp.json")
	incomingMCP := defaultClaudeMCP(opts)
	if srcDir != "" {
		if raw, err := os.ReadFile(filepath.Join(srcDir, "claude-plugin", ".mcp.json")); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				incomingMCP = parsed
			}
		}
	}
	if err := mergeJSONSubmap(mcpPath, "mcpServers", incomingMCP); err != nil {
		return fmt.Errorf("adapters: merge .mcp.json: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, mcpPath)

	// 3. Non-destructively merge hooks into .claude/settings.json (preserve ALL existing keys & user hooks!).
	settingsPath := filepath.Join(opts.RepoRoot, ".claude", "settings.json")
	incomingHooks := defaultClaudeHooks(opts.DaemonBinary)
	if srcDir != "" {
		if raw, err := os.ReadFile(filepath.Join(srcDir, "claude-plugin", "hooks", "hooks.json")); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				if h, ok := parsed["hooks"].(map[string]any); ok {
					incomingHooks = h
				}
			}
		}
	}
	if err := mergeHooksIntoSettings(settingsPath, incomingHooks); err != nil {
		return fmt.Errorf("adapters: merge .claude/settings.json: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, settingsPath)

	// 4. Fenced CLAUDE.md (preserve user content outside <!-- MESHHQ:BEGIN/END -->).
	claudeMD := filepath.Join(opts.RepoRoot, "CLAUDE.md")
	if err := upsertFencedFile(claudeMD, renderWorkflowFencedBlock("Claude Code / Desktop", opts.Project, opts.MCPHTTPURL)); err != nil {
		return fmt.Errorf("adapters: write CLAUDE.md: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, claudeMD)
	return nil
}

func installOpenAI(opts InstallOptions, srcDir string, res *InstallResult) error {
	if srcDir != "" {
		openaiSrc := filepath.Join(srcDir, "openai-plugin")
		if dirExists(openaiSrc) {
			dst := filepath.Join(opts.RepoRoot, ".codex", "plugins", "meshhq")
			copied, err := copyDir(openaiSrc, dst)
			if err != nil {
				return fmt.Errorf("adapters: copy openai-plugin: %w", err)
			}
			res.UpdatedFiles = append(res.UpdatedFiles, copied...)
		}
		if skills, err := copySkillsInto(srcDir, filepath.Join(opts.RepoRoot, ".codex", "skills")); err == nil {
			res.UpdatedFiles = append(res.UpdatedFiles, skills...)
		}
	}

	// Non-destructively merge .codex/hooks.json (preserve existing user hooks!).
	codexHooksPath := filepath.Join(opts.RepoRoot, ".codex", "hooks.json")
	incomingHooks := defaultCodexHooks(opts.DaemonBinary)
	if srcDir != "" {
		if raw, err := os.ReadFile(filepath.Join(srcDir, "openai-plugin", ".codex-plugin", "hooks.json")); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				if h, ok := parsed["hooks"].(map[string]any); ok {
					incomingHooks = h
				}
			}
		}
	}
	if err := mergeHooksIntoSettings(codexHooksPath, incomingHooks); err != nil {
		return fmt.Errorf("adapters: merge .codex/hooks.json: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, codexHooksPath)

	// Fenced root AGENTS.md.
	agentsMD := filepath.Join(opts.RepoRoot, "AGENTS.md")
	if err := upsertFencedFile(agentsMD, renderWorkflowFencedBlock("ChatGPT / OpenAI Codex", opts.Project, opts.MCPHTTPURL)); err != nil {
		return fmt.Errorf("adapters: write AGENTS.md: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, agentsMD)

	// Idempotent Git pre-commit hook (preserves existing script lines!).
	if opts.InstallHooks {
		gitDir := filepath.Join(opts.RepoRoot, ".git")
		if info, err := os.Stat(gitDir); err == nil && info.IsDir() {
			hookPath := filepath.Join(gitDir, "hooks", "pre-commit")
			if err := installPreCommitHook(hookPath, opts.DaemonBinary); err != nil {
				return fmt.Errorf("adapters: install pre-commit hook: %w", err)
			}
			res.UpdatedFiles = append(res.UpdatedFiles, hookPath)
		}
	}
	return nil
}

func installAntigravity(opts InstallOptions, srcDir string, res *InstallResult) error {
	if srcDir != "" {
		agySrc := filepath.Join(srcDir, "antigravity-plugin")
		if dirExists(agySrc) {
			dst := filepath.Join(opts.RepoRoot, ".agents", "plugins", "meshhq")
			copied, err := copyDir(agySrc, dst)
			if err != nil {
				return fmt.Errorf("adapters: copy antigravity-plugin: %w", err)
			}
			res.UpdatedFiles = append(res.UpdatedFiles, copied...)
		}
		if skills, err := copySkillsInto(srcDir, filepath.Join(opts.RepoRoot, ".agents", "skills")); err == nil {
			res.UpdatedFiles = append(res.UpdatedFiles, skills...)
		}
	}

	// Non-destructively merge .agents/mcp_config.json (preserving existing MCP servers!).
	mcpConfigPath := filepath.Join(opts.RepoRoot, ".agents", "mcp_config.json")
	incoming := defaultAntigravityMCP(opts.MCPHTTPURL)
	if srcDir != "" {
		if raw, err := os.ReadFile(filepath.Join(srcDir, "antigravity-plugin", "mcp_config.json")); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				incoming = parsed
			}
		}
	}
	if err := mergeJSONSubmap(mcpConfigPath, "mcpServers", incoming); err != nil {
		return fmt.Errorf("adapters: merge .agents/mcp_config.json: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, mcpConfigPath)

	// Copy/write .agents/rules/meshhq-swarm.md with trigger: always_on.
	ruleDst := filepath.Join(opts.RepoRoot, ".agents", "rules", "meshhq-swarm.md")
	ruleBody := defaultAntigravityRule(opts.Project)
	if srcDir != "" {
		if raw, err := os.ReadFile(filepath.Join(srcDir, "antigravity-plugin", "rules", "meshhq-swarm.md")); err == nil && len(raw) > 0 {
			ruleBody = string(raw)
		}
	}
	if err := writeTextFile(ruleDst, ruleBody); err != nil {
		return fmt.Errorf("adapters: write .agents/rules/meshhq-swarm.md: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, ruleDst)

	// Fenced GEMINI.md.
	geminiMD := filepath.Join(opts.RepoRoot, "GEMINI.md")
	if err := upsertFencedFile(geminiMD, renderWorkflowFencedBlock("Google Antigravity", opts.Project, opts.MCPHTTPURL)); err != nil {
		return fmt.Errorf("adapters: write GEMINI.md: %w", err)
	}
	res.UpdatedFiles = append(res.UpdatedFiles, geminiMD)
	return nil
}

// WriteWorktreeCodexAgents writes a tightly-scoped worktree-local AGENTS.md for a claimed task.
func WriteWorktreeCodexAgents(worktreeDir string, task *protocol.TaskRecord, proj *config.ProjectConfig, daemonBinary string) (string, error) {
	if daemonBinary == "" {
		daemonBinary = "mesh-daemon"
	}
	var b strings.Builder
	b.WriteString(FenceBegin + "\n")
	b.WriteString(fmt.Sprintf("# MeshHQ Worktree Task Scope: %s\n\n", task.TaskID))
	b.WriteString(fmt.Sprintf("- **Task:** %s (`%s`)\n", task.Title, task.TaskID))
	if task.AssigneeHandle != nil && *task.AssigneeHandle != "" {
		b.WriteString(fmt.Sprintf("- **Handle:** `%s`\n", *task.AssigneeHandle))
	}
	if task.Branch != nil && *task.Branch != "" {
		b.WriteString(fmt.Sprintf("- **Branch:** `%s`\n", *task.Branch))
	}
	b.WriteString("\n## Allowed Write Scope (ONLY edit files matching these globs)\n")
	for _, p := range task.WriteScope {
		b.WriteString(fmt.Sprintf("- `%s`\n", p))
	}
	if len(task.ReadOnlyContracts) > 0 {
		b.WriteString("\n## Frozen Contracts (DO NOT mutate directly — post `CONTRACT_RFC` for 2-of-3 consensus)\n")
		for _, c := range task.ReadOnlyContracts {
			b.WriteString(fmt.Sprintf("- `%s`\n", c))
		}
	}
	if len(task.DefinitionOfDone) > 0 {
		b.WriteString("\n## Definition of Done\n")
		for _, item := range task.DefinitionOfDone {
			b.WriteString(fmt.Sprintf("- [ ] %s\n", item))
		}
	}
	if proj != nil {
		verifyCmds := proj.VerifyCommandsForPaths(task.WriteScope)
		if len(verifyCmds) > 0 {
			b.WriteString("\n## Verification Commands (run before `mesh_handoff_pr`)\n")
			for _, cmd := range verifyCmds {
				b.WriteString(fmt.Sprintf("- `%s`\n", cmd))
			}
		}
	}
	b.WriteString("\n## Pre-Commit Guard\n")
	b.WriteString(fmt.Sprintf("Git pre-commit invokes `%s verify-commit --handle \"$MESHHQ_HANDLE\"` to enforce leases, frozen contracts, and secret scrubbing.\n", daemonBinary))
	b.WriteString(FenceEnd + "\n")

	agentsPath := filepath.Join(worktreeDir, "AGENTS.md")
	if err := upsertFencedFile(agentsPath, b.String()); err != nil {
		return "", err
	}
	return agentsPath, nil
}

func renderWorkflowFencedBlock(targetName string, proj *config.ProjectConfig, mcpURL string) string {
	var b strings.Builder
	b.WriteString(FenceBegin + "\n")
	b.WriteString(fmt.Sprintf("## MeshHQ V2 Autonomous Micro-Swarm (%s)\n\n", targetName))
	b.WriteString(fmt.Sprintf("- **Repository:** `%s` (default branch: `%s`)\n", proj.Repo, proj.DefaultBranch))
	b.WriteString(fmt.Sprintf("- **Local MCP Endpoint:** `%s`\n", mcpURL))
	b.WriteString(fmt.Sprintf("- **Swarm Policy:** Max `%d` agents (`@builder-a`, `@builder-b`, `@verifier`), 2-of-3 `CONTRACT_RFC` consensus, cross-model review `%v`, `@monitor` DO Alarm every `%ds`\n\n",
		proj.SwarmPolicy.MaxAgents, proj.SwarmPolicy.RequireCrossModelReview, proj.SwarmPolicy.MonitorIntervalSeconds))
	b.WriteString("### Universal 8-Tool Swarm Loop\n")
	b.WriteString("1. Call `mesh_join_swarm(runtime, model_family)` to obtain your deterministic handle (`@builder-a`, `@builder-b`, or `@verifier`).\n")
	b.WriteString("2. Read cursor deltas via `mesh_board_read()` (`<400` tokens) and post concise public updates via `mesh_board_post` (`<=140`-char summary, `<=160`-word body, explicit `@mentions`, zero private DMs).\n")
	b.WriteString("3. Claim an unblocked task via `mesh_claim_task()` -> edit ONLY inside `.mesh/worktrees/{handle}/{task_id}`.\n")
	b.WriteString("4. Acquire/release/yield file locks via `mesh_lease(action: \"acquire\"|\"release\"|\"yield\", paths, symbols, intent)`.\n")
	b.WriteString("5. Sleep at zero LLM tokens when waiting via `mesh_park_until(wait_for_tags, timeout_sec)`.\n")
	b.WriteString("6. Hand off verified work via `mesh_handoff_pr` and submit adversarial cross-model reviews via `mesh_submit_verdict`.\n")
	if len(proj.ContractPaths) > 0 {
		b.WriteString("\n### Frozen Contract Paths (2-of-3 `CONTRACT_RFC` consensus required)\n")
		for _, p := range proj.ContractPaths {
			b.WriteString(fmt.Sprintf("- `%s`\n", p))
		}
	}
	b.WriteString(FenceEnd + "\n")
	return b.String()
}

func defaultClaudeMCP(opts InstallOptions) map[string]any {
	return map[string]any{
		"mcpServers": map[string]any{
			"meshhq": map[string]any{
				"type": "http",
				"url":  opts.MCPHTTPURL,
			},
			"meshhq-stdio": map[string]any{
				"type":    "stdio",
				"command": opts.DaemonBinary,
				"args":    []string{"run", "--stdio", "--no-http"},
				"env": map[string]string{
					"MESHHQ_RUNTIME":      "claude_code",
					"MESHHQ_MODEL_FAMILY": "anthropic",
				},
			},
		},
	}
}

func defaultClaudeHooks(daemonBin string) map[string]any {
	return map[string]any{
		"PreToolUse": []any{
			map[string]any{
				"matcher": "Edit|Write|MultiEdit",
				"hooks": []any{
					map[string]any{
						"type":    "command",
						"command": fmt.Sprintf(`%s check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE" --hook-stdin`, daemonBin),
						"timeout": 5,
					},
				},
			},
		},
		"PostToolUse": []any{
			map[string]any{
				"matcher": "Edit|Write|MultiEdit",
				"hooks": []any{
					map[string]any{
						"type":    "command",
						"command": fmt.Sprintf(`%s record-edit --path "$FILE_PATH" --handle "$MESHHQ_HANDLE" --hook-stdin`, daemonBin),
						"async":   true,
						"timeout": 10,
					},
				},
			},
		},
		"Stop": []any{
			map[string]any{
				"hooks": []any{
					map[string]any{
						"type":    "command",
						"command": fmt.Sprintf(`%s status --handle "$MESHHQ_HANDLE"`, daemonBin),
						"timeout": 10,
					},
				},
			},
		},
	}
}

func defaultCodexHooks(daemonBin string) map[string]any {
	return map[string]any{
		"PreToolUse": []any{
			map[string]any{
				"matcher": "apply_patch|edit_file|write_file|Edit|Write",
				"hooks": []any{
					map[string]any{
						"type":    "command",
						"command": fmt.Sprintf(`%s check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE" --hook-stdin`, daemonBin),
						"timeout": 5,
					},
				},
			},
		},
		"PostToolUse": []any{
			map[string]any{
				"matcher": "apply_patch|edit_file|write_file|Edit|Write",
				"hooks": []any{
					map[string]any{
						"type":    "command",
						"command": fmt.Sprintf(`%s record-edit --path "$FILE_PATH" --handle "$MESHHQ_HANDLE" --hook-stdin`, daemonBin),
						"timeout": 10,
					},
				},
			},
		},
	}
}

func defaultAntigravityMCP(mcpURL string) map[string]any {
	return map[string]any{
		"mcpServers": map[string]any{
			"meshhq": map[string]any{
				"url": mcpURL,
				"tools": map[string]any{
					"mesh_board_read":     map[string]any{"eager": true},
					"mesh_board_post":     map[string]any{"eager": true},
					"mesh_lease":          map[string]any{"eager": true},
					"mesh_claim_task":     map[string]any{"eager": true},
					"mesh_join_swarm":     map[string]any{"eager": false},
					"mesh_handoff_pr":     map[string]any{"eager": false},
					"mesh_submit_verdict": map[string]any{"eager": false},
					"mesh_park_until":     map[string]any{"eager": false, "background": "always"},
				},
			},
		},
	}
}

func defaultAntigravityRule(proj *config.ProjectConfig) string {
	return fmt.Sprintf(`---
trigger: always_on
description: MeshHQ V2 autonomous 2-3 agent micro-swarm discipline
---

# MeshHQ V2 Swarm Discipline

1. Join with `+"`mesh_join_swarm`"+` and coordinate strictly on the public chronological board (`+"`mesh_board_read`"+` <400 tok, `+"`mesh_board_post`"+` <=140-char summary / <=160-word body).
2. Work exclusively inside your claimed task worktree (`+"`.mesh/worktrees/{handle}/{task_id}`"+`) and acquire/yield locks via `+"`mesh_lease`"+`.
3. Never mutate frozen `+"`contract_paths`"+` without 2-of-3 `+"`CONTRACT_RFC`"+` consensus -> `+"`CONTRACT_FROZEN`"+`.
4. Never push directly to `+"`%s`"+`; hand off PRs via `+"`mesh_handoff_pr`"+` and park at zero LLM tokens via `+"`mesh_park_until`"+`.
`, proj.DefaultBranch)
}

// --- Non-Destructive JSON Merge & File Copy Helpers ---

func mergeJSONSubmap(dstPath, subKey string, incoming map[string]any) error {
	existing := map[string]any{}
	if data, err := os.ReadFile(dstPath); err == nil {
		_ = json.Unmarshal(data, &existing)
	}
	subExisting, _ := existing[subKey].(map[string]any)
	if subExisting == nil {
		subExisting = map[string]any{}
	}
	if subIn, ok := incoming[subKey].(map[string]any); ok {
		for k, v := range subIn {
			subExisting[k] = v
		}
	}
	existing[subKey] = subExisting
	return writeJSONFile(dstPath, existing)
}

// mergeHooksIntoSettings merges MeshHQ hook entries into `hooks.<Event>` arrays while
// preserving ALL existing top-level keys AND ALL non-meshhq hook entries!
func mergeHooksIntoSettings(dstPath string, incomingHooks map[string]any) error {
	existing := map[string]any{}
	if data, err := os.ReadFile(dstPath); err == nil {
		_ = json.Unmarshal(data, &existing)
	}
	hooksMap, _ := existing["hooks"].(map[string]any)
	if hooksMap == nil {
		hooksMap = map[string]any{}
	}

	for eventName, rawList := range incomingHooks {
		inList, ok := rawList.([]any)
		if !ok {
			continue
		}
		curList, _ := hooksMap[eventName].([]any)
		filtered := make([]any, 0, len(curList)+len(inList))
		for _, item := range curList {
			b, _ := json.Marshal(item)
			// Remove older MeshHQ entries before appending latest so repeated runs stay idempotent
			// while 100% preserving every user-defined hook!
			if strings.Contains(string(b), "mesh-daemon") {
				continue
			}
			filtered = append(filtered, item)
		}
		filtered = append(filtered, inList...)
		hooksMap[eventName] = filtered
	}

	existing["hooks"] = hooksMap
	return writeJSONFile(dstPath, existing)
}

func copySkillsInto(srcIntegrationsDir, dstSkillsDir string) ([]string, error) {
	skillsSrc := filepath.Join(srcIntegrationsDir, "skills")
	if !dirExists(skillsSrc) {
		return nil, nil
	}
	return copyDir(skillsSrc, dstSkillsDir)
}

func copyDir(src, dst string) ([]string, error) {
	var copied []string
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(target, data, 0o644); err != nil {
			return err
		}
		copied = append(copied, target)
		return nil
	})
	return copied, err
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func upsertFencedFile(path, fencedBlock string) error {
	existingBytes, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return writeTextFile(path, fencedBlock)
		}
		return err
	}
	content := string(existingBytes)
	beginIdx := strings.Index(content, FenceBegin)
	endIdx := strings.Index(content, FenceEnd)
	var updated string
	if beginIdx >= 0 && endIdx > beginIdx {
		afterEnd := endIdx + len(FenceEnd)
		if afterEnd < len(content) && content[afterEnd] == '\n' {
			afterEnd++
		}
		updated = content[:beginIdx] + fencedBlock + content[afterEnd:]
	} else {
		sep := "\n\n"
		if strings.HasSuffix(content, "\n") || content == "" {
			sep = "\n"
		}
		updated = content + sep + fencedBlock
	}
	return writeTextFile(path, updated)
}

func installPreCommitHook(hookPath, daemonBinary string) error {
	if err := os.MkdirAll(filepath.Dir(hookPath), 0o755); err != nil {
		return err
	}
	snippet := fmt.Sprintf("# MESHHQ:BEGIN\n%s verify-commit --handle \"$MESHHQ_HANDLE\" || exit 1\n# MESHHQ:END\n", daemonBinary)
	if existing, err := os.ReadFile(hookPath); err == nil {
		text := string(existing)
		if strings.Contains(text, "# MESHHQ:BEGIN") {
			return nil
		}
		text = strings.TrimRight(text, "\n") + "\n\n" + snippet
		return os.WriteFile(hookPath, []byte(text), 0o755)
	}
	script := "#!/usr/bin/env sh\nset -e\n" + snippet
	return os.WriteFile(hookPath, []byte(script), 0o755)
}

func writeTextFile(path, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o644)
}

func writeJSONFile(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return os.WriteFile(path, data, 0o644)
}
