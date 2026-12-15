package sync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"strings"
	stdsync "sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
	"github.com/meshhq/daemon/internal/scrub"
)

// Config configures the outbound WebSocket connection to V2 Cloudflare SprintRoomDO.
type Config struct {
	EdgeURL          string
	Repo             string
	Handle           string
	AgentRuntime     string
	ModelFamily      string
	PreferredRole    string
	DeviceID         string
	UserLogin        string
	Keypair          *config.Keypair
	DevBypassToken   string
	E2EEKey          []byte
	TTLSeconds       int
	HeartbeatSeconds int

	InitialBackoff time.Duration
	MaxBackoff     time.Duration
}

type leaseResponse struct {
	granted *protocol.LeaseGrantedPayload
	denied  *protocol.LeaseDeniedPayload
	err     error
}

// Client manages the persistent V2 WebSocket connection to SprintRoomDO with Ed25519 JWT auth,
// exponential backoff with jitter, lease re-sync on reconnect, zero-token PARK_WAIT / WAKE_SIGNAL,
// and idle-suppressed heartbeats.
type Client struct {
	cfg      Config
	store    *lease.Store
	scrubber *scrub.Scrubber

	connected atomic.Bool
	connMu    stdsync.Mutex
	conn      *websocket.Conn

	sendCh chan *protocol.Envelope

	pendingMu stdsync.Mutex
	pending   map[string]chan leaseResponse

	connectCount  atomic.Int64
	runCtx        context.Context
	onConnected   func()
	onMergeRipple func(protocol.MergeRipplePayload)
}

// ErrOffline is returned when an operation requires an active Edge WebSocket link.
var ErrOffline = errors.New("sync: edge websocket offline")

// NewClient constructs a V2 WebSocket sync client bound to store.
func NewClient(cfg Config, store *lease.Store) *Client {
	cfg.Handle = protocol.NormalizeHandle(cfg.Handle)
	if cfg.AgentRuntime == "" {
		cfg.AgentRuntime = protocol.RuntimeClaudeCode
	}
	if cfg.ModelFamily == "" {
		cfg.ModelFamily = protocol.ModelAnthropic
	}
	if cfg.TTLSeconds <= 0 {
		cfg.TTLSeconds = lease.DefaultTTLSeconds
	}
	if cfg.HeartbeatSeconds <= 0 {
		cfg.HeartbeatSeconds = lease.DefaultHeartbeatSeconds
	}
	if cfg.InitialBackoff <= 0 {
		cfg.InitialBackoff = 500 * time.Millisecond
	}
	if cfg.MaxBackoff <= 0 {
		cfg.MaxBackoff = 30 * time.Second
	}
	if cfg.DevBypassToken == "" {
		cfg.DevBypassToken = strings.TrimSpace(os.Getenv("MESHHQ_DEV_BYPASS_TOKEN"))
	}
	return &Client{
		cfg:      cfg,
		store:    store,
		scrubber: scrub.New(),
		sendCh:   make(chan *protocol.Envelope, 128),
		pending:  make(map[string]chan leaseResponse),
	}
}

func (c *Client) SetOnConnected(fn func()) {
	c.connMu.Lock()
	defer c.connMu.Unlock()
	c.onConnected = fn
}

// SetOnMergeRipple registers a callback invoked asynchronously when MERGE_RIPPLE arrives
// (used to trigger background `git fetch origin main` + rebase advisory).
func (c *Client) SetOnMergeRipple(fn func(protocol.MergeRipplePayload)) {
	c.connMu.Lock()
	defer c.connMu.Unlock()
	c.onMergeRipple = fn
}

func (c *Client) IsConnected() bool {
	return c.connected.Load()
}

func (c *Client) ConnectCount() int64 {
	return c.connectCount.Load()
}

