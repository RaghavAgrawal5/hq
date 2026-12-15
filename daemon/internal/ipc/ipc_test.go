package ipc

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
)

func TestV2IPCServerCheckLeaseBoardDeltaRecordEditVerifyCommit(t *testing.T) {
	repoDir := t.TempDir()
	proj := config.DefaultProjectConfig("meshhq/ipc-v2-test", "main")
	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	hash := gitops.RepoHash(repoDir)
	srv := NewServer(hash, repoDir, proj, store, gitops.NewManager(repoDir))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := srv.Start(ctx); err != nil {
		t.Fatalf("ipc Start failed: %v", err)
	}
	defer srv.Close()

	client := NewClient(hash)

	// @builder-a acquires lease on app.go
	res, err := store.AcquireBatch(lease.AcquireRequest{
		Handle:     "@builder-a",
		DeviceID:   "dev-1",
		Paths:      []string{"app.go"},
		Intent:     "implement handler",
		TTLSeconds: 90,
	})
	if err != nil || !res.Granted {
		t.Fatalf("AcquireBatch failed: %+v err=%v", res, err)
	}

	// @builder-b check-lease over real Named Pipe / Unix Socket MUST reject with holder & LEASE_NEGOTIATE hint
	start := time.Now()
	chk, err := client.CheckLease(ctx, protocol.IPCCheckLeaseRequest{
		Handle:   "@builder-b",
		Path:     "app.go",
		ToolName: "Edit",
	})
	rtt := time.Since(start)
	if err != nil {
		t.Fatalf("CheckLease IPC failed: %v", err)
	}
	if chk.Allowed || chk.Holder != "@builder-a" || !strings.Contains(chk.NegotiationHint, "LEASE_NEGOTIATE") {
		t.Fatalf("expected denial with @builder-a & LEASE_NEGOTIATE hint, got %+v", chk)
	}
	t.Logf("V2 IPC check-lease denial round-trip: %v (server %.3fms)", rtt, chk.ElapsedMs)

	// @builder-a allowed
	chkA, err := client.CheckLease(ctx, protocol.IPCCheckLeaseRequest{
		Handle: "@builder-a",
		Path:   "app.go",
	})
	if err != nil || !chkA.Allowed {
		t.Fatalf("expected @builder-a allowed, got %+v err=%v", chkA, err)
	}

	// Board delta IPC op
	_, _, _ = store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "sprint-1",
		AuthorHandle: "@builder-a",
		Mentions:     []string{"@builder-b"},
		Kind:         protocol.KindBrief,
		Summary:      "Contracts ready",
		Body:         "Proceed with implementation.",
	})
	delta, err := client.BoardDelta(ctx, protocol.IPCBoardDeltaRequest{Handle: "@builder-b"})
	if err != nil || !delta.OK || len(delta.Messages) != 1 {
		t.Fatalf("BoardDelta IPC failed: %+v err=%v", delta, err)
	}

	// Record-edit extracts AST symbols
	appFile := filepath.Join(repoDir, "app.go")
	if err := os.WriteFile(appFile, []byte("package app\n\nfunc ServeHTTP() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	recResp, err := client.RecordEdit(ctx, protocol.IPCRecordEditRequest{
		Handle: "@builder-a",
		Path:   "app.go",
	})
	if err != nil || !recResp.Recorded || len(recResp.SymbolsExtracted) == 0 {
		t.Fatalf("RecordEdit failed: %+v err=%v", recResp, err)
	}

	// Verify-commit rejects secrets & other-agent leases
	verResp, err := client.VerifyCommit(ctx, protocol.IPCVerifyCommitRequest{
		Handle:      "@builder-b",
		StagedFiles: []string{"app.go"},
		DiffPreview: "+const key = \"AKIAIOSFODNN7EXAMPLE\"\n",
	})
	if err != nil {
		t.Fatalf("VerifyCommit IPC failed: %v", err)
	}
	if verResp.Allowed || len(verResp.Violations) < 2 {
		t.Fatalf("expected >=2 violations (lease, secret), got %+v", verResp)
	}

	// Status check
	st, err := client.Status(ctx, "@builder-a")
	if err != nil || !st.OK || len(st.ActiveLeases) != 1 || st.HeadSeq < 1 {
		t.Fatalf("Status IPC failed: %+v err=%v", st, err)
	}
}

func TestInferWorktreeRootAndWorktreePathNormalization(t *testing.T) {
	repoDir := t.TempDir()
	wtV2 := filepath.Join(repoDir, ".mesh", "worktrees", "builder-a", "T-1")
	wtLegacy := filepath.Join(repoDir, ".mesh", "worktrees", "T-9")
	if err := os.MkdirAll(filepath.Join(wtV2, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wtLegacy, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Simulate Git worktree `.git` regular file pointers
	if err := os.WriteFile(filepath.Join(wtV2, ".git"), []byte("gitdir: ../../../.git/worktrees/T-1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtLegacy, ".git"), []byte("gitdir: ../../.git/worktrees/T-9\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	gotV2 := InferWorktreeRoot(repoDir, filepath.Join(wtV2, "src", "shared.ts"), "")
	if !strings.EqualFold(filepath.Clean(gotV2), filepath.Clean(wtV2)) {
		t.Fatalf("expected V2 worktree %s, got %s", wtV2, gotV2)
	}
	gotLegacy := InferWorktreeRoot(repoDir, filepath.Join(wtLegacy, "src", "shared.ts"), "")
	if !strings.EqualFold(filepath.Clean(gotLegacy), filepath.Clean(wtLegacy)) {
		t.Fatalf("expected legacy worktree %s, got %s", wtLegacy, gotLegacy)
	}
	gotCwd := InferWorktreeRoot(repoDir, "src/shared.ts", wtV2)
	if !strings.EqualFold(filepath.Clean(gotCwd), filepath.Clean(wtV2)) {
		t.Fatalf("expected cwd-inferred worktree %s, got %s", wtV2, gotCwd)
	}
	if gotMain := InferWorktreeRoot(repoDir, filepath.Join(repoDir, "src", "shared.ts"), repoDir); gotMain != "" {
		t.Fatalf("expected empty worktree for main repo path, got %s", gotMain)
	}

	// Verify IPC CheckLease normalizes <wtV2>/src/shared.ts -> src/shared.ts even if caller omits Worktree!
	proj := config.DefaultProjectConfig("meshhq/ipc-wt-test", "main")
	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	_, _ = store.AcquireBatch(lease.AcquireRequest{
		Handle:     "@builder-a",
		Paths:      []string{"src/shared.ts"},
		Intent:     "edit shared",
		TTLSeconds: 90,
	})
	hash := gitops.RepoHash(repoDir)
	srv := NewServer(hash, repoDir, proj, store, gitops.NewManager(repoDir))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	cli := NewClient(hash)
	chk, err := cli.CheckLease(ctx, protocol.IPCCheckLeaseRequest{
		Handle: "@builder-b",
		Path:   filepath.Join(wtV2, "src", "shared.ts"),
	})
	if err != nil || chk.Allowed || chk.Holder != "@builder-a" {
		t.Fatalf("expected worktree path CheckLease to block on src/shared.ts held by @builder-a, got %+v err=%v", chk, err)
	}
}
