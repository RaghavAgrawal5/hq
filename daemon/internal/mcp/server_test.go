package mcpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/ipc"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
	syncclient "github.com/meshhq/daemon/internal/sync"
)

func initTestGitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=MeshTest",
			"GIT_AUTHOR_EMAIL=test@meshhq.local",
			"GIT_COMMITTER_NAME=MeshTest",
			"GIT_COMMITTER_EMAIL=test@meshhq.local",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\n\nfunc Route() string {\n\treturn \"base\"\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "billing.go"), []byte("package app\n\nfunc Charge() int {\n\treturn 100\n}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "initial commit")
	return dir
}

func TestContextCapsuleDeterministic800TokenCap(t *testing.T) {
	baseSHA := "abc1234567890"
	longDesc := strings.Repeat("Detailed architectural requirement and migration notes for autonomous micro-swarms. ", 80)
	gotchas := make([]protocol.GotchaRecord, 0, 30)
	for i := 0; i < 30; i++ {
		sev := "info"
		if i == 0 {
			sev = "critical"
		}
		gotchas = append(gotchas, protocol.GotchaRecord{
			GotchaID:     protocol.NewID("g"),
			AuthorHandle: "@builder-a",
			ScopePath:    "daemon/internal/lease/store.go",
			Module:       "daemon",
			Severity:     sev,
			Discovery:    strings.Repeat("Watch out for WAL busy timeout under parallel writers. ", 5),
			CreatedAtMs:  protocol.NowMs(),
		})
	}
	peerLeases := make([]protocol.LeaseRecord, 0, 10)
	for i := 0; i < 10; i++ {
		peerLeases = append(peerLeases, protocol.LeaseRecord{
			LeaseID:     protocol.NewID("ls"),
			Path:        "daemon/internal/lease/other.go",
			Handle:      "@builder-b",
			Intent:      "refactoring lease cache and metrics",
			ExpiresAtMs: protocol.NowMs() + 60_000,
		})
	}

	task := protocol.TaskRecord{
		TaskID:            "T-800",
		SprintID:          "sprint-2",
		Title:             "Implement zero-conflict lease store",
		Description:       longDesc,
		WriteScope:        []string{"daemon/internal/lease/**"},
		ReadOnlyContracts: []string{"contracts/protocol.schema.json", "contracts/CONTRACT_NOTES.md"},
		DefinitionOfDone:  []string{"Unit tests pass", "10-way concurrent race test passes"},
	}

	cap1 := BuildContextCapsule(task, &baseSHA, gotchas, peerLeases, []string{"go test ./..."}, 800)
	cap2 := BuildContextCapsule(task, &baseSHA, gotchas, peerLeases, []string{"go test ./..."}, 800)

	if cap1.EstimatedTokens > 800 || cap1.MaxTokens != 800 {
		t.Fatalf("capsule exceeded 800-token cap: estimated=%d max=%d", cap1.EstimatedTokens, cap1.MaxTokens)
	}
	if !cap1.Truncated {
		t.Fatalf("expected truncated=true for oversized inputs")
	}
	if cap1.TaskID != "T-800" || len(cap1.WriteScope) != 1 || cap1.ContractBaseSHA == nil || *cap1.ContractBaseSHA != baseSHA || len(cap1.ReadOnlyContracts) != 2 {
		t.Fatalf("priority-1 fields dropped: %+v", cap1)
	}
	b1, _ := json.Marshal(cap1)
	b2, _ := json.Marshal(cap2)
	if string(b1) != string(b2) {
		t.Fatalf("capsule builder not deterministic")
	}
	if EstimateTokens(string(b1)) > 800 {
		t.Fatalf("independent token estimate exceeded 800: %d", EstimateTokens(string(b1)))
	}
}

func TestExact8Tools5ResourcesAndSkillsOverMCP(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	proj := config.DefaultProjectConfig("meshhq/meshhq", "main")
	engine := NewEngine(filepath.Clean(filepath.Join("..", "..", "..")), proj, store, nil, nil, "@builder-a", "dev-1", nil)
	httpSrv := httptest.NewServer(engine.HTTPHandler())
	defer httpSrv.Close()

	cli := mcp.NewClient(&mcp.Implementation{Name: "inspector", Version: "2.0.0"}, nil)
	sess, err := cli.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:             httpSrv.URL + "/mcp",
		DisableStandaloneSSE: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	// Verify EXACT 8 V2 MCP tools (and zero V1 tools!)
	toolsRes, err := sess.ListTools(ctx, &mcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	gotTools := map[string]bool{}
	for _, tool := range toolsRes.Tools {
		gotTools[tool.Name] = true
	}
	expected8 := []string{
		"mesh_join_swarm",
		"mesh_board_read",
		"mesh_board_post",
		"mesh_claim_task",
		"mesh_lease",
		"mesh_park_until",
		"mesh_handoff_pr",
		"mesh_submit_verdict",
	}
	if len(gotTools) != 8 {
		t.Fatalf("expected exactly 8 V2 MCP tools, got %d: %v", len(gotTools), gotTools)
	}
	for _, name := range expected8 {
		if !gotTools[name] {
			t.Fatalf("missing canonical V2 tool %q", name)
		}
	}

	// Verify all 5 canonical read-only MCP resources + 3 Skills-over-MCP resources + 2 read-only UI cards
	for _, uri := range []string{
		"mesh://board/recent",
		"mesh://sprint/dag",
		"mesh://locks/active",
		"mesh://gotchas/daemon",
		"mesh://conflicts/radar",
		"mesh://skills/meshhq-swarm-worker",
		"mesh://skills/meshhq-verifier",
		"mesh://skills/meshhq-sprint-architect",
		"mesh://ui/sprint-card",
		"mesh://ui/lock-badge",
	} {
		rr, err := sess.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri})
		if err != nil || len(rr.Contents) == 0 || rr.Contents[0].Text == "" {
			t.Fatalf("ReadResource %s failed: rr=%+v err=%v", uri, rr, err)
		}
	}

	// Verify Skills over MCP via prompts/list & prompts/get
	promptsRes, err := sess.ListPrompts(ctx, &mcp.ListPromptsParams{})
	if err != nil || len(promptsRes.Prompts) != 3 {
		t.Fatalf("expected 3 Skills-over-MCP prompts, got %+v err=%v", promptsRes, err)
	}
	gp, err := sess.GetPrompt(ctx, &mcp.GetPromptParams{Name: "meshhq-swarm-worker"})
	if err != nil || len(gp.Messages) == 0 {
		t.Fatalf("GetPrompt meshhq-swarm-worker failed: %+v err=%v", gp, err)
	}
}