// UpdateIdentity updates swarm handle/runtime metadata after mesh_join_swarm and sends AGENT_JOIN.
func (c *Client) UpdateIdentity(handle, runtimeName, modelFamily, preferredRole, deviceID string) {
	c.connMu.Lock()
	if handle != "" {
		c.cfg.Handle = protocol.NormalizeHandle(handle)
	}
	if runtimeName != "" {
		c.cfg.AgentRuntime = runtimeName
	}
	if modelFamily != "" {
		c.cfg.ModelFamily = modelFamily
	}
	if preferredRole != "" {
		c.cfg.PreferredRole = preferredRole
	}
	if deviceID != "" {
		c.cfg.DeviceID = deviceID
	}
	c.connMu.Unlock()

	if c.IsConnected() {
		_ = c.SendJoin()
	}
}

// Start runs the reconnect loop in a background goroutine until ctx is cancelled.
func (c *Client) Start(ctx context.Context) {
	if strings.TrimSpace(c.cfg.EdgeURL) == "" {
		return
	}
	c.connMu.Lock()
	c.runCtx = ctx
	c.connMu.Unlock()
	go c.runLoop(ctx)
}

// Clone opens a second socket to the same room for another agent sharing this daemon.
// SprintRoomDO binds one handle per socket (presence, wake-ups, offline-on-close), so each
// local agent needs its own. The clone shares the store but not the MERGE_RIPPLE callback.
// Returns nil when this client was never started (offline daemon).
func (c *Client) Clone(handle, runtimeName, modelFamily, preferredRole, deviceID string) *Client {
	c.connMu.Lock()
	cfg := c.cfg
	ctx := c.runCtx
	c.connMu.Unlock()
	if ctx == nil {
		return nil
	}
	cfg.Handle = handle
	cfg.AgentRuntime = runtimeName
	cfg.ModelFamily = modelFamily
	cfg.PreferredRole = preferredRole
	cfg.DeviceID = deviceID
	clone := NewClient(cfg, c.store)
	clone.Start(ctx)
	return clone
}

// Handle returns the swarm handle this socket speaks for.
func (c *Client) Handle() string {
	c.connMu.Lock()
	defer c.connMu.Unlock()
	return c.cfg.Handle
}

func (c *Client) runLoop(ctx context.Context) {
	backoff := c.cfg.InitialBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		err := c.connectAndServe(ctx)
		c.connected.Store(false)
		c.failPendingWaiters(errors.New("sync: websocket disconnected"))

		if ctx.Err() != nil {
			return
		}
		if err == nil {
			backoff = c.cfg.InitialBackoff
		}
		jitterFactor := 0.8 + rand.Float64()*0.4
		sleep := time.Duration(float64(backoff) * jitterFactor)
		timer := time.NewTimer(sleep)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff *= 2
		if backoff > c.cfg.MaxBackoff {
			backoff = c.cfg.MaxBackoff
		}
	}
}

func (c *Client) buildAuthToken() (string, error) {
	if c.cfg.DevBypassToken != "" && (c.cfg.Keypair == nil || os.Getenv("MESHHQ_USE_DEV_TOKEN") == "1") {
		return c.cfg.DevBypassToken, nil
	}
	if c.cfg.Keypair != nil {
		sub := c.cfg.Handle
		if sub == "" {
			sub = c.cfg.DeviceID
		}
		return c.cfg.Keypair.SignJWT(config.JWTClaims{
			Issuer:    "meshhq-daemon",
			Subject:   sub,
			Audience:  "meshhq-edge",
			DeviceID:  c.cfg.DeviceID,
			Repo:      c.cfg.Repo,
			UserLogin: c.cfg.UserLogin,
		}, config.DefaultJWTTTL)
	}
	return c.cfg.DevBypassToken, nil
}

