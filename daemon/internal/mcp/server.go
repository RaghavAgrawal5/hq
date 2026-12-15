package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/meshhq/daemon/internal/adapters"
	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
	"github.com/meshhq/daemon/internal/scrub"
	syncclient "github.com/meshhq/daemon/internal/sync"
)

const ServerVersion = "2.0.0"

// ParkTaskStatus tracks live background MCP Tasks created by mesh_park_until.
type ParkTaskStatus struct {
	TaskToken        string   `json:"task_token"`
	Handle           string   `json:"handle"`
	WaitForTags      []string `json:"wait_for_tags"`
	State            string   `json:"state"` // parked | woken | timed_out | cancelled
	StartedAtMs      int64    `json:"started_at_ms"`
	CompletedAtMs    int64    `json:"completed_at_ms,omitempty"`
	MatchedTag       *string  `json:"matched_tag,omitempty"`
	TriggerSeq       *int64   `json:"trigger_seq,omitempty"`
	ParkedDurationMs int64    `json:"parked_duration_ms"`
}

// Engine holds shared V2 daemon dependencies across all concurrent MCP sessions (stdio & Streamable HTTP).
type Engine struct {
	RepoRoot      string
	Project       *config.ProjectConfig
	Store         *lease.Store
	Git           *gitops.Manager
	Sync          *syncclient.Client
	Scrubber      *scrub.Scrubber
	DefaultHandle string
	DeviceID      string
	E2EEKey       []byte
	DaemonBinary  string

	prCounter    atomic.Int64
	mu           sync.RWMutex
	wipScanMu    sync.Mutex
	owners       map[string]*SessionState      // handle -> MCP session holding it in this process
	peerSync     map[string]*syncclient.Client // extra room sockets, one per additional local handle
	primaryBound bool                          // e.Sync already speaks for a joined MCP session
	prAuthors    map[int]prRecord
	parkTasks    map[string]*ParkTaskStatus
}

type prRecord struct {
	PRNumber          int
	TaskID            string
	Branch            string
	AuthorHandle      string
	AuthorModelFamily string
}

// SessionState tracks per-MCP-client swarm handle & worktree state so concurrent agents
// connecting to the same daemon over Streamable HTTP stay strictly isolated.
type SessionState struct {
	mu             sync.RWMutex
	Handle         string
	Joined         bool
	ExplicitHandle bool
	AgentRuntime   string
	ModelFamily    string
	ModelName      string
	DeviceID       string
	Role           string
	TaskID         string
	WorktreePath   string
	Branch         string
	watching       bool // goroutine waiting for the MCP session to end
	closed         bool // MCP session ended: handles it held may be reclaimed
}

func NewEngine(repoRoot string, proj *config.ProjectConfig, store *lease.Store, git *gitops.Manager, syncCli *syncclient.Client, defaultHandle, deviceID string, e2eeKey []byte) *Engine {
	if proj == nil {
		proj = config.DefaultProjectConfig("local/workspace", "main")
	}
	if deviceID == "" {
		host, _ := os.Hostname()
		if host == "" {
			host = "local"
		}
		deviceID = host
	}
	return &Engine{
		RepoRoot:      repoRoot,
		Project:       proj,
		Store:         store,
		Git:           git,
		Sync:          syncCli,
		Scrubber:      scrub.New(),
		DefaultHandle: protocol.NormalizeHandle(defaultHandle),
		DeviceID:      deviceID,
		E2EEKey:       e2eeKey,
		DaemonBinary:  "mesh-daemon",
		prAuthors:     make(map[int]prRecord),
		owners:        make(map[string]*SessionState),
		peerSync:      make(map[string]*syncclient.Client),
		parkTasks:     make(map[string]*ParkTaskStatus),
	}
}

// NewSessionServer builds an official *mcp.Server exposing the exact 8 V2 tools,
// 5 read-only resources, 3 Skills-over-MCP prompts/resources, and 2 read-only UI cards.
func (e *Engine) NewSessionServer(initialHandle string) *mcp.Server {
	h := protocol.NormalizeHandle(initialHandle)
	sess := &SessionState{
		Handle:         h,
		ExplicitHandle: h != "",
		AgentRuntime:   protocol.RuntimeClaudeCode,
		ModelFamily:    protocol.ModelAnthropic,
		DeviceID:       e.DeviceID,
		Role:           protocol.RoleBuilder,
	}

	srv := mcp.NewServer(&mcp.Implementation{
		Name:    "meshhq-daemon",
		Version: ServerVersion,
	}, nil)

	e.registerTools(srv, sess)
	e.registerResources(srv)
	e.registerSkillPrompts(srv)
	return srv
}

// RunStdio serves MCP over os.Stdin / os.Stdout using the official StdioTransport.
func (e *Engine) RunStdio(ctx context.Context) error {
	srv := e.NewSessionServer(e.DefaultHandle)
	return srv.Run(ctx, &mcp.StdioTransport{})
}

// HTTPHandler returns an http.Handler mounting:
//   - /mcp (Streamable HTTP MCP 2026-07-28 server with SSE keep-alive for zero-token MCP Tasks)
//   - /mcp/tasks/{token} (read-only background MCP Task status inspection)
//   - /health (read-only daemon readiness JSON)
//   - /ui/sprint-card & /ui/lock-badge (read-only MCP App status cards)
func (e *Engine) HTTPHandler() http.Handler {
	var sessMu sync.Mutex
	sessions := map[string]*mcp.Server{}

	streamable := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		if sid := r.Header.Get("Mcp-Session-Id"); sid != "" {
			sessMu.Lock()
			if s, ok := sessions[sid]; ok {
				sessMu.Unlock()
				return s
			}
			sessMu.Unlock()
		}
		initialHandle := r.Header.Get("X-Mesh-Handle")
		srv := e.NewSessionServer(initialHandle)
		if sid := r.Header.Get("Mcp-Session-Id"); sid != "" {
			sessMu.Lock()
			sessions[sid] = srv
			sessMu.Unlock()
		}
		return srv
	}, &mcp.StreamableHTTPOptions{
		StreamKeepAlive:              15 * time.Second,
		PropagateRequestCancellation: true,
	})

	mux := http.NewServeMux()
	mux.Handle("/mcp", streamable)
	mux.HandleFunc("/mcp/tasks/", func(w http.ResponseWriter, r *http.Request) {
		token := strings.TrimPrefix(r.URL.Path, "/mcp/tasks/")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		e.mu.RLock()
		st, ok := e.parkTasks[token]
		e.mu.RUnlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "task not found"})
			return
		}
		_ = json.NewEncoder(w).Encode(st)
	})
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		connected := e.Sync != nil && e.Sync.IsConnected()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":            true,
			"service":       "meshhq-daemon",
			"version":       ServerVersion,
			"repo":          e.Project.Repo,
			"connected":     connected,
			"swarm_halted":  e.Store.IsSwarmHalted(),
			"head_seq":      e.Store.HeadBoardSeq(),
			"active_leases": e.Store.ActiveLeaseCount(""),
			"ts":            protocol.NowMs(),
		})
	})
	mux.HandleFunc("/ui/sprint-card", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		tasks, _ := e.Store.ListTasks()
		presence, _ := e.Store.ListPresence()
		_, _ = w.Write([]byte(RenderSprintCardHTML(e.Project.Repo, e.Store.GetSprintSummary(), tasks, presence)))
	})
	mux.HandleFunc("/ui/lock-badge", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(RenderLockBadgeHTML(e.Project.Repo, e.Store.ActiveLeases(""))))
	})
	return mux
}

// --- Exact 8 V2 MCP Tool Input / Output Structs (contracts/mcp-tools.schema.json) ---

type JoinSwarmInput struct {
	Runtime       string `json:"runtime" jsonschema:"Agent runtime: claude_code, codex, chatgpt, or antigravity"`
	ModelFamily   string `json:"model_family" jsonschema:"Model family: anthropic, openai, or google"`
	PreferredRole string `json:"preferred_role,omitempty" jsonschema:"Optional preferred swarm role: architect, builder, or verifier"`
	DeviceID      string `json:"device_id,omitempty" jsonschema:"Optional machine/device identifier"`
	ModelName     string `json:"model_name,omitempty" jsonschema:"Optional concrete model identifier"`
}

type ActivePeerSummary struct {
	Handle       string `json:"handle"`
	AgentRuntime string `json:"agent_runtime"`
	ModelFamily  string `json:"model_family"`
	Role         string `json:"role"`
	State        string `json:"state"`
}

type JoinSwarmOutput struct {
	Handle          string              `json:"handle"`
	Role            string              `json:"role"`
	Repo            string              `json:"repo"`
	RoomConnected   bool                `json:"room_connected"`
	SwarmSize       int                 `json:"swarm_size"`
	SprintID        *string             `json:"sprint_id"`
	SprintStatus    *string             `json:"sprint_status"`
	ContractBaseSHA *string             `json:"contract_base_sha"`
	HeadSeq         int64               `json:"head_seq"`
	UnreadCount     int                 `json:"unread_count"`
	ActivePeers     []ActivePeerSummary `json:"active_peers"`
}

