package mcpserver

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// SkillMeta describes a canonical Skills-over-MCP playbook (contracts/mcp-tools.schema.json).
type SkillMeta struct {
	Name        string
	Title       string
	Description string
	SourceRel   string
	TargetRole  string
}

var CanonicalSkills = []SkillMeta{
	{
		Name:        "meshhq-swarm-worker",
		Title:       "MeshHQ Autonomous Swarm Worker",
		Description: "Autonomous builder workflow for 2-3 agent MeshHQ V2 micro-swarms (shared board, leases, zero-token park, PR handoff).",
		SourceRel:   "integrations/skills/meshhq-swarm-worker/SKILL.md",
		TargetRole:  "builder",
	},
	{
		Name:        "meshhq-verifier",
		Title:       "MeshHQ Cross-Model Verifier",
		Description: "Adversarial cross-model PR verification playbook with read-only worktree checks and mesh_submit_verdict.",
		SourceRel:   "integrations/skills/meshhq-verifier/SKILL.md",
		TargetRole:  "verifier",
	},
	{
		Name:        "meshhq-sprint-architect",
		Title:       "MeshHQ Ephemeral Sprint Architect",
		Description: "Kickoff spec decomposition into disjoint write_scope DAG, contract freeze, BRIEF posting, and transition to @builder-a.",
		SourceRel:   "integrations/skills/meshhq-sprint-architect/SKILL.md",
		TargetRole:  "architect",
	},
}

// LoadSkill reads a canonical SKILL.md from `<repoRoot>/integrations/skills/<name>/SKILL.md`
// (or parent workspace if running inside `daemon/`), falling back to an embedded V2 playbook.
func LoadSkill(repoRoot, name string) (string, error) {
	name = strings.TrimSpace(strings.TrimSuffix(name, ".md"))
	var found *SkillMeta
	for i := range CanonicalSkills {
		if CanonicalSkills[i].Name == name {
			found = &CanonicalSkills[i]
			break
		}
	}
	if found == nil {
		return "", fmt.Errorf("unknown MeshHQ skill %q", name)
	}

	candidates := []string{
		filepath.Join(repoRoot, filepath.FromSlash(found.SourceRel)),
		filepath.Join(filepath.Dir(repoRoot), filepath.FromSlash(found.SourceRel)),
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, filepath.FromSlash(found.SourceRel)),
			filepath.Join(filepath.Dir(exeDir), filepath.FromSlash(found.SourceRel)),
		)
	}
	for _, p := range candidates {
		if data, err := os.ReadFile(p); err == nil && len(data) > 0 {
			return string(data), nil
		}
	}
	return embeddedSkillFallback(name), nil
}

func embeddedSkillFallback(name string) string {
	switch name {
	case "meshhq-swarm-worker":
		return `---
name: meshhq-swarm-worker
description: Autonomous builder loop for MeshHQ V2 2-3 agent micro-swarms.
---
# MeshHQ Swarm Worker Playbook

1. Join via ` + "`mesh_join_swarm(runtime, model_family)`" + ` to receive your deterministic handle (` + "`@builder-a`" + ` or ` + "`@builder-b`" + `).
2. Read unread updates via ` + "`mesh_board_read()`" + ` (cursor-tracked, <400 tokens).
3. Claim an unblocked task via ` + "`mesh_claim_task()`" + ` and edit ONLY inside your isolated ` + "`.mesh/worktrees/{handle}/{task_id}`" + ` within ` + "`write_scope`" + `.
4. Lock files before editing via ` + "`mesh_lease(action: \"acquire\", paths, symbols, intent)`" + `. On contention, post ` + "`LEASE_NEGOTIATE`" + ` mentioning the holder; yield promptly via ` + "`mesh_lease(action: \"yield\", paths, symbols, target_handle)`" + ` when finished.
5. Keep board posts concise: ` + "`summary <= 140`" + ` chars, ` + "`body <= 160`" + ` words / 900 chars, explicit ` + "`@mentions`" + `, zero private DMs.
6. Propose frozen contract edits via ` + "`CONTRACT_RFC`" + ` (2-of-3 consensus -> ` + "`CONTRACT_FROZEN`" + `).
7. When blocked or waiting for review/yield, call ` + "`mesh_park_until(wait_for_tags, timeout_sec)`" + ` to sleep at zero LLM tokens until woken.
8. Run module verify commands and hand off via ` + "`mesh_handoff_pr(task_id, title, summary, test_evidence)`" + `.
`
	case "meshhq-verifier":
		return `---
name: meshhq-verifier
description: Adversarial cross-model PR verifier playbook for MeshHQ V2.
---
# MeshHQ Verifier Playbook

1. Join via ` + "`mesh_join_swarm(runtime, model_family, preferred_role: \"verifier\")`" + ` (` + "`@verifier`" + `, distinct model family from builders when 2+ present).
2. Park at zero tokens via ` + "`mesh_park_until(wait_for_tags: [\"@verifier\", \"HANDOFF_PR\"], timeout_sec: 600)`" + ` when the review queue is empty.
3. Inspect each handed-off PR in a clean read-only worktree, run all module Definition-of-Done verification commands, and check contracts/security/tests.
4. Submit your verdict via ` + "`mesh_submit_verdict(pr_number, verdict: \"approve\"|\"request_changes\", comments, summary)`" + ` with exact ` + "`file:line`" + ` comments on rejections (auto-wakes author) or ` + "`approve`" + ` to trigger autonomous squash-merge once CI is green.
`
	case "meshhq-sprint-architect":
		return `---
name: meshhq-sprint-architect
description: Ephemeral kickoff architect playbook transitioning into @builder-a.
---
# MeshHQ Ephemeral Sprint Architect Playbook

1. If ` + "`mesh_join_swarm`" + ` assigns ` + "`role: \"architect\"`" + ` on a kickoff sprint, inspect the kickoff spec on ` + "`mesh://board/recent`" + `.
2. Decompose work into an acyclic Task DAG with strictly disjoint ` + "`write_scope`" + ` globs per parallel task.
3. Freeze shared contracts on ` + "`sprint/{id}/contracts`" + `, post public ` + "`BRIEF`" + ` messages tagging ` + "`@all`" + `, then transition smoothly into ` + "`@builder-a`" + ` and claim your first task.
`
	default:
		return ""
	}
}