func (c *Client) buildWSURL(bearerToken string) (string, error) {
	base := strings.TrimRight(c.cfg.EdgeURL, "/")
	u, err := url.Parse(base)
	if err != nil {
		return "", fmt.Errorf("sync: invalid edge_url %q: %w", base, err)
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "wss", "ws":
	default:
		return "", fmt.Errorf("sync: unsupported scheme %q", u.Scheme)
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/ws/" + c.cfg.Repo
	q := u.Query()
	q.Set("role", "agent")
	if c.cfg.Handle != "" {
		q.Set("handle", c.cfg.Handle)
	}
	if c.cfg.DeviceID != "" {
		q.Set("device_id", c.cfg.DeviceID)
	}
	if bearerToken != "" {
		q.Set("token", bearerToken)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func (c *Client) connectAndServe(ctx context.Context) error {
	token, err := c.buildAuthToken()
	if err != nil {
		return err
	}
	wsURL, err := c.buildWSURL(token)
	if err != nil {
		return err
	}

	headers := http.Header{}
	if token != "" {
		headers.Set("Authorization", "Bearer "+token)
	}
	dialCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	conn, resp, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: headers,
	})
	cancel()
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized && c.cfg.DevBypassToken != "" && token != c.cfg.DevBypassToken {
			wsURL2, uErr := c.buildWSURL(c.cfg.DevBypassToken)
			if uErr == nil {
				h2 := http.Header{}
				h2.Set("Authorization", "Bearer "+c.cfg.DevBypassToken)
				dialCtx2, cancel2 := context.WithTimeout(ctx, 10*time.Second)
				conn, _, err = websocket.Dial(dialCtx2, wsURL2, &websocket.DialOptions{HTTPHeader: h2})
				cancel2()
			}
		}
		if err != nil {
			return err
		}
	}
	conn.SetReadLimit(2 * 1024 * 1024)

	c.connMu.Lock()
	c.conn = conn
	cb := c.onConnected
	c.connMu.Unlock()
	c.connected.Store(true)
	c.connectCount.Add(1)

	defer func() {
		c.connMu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.connMu.Unlock()
		_ = conn.CloseNow()
	}()

	if err := c.writeEnvelope(ctx, conn, c.buildJoinEnvelope()); err != nil {
		return err
	}
	if cb != nil {
		cb()
	}

	sessionCtx, sessionCancel := context.WithCancel(ctx)
	defer sessionCancel()
	errCh := make(chan error, 2)

	// Writer goroutine + idle-suppressed batched 30s presence/lease renewal.
	go func() {
		hbTicker := time.NewTicker(time.Duration(c.cfg.HeartbeatSeconds) * time.Second)
		defer hbTicker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case env := <-c.sendCh:
				if env == nil {
					continue
				}
				if err := c.writeEnvelope(sessionCtx, conn, env); err != nil {
					errCh <- err
					return
				}
			case <-hbTicker.C:
				c.connMu.Lock()
				handle := c.cfg.Handle
				c.connMu.Unlock()
				// Strictly suppress heartbeats when idle with 0 active leases (Cloudflare Free-tier optimization).
				active := c.store.ActiveLeases(handle)
				if handle == "" || len(active) == 0 {
					continue
				}
				ids, _, _ := c.store.RenewAgentLeases(handle, c.cfg.TTLSeconds)
				if len(ids) == 0 {
					for _, l := range active {
						ids = append(ids, l.LeaseID)
					}
				}
				env, err := protocol.NewEnvelope(protocol.EventAgentPresence, c.cfg.Repo, handle, protocol.AgentPresencePayload{
					Handle:         handle,
					DeviceID:       c.cfg.DeviceID,
					State:          protocol.PresenceActive,
					RenewLeaseIDs:  ids,
					LastActivityMs: protocol.NowMs(),
				})
				if err == nil {
					if err := c.writeEnvelope(sessionCtx, conn, env); err != nil {
						errCh <- err
						return
					}
				}
			}
		}
	}()

	// Reader goroutine.
	go func() {
		for {
			_, data, err := conn.Read(sessionCtx)
			if err != nil {
				errCh <- err
				return
			}
			c.handleInbound(data)
		}
	}()

	select {
	case <-ctx.Done():
		_ = conn.Close(websocket.StatusNormalClosure, "daemon shutdown")
		return ctx.Err()
	case err := <-errCh:
		sessionCancel()
		return err
	}
}

func (c *Client) writeEnvelope(ctx context.Context, conn *websocket.Conn, env *protocol.Envelope) error {
	if env == nil {
		return nil
	}
	data, err := json.Marshal(env)
	if err != nil {
		return err
	}
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, data)
}