type BoardReadInput struct {
	SinceSeq           *int64 `json:"since_seq,omitempty" jsonschema:"Optional explicit board sequence cursor (defaults to calling handle's last_read_seq)"`
	FilterMentionsOnly bool   `json:"filter_mentions_only,omitempty" jsonschema:"When true, return only messages mentioning this handle or @all"`
}

type BoardReadOutput struct {
	Handle          string                  `json:"handle"`
	SinceSeq        int64                   `json:"since_seq"`
	HeadSeq         int64                   `json:"head_seq"`
	Messages        []protocol.BoardMessage `json:"messages"`
	UnreadRemaining int                     `json:"unread_remaining"`
	EstimatedTokens int                     `json:"estimated_tokens"`
	MaxTokens       int                     `json:"max_tokens"`
	Truncated       bool                    `json:"truncated"`
}

type BoardPostInput struct {
	ThreadID string         `json:"thread_id" jsonschema:"Logical thread ID (e.g. sprint-01, lease-app, pr-42)"`
	Mentions []string       `json:"mentions" jsonschema:"Explicit @handles to route/wake (@builder-a, @builder-b, @verifier, @all)"`
	Kind     string         `json:"kind" jsonschema:"One of 10 kinds: BRIEF, LEASE_NEGOTIATE, CONTRACT_RFC, CONFLICT_ALERT, GOTCHA, HANDOFF_PR, VERIFY_VERDICT, MERGE_RIPPLE, STALL_ALERT, RETRO_SNAPSHOT"`
	Summary  string         `json:"summary" jsonschema:"One-line headline (<=140 chars)"`
	Body     string         `json:"body" jsonschema:"Concise technical body (<=160 words and <=900 chars, auto-scrubbed)"`
	Refs     map[string]any `json:"refs,omitempty" jsonschema:"Optional structured metadata (outcome, task_id, pr_number, rfc_id, paths, scope_path, severity)"`
}

type BoardPostOutput struct {
	Seq             int64    `json:"seq"`
	ThreadID        string   `json:"thread_id"`
	AuthorHandle    string   `json:"author_handle"`
	Kind            string   `json:"kind"`
	Scrubbed        bool     `json:"scrubbed"`
	SecretsRedacted int      `json:"secrets_redacted"`
	WokenHandles    []string `json:"woken_handles"`
	CreatedAtMs     int64    `json:"created_at_ms"`
}

type ClaimTaskInput struct {
	TaskID string `json:"task_id,omitempty" jsonschema:"Optional explicit task_id; omit to claim next highest-priority ready task with disjoint write_scope"`
}

type ClaimTaskOutput struct {
	Claimed        bool            `json:"claimed"`
	Reason         string          `json:"reason,omitempty"`
	Handle         string          `json:"handle,omitempty"`
	TaskID         *string         `json:"task_id"`
	SprintID       *string         `json:"sprint_id"`
	Branch         *string         `json:"branch"`
	WorktreePath   *string         `json:"worktree_path"`
	Capsule        *ContextCapsule `json:"capsule"`
	SuggestedTasks []string        `json:"suggested_tasks,omitempty"`
}

type LeaseInput struct {
	Action       string   `json:"action" jsonschema:"Lease operation: acquire, release, or yield"`
	Paths        []string `json:"paths" jsonschema:"Repo-relative file paths"`
	Symbols      []string `json:"symbols" jsonschema:"AST symbol names (empty array if file-level only)"`
	Intent       string   `json:"intent,omitempty" jsonschema:"Short reason for editing (<=280 chars)"`
	TargetHandle string   `json:"target_handle,omitempty" jsonschema:"Required when action is 'yield': peer handle receiving ownership transfer"`
	TTLSeconds   int      `json:"ttl_seconds,omitempty" jsonschema:"Optional TTL in seconds (15-600, default 90)"`
	LockType     string   `json:"lock_type,omitempty" jsonschema:"exclusive (default) or shared"`
	TaskID       string   `json:"task_id,omitempty" jsonschema:"Optional task ID"`
	LeaseIDs     []string `json:"lease_ids,omitempty" jsonschema:"Optional explicit lease IDs for release"`
	ReleaseAll   bool     `json:"release_all,omitempty" jsonschema:"Release all active leases held by this handle"`
}

type LeaseOutput struct {
	Action               string                   `json:"action"`
	Granted              *bool                    `json:"granted,omitempty"`
	LeaseIDs             []string                 `json:"lease_ids,omitempty"`
	ExpiresAtMs          int64                    `json:"expires_at_ms,omitempty"`
	SymbolClaimsRecorded *int                     `json:"symbol_claims_recorded,omitempty"`
	Reason               string                   `json:"reason,omitempty"`
	Conflicts            []protocol.LeaseConflict `json:"conflicts,omitempty"`
	SuggestedTaskID      *string                  `json:"suggested_task_id,omitempty"`
	NegotiationHint      string                   `json:"negotiation_hint,omitempty"`
	Released             *bool                    `json:"released,omitempty"`
	ReleasedPaths        []string                 `json:"released_paths,omitempty"`
	ReleasedLeaseIDs     []string                 `json:"released_lease_ids,omitempty"`
	RemainingLeaseCount  *int                     `json:"remaining_lease_count,omitempty"`
	Yielded              *bool                    `json:"yielded,omitempty"`
	YieldedTo            string                   `json:"yielded_to,omitempty"`
	YieldedPaths         []string                 `json:"yielded_paths,omitempty"`
	NewLeaseIDs          []string                 `json:"new_lease_ids,omitempty"`
	NewExpiresAtMs       int64                    `json:"new_expires_at_ms,omitempty"`
	BoardSeq             int64                    `json:"board_seq,omitempty"`
}

type ParkUntilInput struct {
	WaitForTags []string `json:"wait_for_tags" jsonschema:"Handle mentions (e.g. @verifier), board kinds (HANDOFF_PR, MERGE_RIPPLE, LEASE_YIELD), or thread tags that wake this agent"`
	TimeoutSec  int      `json:"timeout_sec" jsonschema:"Max seconds to remain parked (5-3600, default 600)"`
}

type ParkUntilOutput struct {
	Status           string                  `json:"status"`
	Handle           string                  `json:"handle"`
	TaskToken        string                  `json:"task_token"`
	MatchedTag       *string                 `json:"matched_tag"`
	TriggerSeq       *int64                  `json:"trigger_seq"`
	HeadSeq          int64                   `json:"head_seq"`
	Delta            []protocol.BoardMessage `json:"delta"`
	EstimatedTokens  int                     `json:"estimated_tokens"`
	ParkedDurationMs int64                   `json:"parked_duration_ms"`
}

type HandoffPRInput struct {
	TaskID       string `json:"task_id" jsonschema:"Claimed sprint task ID"`
	Title        string `json:"title" jsonschema:"Pull request title"`
	Summary      string `json:"summary" jsonschema:"Concise PR summary (auto-scrubbed)"`
	TestEvidence string `json:"test_evidence" jsonschema:"Commands and test results proving Definition of Done"`
	BaseBranch   string `json:"base_branch,omitempty" jsonschema:"Target base branch (defaults to project default_branch)"`
	Draft        bool   `json:"draft,omitempty" jsonschema:"Open as draft PR"`
}

type HandoffPROutput struct {
	PRNumber                    int     `json:"pr_number"`
	PRURL                       string  `json:"pr_url"`
	Branch                      string  `json:"branch"`
	HeadSHA                     string  `json:"head_sha"`
	AssignedVerifierHandle      string  `json:"assigned_verifier_handle"`
	AssignedVerifierModelFamily *string `json:"assigned_verifier_model_family"`
	CrossModelAssigned          bool    `json:"cross_model_assigned"`
	DoDVerified                 bool    `json:"dod_verified"`
	LeasesReleased              bool    `json:"leases_released"`
	BoardSeq                    int64   `json:"board_seq"`
}

type InlineReviewComment struct {
	Path     string `json:"path" jsonschema:"Repo-relative file path"`
	Line     int    `json:"line" jsonschema:"1-based line number"`
	Severity string `json:"severity,omitempty" jsonschema:"nit, suggestion, or blocking"`
	Body     string `json:"body" jsonschema:"Review comment text"`
}

type SubmitVerdictInput struct {
	PRNumber int                   `json:"pr_number" jsonschema:"Pull request number"`
	Verdict  string                `json:"verdict" jsonschema:"approve or request_changes"`
	Comments []InlineReviewComment `json:"comments" jsonschema:"Line-anchored review comments"`
	Summary  string                `json:"summary" jsonschema:"Concise verification verdict summary"`
}

