package mcpserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
	syncclient "github.com/meshhq/daemon/internal/sync"
)

func dialMCP(t *testing.T, ctx context.Context, url, name string) *mcp.ClientSession {
	t.Helper()
	cli := mcp.NewClient(&mcp.Implementation{Name: name, Version: "2.0.0"}, nil)
	sess, err := cli.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: url + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatalf("connect %s: %v", name, err)
	}
	t.Cleanup(func() { _ = sess.Close() })
	return sess
}

func joinAs(t *testing.T, ctx context.Context, s *mcp.ClientSession, args map[string]any) (JoinSwarmOutput, bool) {
	t.Helper()
	r, err := s.CallTool(ctx, &mcp.CallToolParams{Name: "mesh_join_swarm", Arguments: args})
	if err != nil || r == nil || r.IsError {
		return JoinSwarmOutput{}, false
	}
	var out JoinSwarmOutput
	if err := DecodeToolResult(r, &out); err != nil {
		t.Fatalf("decode join: %v", err)
	}
	return out, true
}

var (
	claudeArgs   = map[string]any{"runtime": "claude_code", "model_family": "anthropic"}
	codexArgs    = map[string]any{"runtime": "codex", "model_family": "openai"}
	verifierArgs = map[string]any{"runtime": "antigravity", "model_family": "google", "preferred_role": "verifier"}
)

// A Claude Code session that exits must not leave its handle stuck: the next session of the
// same agent gets it back instead of SWARM_FULL, while live sessions keep theirs.
func TestRestartedSessionReclaimsItsHandle(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	proj := config.DefaultProjectConfig("meshhq/reclaim", "main")
	eng := NewEngine(t.TempDir(), proj, store, nil, nil, "@builder-a", "dev-1", nil)
	ts := httptest.NewServer(eng.HTTPHandler())
	defer ts.Close()

	s1 := dialMCP(t, ctx, ts.URL, "claude-1")
	s2 := dialMCP(t, ctx, ts.URL, "codex")
	s3 := dialMCP(t, ctx, ts.URL, "antigravity")
	for _, c := range []struct {
		s    *mcp.ClientSession
		args map[string]any
		want string
	}{{s1, claudeArgs, "@builder-a"}, {s2, codexArgs, "@builder-b"}, {s3, verifierArgs, "@verifier"}} {
		if j, ok := joinAs(t, ctx, c.s, c.args); !ok || j.Handle != c.want {
			t.Fatalf("join %v: got %+v ok=%v, want %s", c.args, j, ok, c.want)
		}
	}

	// Swarm full while everyone is alive.
	extra := dialMCP(t, ctx, ts.URL, "claude-extra")
	if j, ok := joinAs(t, ctx, extra, claudeArgs); ok {
		t.Fatalf("expected SWARM_FULL with 3 live sessions, got %+v", j)
	}

	// Claude Code exits (client DELETE ends the MCP session).
	_ = s1.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		eng.mu.RLock()
		owner := eng.owners["@builder-a"]
		eng.mu.RUnlock()
		owner.mu.RLock()
		closed := owner.closed
		owner.mu.RUnlock()
		if closed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("server never noticed the closed MCP session")
		}
		time.Sleep(10 * time.Millisecond)
	}

	s4 := dialMCP(t, ctx, ts.URL, "claude-2")
	if j, ok := joinAs(t, ctx, s4, claudeArgs); !ok || j.Handle != "@builder-a" {
		t.Fatalf("restarted session should reclaim @builder-a, got %+v ok=%v", j, ok)
	}
	// The live Codex session keeps @builder-b: a second Codex cannot take it.
	s5 := dialMCP(t, ctx, ts.URL, "codex-2")
	if j, ok := joinAs(t, ctx, s5, codexArgs); ok {
		t.Fatalf("live @builder-b must not be taken, got %+v", j)
	}

	// Daemon restart: no live sessions known. Codex reconnects first and gets its own handle
	// back, not the bootstrap one.
	eng2 := NewEngine(t.TempDir(), proj, store, nil, nil, "@builder-a", "dev-1", nil)
	ts2 := httptest.NewServer(eng2.HTTPHandler())
	defer ts2.Close()
	if j, ok := joinAs(t, ctx, dialMCP(t, ctx, ts2.URL, "codex-3"), codexArgs); !ok || j.Handle != "@builder-b" {
		t.Fatalf("codex after daemon restart should get @builder-b back, got %+v ok=%v", j, ok)
	}
	if j, ok := joinAs(t, ctx, dialMCP(t, ctx, ts2.URL, "claude-3"), claudeArgs); !ok || j.Handle != "@builder-a" {
		t.Fatalf("claude after daemon restart should get @builder-a back, got %+v ok=%v", j, ok)
	}
}