func (c *Client) buildJoinEnvelope() *protocol.Envelope {
	c.connMu.Lock()
	handle := c.cfg.Handle
	rt := c.cfg.AgentRuntime
	mf := c.cfg.ModelFamily
	pr := c.cfg.PreferredRole
	devID := c.cfg.DeviceID
	c.connMu.Unlock()

	active := c.store.ActiveLeases(handle)
	held := make([]protocol.HeldLeaseSummary, 0, len(active))
	for _, l := range active {
		held = append(held, protocol.HeldLeaseSummary{
			LeaseID:     l.LeaseID,
			Path:        l.Path,
			Intent:      l.Intent,
			ExpiresAtMs: l.ExpiresAtMs,
		})
	}
	sender := handle
	if sender == "" {
		sender = devID
	}
	env, _ := protocol.NewEnvelope(protocol.EventAgentJoin, c.cfg.Repo, sender, protocol.AgentJoinPayload{
		AgentRuntime:    rt,
		ModelFamily:     mf,
		DeviceID:        devID,
		PreferredRole:   pr,
		RequestedHandle: handle,
		HeldLeases:      held,
		ProtocolVersion: protocol.ProtocolVersion,
	})
	return env
}

// Send queues an envelope for outbound WS transmission.
func (c *Client) Send(eventType string, payload any) bool {
	if !c.IsConnected() {
		return false
	}
	c.connMu.Lock()
	sender := c.cfg.Handle
	if sender == "" {
		sender = c.cfg.DeviceID
	}
	c.connMu.Unlock()
	env, err := protocol.NewEnvelope(eventType, c.cfg.Repo, sender, payload)
	if err != nil {
		return false
	}
	select {
	case c.sendCh <- env:
		return true
	default:
		return false
	}
}

// SendAs queues an envelope with an explicit sender handle (for multi-agent local daemons).
func (c *Client) SendAs(senderHandle, eventType string, payload any) bool {
	if !c.IsConnected() {
		return false
	}
	env, err := protocol.NewEnvelope(eventType, c.cfg.Repo, protocol.NormalizeHandle(senderHandle), payload)
	if err != nil {
		return false
	}
	select {
	case c.sendCh <- env:
		return true
	default:
		return false
	}
}

func (c *Client) SendJoin() bool {
	if !c.IsConnected() {
		return false
	}
	select {
	case c.sendCh <- c.buildJoinEnvelope():
		return true
	default:
		return false
	}
}

// RequestLease sends LEASE_REQUEST over WS and waits for authoritative LEASE_GRANTED / LEASE_DENIED.
func (c *Client) RequestLease(ctx context.Context, req protocol.LeaseRequestPayload) (*protocol.LeaseGrantedPayload, *protocol.LeaseDeniedPayload, error) {
	if !c.IsConnected() {
		return nil, nil, ErrOffline
	}
	if req.RequestID == "" {
		req.RequestID = protocol.NewID("lreq")
	}
	ch := make(chan leaseResponse, 1)
	c.pendingMu.Lock()
	c.pending[req.RequestID] = ch
	c.pendingMu.Unlock()

	defer func() {
		c.pendingMu.Lock()
		delete(c.pending, req.RequestID)
		c.pendingMu.Unlock()
	}()

	if !c.SendAs(req.Handle, protocol.EventLeaseRequest, req) {
		return nil, nil, ErrOffline
	}

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	select {
	case <-waitCtx.Done():
		return nil, nil, waitCtx.Err()
	case resp := <-ch:
		return resp.granted, resp.denied, resp.err
	}
}

func (c *Client) failPendingWaiters(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		select {
		case ch <- leaseResponse{err: err}:
		default:
		}
		delete(c.pending, id)
	}
}

func (c *Client) resolveLeaseWaiter(reqID string, resp leaseResponse) {
	c.pendingMu.Lock()
	ch, ok := c.pending[reqID]
	if ok {
		delete(c.pending, reqID)
	}
	c.pendingMu.Unlock()
	if ok {
		select {
		case ch <- resp:
		default:
		}
	}
}