type SubmitVerdictOutput struct {
	PRNumber           int     `json:"pr_number"`
	ReviewID           string  `json:"review_id"`
	Verdict            string  `json:"verdict"`
	CrossModelVerified bool    `json:"cross_model_verified"`
	AutoMergeTriggered bool    `json:"auto_merge_triggered"`
	MergeSHA           *string `json:"merge_sha"`
	BoardSeq           int64   `json:"board_seq"`
}

func (e *Engine) registerTools(srv *mcp.Server, sess *SessionState) {
	// 1. mesh_join_swarm (lazy)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_join_swarm",
		Description: "Join the repository's 2-3 agent micro-swarm, receive deterministic handle (@builder-a | @builder-b | @verifier) and role, and re-sync local leases.",
		Meta:        mcp.Meta{"x-loading-tier": "lazy", "x-antigravity": map[string]any{"eager": false}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in JoinSwarmInput) (*mcp.CallToolResult, JoinSwarmOutput, error) {
		sess.mu.RLock()
		devID := in.DeviceID
		if devID == "" {
			devID = sess.DeviceID
		}
		joined := sess.Joined
		explicit := sess.ExplicitHandle
		sessHandle := sess.Handle
		sess.mu.RUnlock()

		existingHandle := ""
		reserved := false
		if joined || explicit {
			existingHandle = sessHandle
		} else {
			existingHandle = e.reclaimHandle(sess, devID, in.Runtime, in.ModelFamily, in.PreferredRole)
			reserved = existingHandle != ""
		}

		presence, err := e.Store.JoinSwarm(in.Runtime, in.ModelFamily, in.ModelName, devID, in.PreferredRole, existingHandle)
		if err != nil {
			if reserved {
				e.mu.Lock()
				if e.owners[existingHandle] == sess {
					delete(e.owners, existingHandle)
				}
				e.mu.Unlock()
			}
			return nil, JoinSwarmOutput{}, err
		}
		e.claimHandle(presence.Handle, sess, req.Session)

		sess.mu.Lock()
		sess.Handle = presence.Handle
		sess.Joined = true
		sess.AgentRuntime = presence.AgentRuntime
		sess.ModelFamily = presence.ModelFamily
		sess.ModelName = presence.ModelName
		sess.DeviceID = presence.DeviceID
		sess.Role = presence.Role
		sess.mu.Unlock()

		roomConnected := false
		if sc := e.bindSync(presence); sc != nil {
			roomConnected = sc.IsConnected()
		}

		allPresence, _ := e.Store.ListPresence()
		peers := make([]ActivePeerSummary, 0, len(allPresence))
		for _, p := range allPresence {
			peers = append(peers, ActivePeerSummary{
				Handle:       p.Handle,
				AgentRuntime: p.AgentRuntime,
				ModelFamily:  p.ModelFamily,
				Role:         p.Role,
				State:        p.State,
			})
		}

		var sprintID, sprintStatus, baseSHA *string
		if sp := e.Store.GetSprintSummary(); sp != nil {
			sid := sp.SprintID
			st := sp.Status
			sprintID = &sid
			sprintStatus = &st
			baseSHA = sp.ContractBaseSHA
		}

		return nil, JoinSwarmOutput{
			Handle:          presence.Handle,
			Role:            presence.Role,
			Repo:            e.Project.Repo,
			RoomConnected:   roomConnected,
			SwarmSize:       len(peers),
			SprintID:        sprintID,
			SprintStatus:    sprintStatus,
			ContractBaseSHA: baseSHA,
			HeadSeq:         e.Store.HeadBoardSeq(),
			UnreadCount:     e.Store.UnreadCount(presence.Handle),
			ActivePeers:     peers,
		}, nil
	})

	// 2. mesh_board_read (eager, <400 tokens)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_board_read",
		Description: "Read unread messages from the single shared chronological board since your cursor (or explicit since_seq). Output strictly capped at <=400 tokens.",
		Meta:        mcp.Meta{"x-loading-tier": "eager", "x-antigravity": map[string]any{"eager": true}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BoardReadInput) (*mcp.CallToolResult, BoardReadOutput, error) {
		handle := e.sessionHandle(sess)
		maxToks := e.Project.LeasePolicy.MaxBoardDeltaTokens
		if maxToks <= 0 || maxToks > lease.MaxBoardDeltaTokens {
			maxToks = lease.MaxBoardDeltaTokens
		}
		delta, err := e.Store.ReadBoardDelta(handle, in.SinceSeq, in.FilterMentionsOnly, maxToks)
		if err != nil {
			return nil, BoardReadOutput{}, err
		}
		e.reportReadCursor(handle, len(delta.Messages) > 0)
		return nil, BoardReadOutput{
			Handle:          handle,
			SinceSeq:        delta.SinceSeq,
			HeadSeq:         delta.HeadSeq,
			Messages:        delta.Messages,
			UnreadRemaining: delta.UnreadRemaining,
			EstimatedTokens: delta.EstimatedTokens,
			MaxTokens:       lease.MaxBoardDeltaTokens,
			Truncated:       delta.Truncated,
		}, nil
	})

	// 3. mesh_board_post (eager)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_board_post",
		Description: "Append a structured public message to the single shared chronological board (zero private DMs). Hard caps: summary <=140 chars, body <=160 words / 900 chars, secret-scrubbed.",
		Meta:        mcp.Meta{"x-loading-tier": "eager", "x-antigravity": map[string]any{"eager": true}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BoardPostInput) (*mcp.CallToolResult, BoardPostOutput, error) {
		if e.Store.IsSwarmHalted() {
			return nil, BoardPostOutput{}, errors.New("SWARM_HALTED: emergency circuit breaker active")
		}
		handle := e.sessionHandle(sess)

		sumRes := e.Scrubber.Scrub(in.Summary)
		bodyRes := e.Scrubber.Scrub(in.Body)
		secretsRedacted := len(sumRes.Findings) + len(bodyRes.Findings)

		saved, woken, err := e.Store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     in.ThreadID,
			AuthorHandle: handle,
			Mentions:     in.Mentions,
			Kind:         in.Kind,
			Summary:      sumRes.Text,
			Body:         bodyRes.Text,
			Refs:         in.Refs,
			Scrubbed:     true,
		})
		if err != nil {
			return nil, BoardPostOutput{}, err
		}
		if woken == nil {
			woken = []string{}
		}

		// Side-effect 1: GOTCHA posts populate local gotchas_cache for mesh://gotchas/{module} & Context Capsules.
		if in.Kind == protocol.KindGotcha {
			scopePath := "general"
			severity := "warn"
			if sp, ok := in.Refs["scope_path"].(string); ok && sp != "" {
				scopePath = config.NormalizeRepoPath(sp)
			}
			if sv, ok := in.Refs["severity"].(string); ok && sv != "" {
				severity = sv
			}
			seq := saved.Seq
			_ = e.Store.UpsertGotcha(protocol.GotchaRecord{
				GotchaID:     protocol.NewID("gotcha"),
				SprintID:     saved.SprintID,
				AuthorHandle: handle,
				ScopePath:    scopePath,
				Module:       e.Project.ModuleForPath(scopePath),
				Severity:     severity,
				Discovery:    saved.Body,
				BoardSeq:     &seq,
				Scrubbed:     true,
				CreatedAtMs:  saved.CreatedAtMs,
			})
		}

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			wireBody := saved.Body
			if e.Project.LeasePolicy.E2EEEnabled && len(e.E2EEKey) == 32 && in.Kind == protocol.KindGotcha {
				if enc, encErr := scrub.EncryptE2EE(e.E2EEKey, wireBody, []byte(e.Project.Repo)); encErr == nil {
					wireBody = enc
				}
			}
			sc.SendAs(handle, protocol.EventBoardPost, protocol.BoardPostPayload{
				Seq:          saved.Seq,
				SprintID:     saved.SprintID,
				ThreadID:     saved.ThreadID,
				AuthorHandle: saved.AuthorHandle,
				Mentions:     saved.Mentions,
				Kind:         saved.Kind,
				Summary:      saved.Summary,
				Body:         wireBody,
				Refs:         saved.Refs,
				Scrubbed:     true,
				CreatedAtMs:  saved.CreatedAtMs,
			})
		}

		return nil, BoardPostOutput{
			Seq:             saved.Seq,
			ThreadID:        saved.ThreadID,
			AuthorHandle:    saved.AuthorHandle,
			Kind:            saved.Kind,
			Scrubbed:        true,
			SecretsRedacted: secretsRedacted,
			WokenHandles:    woken,
			CreatedAtMs:     saved.CreatedAtMs,
		}, nil
	})

	// 4. mesh_claim_task (eager, <=800 tokens capsule)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_claim_task",
		Description: "Claim an unblocked DAG task, provision isolated Git worktree .mesh/worktrees/{handle}/{task_id}, and return a deterministic <=800-token Context Capsule.",
		Meta:        mcp.Meta{"x-loading-tier": "eager", "x-antigravity": map[string]any{"eager": true}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in ClaimTaskInput) (*mcp.CallToolResult, ClaimTaskOutput, error) {
		handle := e.sessionHandle(sess)
		if e.Store.IsSwarmHalted() {
			return nil, ClaimTaskOutput{Claimed: false, Reason: "SWARM_HALTED", Handle: handle}, nil
		}

		tasks, _ := e.Store.ListTasks()
		if len(tasks) == 0 && in.TaskID != "" {
			sprintID := "local-sprint"
			if sp := e.Store.GetSprintSummary(); sp != nil {
				sprintID = sp.SprintID
			}
			_ = e.Store.UpsertTask(protocol.TaskRecord{
				TaskID:     in.TaskID,
				SprintID:   sprintID,
				Title:      "Task " + in.TaskID,
				Status:     "ready",
				WriteScope: []string{"**"},
				DependsOn:  []string{},
			})
		}

		task, suggested, err := e.Store.ClaimNextReadyTask(handle, in.TaskID)
		if err != nil {
			return nil, ClaimTaskOutput{Claimed: false, Reason: err.Error(), Handle: handle, SuggestedTasks: suggested}, nil
		}
		if task == nil {
			return nil, ClaimTaskOutput{Claimed: false, Reason: "NO_READY_UNBLOCKED_TASK", Handle: handle, SuggestedTasks: suggested}, nil
		}

		var wtPath, branch string
		if e.Git != nil {
			wt, wtErr := e.Git.CreateWorktree(ctx, handle, task.TaskID, task.Title, "HEAD")
			if wtErr != nil {
				return nil, ClaimTaskOutput{Claimed: false, Reason: "WORKTREE_ERROR: " + wtErr.Error(), Handle: handle}, nil
			}
			wtPath = wt.Path
			branch = wt.Branch
			task.Branch = &branch
			_ = e.Store.UpsertTask(*task)

			_, _ = adapters.WriteWorktreeCodexAgents(wtPath, task, e.Project, e.DaemonBinary)
			_ = e.Git.HideFromCommits(ctx, wtPath, "AGENTS.md")
		}

		sess.mu.Lock()
		sess.TaskID = task.TaskID
		sess.WorktreePath = wtPath
		sess.Branch = branch
		sess.mu.Unlock()

		gotchas, _ := e.Store.ListGotchas("all")
		if e.Git != nil {
			if ctxArchive, err := e.Git.ReadContext(ctx); err == nil && ctxArchive != nil {
				for _, cg := range ctxArchive.Gotchas {
					gotchas = append(gotchas, protocol.GotchaRecord{
						GotchaID:     cg.ID,
						ScopePath:    cg.ScopePath,
						Severity:     cg.Severity,
						Discovery:    cg.Discovery,
						AuthorHandle: cg.Author,
					})
				}
			}
		}

		var peerLeases []protocol.LeaseRecord
		for _, l := range e.Store.ActiveLeases("") {
			if l.Handle != handle {
				peerLeases = append(peerLeases, l)
			}
		}

		var contractBaseSHA *string
		if sp := e.Store.GetSprintSummary(); sp != nil {
			contractBaseSHA = sp.ContractBaseSHA
		}
		verifyCmds := e.Project.VerifyCommandsForPaths(task.WriteScope)
		capsule := BuildContextCapsule(*task, contractBaseSHA, gotchas, peerLeases, verifyCmds, e.Project.LeasePolicy.MaxContextCapsuleTokens)

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			sc.SendAs(handle, protocol.EventTaskClaimed, protocol.TaskClaimedPayload{
				SprintID:     task.SprintID,
				TaskID:       task.TaskID,
				Handle:       handle,
				Branch:       branch,
				WorktreePath: wtPath,
				WriteScope:   task.WriteScope,
				ClaimedAtMs:  protocol.NowMs(),
			})
		}

		tid := task.TaskID
		sid := task.SprintID
		return nil, ClaimTaskOutput{
			Claimed:      true,
			Handle:       handle,
			TaskID:       &tid,
			SprintID:     &sid,
			Branch:       strPtrIfNonEmpty(branch),
			WorktreePath: strPtrIfNonEmpty(wtPath),
			Capsule:      capsule,
		}, nil
	})

	// 5. mesh_lease (eager: acquire | release | yield)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_lease",
		Description: "Unified atomic file-lease & AST symbol-claim primitive: acquire (all-or-nothing), release, or autonomously yield owned path(s) to target_handle.",
		Meta:        mcp.Meta{"x-loading-tier": "eager", "x-antigravity": map[string]any{"eager": true}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in LeaseInput) (*mcp.CallToolResult, LeaseOutput, error) {
		handle := e.sessionHandle(sess)
		sess.mu.RLock()
		devID := sess.DeviceID
		sessTaskID := sess.TaskID
		sess.mu.RUnlock()

		ttlSec := in.TTLSeconds
		if ttlSec <= 0 {
			ttlSec = e.Project.LeasePolicy.TTLSeconds
		}

		switch strings.ToLower(strings.TrimSpace(in.Action)) {
		case "acquire":
			if len(in.Paths) == 0 {
				f := false
				return nil, LeaseOutput{Action: "acquire", Granted: &f, Reason: "INVALID_PATH"}, nil
			}
			taskID := strPtrIfNonEmpty(in.TaskID)
			if taskID == nil {
				taskID = strPtrIfNonEmpty(sessTaskID)
			}
			intent := e.scrubText(in.Intent)
			if intent == "" {
				intent = "edit scoped files"
			}
			lockType := in.LockType
			if lockType == "" {
				lockType = "exclusive"
			}

			if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
				granted, denied, err := sc.RequestLease(ctx, protocol.LeaseRequestPayload{
					RequestID:  protocol.NewID("lreq"),
					Handle:     handle,
					TaskID:     taskID,
					Paths:      in.Paths,
					Symbols:    in.Symbols,
					Intent:     intent,
					TTLSeconds: ttlSec,
					LockType:   lockType,
				})
				if err == nil {
					if granted != nil {
						tVal := true
						sc := len(granted.SymbolClaims)
						return nil, LeaseOutput{
							Action:               "acquire",
							Granted:              &tVal,
							LeaseIDs:             granted.LeaseIDs,
							ExpiresAtMs:          granted.ExpiresAtMs,
							SymbolClaimsRecorded: &sc,
						}, nil
					}
					if denied != nil {
						fVal := false
						return nil, LeaseOutput{
							Action:          "acquire",
							Granted:         &fVal,
							Reason:          denied.Reason,
							Conflicts:       denied.Conflicts,
							SuggestedTaskID: denied.SuggestedTaskID,
							NegotiationHint: denied.NegotiationHint,
						}, nil
					}
				}
			}

			res, err := e.Store.AcquireBatch(lease.AcquireRequest{
				Handle:     handle,
				DeviceID:   devID,
				TaskID:     taskID,
				Paths:      in.Paths,
				Symbols:    in.Symbols,
				Intent:     intent,
				TTLSeconds: ttlSec,
				LockType:   lockType,
			})
			if err != nil {
				return nil, LeaseOutput{}, err
			}
			if !res.Granted {
				fVal := false
				return nil, LeaseOutput{
					Action:          "acquire",
					Granted:         &fVal,
					Reason:          res.Reason,
					Conflicts:       res.Conflicts,
					SuggestedTaskID: res.SuggestedTaskID,
					NegotiationHint: res.NegotiationHint,
				}, nil
			}
			tVal := true
			sc := len(res.SymbolClaims)
			return nil, LeaseOutput{
				Action:               "acquire",
				Granted:              &tVal,
				LeaseIDs:             res.LeaseIDs,
				ExpiresAtMs:          res.ExpiresAtMs,
				SymbolClaimsRecorded: &sc,
			}, nil

		case "release":
			relPaths, relIDs, remaining, err := e.Store.Release(handle, in.Paths, in.LeaseIDs, in.ReleaseAll)
			if err != nil {
				return nil, LeaseOutput{}, err
			}
			if relPaths == nil {
				relPaths = []string{}
			}
			if relIDs == nil {
				relIDs = []string{}
			}
			if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
				sc.SendAs(handle, protocol.EventLeaseRelease, protocol.LeaseReleasePayload{
					Handle:     handle,
					Paths:      relPaths,
					LeaseIDs:   relIDs,
					ReleaseAll: in.ReleaseAll,
				})
			}
			rel := len(relIDs) > 0 || in.ReleaseAll
			return nil, LeaseOutput{
				Action:              "release",
				Released:            &rel,
				ReleasedPaths:       relPaths,
				ReleasedLeaseIDs:    relIDs,
				RemainingLeaseCount: &remaining,
			}, nil

		case "yield":
			target := protocol.NormalizeHandle(in.TargetHandle)
			if target == "" {
				return nil, LeaseOutput{}, errors.New("target_handle is required when action is 'yield'")
			}
			transferred, err := e.Store.YieldLease(handle, target, in.Paths, e.scrubText(in.Intent), ttlSec)
			if err != nil {
				return nil, LeaseOutput{}, err
			}
			newIDs := make([]string, 0, len(transferred))
			yieldedPaths := make([]string, 0, len(transferred))
			var newExp int64
			for _, l := range transferred {
				newIDs = append(newIDs, l.LeaseID)
				yieldedPaths = append(yieldedPaths, l.Path)
				if l.ExpiresAtMs > newExp {
					newExp = l.ExpiresAtMs
				}
			}

			// Record public LEASE_NEGOTIATE outcome on the shared chronological board so all peers & observers see the handoff!
			var boardSeq int64
			if len(yieldedPaths) > 0 {
				msg, _, postErr := e.Store.PostBoardMessage(protocol.BoardMessage{
					ThreadID:     "lease-" + filepath.Base(yieldedPaths[0]),
					AuthorHandle: handle,
					Mentions:     []string{target},
					Kind:         protocol.KindLeaseNegotiate,
					Summary:      truncateStr(fmt.Sprintf("Yielded %s to %s", strings.Join(yieldedPaths, ", "), target), 140),
					Body:         fmt.Sprintf("Transferred exclusive lease on %s from %s to %s.", strings.Join(yieldedPaths, ", "), handle, target),
					Refs: map[string]any{
						"outcome":       "LEASE_YIELD",
						"paths":         yieldedPaths,
						"target_handle": target,
					},
					Scrubbed: true,
				})
				if postErr == nil {
					boardSeq = msg.Seq
				}
			}
			if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
				sc.SendAs(handle, protocol.EventLeaseYield, protocol.LeaseYieldPayload{
					FromHandle:     handle,
					ToHandle:       target,
					Paths:          yieldedPaths,
					Intent:         e.scrubText(in.Intent),
					NewLeaseIDs:    newIDs,
					NewExpiresAtMs: newExp,
					BoardSeq:       boardSeq,
				})
			}
			y := len(transferred) > 0
			return nil, LeaseOutput{
				Action:         "yield",
				Yielded:        &y,
				YieldedTo:      target,
				YieldedPaths:   yieldedPaths,
				NewLeaseIDs:    newIDs,
				NewExpiresAtMs: newExp,
				BoardSeq:       boardSeq,
			}, nil

		default:
			return nil, LeaseOutput{}, fmt.Errorf("invalid mesh_lease action %q (expected acquire|release|yield)", in.Action)
		}
	})

	// 6. mesh_park_until (background MCP Task — zero-token wait)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_park_until",
		Description: "Zero-token MCP Task wait primitive: parks the calling handle until a matching @mention, board kind, or unblock tag arrives, then returns the compact <=400-token wake delta.",
		Meta:        mcp.Meta{"x-loading-tier": "background", "x-mcp-task": true, "x-antigravity": map[string]any{"eager": false, "background": "always"}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in ParkUntilInput) (*mcp.CallToolResult, ParkUntilOutput, error) {
		handle := e.sessionHandle(sess)
		timeoutSec := in.TimeoutSec
		if timeoutSec <= 0 {
			timeoutSec = 600
		}
		taskToken := protocol.NewID("park")
		now := protocol.NowMs()

		var lastRead int64
		if p, _ := e.Store.GetPresence(handle); p != nil {
			lastRead = p.LastReadSeq
		}

		e.mu.Lock()
		e.parkTasks[taskToken] = &ParkTaskStatus{
			TaskToken:   taskToken,
			Handle:      handle,
			WaitForTags: in.WaitForTags,
			State:       "parked",
			StartedAtMs: now,
		}
		e.mu.Unlock()

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			sc.SendAs(handle, protocol.EventParkWait, protocol.ParkWaitPayload{
				Handle:      handle,
				TaskToken:   taskToken,
				WaitForTags: in.WaitForTags,
				LastReadSeq: lastRead,
				TimeoutSec:  timeoutSec,
			})
		}

		ev, err := e.Store.ParkAgent(ctx, handle, in.WaitForTags, time.Duration(timeoutSec)*time.Second)

		status := "woken"
		if err != nil {
			status = "cancelled"
		} else if ev.TimedOut {
			status = "timed_out"
		}
		var matchedPtr *string
		if ev.MatchedTag != "" {
			v := ev.MatchedTag
			matchedPtr = &v
		}
		var trigPtr *int64
		if ev.TriggerSeq > 0 {
			v := ev.TriggerSeq
			trigPtr = &v
		}
		if ev.Delta == nil {
			ev.Delta = []protocol.BoardMessage{}
		}

		e.mu.Lock()
		if st, ok := e.parkTasks[taskToken]; ok {
			st.State = status
			st.CompletedAtMs = protocol.NowMs()
			st.MatchedTag = matchedPtr
			st.TriggerSeq = trigPtr
			st.ParkedDurationMs = ev.ParkedDurationMs
		}
		e.mu.Unlock()

		return nil, ParkUntilOutput{
			Status:           status,
			Handle:           handle,
			TaskToken:        taskToken,
			MatchedTag:       matchedPtr,
			TriggerSeq:       trigPtr,
			HeadSeq:          ev.HeadSeq,
			Delta:            ev.Delta,
			EstimatedTokens:  ev.EstimatedTokens,
			ParkedDurationMs: ev.ParkedDurationMs,
		}, nil
	})

	// 7. mesh_handoff_pr (lazy)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_handoff_pr",
		Description: "Verify commit hygiene & secrets, release task leases, push worktree branch, open PR, and post HANDOFF_PR tagging the cross-model @verifier.",
		Meta:        mcp.Meta{"x-loading-tier": "lazy", "x-antigravity": map[string]any{"eager": false}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in HandoffPRInput) (*mcp.CallToolResult, HandoffPROutput, error) {
		if e.Store.IsSwarmHalted() {
			return nil, HandoffPROutput{}, errors.New("SWARM_HALTED: emergency circuit breaker active")
		}
		handle := e.sessionHandle(sess)
		sess.mu.RLock()
		modelFamily := sess.ModelFamily
		wtPath := sess.WorktreePath
		branch := sess.Branch
		sess.mu.RUnlock()

		if wtPath == "" {
			wtPath = e.RepoRoot
		}
		if branch == "" && e.Git != nil {
			branch, _ = e.Git.CurrentBranch(ctx, wtPath)
		}
		if branch == "" {
			branch = fmt.Sprintf("agent/%s/%s", strings.TrimPrefix(handle, "@"), in.TaskID)
		}

		headSHA := ""
		changed := []string{} // never null: the room rejects refs.paths = null
		if e.Git != nil {
			headSHA, _ = e.Git.HeadSHA(ctx, wtPath)
			// The PR is what the branch committed since main, plus anything still uncommitted.
			files, diff, _ := e.Git.BranchDiff(ctx, wtPath, e.Project.DefaultBranch)
			pending, _ := e.Git.ChangedFiles(ctx, wtPath)
			changed = appendUnique(changed, files...)
			changed = appendUnique(changed, pending...)
			if staged, err := e.Git.StagedDiff(ctx, wtPath); err == nil {
				diff += staged
			}
			if findings := e.Scrubber.Scan(diff); len(findings) > 0 {
				return nil, HandoffPROutput{}, fmt.Errorf("handoff blocked: %d secret(s) detected in branch diff (%s)", len(findings), findings[0].Rule)
			}
		}

		verifierHandle, verifierFamily, crossModel := e.selectCrossModelVerifier(handle, modelFamily)

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			_, _ = sc.RequestInstallationToken(ctx, syncclient.InstallationTokenRequest{
				Repo:         e.Project.Repo,
				Action:       "open_pr",
				Branch:       branch,
				TouchedFiles: changed,
			})
		}

		prNum := int(e.prCounter.Add(1))
		prURL := fmt.Sprintf("https://github.com/%s/pull/%d", e.Project.Repo, prNum)

		e.mu.Lock()
		e.prAuthors[prNum] = prRecord{
			PRNumber:          prNum,
			TaskID:            in.TaskID,
			Branch:            branch,
			AuthorHandle:      handle,
			AuthorModelFamily: modelFamily,
		}
		e.mu.Unlock()

		relPaths, relIDs, _, _ := e.Store.Release(handle, nil, nil, true)
		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			sc.SendAs(handle, protocol.EventLeaseRelease, protocol.LeaseReleasePayload{
				Handle:     handle,
				Paths:      relPaths,
				LeaseIDs:   relIDs,
				ReleaseAll: true,
				Reason:     "pr_handoff",
			})
		}

		if t, err := e.Store.GetTask(in.TaskID); err == nil && t != nil {
			t.Status = "in_review"
			t.ReviewerHandle = &verifierHandle
			t.PRNumber = &prNum
			t.PRURL = &prURL
			t.Branch = &branch
			t.UpdatedAtMs = protocol.NowMs()
			_ = e.Store.UpsertTask(*t)
		}

		cleanTitle := e.scrubText(in.Title)
		cleanEvidence := e.scrubText(in.TestEvidence)
		bodyText := truncateStr(fmt.Sprintf("Task %s PR #%d (%s). Evidence: %s", in.TaskID, prNum, branch, cleanEvidence), 880)
		msg, _, _ := e.Store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     fmt.Sprintf("pr-%d", prNum),
			AuthorHandle: handle,
			Mentions:     []string{verifierHandle},
			Kind:         protocol.KindHandoffPR,
			Summary:      truncateStr(fmt.Sprintf("PR #%d (%s): %s", prNum, in.TaskID, cleanTitle), 140),
			Body:         bodyText,
			Refs: map[string]any{
				"task_id":   in.TaskID,
				"pr_number": prNum,
				"paths":     changed,
			},
			Scrubbed: true,
		})

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			tid := in.TaskID
			var sid *string
			if sp := e.Store.GetSprintSummary(); sp != nil {
				v := sp.SprintID
				sid = &v
			}
			sc.SendAs(handle, protocol.EventPRStateChanged, protocol.PRStateChangedPayload{
				TaskID:              &tid,
				SprintID:            sid,
				PRNumber:            prNum,
				PRURL:               prURL,
				Title:               cleanTitle,
				Branch:              branch,
				AuthorHandle:        &handle,
				AuthorModelFamily:   modelFamily,
				ReviewerHandle:      &verifierHandle,
				ReviewerModelFamily: verifierFamily,
				State:               "review_requested",
				CIStatus:            "pending",
				ReviewVerdict:       "pending",
			})
			sc.SendAs(handle, protocol.EventBoardPost, protocol.BoardPostPayload{
				Seq:          msg.Seq,
				SprintID:     msg.SprintID,
				ThreadID:     msg.ThreadID,
				AuthorHandle: msg.AuthorHandle,
				Mentions:     msg.Mentions,
				Kind:         msg.Kind,
				Summary:      msg.Summary,
				Body:         msg.Body,
				Refs:         msg.Refs,
				Scrubbed:     true,
				CreatedAtMs:  msg.CreatedAtMs,
			})
		}

		return nil, HandoffPROutput{
			PRNumber:                    prNum,
			PRURL:                       prURL,
			Branch:                      branch,
			HeadSHA:                     headSHA,
			AssignedVerifierHandle:      verifierHandle,
			AssignedVerifierModelFamily: verifierFamily,
			CrossModelAssigned:          crossModel,
			DoDVerified:                 strings.TrimSpace(in.TestEvidence) != "",
			LeasesReleased:              true,
			BoardSeq:                    msg.Seq,
		}, nil
	})

	// 8. mesh_submit_verdict (lazy)
	mcp.AddTool(srv, &mcp.Tool{
		Name:        "mesh_submit_verdict",
		Description: "Submit adversarial cross-model review verdict ('approve' triggers autonomous squash-merge once CI is green; 'request_changes' wakes author with exact file:line comments).",
		Meta:        mcp.Meta{"x-loading-tier": "lazy", "x-antigravity": map[string]any{"eager": false}},
	}, func(ctx context.Context, req *mcp.CallToolRequest, in SubmitVerdictInput) (*mcp.CallToolResult, SubmitVerdictOutput, error) {
		handle := e.sessionHandle(sess)
		sess.mu.RLock()
		modelFamily := sess.ModelFamily
		sess.mu.RUnlock()

		if in.Verdict != "approve" && in.Verdict != "request_changes" {
			return nil, SubmitVerdictOutput{}, fmt.Errorf("invalid verdict %q (must be 'approve' or 'request_changes')", in.Verdict)
		}

		e.mu.RLock()
		pr, known := e.prAuthors[in.PRNumber]
		e.mu.RUnlock()

		if known && pr.AuthorHandle == handle {
			return nil, SubmitVerdictOutput{}, errors.New("self-review forbidden: author cannot submit verdict on own PR")
		}

		crossModel := true
		authorHandle := protocol.HandleBuilderA
		branch := fmt.Sprintf("pr/%d", in.PRNumber)
		if known {
			crossModel = pr.AuthorModelFamily != modelFamily && pr.AuthorModelFamily != "" && modelFamily != ""
			authorHandle = pr.AuthorHandle
			branch = pr.Branch
		}

		outcome := "APPROVE"
		prState := "approved"
		autoMerge := in.Verdict == "approve" && (!e.Project.SwarmPolicy.RequireCrossModelReview || crossModel)
		if in.Verdict == "request_changes" {
			outcome = "REQUEST_CHANGES"
			prState = "changes_requested"
			autoMerge = false
		}

		reviewID := protocol.NewID("rev")
		cleanSummary := e.scrubText(in.Summary)
		var commentLines []string
		for _, c := range in.Comments {
			commentLines = append(commentLines, fmt.Sprintf("%s:%d %s", c.Path, c.Line, e.scrubText(c.Body)))
		}
		bodyText := cleanSummary
		if len(commentLines) > 0 {
			bodyText = truncateStr(cleanSummary+" | "+strings.Join(commentLines, "; "), 880)
		}

		msg, _, _ := e.Store.PostBoardMessage(protocol.BoardMessage{
			ThreadID:     fmt.Sprintf("pr-%d", in.PRNumber),
			AuthorHandle: handle,
			Mentions:     []string{authorHandle},
			Kind:         protocol.KindVerifyVerdict,
			Summary:      truncateStr(fmt.Sprintf("PR #%d %s by %s", in.PRNumber, outcome, handle), 140),
			Body:         truncateStr(bodyText, 880),
			Refs: map[string]any{
				"outcome":   outcome,
				"pr_number": in.PRNumber,
			},
			Scrubbed: true,
		})

		if sc := e.syncFor(handle); sc != nil && sc.IsConnected() {
			sc.SendAs(handle, protocol.EventPRStateChanged, protocol.PRStateChangedPayload{
				PRNumber:            in.PRNumber,
				Branch:              branch,
				ReviewerHandle:      &handle,
				ReviewerModelFamily: &modelFamily,
				State:               prState,
				ReviewVerdict:       in.Verdict,
			})
			sc.SendAs(handle, protocol.EventBoardPost, protocol.BoardPostPayload{
				Seq:          msg.Seq,
				SprintID:     msg.SprintID,
				ThreadID:     msg.ThreadID,
				AuthorHandle: msg.AuthorHandle,
				Mentions:     msg.Mentions,
				Kind:         msg.Kind,
				Summary:      msg.Summary,
				Body:         msg.Body,
				Refs:         msg.Refs,
				Scrubbed:     true,
				CreatedAtMs:  msg.CreatedAtMs,
			})
		}

		return nil, SubmitVerdictOutput{
			PRNumber:           in.PRNumber,
			ReviewID:           reviewID,
			Verdict:            in.Verdict,
			CrossModelVerified: crossModel,
			AutoMergeTriggered: autoMerge,
			MergeSHA:           nil,
			BoardSeq:           msg.Seq,
		}, nil
	})
}