// Two agents on one daemon must appear in the room as two agents: SprintRoomDO binds one
// handle per socket, so each local agent needs its own socket.
func TestEachLocalAgentGetsItsOwnRoomSocket(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var mu sync.Mutex
	joinsByConn := map[*websocket.Conn][]string{} // requested handles per socket, in order
	edge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			_, data, err := c.Read(ctx)
			if err != nil {
				return
			}
			var env protocol.Envelope
			if json.Unmarshal(data, &env) != nil || env.Type != protocol.EventAgentJoin {
				continue
			}
			var p protocol.AgentJoinPayload
			_ = json.Unmarshal(env.Payload, &p)
			mu.Lock()
			joinsByConn[c] = append(joinsByConn[c], p.RequestedHandle)
			mu.Unlock()
		}
	}))
	defer edge.Close()

	store, err := lease.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	primary := syncclient.NewClient(syncclient.Config{
		EdgeURL:        edge.URL,
		Repo:           "meshhq/sockets",
		Handle:         "@builder-a",
		DeviceID:       "dev-1",
		DevBypassToken: "dev",
		InitialBackoff: 20 * time.Millisecond,
	}, store)
	primary.Start(ctx)

	eng := NewEngine(t.TempDir(), config.DefaultProjectConfig("meshhq/sockets", "main"), store, nil, primary, "@builder-a", "dev-1", nil)
	ts := httptest.NewServer(eng.HTTPHandler())
	defer ts.Close()

	if j, ok := joinAs(t, ctx, dialMCP(t, ctx, ts.URL, "claude"), claudeArgs); !ok || j.Handle != "@builder-a" {
		t.Fatalf("claude join: %+v ok=%v", j, ok)
	}
	if j, ok := joinAs(t, ctx, dialMCP(t, ctx, ts.URL, "codex"), codexArgs); !ok || j.Handle != "@builder-b" {
		t.Fatalf("codex join: %+v ok=%v", j, ok)
	}

	if eng.syncFor("@builder-a") != primary {
		t.Fatal("@builder-a should keep the daemon's bootstrap socket")
	}
	peer := eng.syncFor("@builder-b")
	if peer == primary || peer.Handle() != "@builder-b" {
		t.Fatalf("@builder-b needs its own socket, got handle %q (same as primary: %v)", peer.Handle(), peer == primary)
	}

	// Each socket only ever joins as one handle, and the room saw both agents.
	deadline := time.Now().Add(3 * time.Second)
	for {
		mu.Lock()
		seen := map[string]bool{}
		mixed := false
		for _, hs := range joinsByConn {
			for _, h := range hs {
				seen[h] = true
				if h != hs[0] {
					mixed = true
				}
			}
		}
		n := len(joinsByConn)
		mu.Unlock()
		if mixed {
			t.Fatalf("one socket joined as several handles: %v", joinsByConn)
		}
		if n == 2 && seen["@builder-a"] && seen["@builder-b"] {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 sockets joined as @builder-a and @builder-b, got %v", joinsByConn)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