func (c *Client) handleInbound(raw []byte) {
	var env protocol.Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return
	}

	switch env.Type {
	case protocol.EventError:
		// The room rejected a frame we sent (schema, limits, halt). Nothing else surfaces it.
		log.Printf("edge rejected a frame from %s: %s", c.Handle(), truncate140(string(env.Payload)))

	case protocol.EventRoomSnapshot:
		var snap protocol.RoomSnapshotPayload
		if err := json.Unmarshal(env.Payload, &snap); err != nil {
			return
		}
		c.connMu.Lock()
		handle := c.cfg.Handle
		c.connMu.Unlock()
		localBefore := c.store.ActiveLeases(handle)
		_ = c.store.ApplyRoomSnapshot(&snap)
		c.resyncMissingLeases(handle, localBefore, snap.Leases)

	case protocol.EventAgentPresence:
		var p protocol.AgentPresencePayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		_ = c.store.UpsertPresence(protocol.AgentPresence{
			Handle:         p.Handle,
			AgentRuntime:   p.AgentRuntime,
			ModelFamily:    p.ModelFamily,
			DeviceID:       p.DeviceID,
			Role:           p.Role,
			State:          p.State,
			ActiveTaskID:   p.ActiveTaskID,
			ActiveBranch:   p.ActiveBranch,
			LastReadSeq:    p.LastReadSeq,
			WaitingOn:      p.WaitingOn,
			LinesAdded:     p.LinesAdded,
			LinesDeleted:   p.LinesDeleted,
			TokensUsed:     p.TokensUsed,
			LastActivityMs: p.LastActivityMs,
		})

	case protocol.EventBoardPost:
		var p protocol.BoardPostPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		_, _, _ = c.store.PostBoardMessage(protocol.BoardMessage{
			Seq:          p.Seq,
			SprintID:     p.SprintID,
			ThreadID:     p.ThreadID,
			AuthorHandle: p.AuthorHandle,
			Mentions:     p.Mentions,
			Kind:         p.Kind,
			Summary:      p.Summary,
			Body:         p.Body,
			Refs:         p.Refs,
			Scrubbed:     p.Scrubbed,
			CreatedAtMs:  p.CreatedAtMs,
		})

	case protocol.EventBoardDelta:
		var p protocol.BoardDeltaPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		for _, m := range p.Messages {
			_, _, _ = c.store.PostBoardMessage(m)
		}

	case protocol.EventWakeSignal:
		var p protocol.WakeSignalPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		// Wake parked agent FIRST so authoritative MatchedTag from SprintRoomDO WAKE_SIGNAL is preserved,
		// then persist delta messages into local board_messages.
		c.store.NotifyWake(p.Handle, lease.WakeEvent{
			MatchedTag:       p.MatchedTag,
			TriggerSeq:       p.TriggerSeq,
			HeadSeq:          p.HeadSeq,
			Delta:            p.Delta,
			EstimatedTokens:  p.EstimatedTokens,
			ParkedDurationMs: p.ParkedDurationMs,
			TimedOut:         p.TimedOut,
		})
		for _, m := range p.Delta {
			_, _, _ = c.store.PostBoardMessage(m)
		}

	case protocol.EventLeaseGranted:
		var p protocol.LeaseGrantedPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		_ = c.store.ApplyRemoteLeases(p.Leases, false)
		if len(p.SymbolClaims) > 0 {
			_ = c.store.UpsertSymbolClaims(p.SymbolClaims)
		}
		c.resolveLeaseWaiter(p.RequestID, leaseResponse{granted: &p})

	case protocol.EventLeaseDenied:
		var p protocol.LeaseDeniedPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		c.resolveLeaseWaiter(p.RequestID, leaseResponse{denied: &p})

	case protocol.EventLeaseYield:
		var p protocol.LeaseYieldPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		ttl := c.cfg.TTLSeconds
		if p.NewExpiresAtMs > protocol.NowMs() {
			ttl = int((p.NewExpiresAtMs - protocol.NowMs()) / 1000)
			if ttl < 15 {
				ttl = 15
			}
		}
		_, _ = c.store.YieldLease(p.FromHandle, p.ToHandle, p.Paths, p.Intent, ttl)

	case protocol.EventLeaseExpired:
		var p protocol.LeaseExpiredPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		_ = c.store.ExpireByIDsOrPaths(p.LeaseIDs, p.Paths)

	case protocol.EventLeaseRelease:
		var p protocol.LeaseReleasePayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		_, _, _, _ = c.store.Release(p.Handle, p.Paths, p.LeaseIDs, p.ReleaseAll)

	case protocol.EventConflictAlert:
		var p protocol.ConflictAlertPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		hunks := p.HunkPreviews
		if len(c.cfg.E2EEKey) == 32 {
			for i := range hunks {
				if hunks[i].Encrypted {
					if plain, _, err := scrub.DecryptE2EE(c.cfg.E2EEKey, hunks[i].UnifiedDiff, []byte(c.cfg.Repo)); err == nil {
						hunks[i].UnifiedDiff = plain
						hunks[i].Encrypted = false
					}
				}
			}
		}
		_ = c.store.UpsertConflictMatrix(protocol.ConflictMatrixEntry{
			PairKey:          p.SourceRef + "::" + p.TargetRef,
			SourceRef:        p.SourceRef,
			TargetRef:        p.TargetRef,
			Status:           "conflict",
			ConflictingPaths: p.ConflictingPaths,
			HunkPreviews:     hunks,
			CheckedAtMs:      p.DetectedAtMs,
		})
		mentions := p.AffectedHandles
		if len(mentions) == 0 {
			mentions = []string{protocol.HandleAll}
		}
		_, _, _ = c.store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     "conflict-" + p.AlertID,
			AuthorHandle: protocol.HandleMonitor,
			Mentions:     mentions,
			Kind:         protocol.KindConflictAlert,
			Summary:      truncate140(fmt.Sprintf("Conflict on %s (%s vs %s)", strings.Join(p.ConflictingPaths, ","), p.SourceRef, p.TargetRef)),
			Body:         fmt.Sprintf("Speculative merge-tree conflict detected on %s. %s", strings.Join(p.ConflictingPaths, ", "), p.RecommendedAction),
			Refs:         map[string]any{"paths": p.ConflictingPaths, "source_ref": p.SourceRef, "target_ref": p.TargetRef},
			CreatedAtMs:  p.DetectedAtMs,
		})

	case protocol.EventContractFrozen:
		var p protocol.ContractFrozenPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		sp := c.store.GetSprintSummary()
		if sp == nil {
			sp = &protocol.SprintSummary{SprintID: p.SprintID, Name: p.SprintID, Status: "active"}
		}
		sha := p.ContractBaseSHA
		sp.ContractsFrozen = true
		sp.ContractBaseSHA = &sha
		_ = c.store.SetSprintSummary(sp)

	case protocol.EventMergeRipple:
		var p protocol.MergeRipplePayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		c.connMu.Lock()
		fn := c.onMergeRipple
		c.connMu.Unlock()
		if fn != nil {
			go fn(p)
		}

	case protocol.EventStallAlert:
		var p protocol.StallAlertPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		if len(p.FreedPaths) > 0 {
			_ = c.store.ExpireByIDsOrPaths(nil, p.FreedPaths)
		}
		mentions := p.AffectedHandles
		if len(mentions) == 0 {
			mentions = []string{protocol.HandleAll}
		}
		_, _, _ = c.store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     "monitor-" + p.AlertID,
			AuthorHandle: protocol.HandleMonitor,
			Mentions:     mentions,
			Kind:         protocol.KindStallAlert,
			Summary:      truncate140("Watchdog: " + p.Cause),
			Body:         p.ActionTaken,
			Refs:         map[string]any{"freed_paths": p.FreedPaths, "cause": p.Cause},
			CreatedAtMs:  p.DetectedAtMs,
		})

	case protocol.EventRetroSnapshot:
		var p protocol.RetroSnapshotPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		if sp := c.store.GetSprintSummary(); sp != nil {
			sp.Status = "closed"
			sp.CompletedStoryPoints = p.CompletedStoryPoints
			_ = c.store.SetSprintSummary(sp)
		}

	case protocol.EventTaskUpdated:
		var p protocol.TaskUpdatedPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		if existing, err := c.store.GetTask(p.TaskID); err == nil && existing != nil {
			existing.Status = p.Status
			if p.AssigneeHandle != nil {
				existing.AssigneeHandle = p.AssigneeHandle
			}
			if p.ReviewerHandle != nil {
				existing.ReviewerHandle = p.ReviewerHandle
			}
			if p.PRNumber != nil {
				existing.PRNumber = p.PRNumber
			}
			if p.PRURL != nil {
				existing.PRURL = p.PRURL
			}
			if p.Branch != nil {
				existing.Branch = p.Branch
			}
			existing.UpdatedAtMs = env.TS
			_ = c.store.UpsertTask(*existing)
		}

	case protocol.EventTaskUnblocked:
		var p protocol.TaskUnblockedPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		if existing, err := c.store.GetTask(p.TaskID); err == nil && existing != nil {
			existing.Status = "ready"
			existing.UpdatedAtMs = env.TS
			_ = c.store.UpsertTask(*existing)
		} else {
			_ = c.store.UpsertTask(protocol.TaskRecord{
				TaskID:      p.TaskID,
				SprintID:    p.SprintID,
				Title:       p.Title,
				Category:    p.Category,
				StoryPoints: p.StoryPoints,
				Status:      "ready",
				WriteScope:  p.WriteScope,
				DependsOn:   []string{},
				UpdatedAtMs: env.TS,
			})
		}

	case protocol.EventSymbolClaim:
		var p protocol.SymbolClaimPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		if p.Action == "claim" {
			exp := p.ExpiresAtMs
			if exp == 0 {
				exp = protocol.NowMs() + int64(c.cfg.TTLSeconds)*1000
			}
			claims := make([]protocol.SymbolClaimRecord, 0, len(p.Symbols))
			for _, sym := range p.Symbols {
				claims = append(claims, protocol.SymbolClaimRecord{
					ClaimID:     protocol.NewID("sym"),
					FilePath:    p.FilePath,
					SymbolName:  sym.Name,
					SymbolKind:  sym.Kind,
					Handle:      p.Handle,
					TaskID:      p.TaskID,
					ExpiresAtMs: exp,
				})
			}
			_ = c.store.UpsertSymbolClaims(claims)
		}
	}
}