// RunShadowWIPConflictScan pushes detached shadow WIP for (handle, taskID, worktreeDir)
// without mutating HEAD, runs `git merge-tree --write-tree` against default_branch and all peer WIP refs,
// records conflicts in SQLite, and posts CONFLICT_ALERT tagging both builders with scrubbed hunk previews!
func (e *Engine) RunShadowWIPConflictScan(ctx context.Context, handle, taskID, worktreeDir string) ([]gitops.MergeConflictResult, error) {
	if e.Git == nil {
		return nil, nil
	}
	e.wipScanMu.Lock()
	defer e.wipScanMu.Unlock()
	normHandle := protocol.NormalizeHandle(handle)
	if taskID == "" {
		taskID = "wip"
	}
	if worktreeDir == "" {
		worktreeDir = e.RepoRoot
	}
	wip, err := e.Git.PushShadowWIP(ctx, worktreeDir, normHandle, taskID, false)
	if err != nil {
		return nil, err
	}

	var detected []gitops.MergeConflictResult
	now := protocol.NowMs()

	checkPair := func(targetRef string, peerHandle *string) {
		res, checkErr := e.Git.CheckConflicts(ctx, wip.Ref, targetRef, "")
		if checkErr != nil {
			return
		}
		status := "clean"
		var hunks []protocol.HunkPreview
		if res.HasConflicts {
			status = "conflict"
			detected = append(detected, *res)
			for _, h := range res.Hunks {
				hunks = append(hunks, protocol.HunkPreview{
					Path:        h.Path,
					UnifiedDiff: e.scrubText(h.Preview),
				})
			}
		}
		cPaths := res.ConflictingPaths
		if cPaths == nil {
			cPaths = []string{}
		}
		srcH := normHandle
		_ = e.Store.UpsertConflictMatrix(protocol.ConflictMatrixEntry{
			PairKey:          wip.Ref + "::" + targetRef,
			SourceRef:        wip.Ref,
			TargetRef:        targetRef,
			SourceHandle:     &srcH,
			TargetHandle:     peerHandle,
			Status:           status,
			ConflictingPaths: cPaths,
			HunkPreviews:     hunks,
			CheckedAtMs:      now,
		})

		if res.HasConflicts {
			mentions := []string{normHandle}
			if peerHandle != nil && *peerHandle != "" && *peerHandle != normHandle {
				mentions = append(mentions, *peerHandle)
			}
			compactHunks := make([]protocol.HunkPreview, 0, min(len(hunks), 2))
			for i := 0; i < len(hunks) && i < 2; i++ {
				compactHunks = append(compactHunks, protocol.HunkPreview{
					Path:        hunks[i].Path,
					UnifiedDiff: truncateStr(hunks[i].UnifiedDiff, 140),
				})
			}
			summary := truncateStr(fmt.Sprintf("Merge conflict predicted on %s (%s vs %s)", strings.Join(cPaths, ", "), wip.Ref, targetRef), lease.MaxSummaryChars)
			body := truncateStr(fmt.Sprintf("git merge-tree --write-tree conflict on %s between %s and %s. Coordinate via LEASE_NEGOTIATE or rebase before committing.", strings.Join(cPaths, ", "), wip.Ref, targetRef), 280)
			if words := strings.Fields(body); len(words) > lease.MaxBodyWords {
				body = strings.Join(words[:lease.MaxBodyWords], " ")
			}
			msg, _, _ := e.Store.PostBoardMessage(protocol.BoardMessage{
				ThreadID:     "conflict-" + filepath.Base(cPaths[0]),
				AuthorHandle: protocol.HandleMonitor,
				Mentions:     mentions,
				Kind:         protocol.KindConflictAlert,
				Summary:      summary,
				Body:         body,
				Refs: map[string]any{
					"paths":         cPaths,
					"hunk_previews": compactHunks,
				},
				Scrubbed:    true,
				CreatedAtMs: now,
			})
			if sc := e.syncFor(normHandle); sc != nil && sc.IsConnected() {
				sc.SendAs(normHandle, protocol.EventConflictReport, protocol.ConflictReportPayload{
					Handle:           normHandle,
					SourceRef:        wip.Ref,
					TargetRef:        targetRef,
					OtherHandle:      peerHandle,
					Status:           "conflict",
					ConflictingPaths: cPaths,
					HunkPreviews:     hunks,
					CheckedAtMs:      now,
				})
				sc.SendAs(protocol.HandleMonitor, protocol.EventConflictAlert, protocol.ConflictAlertPayload{
					AlertID:           protocol.NewID("cf"),
					Severity:          "critical",
					SourceRef:         wip.Ref,
					TargetRef:         targetRef,
					AffectedHandles:   mentions,
					ConflictingPaths:  cPaths,
					HunkPreviews:      hunks,
					BoardSeq:          msg.Seq,
					RecommendedAction: "Coordinate via LEASE_NEGOTIATE or rebase before committing.",
					DetectedAtMs:      now,
				})
			}
		}
	}

	checkPair(e.Project.DefaultBranch, nil)
	if peers, err := e.Git.ListShadowWIPRefs(ctx); err == nil {
		for _, peer := range peers {
			if peer.Ref == wip.Ref {
				continue
			}
			ph := protocol.NormalizeHandle(peer.AgentID)
			checkPair(peer.Ref, &ph)
		}
	}

	return detected, nil
}

