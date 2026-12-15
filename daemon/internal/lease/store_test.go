package lease

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meshhq/daemon/internal/protocol"
)

func TestJoinSwarmDeterministicHandlesAndBoardDeltaTokenCap(t *testing.T) {
	store, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	p1, err := store.JoinSwarm(protocol.RuntimeClaudeCode, protocol.ModelAnthropic, "", "dev-1", "", "")
	if err != nil || p1.Handle != protocol.HandleBuilderA || p1.Role != protocol.RoleArchitect {
		t.Fatalf("unexpected 1st agent presence: %+v err=%v", p1, err)
	}
	p2, err := store.JoinSwarm(protocol.RuntimeCodex, protocol.ModelOpenAI, "", "dev-1", "", "")
	if err != nil || p2.Handle != protocol.HandleBuilderB || p2.Role != protocol.RoleBuilder {
		t.Fatalf("unexpected 2nd agent presence: %+v err=%v", p2, err)
	}
	p3, err := store.JoinSwarm(protocol.RuntimeAntigravity, protocol.ModelGoogle, "", "dev-2", protocol.RoleVerifier, "")
	if err != nil || p3.Handle != protocol.HandleVerifier || p3.Role != protocol.RoleVerifier {
		t.Fatalf("unexpected 3rd agent presence: %+v err=%v", p3, err)
	}
	// 4th distinct agent must be rejected with SWARM_FULL
	if _, err := store.JoinSwarm(protocol.RuntimeChatGPT, protocol.ModelOpenAI, "", "dev-3", "", ""); err == nil || !strings.Contains(err.Error(), "SWARM_FULL") {
		t.Fatalf("expected SWARM_FULL for 4th agent, got %v", err)
	}

	// Board etiquette validation: >140 char summary or >160 word body MUST fail
	if _, _, err := store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "t-1",
		AuthorHandle: "@builder-a",
		Mentions:     []string{"@builder-b"},
		Kind:         protocol.KindBrief,
		Summary:      strings.Repeat("x", 141),
		Body:         "short body",
	}); err == nil {
		t.Fatalf("expected >140 char summary to be rejected")
	}
	if _, _, err := store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "t-1",
		AuthorHandle: "@builder-a",
		Mentions:     []string{"@builder-b"},
		Kind:         protocol.KindBrief,
		Summary:      "valid summary",
		Body:         strings.Repeat("word ", 165),
	}); err == nil {
		t.Fatalf("expected >160 word body to be rejected")
	}

	for i := 0; i < 12; i++ {
		_, _, err := store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     "sprint-1",
			AuthorHandle: "@builder-a",
			Mentions:     []string{"@builder-b"},
			Kind:         protocol.KindGotcha,
			Summary:      "Module boundary invariant discovered during refactor",
			Body:         "Make sure every handler normalizes slash paths and validates lease state before mutating files in worktree.",
		})
		if err != nil {
			t.Fatalf("PostBoardMessage %d: %v", i, err)
		}
	}

	delta, err := store.ReadBoardDelta("@builder-b", nil, false, MaxBoardDeltaTokens)
	if err != nil {
		t.Fatalf("ReadBoardDelta: %v", err)
	}
	if delta.EstimatedTokens > 400 {
		t.Fatalf("board delta exceeded 400 token budget: %d", delta.EstimatedTokens)
	}
	if !delta.Truncated || len(delta.Messages) == 0 {
		t.Fatalf("expected paginated truncation with >=1 message, got %+v", delta)
	}
}

