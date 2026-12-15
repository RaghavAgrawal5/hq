package gitops

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func initTempRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\n\nfunc Hello() string {\n\treturn \"v1\"\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "shared.go"), []byte("package app\n\nconst Mode = \"base\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "initial commit")
	return dir
}

func TestGitVersionAndWorktreeShadowWIPConflictRadar(t *testing.T) {
	ctx := context.Background()
	ver, err := CheckGitVersion(ctx)
	if err != nil {
		t.Fatalf("CheckGitVersion failed: %v", err)
	}
	t.Logf("Git version: %s", ver)

	repoDir := initTempRepo(t)
	mgr := NewManager(repoDir)

	baseHead, err := mgr.HeadSHA(ctx, repoDir)
	if err != nil {
		t.Fatalf("HeadSHA failed: %v", err)
	}

	// Provision two isolated worktrees under .mesh/worktrees/{handle}/{task_id}
	wtA, err := mgr.CreateWorktree(ctx, "@builder-a", "TASK-101", "Auth Handler", "HEAD")
	if err != nil {
		t.Fatalf("CreateWorktree A failed: %v", err)
	}
	wtB, err := mgr.CreateWorktree(ctx, "@builder-b", "TASK-102", "Billing Guard", "HEAD")
	if err != nil {
		t.Fatalf("CreateWorktree B failed: %v", err)
	}
	if wtA.Path == wtB.Path {
		t.Fatalf("worktrees must be isolated: %s vs %s", wtA.Path, wtB.Path)
	}
	if !strings.Contains(filepath.ToSlash(wtA.Path), ".mesh/worktrees/builder-a/TASK-101") {
		t.Fatalf("expected handle-scoped worktree path, got %s", wtA.Path)
	}

	// Edit conflicting lines in app.go inside each worktree without committing to HEAD!
	if err := os.WriteFile(filepath.Join(wtA.Path, "app.go"), []byte("package app\n\nfunc Hello() string {\n\treturn \"agent-a-auth\"\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtB.Path, "app.go"), []byte("package app\n\nfunc Hello() string {\n\treturn \"agent-b-billing\"\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Push shadow WIP snapshots
	wipA, err := mgr.PushShadowWIP(ctx, wtA.Path, "@builder-a", "TASK-101", false)
	if err != nil {
		t.Fatalf("PushShadowWIP A failed: %v", err)
	}
	wipB, err := mgr.PushShadowWIP(ctx, wtB.Path, "@builder-b", "TASK-102", false)
	if err != nil {
		t.Fatalf("PushShadowWIP B failed: %v", err)
	}

	// Verify HEAD was NEVER mutated in either worktree or main repo!
	headAfterA, _ := mgr.HeadSHA(ctx, wtA.Path)
	headAfterB, _ := mgr.HeadSHA(ctx, wtB.Path)
	headAfterMain, _ := mgr.HeadSHA(ctx, repoDir)
	if headAfterA != baseHead || headAfterB != baseHead || headAfterMain != baseHead {
		t.Fatalf("HEAD mutated by shadow WIP! base=%s A=%s B=%s main=%s", baseHead, headAfterA, headAfterB, headAfterMain)
	}

	// Speculative merge-tree conflict radar MUST detect the conflict on app.go with hunk preview
	res, err := mgr.CheckConflicts(ctx, wipA.Ref, wipB.Ref, "")
	if err != nil {
		t.Fatalf("CheckConflicts failed: %v", err)
	}
	if !res.HasConflicts {
		t.Fatalf("expected conflict between %s and %s, got clean merge", wipA.Ref, wipB.Ref)
	}
	if len(res.ConflictingPaths) != 1 || res.ConflictingPaths[0] != "app.go" {
		t.Fatalf("expected conflicting path [app.go], got %v", res.ConflictingPaths)
	}
	if len(res.Hunks) == 0 || !strings.Contains(res.Hunks[0].Preview, "<<<<<<<") {
		t.Fatalf("expected conflict hunk preview with markers, got %+v", res.Hunks)
	}

	// Test FetchAndAdviseRebase helper
	adv, err := mgr.FetchAndAdviseRebase(ctx, wtA.Path, "main")
	if err != nil || adv.DefaultBranch != "main" {
		t.Fatalf("FetchAndAdviseRebase failed: %+v err=%v", adv, err)
	}

	// Test refs/mesh/context compaction & secret scrubbing
	_, err = mgr.CompactContext(ctx, []ContextGotcha{
		{
			ID:        "g-1",
			ScopePath: "app.go",
			Severity:  "warning",
			Discovery: "Never commit token ghp_1234567890abcdefghijklmnopqrstuvwxyz in app.go",
			Author:    "@builder-a",
		},
	}, "Sprint 1 compacted")
	if err != nil {
		t.Fatalf("CompactContext failed: %v", err)
	}

	archive, err := mgr.ReadContext(ctx)
	if err != nil {
		t.Fatalf("ReadContext failed: %v", err)
	}
	if len(archive.Gotchas) != 1 {
		t.Fatalf("expected 1 gotcha, got %d", len(archive.Gotchas))
	}
	if strings.Contains(archive.Gotchas[0].Discovery, "ghp_") {
		t.Fatalf("secret leaked into refs/mesh/context: %q", archive.Gotchas[0].Discovery)
	}
	if !strings.Contains(archive.Gotchas[0].Discovery, "[REDACTED:github_token]") {
		t.Fatalf("expected redacted token in gotcha: %q", archive.Gotchas[0].Discovery)
	}

	// Cleanup worktree
	if err := mgr.RemoveWorktree(ctx, "@builder-a", "TASK-101", true); err != nil {
		t.Fatalf("RemoveWorktree failed: %v", err)
	}
}

// The daemon writes a task-scoped AGENTS.md into each worktree; `git add -A` by the agent must
// not pick it up, or every PR carries it and the repo's own AGENTS.md gets overwritten on merge.
func TestHideFromCommitsKeepsWorktreeAgentsMDOutOfCommits(t *testing.T) {
	ctx := context.Background()
	for _, tracked := range []bool{false, true} {
		repo := initTempRepo(t)
		git := func(dir string, args ...string) string {
			t.Helper()
			cmd := exec.Command("git", append([]string{"-c", "user.name=T", "-c", "user.email=t@example.com"}, args...)...)
			cmd.Dir = dir
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
			return strings.TrimSpace(string(out))
		}
		if tracked {
			if err := os.WriteFile(filepath.Join(repo, "AGENTS.md"), []byte("# repo-wide instructions\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			git(repo, "add", "AGENTS.md")
			git(repo, "commit", "-qm", "add AGENTS.md")
		}
		m := NewManager(repo)
		wt, err := m.CreateWorktree(ctx, "@builder-a", "T-1", "store", "HEAD")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wt.Path, "AGENTS.md"), []byte("# task-scoped T-1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := m.HideFromCommits(ctx, wt.Path, "AGENTS.md"); err != nil {
			t.Fatalf("tracked=%v: %v", tracked, err)
		}
		if err := m.HideFromCommits(ctx, wt.Path, "AGENTS.md"); err != nil { // idempotent
			t.Fatalf("tracked=%v second call: %v", tracked, err)
		}
		if st := git(wt.Path, "status", "--porcelain"); st != "" {
			t.Fatalf("tracked=%v: AGENTS.md still visible to git: %q", tracked, st)
		}
		if err := os.WriteFile(filepath.Join(wt.Path, "work.go"), []byte("package app\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		git(wt.Path, "add", "-A")
		if files := git(wt.Path, "diff", "--cached", "--name-only"); files != "work.go" {
			t.Fatalf("tracked=%v: agent commit would contain %q, want only work.go", tracked, files)
		}
		if tracked {
			if b, _ := os.ReadFile(filepath.Join(repo, "AGENTS.md")); string(b) != "# repo-wide instructions\n" {
				t.Fatalf("main checkout AGENTS.md changed: %q", b)
			}
		}
	}
}