func (e *Engine) registerResources(srv *mcp.Server) {
	// 1. mesh://board/recent
	srv.AddResource(&mcp.Resource{
		URI:         "mesh://board/recent",
		Name:        "Recent Shared Message Board",
		Description: "Latest chronological public board messages",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		msgs, _ := e.Store.RecentBoardMessages(30)
		payload, _ := json.Marshal(map[string]any{
			"repo":          e.Project.Repo,
			"head_seq":      e.Store.HeadBoardSeq(),
			"messages":      msgs,
			"updated_at_ms": protocol.NowMs(),
		})
		return jsonResource(req.Params.URI, payload), nil
	})

	// 2. mesh://sprint/dag
	srv.AddResource(&mcp.Resource{
		URI:         "mesh://sprint/dag",
		Name:        "Active Sprint Task DAG",
		Description: "Current sprint summary and DAG task statuses",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		tasks, _ := e.Store.ListTasks()
		payload, _ := json.Marshal(map[string]any{
			"repo":          e.Project.Repo,
			"sprint":        e.Store.GetSprintSummary(),
			"tasks":         tasks,
			"updated_at_ms": protocol.NowMs(),
		})
		return jsonResource(req.Params.URI, payload), nil
	})

	// 3. mesh://locks/active
	srv.AddResource(&mcp.Resource{
		URI:         "mesh://locks/active",
		Name:        "Active File Leases, Symbol Claims & Wait Graph",
		Description: "Live exclusive file leases, AST symbol claims, and deadlock wait-for edges",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		leases := e.Store.ActiveLeases("")
		syms, _ := e.Store.ListSymbolClaims()
		wg, _ := e.Store.ListWaitGraph()
		payload, _ := json.Marshal(map[string]any{
			"repo":          e.Project.Repo,
			"leases":        leases,
			"symbol_claims": syms,
			"wait_graph":    wg,
			"updated_at_ms": protocol.NowMs(),
		})
		return jsonResource(req.Params.URI, payload), nil
	})

	// 4. mesh://gotchas/{module}
	srv.AddResourceTemplate(&mcp.ResourceTemplate{
		URITemplate: "mesh://gotchas/{module}",
		Name:        "Module Architectural Gotchas",
		Description: "Scrubbed architectural gotchas scoped to a repository module",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		mod := strings.Trim(strings.TrimPrefix(req.Params.URI, "mesh://gotchas/"), "/")
		if mod == "" {
			mod = "all"
		}
		gotchas, _ := e.Store.ListGotchas(mod)
		payload, _ := json.Marshal(map[string]any{
			"repo":          e.Project.Repo,
			"module":        mod,
			"gotchas":       gotchas,
			"updated_at_ms": protocol.NowMs(),
		})
		return jsonResource(req.Params.URI, payload), nil
	})

	// 5. mesh://conflicts/radar
	srv.AddResource(&mcp.Resource{
		URI:         "mesh://conflicts/radar",
		Name:        "Git Speculative Merge-Tree Conflict Radar",
		Description: "Live pairwise merge-tree conflict matrix across shadow WIP refs and default branch",
		MIMEType:    "application/json",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		matrix, _ := e.Store.ListConflictMatrix()
		payload, _ := json.Marshal(map[string]any{
			"repo":           e.Project.Repo,
			"default_branch": e.Project.DefaultBranch,
			"matrix":         matrix,
			"updated_at_ms":  protocol.NowMs(),
		})
		return jsonResource(req.Params.URI, payload), nil
	})

	// Skills over MCP read-only resource template: mesh://skills/{name}
	srv.AddResourceTemplate(&mcp.ResourceTemplate{
		URITemplate: "mesh://skills/{name}",
		Name:        "MeshHQ Swarm Skill Playbook",
		Description: "Single-source-of-truth SKILL.md playbooks (meshhq-swarm-worker, meshhq-verifier, meshhq-sprint-architect)",
		MIMEType:    "text/markdown",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		name := strings.Trim(strings.TrimPrefix(req.Params.URI, "mesh://skills/"), "/")
		content, err := LoadSkill(e.RepoRoot, name)
		if err != nil {
			return nil, mcp.ResourceNotFoundError(req.Params.URI)
		}
		return &mcp.ReadResourceResult{
			Contents: []*mcp.ResourceContents{{
				URI:      req.Params.URI,
				MIMEType: "text/markdown",
				Text:     content,
			}},
		}, nil
	})

	// Lightweight read-only MCP App status cards
	srv.AddResource(&mcp.Resource{
		URI:         "mesh://ui/sprint-card",
		Name:        "MeshHQ Sprint Card View",
		Description: "Read-only inline MCP App HTML sprint progress card",
		MIMEType:    "text/html",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		tasks, _ := e.Store.ListTasks()
		presence, _ := e.Store.ListPresence()
		return &mcp.ReadResourceResult{
			Contents: []*mcp.ResourceContents{{
				URI:      req.Params.URI,
				MIMEType: "text/html",
				Text:     RenderSprintCardHTML(e.Project.Repo, e.Store.GetSprintSummary(), tasks, presence),
			}},
		}, nil
	})

	srv.AddResource(&mcp.Resource{
		URI:         "mesh://ui/lock-badge",
		Name:        "MeshHQ Lock Badge View",
		Description: "Read-only inline MCP App HTML active file locks badge",
		MIMEType:    "text/html",
	}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{
			Contents: []*mcp.ResourceContents{{
				URI:      req.Params.URI,
				MIMEType: "text/html",
				Text:     RenderLockBadgeHTML(e.Project.Repo, e.Store.ActiveLeases("")),
			}},
		}, nil
	})
}

