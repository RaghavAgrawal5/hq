package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/ipc"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
)

func initCLITempRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=CLITest",
			"GIT_AUTHOR_EMAIL=cli@meshhq.local",
			"GIT_COMMITTER_NAME=CLITest",
			"GIT_COMMITTER_EMAIL=cli@meshhq.local",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\nfunc main() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "init")
	return dir
}

func TestV2CLIInitSprintStartInstallIntegrationsCheckLeaseAndVerifyCommit(t *testing.T) {
	repoDir := initCLITempRepo(t)

	// 1. init subcommand creates valid V2 .mesh/project.yaml
	if err := runInit([]string{"--repo", repoDir, "--slug", "meshhq/cli-v2-test", "--branch", "main"}); err != nil {
		t.Fatalf("runInit failed: %v", err)
	}
	proj, err := config.LoadProject(repoDir)
	if err != nil || proj.Version != 2 || proj.Repo != "meshhq/cli-v2-test" {
		t.Fatalf("LoadProject after init failed: %+v err=%v", proj, err)
	}

	// 2. sprint start --spec SPEC.md initializes kickoff sprint + BRIEF on board
	specFile := filepath.Join(repoDir, "SPEC.md")
	if err := os.WriteFile(specFile, []byte("# V2 Billing Milestone\nBuild autonomous billing and reconciliation pipeline.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runSprint([]string{"start", "--repo", repoDir, "--spec", specFile, "--local"}); err != nil {
		t.Fatalf("runSprint start failed: %v", err)
	}
	stCheck, err := lease.Open(filepath.Join(repoDir, ".mesh", "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	if sp := stCheck.GetSprintSummary(); sp == nil || sp.Status != "kickoff" {
		t.Fatalf("expected kickoff sprint summary in local SQLite, got %+v", sp)
	}
	if stCheck.HeadBoardSeq() < 1 {
		t.Fatalf("expected kickoff BRIEF posted on shared board")
	}
	_ = stCheck.Close()

	// 3. install-integrations --claude --openai --antigravity non-destructively merges without clobbering!
	if err := os.WriteFile(filepath.Join(repoDir, ".mcp.json"), []byte(`{"mcpServers":{"user-custom":{"url":"http://127.0.0.1:9000"}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runInstallIntegrations([]string{"--repo", repoDir, "--claude", "--openai", "--antigravity", "--hooks=true"}); err != nil {
		t.Fatalf("runInstallIntegrations failed: %v", err)
	}
	for _, rel := range []string{
		"CLAUDE.md",
		".claude/settings.json",
		".mcp.json",
		"AGENTS.md",
		".codex/hooks.json",
		"GEMINI.md",
		".agents/rules/meshhq-swarm.md",
		".agents/mcp_config.json",
		".git/hooks/pre-commit",
	} {
		if _, err := os.Stat(filepath.Join(repoDir, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("expected installed file %s to exist: %v", rel, err)
		}
	}
	mcpJSON, _ := os.ReadFile(filepath.Join(repoDir, ".mcp.json"))
	if !strings.Contains(string(mcpJSON), "user-custom") || !strings.Contains(string(mcpJSON), "meshhq") {
		t.Fatalf(".mcp.json clobbered existing user-custom server:\n%s", string(mcpJSON))
	}

	// 4. Real local IPC server -> check-lease --handle returns exit code 2 when held by peer
	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	_, err = store.AcquireBatch(lease.AcquireRequest{
		Handle:     "@builder-a",
		Paths:      []string{"main.go"},
		Intent:     "refactor main",
		TTLSeconds: 90,
	})
	if err != nil {
		t.Fatal(err)
	}

	repoHash := computeRepoHash(proj, repoDir)
	srv := ipc.NewServer(repoHash, repoDir, proj, store, gitops.NewManager(repoDir))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("ipc Start: %v", err)
	}
	defer srv.Close()

	// @builder-b blocked with exit code 2 + LEASE_NEGOTIATE hint
	err = runCheckLease([]string{"--repo", repoDir, "--handle", "@builder-b", "--path", "main.go"})
	var exitErr *exitCodeError
	if !errors.As(err, &exitErr) || exitErr.code != 2 || !strings.Contains(exitErr.msg, "LEASE_NEGOTIATE") {
		t.Fatalf("expected exit code 2 + LEASE_NEGOTIATE for contended check-lease, got err=%v", err)
	}

	// @builder-a allowed with nil error
	if err := runCheckLease([]string{"--repo", repoDir, "--handle", "@builder-a", "--path", "main.go"}); err != nil {
		t.Fatalf("expected @builder-a check-lease allowed, got %v", err)
	}

	// 5. Stage AWS secret -> verify-commit MUST block with exit code 1!
	if err := os.WriteFile(filepath.Join(repoDir, "main.go"), []byte("package main\nconst key = \"AKIAIOSFODNN7EXAMPLE\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	addCmd := exec.Command("git", "add", "main.go")
	addCmd.Dir = repoDir
	if out, err := addCmd.CombinedOutput(); err != nil {
		t.Fatalf("git add failed: %v\n%s", err, string(out))
	}

	err = runVerifyCommit([]string{"--repo", repoDir, "--worktree", repoDir, "--handle", "@builder-a"})
	if !errors.As(err, &exitErr) || exitErr.code != 1 {
		t.Fatalf("expected exit code 1 for secret in staged diff, got err=%v", err)
	}

	// Replace with clean code and re-stage -> verify-commit MUST pass!
	if err := os.WriteFile(filepath.Join(repoDir, "main.go"), []byte("package main\nfunc main() { println(\"ok\") }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	addCmd2 := exec.Command("git", "add", "main.go")
	addCmd2.Dir = repoDir
	if out, err := addCmd2.CombinedOutput(); err != nil {
		t.Fatalf("git add clean failed: %v\n%s", err, string(out))
	}

	if err := runVerifyCommit([]string{"--repo", repoDir, "--worktree", repoDir, "--handle", "@builder-a"}); err != nil {
		t.Fatalf("expected clean verify-commit to succeed, got %v", err)
	}
	_ = protocol.HandleBuilderA
}