// TestThreeAgentTwoDeviceAutonomousMicroSwarmIntegration exercises V2 Gate 1 end-to-end:
//  - Device 1: `@builder-a` (claude_code/anthropic) + `@builder-b` (codex/openai) over local Streamable HTTP MCP + real local Named Pipe / Unix Socket IPC + real temp Git repo.
//  - Device 2: `@verifier` (antigravity/google) connected over real WebSocket (Ed25519 JWT verified) to a mock V2 SprintRoomDO relaying board/wake events across devices.
//  Proves:
//   (a) Autonomous LEASE_NEGOTIATE -> LEASE_YIELD between @builder-a and @builder-b with ZERO human input + <10ms IPC PreToolUse check-lease block;
//   (b) Parked @verifier via mesh_park_until receives ZERO wakeups while builders chat, waking ONLY on HANDOFF_PR across WSS -> submits cross-model APPROVE verdict;
//   (c) Intentional shadow-WIP edit triggers CONFLICT_ALERT via `git merge-tree --write-tree` without mutating HEAD.
func TestThreeAgentTwoDeviceAutonomousMicroSwarmIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// --- Mock V2 SprintRoomDO relay connecting Device 1 & Device 2 over real WebSockets ---
	kpDev1, err := config.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	kpDev2, err := config.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}

	var hubMu sync.Mutex
	type peerConn struct {
		handle   string
		conn     *websocket.Conn
		parked   bool
		waitTags []string
	}
	peers := map[*websocket.Conn]*peerConn{}
	var verifierFramesWhileParked atomic.Int32

	mockEdge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws/meshhq/gate1-v2" {
			http.NotFound(w, r)
			return
		}
		// Verify Ed25519 JWT from either Device 1 or Device 2!
		authHdr := r.Header.Get("Authorization")
		tok := strings.TrimPrefix(authHdr, "Bearer ")
		_, err1 := config.VerifyJWT(tok, kpDev1.Public, time.Now())
		_, err2 := config.VerifyJWT(tok, kpDev2.Public, time.Now())
		if err1 != nil && err2 != nil {
			http.Error(w, "unauthorized jwt", http.StatusUnauthorized)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			hubMu.Lock()
			delete(peers, c)
			hubMu.Unlock()
			c.CloseNow()
		}()

		pc := &peerConn{handle: r.URL.Query().Get("handle"), conn: c}
		hubMu.Lock()
		peers[c] = pc
		hubMu.Unlock()

		// Send empty V2 ROOM_SNAPSHOT
		snapEnv, _ := protocol.NewEnvelope(protocol.EventRoomSnapshot, "meshhq/gate1-v2", "sprint-room-do", protocol.RoomSnapshotPayload{
			Repo:           "meshhq/gate1-v2",
			SwarmHalted:    false,
			AgentPresence:  []protocol.AgentPresence{},
			BoardMessages:  []protocol.BoardMessage{},
			HeadSeq:        0,
			Leases:         []protocol.LeaseRecord{},
			SymbolClaims:   []protocol.SymbolClaimRecord{},
			ActiveTasks:    []protocol.TaskRecord{},
			ConflictMatrix: []protocol.ConflictMatrixEntry{},
			WaitGraph:      []protocol.WaitGraphEdge{},
			SnapshotTsMs:   protocol.NowMs(),
		})
		sb, _ := json.Marshal(snapEnv)
		_ = c.Write(r.Context(), websocket.MessageText, sb)

		for {
			_, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var env protocol.Envelope
			if err := json.Unmarshal(data, &env); err != nil {
				continue
			}

			switch env.Type {
			case protocol.EventAgentJoin:
				var p protocol.AgentJoinPayload
				_ = json.Unmarshal(env.Payload, &p)
				hubMu.Lock()
				if p.RequestedHandle != "" {
					pc.handle = p.RequestedHandle
				}
				hubMu.Unlock()
			case protocol.EventParkWait:
				var p protocol.ParkWaitPayload
				_ = json.Unmarshal(env.Payload, &p)
				hubMu.Lock()
				pc.parked = true
				pc.waitTags = p.WaitForTags
				hubMu.Unlock()
			case protocol.EventBoardPost:
				var p protocol.BoardPostPayload
				_ = json.Unmarshal(env.Payload, &p)
				hubMu.Lock()
				for oc, op := range peers {
					if oc == c {
						continue
					}
					if op.parked {
						// Hibernation filter: ONLY send WAKE_SIGNAL when message matches parked tags!
						matched := ""
						for _, m := range p.Mentions {
							if strings.EqualFold(m, op.handle) || strings.EqualFold(m, "@all") {
								matched = m
								break
							}
						}
						if matched == "" {
							for _, tag := range op.waitTags {
								if strings.EqualFold(tag, p.Kind) {
									matched = tag
									break
								}
							}
						}
						if matched == "" {
							continue // Zero frames sent to parked verifier while builders chat!
						}
						op.parked = false
						wakeEnv, _ := protocol.NewEnvelope(protocol.EventWakeSignal, "meshhq/gate1-v2", "sprint-room-do", protocol.WakeSignalPayload{
							Handle:     op.handle,
							MatchedTag: matched,
							TriggerSeq: p.Seq,
							HeadSeq:    p.Seq,
							Delta: []protocol.BoardMessage{{
								Seq:          p.Seq,
								SprintID:     p.SprintID,
								ThreadID:     p.ThreadID,
								AuthorHandle: p.AuthorHandle,
								Mentions:     p.Mentions,
								Kind:         p.Kind,
								Summary:      p.Summary,
								Body:         p.Body,
								Refs:         p.Refs,
								Scrubbed:     true,
								CreatedAtMs:  p.CreatedAtMs,
							}},
							EstimatedTokens:  64,
							ParkedDurationMs: 50,
						})
						wb, _ := json.Marshal(wakeEnv)
						_ = oc.Write(context.Background(), websocket.MessageText, wb)
					} else {
						if op.handle == "@verifier" {
							verifierFramesWhileParked.Add(1)
						}
						_ = oc.Write(context.Background(), websocket.MessageText, data)
					}
				}
				hubMu.Unlock()
			}
		}
	}))
	defer mockEdge.Close()

	// --- Device 1 Setup (Builders A & B + Real Temp Git Repo + Real IPC Named Pipe / UDS) ---
	repoDir := initTestGitRepo(t)
	proj := config.DefaultProjectConfig("meshhq/gate1-v2", "main")
	storeDev1, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer storeDev1.Close()

	baseSHA := "deadbeef0123"
	_ = storeDev1.SetSprintSummary(&protocol.SprintSummary{
		SprintID:         "sprint-v2",
		Name:             "V2 Autonomous Gate 1 Sprint",
		Status:           "active",
		ContractsFrozen:  true,
		ContractBaseSHA:  &baseSHA,
		TotalStoryPoints: 8,
	})
	_ = storeDev1.UpsertTask(protocol.TaskRecord{
		TaskID:            "TASK-A",
		SprintID:          "sprint-v2",
		Title:             "Auth Router",
		Description:       "Update app.go routing logic",
		StoryPoints:       5,
		Status:            "ready",
		WriteScope:        []string{"app.go"},
		ReadOnlyContracts: []string{"contracts/protocol.schema.json"},
		DependsOn:         []string{},
		DefinitionOfDone:  []string{"go test ./... passes"},
	})
	_ = storeDev1.UpsertTask(protocol.TaskRecord{
		TaskID:            "TASK-B",
		SprintID:          "sprint-v2",
		Title:             "Billing Flow",
		Description:       "Update billing.go charge logic",
		StoryPoints:       3,
		Status:            "ready",
		WriteScope:        []string{"billing.go"},
		ReadOnlyContracts: []string{"contracts/protocol.schema.json"},
		DependsOn:         []string{},
		DefinitionOfDone:  []string{"go test ./... passes"},
	})

	gitMgr := gitops.NewManager(repoDir)
	repoHash := gitops.RepoHash(repoDir)
	ipcSrv := ipc.NewServer(repoHash, repoDir, proj, storeDev1, gitMgr)
	if err := ipcSrv.Start(ctx); err != nil {
		t.Fatalf("ipc Start: %v", err)
	}
	defer ipcSrv.Close()
	ipcClient := ipc.NewClient(repoHash)

	syncDev1 := syncclient.NewClient(syncclient.Config{
		EdgeURL:        mockEdge.URL,
		Repo:           "meshhq/gate1-v2",
		Handle:         "@builder-a",
		AgentRuntime:   protocol.RuntimeClaudeCode,
		ModelFamily:    protocol.ModelAnthropic,
		DeviceID:       "device-1",
		Keypair:        kpDev1,
		InitialBackoff: 30 * time.Millisecond,
	}, storeDev1)
	syncDev1.Start(ctx)

	engineDev1 := NewEngine(repoDir, proj, storeDev1, gitMgr, syncDev1, "", "device-1", nil)
	httpDev1 := httptest.NewServer(engineDev1.HTTPHandler())
	defer httpDev1.Close()

	// --- Device 2 Setup (Remote @verifier over WSS + its own MCP Server) ---
	storeDev2, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer storeDev2.Close()

	syncDev2 := syncclient.NewClient(syncclient.Config{
		EdgeURL:        mockEdge.URL,
		Repo:           "meshhq/gate1-v2",
		Handle:         "@verifier",
		AgentRuntime:   protocol.RuntimeAntigravity,
		ModelFamily:    protocol.ModelGoogle,
		PreferredRole:  protocol.RoleVerifier,
		DeviceID:       "device-2",
		Keypair:        kpDev2,
		InitialBackoff: 30 * time.Millisecond,
	}, storeDev2)
	syncDev2.Start(ctx)

	engineDev2 := NewEngine(t.TempDir(), proj, storeDev2, nil, syncDev2, "", "device-2", nil)
	httpDev2 := httptest.NewServer(engineDev2.HTTPHandler())
	defer httpDev2.Close()

	// Wait until BOTH Device 1 & Device 2 WebSockets are connected to mock Edge!
	waitConn := time.Now().Add(3 * time.Second)
	for time.Now().Before(waitConn) && (!syncDev1.IsConnected() || !syncDev2.IsConnected()) {
		time.Sleep(15 * time.Millisecond)
	}
	if !syncDev1.IsConnected() || !syncDev2.IsConnected() {
		t.Fatalf("devices failed to connect over WSS: dev1=%v dev2=%v", syncDev1.IsConnected(), syncDev2.IsConnected())
	}

	// Connect 3 real MCP clients: @builder-a & @builder-b on Device 1, @verifier on Device 2!
	cliA := mcp.NewClient(&mcp.Implementation{Name: "claude-code", Version: "2.0.0"}, nil)
	sessA, err := cliA.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: httpDev1.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sessA.Close()

	cliB := mcp.NewClient(&mcp.Implementation{Name: "codex", Version: "2.0.0"}, nil)
	sessB, err := cliB.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: httpDev1.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sessB.Close()

	cliV := mcp.NewClient(&mcp.Implementation{Name: "antigravity", Version: "2.0.0"}, nil)
	sessV, err := cliV.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: httpDev2.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sessV.Close()

	// 1. All 3 agents join the micro-swarm
	resJoinA, err := sessA.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic", "device_id": "device-1"},
	})
	if err != nil {
		t.Fatalf("join A: %v", err)
	}
	var joinA JoinSwarmOutput
	if err := DecodeToolResult(resJoinA, &joinA); err != nil || joinA.Handle != "@builder-a" {
		t.Fatalf("unexpected join A: %+v err=%v", joinA, err)
	}

	resJoinB, err := sessB.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "codex", "model_family": "openai", "device_id": "device-1"},
	})
	if err != nil {
		t.Fatalf("join B: %v", err)
	}
	var joinB JoinSwarmOutput
	if err := DecodeToolResult(resJoinB, &joinB); err != nil || joinB.Handle != "@builder-b" {
		t.Fatalf("unexpected join B: %+v err=%v", joinB, err)
	}

	resJoinV, err := sessV.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "antigravity", "model_family": "google", "preferred_role": "verifier", "device_id": "device-2"},
	})
	if err != nil {
		t.Fatalf("join V: %v", err)
	}
	var joinV JoinSwarmOutput
	if err := DecodeToolResult(resJoinV, &joinV); err != nil || joinV.Handle != "@verifier" {
		t.Fatalf("unexpected join V: %+v err=%v", joinV, err)
	}
	// Mirror @verifier presence on Device 1 so cross-model assignment selects @verifier cleanly
	_ = storeDev1.UpsertPresence(protocol.AgentPresence{
		Handle:       "@verifier",
		AgentRuntime: "antigravity",
		ModelFamily:  "google",
		DeviceID:     "device-2",
		Role:         "verifier",
		State:        protocol.PresenceParkedWaiting,
	})

	// 2. Park @verifier on Device 2 via zero-token MCP Task `mesh_park_until`!
	parkOutCh := make(chan ParkUntilOutput, 1)
	parkErrCh := make(chan error, 1)
	go func() {
		res, err := sessV.CallTool(ctx, &mcp.CallToolParams{
			Name: "mesh_park_until",
			Arguments: map[string]any{
				"wait_for_tags": []string{"@verifier", "HANDOFF_PR"},
				"timeout_sec":   15,
			},
		})
		if err != nil {
			parkErrCh <- err
			return
		}
		var out ParkUntilOutput
		if err := DecodeToolResult(res, &out); err != nil {
			parkErrCh <- err
			return
		}
		parkOutCh <- out
	}()

	// Wait until @verifier is parked locally AND PARK_WAIT reached mock Edge!
	parkDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(parkDeadline) {
		hubMu.Lock()
		edgeParked := false
		for _, op := range peers {
			if op.handle == "@verifier" && op.parked {
				edgeParked = true
			}
		}
		hubMu.Unlock()
		if storeDev2.IsParked("@verifier") && edgeParked {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !storeDev2.IsParked("@verifier") {
		t.Fatalf("@verifier failed to enter parked state")
	}

	// 3. Both builders claim isolated tasks -> .mesh/worktrees/{handle}/{task_id}
	resClaimA, err := sessA.CallTool(ctx, &mcp.CallToolParams{Name: "mesh_claim_task", Arguments: map[string]any{"task_id": "TASK-A"}})
	if err != nil {
		t.Fatal(err)
	}
	var claimA ClaimTaskOutput
	if err := DecodeToolResult(resClaimA, &claimA); err != nil || !claimA.Claimed || !strings.Contains(filepath.ToSlash(*claimA.WorktreePath), ".mesh/worktrees/builder-a/TASK-A") {
		t.Fatalf("claim A failed: %+v err=%v", claimA, err)
	}

	resClaimB, err := sessB.CallTool(ctx, &mcp.CallToolParams{Name: "mesh_claim_task", Arguments: map[string]any{"task_id": "TASK-B"}})
	if err != nil {
		t.Fatal(err)
	}
	var claimB ClaimTaskOutput
	if err := DecodeToolResult(resClaimB, &claimB); err != nil || !claimB.Claimed || !strings.Contains(filepath.ToSlash(*claimB.WorktreePath), ".mesh/worktrees/builder-b/TASK-B") {
		t.Fatalf("claim B failed: %+v err=%v", claimB, err)
	}

	// 4. Gate 1(a): @builder-a acquires lease on app.go -> @builder-b IPC check-lease rejected <10ms -> LEASE_NEGOTIATE -> autonomous LEASE_YIELD!
	// Use local store for immediate Device 1 lease (since mock Edge focuses on board/wake relay)
	if _, err := storeDev1.AcquireBatch(lease.AcquireRequest{
		Handle:     "@builder-a",
		DeviceID:   "device-1",
		Paths:      []string{"app.go"},
		Symbols:    []string{"Route"},
		Intent:     "implement auth router",
		TTLSeconds: 90,
	}); err != nil {
		t.Fatal(err)
	}

	// Warm up IPC then assert <10ms PreToolUse rejection with holder & negotiation hint!
	_, _ = ipcClient.Status(ctx, "@builder-b")
	var chkB *protocol.IPCCheckLeaseResponse
	var minRTT time.Duration
	for i := 0; i < 5; i++ {
		t0 := time.Now()
		resp, err := ipcClient.CheckLease(ctx, protocol.IPCCheckLeaseRequest{
			Handle:   "@builder-b",
			Path:     "app.go",
			ToolName: "Edit",
			Worktree: *claimB.WorktreePath,
		})
		dt := time.Since(t0)
		if err != nil {
			t.Fatalf("IPC CheckLease failed: %v", err)
		}
		if i == 0 || dt < minRTT {
			minRTT = dt
		}
		chkB = resp
	}
	if chkB.Allowed || chkB.Holder != "@builder-a" || !strings.Contains(chkB.NegotiationHint, "LEASE_NEGOTIATE") {
		t.Fatalf("expected IPC denial with @builder-a & LEASE_NEGOTIATE hint, got %+v", chkB)
	}
	if minRTT >= 10*time.Millisecond {
		t.Fatalf("expected IPC PreToolUse check-lease in <10ms, min=%v", minRTT)
	}
	t.Logf("V2 Gate 1 IPC PreToolUse denial latency: min=%v server=%.3fms (holder=%s)", minRTT, chkB.ElapsedMs, chkB.Holder)

	// @builder-b posts LEASE_NEGOTIATE to @builder-a on the shared board (NOT mentioning @verifier!)
	resPostNeg, err := sessB.CallTool(ctx, &mcp.CallToolParams{
		Name: "mesh_board_post",
		Arguments: map[string]any{
			"thread_id": "lease-app",
			"mentions":  []string{"@builder-a"},
			"kind":      "LEASE_NEGOTIATE",
			"summary":   "Requesting yield on app.go",
			"body":      "Ready to wire billing route once your auth handler is saved.",
			"refs":      map[string]any{"paths": []string{"app.go"}},
		},
	})
	if err != nil {
		t.Fatalf("board_post LEASE_NEGOTIATE: %v", err)
	}
	var postNeg BoardPostOutput
	if err := DecodeToolResult(resPostNeg, &postNeg); err != nil || postNeg.Seq < 1 {
		t.Fatalf("decode postNeg: %+v err=%v", postNeg, err)
	}

	// @builder-a autonomously yields app.go directly to @builder-b via mesh_lease(action: "yield")!
	resYield, err := sessA.CallTool(ctx, &mcp.CallToolParams{
		Name: "mesh_lease",
		Arguments: map[string]any{
			"action":        "yield",
			"paths":         []string{"app.go"},
			"symbols":       []string{},
			"target_handle": "@builder-b",
			"intent":        "wire billing route",
		},
	})
	if err != nil {
		t.Fatalf("mesh_lease yield: %v", err)
	}
	var yieldOut LeaseOutput
	if err := DecodeToolResult(resYield, &yieldOut); err != nil || yieldOut.Yielded == nil || !*yieldOut.Yielded || yieldOut.YieldedTo != "@builder-b" {
		t.Fatalf("expected atomic lease yield to @builder-b, got %+v err=%v", yieldOut, err)
	}
	// Verify @builder-b is now ALLOWED via local IPC!
	chkBAfter, err := ipcClient.CheckLease(ctx, protocol.IPCCheckLeaseRequest{Handle: "@builder-b", Path: "app.go"})
	if err != nil || !chkBAfter.Allowed {
		t.Fatalf("expected @builder-b allowed after yield, got %+v err=%v", chkBAfter, err)
	}

	// Confirm @verifier on Device 2 STILL received ZERO wakeups during builder lease negotiation!
	time.Sleep(80 * time.Millisecond)
	select {
	case ev := <-parkOutCh:
		t.Fatalf("@verifier woke prematurely during builder negotiation: %+v", ev)
	case err := <-parkErrCh:
		t.Fatalf("@verifier park errored: %v", err)
	default:
	}

	// 5. Gate 1(c): Conflicting edits in both worktrees trigger CONFLICT_ALERT via git merge-tree --write-tree without mutating HEAD!
	headBefore, _ := gitMgr.HeadSHA(ctx, repoDir)
	_ = os.WriteFile(filepath.Join(*claimA.WorktreePath, "app.go"), []byte("package app\n\nfunc Route() string {\n\treturn \"builder-a-auth\"\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(*claimB.WorktreePath, "app.go"), []byte("package app\n\nfunc Route() string {\n\treturn \"builder-b-billing\"\n}\n"), 0o644)

	if _, err := gitMgr.PushShadowWIP(ctx, *claimB.WorktreePath, "@builder-b", "TASK-B", false); err != nil {
		t.Fatalf("PushShadowWIP B: %v", err)
	}
	conflicts, err := engineDev1.RunShadowWIPConflictScan(ctx, "@builder-a", "TASK-A", *claimA.WorktreePath)
	if err != nil || len(conflicts) == 0 || conflicts[0].ConflictingPaths[0] != "app.go" {
		t.Fatalf("expected shadow-WIP merge-tree conflict on app.go, got %+v err=%v", conflicts, err)
	}
	headAfter, _ := gitMgr.HeadSHA(ctx, repoDir)
	if headAfter != headBefore {
		t.Fatalf("HEAD mutated during shadow WIP / merge-tree! before=%s after=%s", headBefore, headAfter)
	}
	// Verify CONFLICT_ALERT was posted on the shared board tagging @builder-a & @builder-b
	// Drain cursor-paginated <=400-token deltas cleanly
	var allBoardMsgs []protocol.BoardMessage
	for page := 0; page < 5; page++ {
		deltaA, err := storeDev1.ReadBoardDelta("@builder-a", nil, false, 400)
		if err != nil {
			t.Fatal(err)
		}
		if deltaA.EstimatedTokens > 400 {
			t.Fatalf("board delta page %d exceeded 400 tokens: %d", page, deltaA.EstimatedTokens)
		}
		allBoardMsgs = append(allBoardMsgs, deltaA.Messages...)
		if deltaA.UnreadRemaining == 0 {
			break
		}
	}
	sawConflictAlert := false
	for _, m := range allBoardMsgs {
		if m.Kind == protocol.KindConflictAlert {
			sawConflictAlert = true
		}
	}
	if !sawConflictAlert {
		t.Fatalf("expected CONFLICT_ALERT on shared board, got %+v", allBoardMsgs)
	}

	// 6. Gate 1(b): @builder-b hands off PR -> HANDOFF_PR wakes parked @verifier on Device 2 over WSS!
	resHandoff, err := sessB.CallTool(ctx, &mcp.CallToolParams{
		Name: "mesh_handoff_pr",
		Arguments: map[string]any{
			"task_id":       "TASK-B",
			"title":         "feat: billing flow",
			"summary":       "Implemented billing charge flow",
			"test_evidence": "go test ./... passed",
		},
	})
	if err != nil {
		t.Fatalf("mesh_handoff_pr: %v", err)
	}
	var handoffOut HandoffPROutput
	if err := DecodeToolResult(resHandoff, &handoffOut); err != nil || handoffOut.AssignedVerifierHandle != "@verifier" || !handoffOut.CrossModelAssigned || !handoffOut.LeasesReleased {
		t.Fatalf("unexpected handoff output: %+v err=%v", handoffOut, err)
	}

	// @verifier on Device 2 MUST now wake with HANDOFF_PR delta!
	select {
	case err := <-parkErrCh:
		t.Fatalf("park errored: %v", err)
	case wakeOut := <-parkOutCh:
		if wakeOut.Status != "woken" || len(wakeOut.Delta) == 0 || wakeOut.Delta[0].Kind != protocol.KindHandoffPR {
			t.Fatalf("unexpected @verifier wake output: %+v", wakeOut)
		}
		if wakeOut.EstimatedTokens > 400 {
			t.Fatalf("wake delta exceeded 400 tokens: %d", wakeOut.EstimatedTokens)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("parked @verifier on Device 2 did not wake on HANDOFF_PR")
	}

	// @verifier submits adversarial cross-model APPROVE verdict
	resVerdict, err := sessV.CallTool(ctx, &mcp.CallToolParams{
		Name: "mesh_submit_verdict",
		Arguments: map[string]any{
			"pr_number": handoffOut.PRNumber,
			"verdict":   "approve",
			"comments":  []map[string]any{{"path": "billing.go", "line": 3, "severity": "nit", "body": "Clean implementation"}},
			"summary":   "Verified DoD and tests green",
		},
	})
	if err != nil {
		t.Fatalf("mesh_submit_verdict: %v", err)
	}
	var verdictOut SubmitVerdictOutput
	if err := DecodeToolResult(resVerdict, &verdictOut); err != nil || !verdictOut.CrossModelVerified || !verdictOut.AutoMergeTriggered {
		t.Fatalf("unexpected verdict output: %+v err=%v", verdictOut, err)
	}
}

func TestMultiAgentStreamableHTTPJoinWithDefaultHandleAssignsDistinctHandles(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	proj := config.DefaultProjectConfig("meshhq/gate4-join-regression", "main")
	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	// Production config: `mesh-daemon run --handle @builder-a` sets DefaultHandle="@builder-a"
	engine := NewEngine(t.TempDir(), proj, store, nil, nil, "@builder-a", "dev-shared", nil)
	ts := httptest.NewServer(engine.HTTPHandler())
	defer ts.Close()

	connectClient := func(name string) *mcp.ClientSession {
		t.Helper()
		cli := mcp.NewClient(&mcp.Implementation{Name: name, Version: "2.0.0"}, nil)
		sess, err := cli.Connect(ctx, &mcp.StreamableClientTransport{
			Endpoint:             ts.URL + "/mcp",
			DisableStandaloneSSE: true,
		}, nil)
		if err != nil {
			t.Fatalf("connect %s: %v", name, err)
		}
		t.Cleanup(func() { _ = sess.Close() })
		return sess
	}

	// Standard MCP clients with NO X-Mesh-Handle header
	s1 := connectClient("claude-code")
	s2 := connectClient("antigravity")
	s3 := connectClient("codex")
	s4 := connectClient("extra-client")
	s5 := connectClient("non-join-client")

	// Session 1 joins -> @builder-a
	r1, err := s1.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic"},
	})
	if err != nil {
		t.Fatalf("session 1 join: %v", err)
	}
	var j1 JoinSwarmOutput
	if err := DecodeToolResult(r1, &j1); err != nil || j1.Handle != "@builder-a" || j1.SwarmSize != 1 {
		t.Fatalf("expected session 1 -> @builder-a (size 1), got %+v err=%v", j1, err)
	}

	// Session 2 joins WITHOUT X-Mesh-Handle -> MUST receive @builder-b, NOT overwrite @builder-a!
	r2, err := s2.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "antigravity", "model_family": "google"},
	})
	if err != nil {
		t.Fatalf("session 2 join: %v", err)
	}
	var j2 JoinSwarmOutput
	if err := DecodeToolResult(r2, &j2); err != nil || j2.Handle != "@builder-b" || j2.SwarmSize != 2 {
		t.Fatalf("expected session 2 -> @builder-b (size 2), got %+v err=%v", j2, err)
	}

	// Verify @builder-a presence was preserved (not clobbered by session 2)
	pA, err := store.GetPresence("@builder-a")
	if err != nil || pA == nil || pA.AgentRuntime != "claude_code" || pA.ModelFamily != "anthropic" {
		t.Fatalf("@builder-a presence overwritten: %+v err=%v", pA, err)
	}
	pB, err := store.GetPresence("@builder-b")
	if err != nil || pB == nil || pB.AgentRuntime != "antigravity" || pB.ModelFamily != "google" {
		t.Fatalf("@builder-b presence missing: %+v err=%v", pB, err)
	}

	// Session 1 idempotent re-join keeps @builder-a
	r1Again, err := s1.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic"},
	})
	if err != nil {
		t.Fatalf("session 1 re-join: %v", err)
	}
	var j1Again JoinSwarmOutput
	if err := DecodeToolResult(r1Again, &j1Again); err != nil || j1Again.Handle != "@builder-a" {
		t.Fatalf("expected idempotent re-join @builder-a, got %+v err=%v", j1Again, err)
	}

	// Session 3 joins -> @verifier (size 3)
	r3, err := s3.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "codex", "model_family": "openai", "preferred_role": "verifier"},
	})
	if err != nil {
		t.Fatalf("session 3 join: %v", err)
	}
	var j3 JoinSwarmOutput
	if err := DecodeToolResult(r3, &j3); err != nil || j3.Handle != "@verifier" || j3.SwarmSize != 3 {
		t.Fatalf("expected session 3 -> @verifier (size 3), got %+v err=%v", j3, err)
	}

	// Session 4 joins -> SWARM_FULL
	r4, err := s4.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic"},
	})
	if err == nil && (r4 == nil || !r4.IsError) {
		t.Fatalf("expected 4th client join to fail with SWARM_FULL, got %+v", r4)
	}

	// Session 5 calls mesh_board_read WITHOUT joining -> falls back to DefaultHandle (@builder-a)
	r5, err := s5.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_board_read",
		Arguments: map[string]any{},
	})
	if err != nil {
		t.Fatalf("session 5 board_read: %v", err)
	}
	var b5 BoardReadOutput
	if err := DecodeToolResult(r5, &b5); err != nil || b5.Handle != "@builder-a" {
		t.Fatalf("expected non-join fallback to DefaultHandle @builder-a, got %+v err=%v", b5, err)
	}
}