func TestAtomicLeaseNegotiationYieldAndParkedVerifierZeroWakeups(t *testing.T) {
	store, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	_, _ = store.JoinSwarm(protocol.RuntimeClaudeCode, protocol.ModelAnthropic, "", "dev-1", "", "@builder-a")
	_, _ = store.JoinSwarm(protocol.RuntimeCodex, protocol.ModelOpenAI, "", "dev-1", "", "@builder-b")
	_, _ = store.JoinSwarm(protocol.RuntimeAntigravity, protocol.ModelGoogle, "", "dev-2", protocol.RoleVerifier, "@verifier")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	verifierWoke := make(chan WakeEvent, 1)
	go func() {
		ev, _ := store.ParkAgent(ctx, "@verifier", []string{"@verifier", protocol.KindHandoffPR}, 4*time.Second)
		verifierWoke <- ev
	}()

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && !store.IsParked("@verifier") {
		time.Sleep(5 * time.Millisecond)
	}
	if !store.IsParked("@verifier") {
		t.Fatalf("expected @verifier to be parked")
	}

	resA, err := store.AcquireBatch(AcquireRequest{
		Handle:     "@builder-a",
		DeviceID:   "dev-1",
		Paths:      []string{"app.go"},
		Intent:     "implement handler",
		TTLSeconds: 90,
	})
	if err != nil || !resA.Granted {
		t.Fatalf("AcquireBatch A failed: %+v err=%v", resA, err)
	}

	resB, err := store.AcquireBatch(AcquireRequest{
		Handle:   "@builder-b",
		DeviceID: "dev-1",
		Paths:    []string{"other.go", "app.go"},
		Intent:   "add middleware",
	})
	if err != nil || resB.Granted || len(resB.Conflicts) != 1 || resB.Conflicts[0].Holder != "@builder-a" || !strings.Contains(resB.NegotiationHint, "LEASE_NEGOTIATE") {
		t.Fatalf("expected atomic denial with negotiation hint, got %+v err=%v", resB, err)
	}

	_, woken1, err := store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "lease-app",
		AuthorHandle: "@builder-b",
		Mentions:     []string{"@builder-a"},
		Kind:         protocol.KindLeaseNegotiate,
		Summary:      "Requesting yield of app.go",
		Body:         "Need app.go for middleware wiring after your handler lands.",
	})
	if err != nil || len(woken1) != 0 {
		t.Fatalf("expected 0 woken handles on builder chatter, got %v err=%v", woken1, err)
	}

	time.Sleep(50 * time.Millisecond)
	select {
	case ev := <-verifierWoke:
		t.Fatalf("@verifier woke prematurely on builder chatter: %+v", ev)
	default:
	}

	yielded, err := store.YieldLease("@builder-a", "@builder-b", []string{"app.go"}, "middleware wiring", 90)
	if err != nil || len(yielded) != 1 || yielded[0].Handle != "@builder-b" {
		t.Fatalf("YieldLease failed: %+v err=%v", yielded, err)
	}
	if chk := store.CheckLease("@builder-b", "app.go"); !chk.Allowed {
		t.Fatalf("expected @builder-b allowed after yield, got %+v", chk)
	}

	_, woken2, err := store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "pr-42",
		AuthorHandle: "@builder-b",
		Mentions:     []string{"@verifier"},
		Kind:         protocol.KindHandoffPR,
		Summary:      "PR #42 ready for cross-model verification",
		Body:         "All unit tests passed; ready for review.",
	})
	if err != nil || len(woken2) != 1 || woken2[0] != "@verifier" {
		t.Fatalf("expected @verifier woken on HANDOFF_PR, got %v err=%v", woken2, err)
	}

	select {
	case ev := <-verifierWoke:
		if ev.TimedOut || len(ev.Delta) != 1 || ev.Delta[0].Kind != protocol.KindHandoffPR {
			t.Fatalf("unexpected verifier wake event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("@verifier did not wake on HANDOFF_PR")
	}
}

func TestTenWayConcurrentAcquireAndIdleHeartbeatSuppression(t *testing.T) {
	store, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	var granted, denied atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := store.AcquireBatch(AcquireRequest{
				Handle:     "@" + protocol.NewID("ag"),
				Paths:      []string{"shared/core.go"},
				Intent:     "race test",
				TTLSeconds: 90,
			})
			if err != nil {
				t.Errorf("AcquireBatch error: %v", err)
				return
			}
			if res.Granted {
				granted.Add(1)
			} else {
				denied.Add(1)
			}
		}()
	}
	wg.Wait()
	if granted.Load() != 1 || denied.Load() != 9 {
		t.Fatalf("expected 1 granted + 9 denied, got %d / %d", granted.Load(), denied.Load())
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var hb atomic.Int32
	store.StartLoops(ctx, "@builder-a", 90, 1, func(ctx context.Context, ids []string, exp int64) {
		hb.Add(1)
	}, nil)
	time.Sleep(1300 * time.Millisecond)
	if hb.Load() != 0 {
		t.Fatalf("expected 0 heartbeats when holding 0 leases, got %d", hb.Load())
	}
}