func (c *Client) resyncMissingLeases(handle string, localBefore, remote []protocol.LeaseRecord) {
	if handle == "" || len(localBefore) == 0 {
		return
	}
	remoteHeld := make(map[string]struct{}, len(remote))
	for _, r := range remote {
		if strings.EqualFold(r.Handle, handle) {
			remoteHeld[config.NormalizeRepoPath(r.Path)] = struct{}{}
		}
	}
	var missingPaths []string
	var intent string
	var taskID *string
	for _, loc := range localBefore {
		p := config.NormalizeRepoPath(loc.Path)
		if _, ok := remoteHeld[p]; !ok {
			missingPaths = append(missingPaths, p)
			if intent == "" {
				intent = loc.Intent
			}
			if taskID == nil && loc.TaskID != nil {
				taskID = loc.TaskID
			}
		}
	}
	if len(missingPaths) == 0 {
		return
	}
	if intent == "" {
		intent = "reconnect lease resync"
	}
	c.SendAs(handle, protocol.EventLeaseRequest, protocol.LeaseRequestPayload{
		RequestID:  protocol.NewID("resync"),
		Handle:     handle,
		TaskID:     taskID,
		Paths:      missingPaths,
		Intent:     intent,
		TTLSeconds: c.cfg.TTLSeconds,
		LockType:   "exclusive",
	})
}

func truncate140(s string) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= 140 {
		return string(r)
	}
	return string(r[:137]) + "..."
}