func TestBootstrapPresenceReclaimAndRemoteDeviceIsolation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Case 1: Daemon startup AGENT_JOIN pre-populated @builder-a with this daemon's DeviceID ("dev-1").
	proj := config.DefaultProjectConfig("meshhq/gate4-bootstrap-reclaim", "main")
	store1, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store1.Close()

	// Simulate SprintRoomDO echoing daemon startup bootstrap presence into local SQLite store
	if err := store1.UpsertPresence(protocol.AgentPresence{
		Handle:         "@builder-a",
		AgentRuntime:   protocol.RuntimeClaudeCode,
		ModelFamily:    protocol.ModelAnthropic,
		DeviceID:       "dev-1",
		Role:           protocol.RoleBuilder,
		State:          protocol.PresenceActive,
		WaitingOn:      []string{},
		LastActivityMs: protocol.NowMs(),
	}); err != nil {
		t.Fatal(err)
	}

	eng1 := NewEngine(t.TempDir(), proj, store1, nil, nil, "@builder-a", "dev-1", nil)
	ts1 := httptest.NewServer(eng1.HTTPHandler())
	defer ts1.Close()

	dial := func(endpoint, name string) *mcp.ClientSession {
		t.Helper()
		cli := mcp.NewClient(&mcp.Implementation{Name: name, Version: "2.0.0"}, nil)
		sess, err := cli.Connect(ctx, &mcp.StreamableClientTransport{
			Endpoint:             endpoint,
			DisableStandaloneSSE: true,
		}, nil)
		if err != nil {
			t.Fatalf("connect %s: %v", name, err)
		}
		t.Cleanup(func() { _ = sess.Close() })
		return sess
	}

	s1 := dial(ts1.URL+"/mcp", "mcp-session-1")
	s2 := dial(ts1.URL+"/mcp", "mcp-session-2")
	s3 := dial(ts1.URL+"/mcp", "mcp-session-3")
	s4 := dial(ts1.URL+"/mcp", "mcp-session-4")

	// Session 1 MUST reclaim our own daemon's bootstrap @builder-a (no ghost handle!)
	r1, err := s1.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic"},
	})
	if err != nil {
		t.Fatalf("s1 join: %v", err)
	}
	var j1 JoinSwarmOutput
	if err := DecodeToolResult(r1, &j1); err != nil || j1.Handle != "@builder-a" || j1.SwarmSize != 1 {
		t.Fatalf("expected s1 to reclaim bootstrap @builder-a (size 1), got %+v err=%v", j1, err)
	}

	// Session 2 MUST get @builder-b (size 2)
	r2, err := s2.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "antigravity", "model_family": "google"},
	})
	if err != nil {
		t.Fatalf("s2 join: %v", err)
	}
	var j2 JoinSwarmOutput
	if err := DecodeToolResult(r2, &j2); err != nil || j2.Handle != "@builder-b" || j2.SwarmSize != 2 {
		t.Fatalf("expected s2 -> @builder-b (size 2), got %+v err=%v", j2, err)
	}

	// Session 3 MUST get @verifier (size 3)
	r3, err := s3.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "codex", "model_family": "openai", "preferred_role": "verifier"},
	})
	if err != nil {
		t.Fatalf("s3 join: %v", err)
	}
	var j3 JoinSwarmOutput
	if err := DecodeToolResult(r3, &j3); err != nil || j3.Handle != "@verifier" || j3.SwarmSize != 3 {
		t.Fatalf("expected s3 -> @verifier (size 3), got %+v err=%v", j3, err)
	}

	// Session 4 MUST hit SWARM_FULL
	r4, err := s4.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "claude_code", "model_family": "anthropic"},
	})
	if err == nil && (r4 == nil || !r4.IsError) {
		t.Fatalf("expected 4th session to fail with SWARM_FULL, got %+v", r4)
	}

	// Case 2: Remote Device 2 ("dev-2") starts with DefaultHandle="@builder-a" while Device 1 ("dev-1") holds @builder-a.
	// Device 2's first session MUST NOT steal Device 1's @builder-a; it must receive @builder-b!
	store2, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store2.Close()
	if err := store2.UpsertPresence(protocol.AgentPresence{
		Handle:         "@builder-a",
		AgentRuntime:   protocol.RuntimeClaudeCode,
		ModelFamily:    protocol.ModelAnthropic,
		DeviceID:       "dev-1",
		Role:           protocol.RoleBuilder,
		State:          protocol.PresenceActive,
		WaitingOn:      []string{},
		LastActivityMs: protocol.NowMs(),
	}); err != nil {
		t.Fatal(err)
	}

	eng2 := NewEngine(t.TempDir(), proj, store2, nil, nil, "@builder-a", "dev-2", nil)
	ts2 := httptest.NewServer(eng2.HTTPHandler())
	defer ts2.Close()

	sRemote := dial(ts2.URL+"/mcp", "remote-dev2-client")
	rRemote, err := sRemote.CallTool(ctx, &mcp.CallToolParams{
		Name:      "mesh_join_swarm",
		Arguments: map[string]any{"runtime": "codex", "model_family": "openai"},
	})
	if err != nil {
		t.Fatalf("remote dev2 join: %v", err)
	}
	var jRemote JoinSwarmOutput
	if err := DecodeToolResult(rRemote, &jRemote); err != nil || jRemote.Handle != "@builder-b" || jRemote.SwarmSize != 2 {
		t.Fatalf("expected remote dev-2 NOT to steal dev-1's @builder-a (should get @builder-b, size 2), got %+v err=%v", jRemote, err)
	}
}