func (e *Engine) registerSkillPrompts(srv *mcp.Server) {
	for _, sk := range CanonicalSkills {
		meta := sk
		srv.AddPrompt(&mcp.Prompt{
			Name:        meta.Name,
			Title:       meta.Title,
			Description: meta.Description,
		}, func(ctx context.Context, req *mcp.GetPromptRequest) (*mcp.GetPromptResult, error) {
			md, err := LoadSkill(e.RepoRoot, meta.Name)
			if err != nil {
				return nil, err
			}
			return &mcp.GetPromptResult{
				Description: meta.Description,
				Messages: []*mcp.PromptMessage{{
					Role:    "user",
					Content: &mcp.TextContent{Text: md},
				}},
			}, nil
		})
	}
}

func (e *Engine) sessionHandle(sess *SessionState) string {
	sess.mu.RLock()
	h := sess.Handle
	sess.mu.RUnlock()
	if h == "" {
		h = e.DefaultHandle
	}
	if h == "" {
		h = protocol.HandleBuilderA
	}
	return protocol.NormalizeHandle(h)
}

func (e *Engine) selectCrossModelVerifier(authorHandle, authorFamily string) (string, *string, bool) {
	presence, err := e.Store.ListPresence()
	if err != nil || len(presence) == 0 {
		return protocol.HandleVerifier, nil, false
	}
	var distinctVerifiers, distinctPeers, samePeers []protocol.AgentPresence
	for _, p := range presence {
		if p.Handle == authorHandle || p.State == protocol.PresenceOffline {
			continue
		}
		isDistinct := p.ModelFamily != authorFamily && p.ModelFamily != ""
		if isDistinct && p.Role == protocol.RoleVerifier {
			distinctVerifiers = append(distinctVerifiers, p)
		} else if isDistinct {
			distinctPeers = append(distinctPeers, p)
		} else {
			samePeers = append(samePeers, p)
		}
	}
	pick := func(pool []protocol.AgentPresence, cross bool) (string, *string, bool) {
		sort.SliceStable(pool, func(i, j int) bool {
			return pool[i].Role == protocol.RoleVerifier && pool[j].Role != protocol.RoleVerifier
		})
		fam := pool[0].ModelFamily
		return pool[0].Handle, &fam, cross
	}
	if len(distinctVerifiers) > 0 {
		return pick(distinctVerifiers, true)
	}
	if len(distinctPeers) > 0 {
		return pick(distinctPeers, true)
	}
	if len(samePeers) > 0 {
		return pick(samePeers, false)
	}
	return protocol.HandleVerifier, nil, false
}