func TestMigrateLegacyV1StateDBToV2(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "state.db")

	// 1. Seed a legacy V1 state.db (leases with agent_id instead of handle + agents/alerts tables, user_version=0)
	rawDB, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	legacyDDL := `
CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY,
  runtime TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE leases (
  lease_id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  intent TEXT NOT NULL,
  state TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  renewed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE TABLE symbol_claims (
  claim_id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE TABLE active_tasks (
  task_id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL,
  title TEXT NOT NULL,
  assignee_id TEXT
);
CREATE TABLE alerts (
  alert_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
INSERT INTO agents(agent_id, runtime, status) VALUES('agent-v1', 'claude_code', 'active');
INSERT INTO leases(lease_id, path, agent_id, intent, state, acquired_at_ms, renewed_at_ms, expires_at_ms)
  VALUES('l-v1', 'app.go', 'agent-v1', 'legacy edit', 'ACTIVE', 1, 1, 9999999999999);
`
	if _, err := rawDB.Exec(legacyDDL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed legacy V1 schema: %v", err)
	}
	_ = rawDB.Close()

	// 2. Open with V2 Store -> must transparently drop V1 tables, create V2 schema, and set PRAGMA user_version = 2
	store, err := Open(dbPath)
	if err != nil {
		t.Fatalf("lease.Open on V1 state.db failed: %v", err)
	}
	var userVersion int
	if err := store.db.QueryRow(`PRAGMA user_version`).Scan(&userVersion); err != nil || userVersion != SchemaVersion {
		_ = store.Close()
		t.Fatalf("expected PRAGMA user_version=%d, got %d err=%v", SchemaVersion, userVersion, err)
	}
	var legacyAgentsCount int
	_ = store.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('agents','alerts')`).Scan(&legacyAgentsCount)
	if legacyAgentsCount != 0 {
		_ = store.Close()
		t.Fatalf("expected legacy V1 tables dropped, found %d", legacyAgentsCount)
	}

	// 3. Exercise V2 presence, leases, and board operations
	p, err := store.JoinSwarm(protocol.RuntimeClaudeCode, protocol.ModelAnthropic, "", "dev-upgrade", "", "")
	if err != nil || p.Handle != protocol.HandleBuilderA {
		_ = store.Close()
		t.Fatalf("JoinSwarm after V1 migration failed: %+v err=%v", p, err)
	}
	acq, err := store.AcquireBatch(AcquireRequest{
		Handle:     "@builder-a",
		DeviceID:   "dev-upgrade",
		Paths:      []string{"app.go"},
		Intent:     "v2 lease after upgrade",
		TTLSeconds: 90,
	})
	if err != nil || !acq.Granted {
		_ = store.Close()
		t.Fatalf("AcquireBatch after V1 migration failed: %+v err=%v", acq, err)
	}
	msg, _, err := store.PostBoardMessage(protocol.BoardMessage{
		ThreadID:     "upgrade-check",
		AuthorHandle: "@builder-a",
		Mentions:     []string{"@builder-b"},
		Kind:         protocol.KindBrief,
		Summary:      "Upgraded to V2 cleanly",
		Body:         "Local SQLite mirror migrated to SchemaVersion 2.",
	})
	if err != nil || msg.Seq != 1 {
		_ = store.Close()
		t.Fatalf("PostBoardMessage after V1 migration failed: %+v err=%v", msg, err)
	}
	_ = store.Close()

	// 4. Re-open migrated V2 DB -> existing V2 data MUST be preserved
	store2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("re-open migrated V2 DB failed: %v", err)
	}
	defer store2.Close()
	if store2.HeadBoardSeq() != 1 || len(store2.ActiveLeases("@builder-a")) != 1 {
		t.Fatalf("expected V2 data preserved across reopen; head=%d leases=%d", store2.HeadBoardSeq(), len(store2.ActiveLeases("@builder-a")))
	}
	if chk := store2.CheckLease("@builder-b", "app.go"); chk.Allowed || chk.Holder != "@builder-a" {
		t.Fatalf("expected @builder-b blocked by @builder-a after reopen, got %+v", chk)
	}
}
