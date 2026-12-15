package sync

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
)

func TestV2WebSocketReconnectLeaseResyncWakeSignalAndMergeRipple(t *testing.T) {
	kp, err := config.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	_, _ = store.JoinSwarm(protocol.RuntimeAntigravity, protocol.ModelGoogle, "", "dev-2", protocol.RoleVerifier, "@verifier")
	_, err = store.AcquireBatch(lease.AcquireRequest{
		Handle:     "@verifier",
		DeviceID:   "dev-2",
		Paths:      []string{"internal/app.go"},
		Intent:     "review check",
		TTLSeconds: 90,
	})
	if err != nil {
		t.Fatal(err)
	}

	var connCount atomic.Int32
	var resyncReceived atomic.Bool
	var rippleReceived atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws/meshhq/meshhq" {
			http.NotFound(w, r)
			return
		}
		authHdr := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHdr, "Bearer ") {
			http.Error(w, "missing bearer jwt", http.StatusUnauthorized)
			return
		}
		claims, vErr := config.VerifyJWT(strings.TrimPrefix(authHdr, "Bearer "), kp.Public, time.Now())
		if vErr != nil || claims.Repo != "meshhq/meshhq" {
			http.Error(w, "invalid jwt", http.StatusUnauthorized)
			return
		}

		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		n := connCount.Add(1)

		snapEnv, _ := protocol.NewEnvelope(protocol.EventRoomSnapshot, "meshhq/meshhq", "sprint-room-do", protocol.RoomSnapshotPayload{
			Repo:           "meshhq/meshhq",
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
		b, _ := json.Marshal(snapEnv)
		_ = c.Write(r.Context(), websocket.MessageText, b)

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
				var join protocol.AgentJoinPayload
				_ = json.Unmarshal(env.Payload, &join)
				if n == 1 && len(join.HeldLeases) == 1 {
					go func(cc *websocket.Conn) {
						time.Sleep(35 * time.Millisecond)
						_ = cc.Close(websocket.StatusGoingAway, "simulated hibernation reconnect")
					}(c)
				}
			case protocol.EventLeaseRequest:
				var req protocol.LeaseRequestPayload
				_ = json.Unmarshal(env.Payload, &req)
				resyncReceived.Store(true)
				now := protocol.NowMs()
				rec := protocol.LeaseRecord{
					LeaseID:      protocol.NewID("ls"),
					Path:         req.Paths[0],
					Handle:       req.Handle,
					Intent:       req.Intent,
					LockType:     "exclusive",
					State:        protocol.LeaseActive,
					AcquiredAtMs: now,
					RenewedAtMs:  now,
					ExpiresAtMs:  now + 90_000,
				}
				grantEnv, _ := protocol.NewEnvelope(protocol.EventLeaseGranted, "meshhq/meshhq", "sprint-room-do", protocol.LeaseGrantedPayload{
					RequestID:   req.RequestID,
					Handle:      req.Handle,
					LeaseIDs:    []string{rec.LeaseID},
					Leases:      []protocol.LeaseRecord{rec},
					ExpiresAtMs: rec.ExpiresAtMs,
				})
				gb, _ := json.Marshal(grantEnv)
				_ = c.Write(r.Context(), websocket.MessageText, gb)

				if n >= 2 {
					// Send MERGE_RIPPLE and WAKE_SIGNAL!
					rippleEnv, _ := protocol.NewEnvelope(protocol.EventMergeRipple, "meshhq/meshhq", "sprint-room-do", protocol.MergeRipplePayload{
						DefaultBranch:    "main",
						HeadSHA:          "abcdef123456",
						ChangedFiles:     []string{"internal/app.go"},
						UnblockedTaskIDs: []string{},
						PushedAtMs:       protocol.NowMs(),
					})
					rb, _ := json.Marshal(rippleEnv)
					_ = c.Write(r.Context(), websocket.MessageText, rb)

					wakeEnv, _ := protocol.NewEnvelope(protocol.EventWakeSignal, "meshhq/meshhq", "sprint-room-do", protocol.WakeSignalPayload{
						Handle:     "@verifier",
						MatchedTag: protocol.KindHandoffPR,
						TriggerSeq: 10,
						HeadSeq:    10,
						Delta: []protocol.BoardMessage{{
							Seq:          10,
							ThreadID:     "pr-7",
							AuthorHandle: "@builder-a",
							Mentions:     []string{"@verifier"},
							Kind:         protocol.KindHandoffPR,
							Summary:      "PR #7 ready for review",
							Body:         "Unit tests green.",
							CreatedAtMs:  protocol.NowMs(),
						}},
						EstimatedTokens:  42,
						ParkedDurationMs: 50,
					})
					wb, _ := json.Marshal(wakeEnv)
					_ = c.Write(r.Context(), websocket.MessageText, wb)
				}
			}
		}
	}))
	defer srv.Close()

	client := NewClient(Config{
		EdgeURL:          srv.URL,
		Repo:             "meshhq/meshhq",
		Handle:           "@verifier",
		AgentRuntime:     protocol.RuntimeAntigravity,
		ModelFamily:      protocol.ModelGoogle,
		PreferredRole:    protocol.RoleVerifier,
		DeviceID:         "dev-2",
		Keypair:          kp,
		InitialBackoff:   35 * time.Millisecond,
		MaxBackoff:       120 * time.Millisecond,
		HeartbeatSeconds: 30,
	}, store)
	client.SetOnMergeRipple(func(p protocol.MergeRipplePayload) {
		if p.HeadSHA == "abcdef123456" {
			rippleReceived.Store(true)
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wokeCh := make(chan lease.WakeEvent, 1)
	go func() {
		ev, _ := store.ParkAgent(ctx, "@verifier", []string{"@verifier", protocol.KindHandoffPR}, 4*time.Second)
		wokeCh <- ev
	}()
	time.Sleep(25 * time.Millisecond)

	client.Start(ctx)

	select {
	case ev := <-wokeCh:
		if ev.TimedOut || ev.MatchedTag != protocol.KindHandoffPR {
			t.Fatalf("unexpected wake event: %+v", ev)
		}
	case <-time.After(4 * time.Second):
		t.Fatalf("parked @verifier did not wake from remote WAKE_SIGNAL")
	}

	if connCount.Load() < 2 {
		t.Fatalf("expected >=2 connections (reconnect), got %d", connCount.Load())
	}
	if !resyncReceived.Load() {
		t.Fatalf("expected lease re-sync after ROOM_SNAPSHOT")
	}
	// Wait briefly for async MERGE_RIPPLE callback
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && !rippleReceived.Load() {
		time.Sleep(15 * time.Millisecond)
	}
	if !rippleReceived.Load() {
		t.Fatalf("expected MERGE_RIPPLE callback to fire")
	}
}