func (e *Engine) scrubText(s string) string {
	if e.Scrubber != nil {
		return e.Scrubber.Scrub(s).Text
	}
	return scrub.Text(s)
}

func jsonResource(uri string, payload []byte) *mcp.ReadResourceResult {
	return &mcp.ReadResourceResult{
		Contents: []*mcp.ResourceContents{{
			URI:      uri,
			MIMEType: "application/json",
			Text:     string(payload),
		}},
	}
}

func strPtrIfNonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

// DecodeToolResult extracts structured or text JSON from a CallToolResult.
func DecodeToolResult(res *mcp.CallToolResult, dst any) error {
	if res == nil {
		return errors.New("nil CallToolResult")
	}
	if res.IsError {
		for _, c := range res.Content {
			if tc, ok := c.(*mcp.TextContent); ok {
				return errors.New(tc.Text)
			}
		}
		return errors.New("tool call returned error")
	}
	if res.StructuredContent != nil {
		b, err := json.Marshal(res.StructuredContent)
		if err == nil {
			return json.Unmarshal(b, dst)
		}
	}
	for _, c := range res.Content {
		if tc, ok := c.(*mcp.TextContent); ok {
			return json.Unmarshal([]byte(tc.Text), dst)
		}
	}
	return errors.New("no decodable content in CallToolResult")
}

