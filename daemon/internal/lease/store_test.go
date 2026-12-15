package lease

import (
	"context"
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