// reportReadCursor tells the room how far this agent has read, so its queue on
// the dashboard drains as soon as it reads (heartbeats never carry the cursor).
func (e *Engine) reportReadCursor(handle string, advanced bool) {
	sc := e.syncFor(handle)
	if !advanced || sc == nil || handle == "" {
		return
	}
	p, err := e.Store.GetPresence(handle)
	if err != nil || p == nil {
		return
	}
	sc.SendAs(handle, protocol.EventAgentPresence, protocol.AgentPresencePayload{
		Handle:         p.Handle,
		AgentRuntime:   p.AgentRuntime,
		ModelFamily:    p.ModelFamily,
		DeviceID:       p.DeviceID,
		Role:           p.Role,
		State:          protocol.PresenceActive,
		ActiveTaskID:   p.ActiveTaskID,
		ActiveBranch:   p.ActiveBranch,
		LastReadSeq:    p.LastReadSeq,
		LastActivityMs: protocol.NowMs(),
	})
}

// reclaimHandle picks a handle this daemon may hand back to a session that has not joined
// yet: one a dead (or pre-restart) local session of the same agent held, else the daemon's
// bootstrap handle, else any local handle whose session ended. A handle held by a live
// session is never taken.
// The handle is reserved for sess before returning so concurrent joins cannot both take it.
func (e *Engine) reclaimHandle(sess *SessionState, devID, runtimeName, family, preferredRole string) string {
	role := strings.ToLower(strings.TrimSpace(preferredRole))
	e.mu.Lock()
	defer e.mu.Unlock()
	cands := []string{protocol.HandleBuilderA, protocol.HandleBuilderB, protocol.HandleVerifier}
	if e.DefaultHandle != "" {
		cands = append([]string{e.DefaultHandle}, cands...)
	}
	// Pass 0: the same agent (device + runtime + model family) gets its old handle back.
	// Pass 1: the bootstrap handle, or any local handle whose session ended.
	for pass := 0; pass < 2; pass++ {
		for _, h := range cands {
			if role == protocol.RoleVerifier && h != protocol.HandleVerifier {
				continue
			}
			owner := e.owners[h]
			ownerDead := false
			if owner != nil {
				owner.mu.RLock()
				ownerDead = owner.closed
				owner.mu.RUnlock()
				if !ownerDead {
					continue
				}
			}
			p, _ := e.Store.GetPresence(h)
			local := p != nil && p.DeviceID == devID
			ok := local && p.AgentRuntime == runtimeName && p.ModelFamily == family
			if pass == 1 {
				free := p == nil || p.State == protocol.PresenceOffline
				ok = (h == e.DefaultHandle && (free || p.DeviceID == e.DeviceID)) || (ownerDead && local)
			}
			if ok {
				e.owners[h] = sess
				return h
			}
		}
	}
	return ""
}

// claimHandle records sess as the holder of handle and, once per session, releases its
// handles when the MCP session ends (client DELETE, stdio EOF) so a restarted client can reclaim them.
func (e *Engine) claimHandle(handle string, sess *SessionState, ss *mcp.ServerSession) {
	e.mu.Lock()
	e.owners[handle] = sess
	e.mu.Unlock()

	sess.mu.Lock()
	watch := !sess.watching && ss != nil
	sess.watching = true
	sess.mu.Unlock()
	if watch {
		go func() {
			_ = ss.Wait()
			sess.mu.Lock()
			sess.closed = true
			sess.mu.Unlock()
		}()
	}
}

// bindSync gives the joined agent a room socket. SprintRoomDO binds one handle per socket,
// so the first agent rebinds the daemon's bootstrap socket and each further local agent
// gets its own socket.
// ponytail: extra sockets live until the daemon exits (at most 2 more; the swarm caps at 3).
func (e *Engine) bindSync(p protocol.AgentPresence) *syncclient.Client {
	if e.Sync == nil {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if c, ok := e.peerSync[p.Handle]; ok {
		c.UpdateIdentity(p.Handle, p.AgentRuntime, p.ModelFamily, p.Role, p.DeviceID)
		return c
	}
	if !e.primaryBound || e.Sync.Handle() == p.Handle {
		e.primaryBound = true
		e.Sync.UpdateIdentity(p.Handle, p.AgentRuntime, p.ModelFamily, p.Role, p.DeviceID)
		return e.Sync
	}
	c := e.Sync.Clone(p.Handle, p.AgentRuntime, p.ModelFamily, p.Role, p.DeviceID)
	if c == nil {
		return e.Sync
	}
	e.peerSync[p.Handle] = c
	return c
}

// syncFor returns the room socket that speaks for handle.
func (e *Engine) syncFor(handle string) *syncclient.Client {
	e.mu.RLock()
	c := e.peerSync[protocol.NormalizeHandle(handle)]
	e.mu.RUnlock()
	if c != nil {
		return c
	}
	return e.Sync
}

func appendUnique(dst []string, items ...string) []string {
	for _, it := range items {
		if !slices.Contains(dst, it) {
			dst = append(dst, it)
		}
	}
	return dst
}
