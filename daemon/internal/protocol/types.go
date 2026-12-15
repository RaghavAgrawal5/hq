package protocol

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// ProtocolVersion is the canonical MeshHQ V2 autonomous micro-swarm wire protocol version.
const ProtocolVersion = "2.0.0"

// Canonical V2 micro-swarm handles.
const (
	HandleBuilderA = "@builder-a"
	HandleBuilderB = "@builder-b"
	HandleVerifier = "@verifier"
	HandleMonitor  = "@monitor"
	HandleAll      = "@all"
)

// Canonical V2 agent runtimes.
const (
	RuntimeClaudeCode  = "claude_code"
	RuntimeCodex       = "codex"
	RuntimeChatGPT     = "chatgpt"
	RuntimeAntigravity = "antigravity"
)

// Canonical V2 model families.
const (
	ModelAnthropic = "anthropic"
	ModelOpenAI    = "openai"
	ModelGoogle    = "google"
)

// Canonical V2 roles.
const (
	RoleArchitect = "architect"
	RoleBuilder   = "builder"
	RoleVerifier  = "verifier"
)

// Canonical V2 presence states.
const (
	PresenceActive        = "active"
	PresenceParkedWaiting = "parked_waiting"
	PresenceReviewing     = "reviewing"
	PresenceOffline       = "offline"
)

// Canonical V2 10 shared board message kinds.
const (
	KindBrief          = "BRIEF"
	KindLeaseNegotiate = "LEASE_NEGOTIATE"
	KindContractRFC    = "CONTRACT_RFC"
	KindConflictAlert  = "CONFLICT_ALERT"
	KindGotcha         = "GOTCHA"
	KindHandoffPR      = "HANDOFF_PR"
	KindVerifyVerdict  = "VERIFY_VERDICT"
	KindMergeRipple    = "MERGE_RIPPLE"
	KindStallAlert     = "STALL_ALERT"
	KindRetroSnapshot  = "RETRO_SNAPSHOT"
)

var ValidBoardKinds = map[string]bool{
	KindBrief:          true,
	KindLeaseNegotiate: true,
	KindContractRFC:    true,
	KindConflictAlert:  true,
	KindGotcha:         true,
	KindHandoffPR:      true,
	KindVerifyVerdict:  true,
	KindMergeRipple:    true,
	KindStallAlert:     true,
	KindRetroSnapshot:  true,
}

// Canonical V2 25 WebSocket event types (100% aligned with contracts/protocol.schema.json).
const (
	EventAgentJoin      = "AGENT_JOIN"
	EventAgentPresence  = "AGENT_PRESENCE"
	EventBoardPost      = "BOARD_POST"
	EventBoardDelta     = "BOARD_DELTA"
	EventLeaseRequest   = "LEASE_REQUEST"
	EventLeaseGranted   = "LEASE_GRANTED"
	EventLeaseDenied    = "LEASE_DENIED"
	EventLeaseExpired   = "LEASE_EXPIRED"
	EventLeaseRelease   = "LEASE_RELEASE"
	EventLeaseYield     = "LEASE_YIELD"
	EventSymbolClaim    = "SYMBOL_CLAIM"
	EventTaskClaimed    = "TASK_CLAIMED"
	EventTaskUnblocked  = "TASK_UNBLOCKED"
	EventTaskUpdated    = "TASK_UPDATED"
	EventParkWait       = "PARK_WAIT"
	EventWakeSignal     = "WAKE_SIGNAL"
	EventConflictReport = "CONFLICT_REPORT"
	EventConflictAlert  = "CONFLICT_ALERT"
	EventContractFrozen = "CONTRACT_FROZEN"
	EventPRStateChanged = "PR_STATE_CHANGED"
	EventMergeRipple    = "MERGE_RIPPLE"
	EventStallAlert     = "STALL_ALERT"
	EventRetroSnapshot  = "RETRO_SNAPSHOT"
	EventRoomSnapshot   = "ROOM_SNAPSHOT"
	EventError          = "ERROR"
)

// Lease state machine states (contracts/protocol.schema.json#/$defs/LeaseState).
const (
	LeaseUnclaimed      = "UNCLAIMED"
	LeaseActive         = "ACTIVE"
	LeaseRenewed        = "RENEWED"
	LeaseReleased       = "RELEASED"
	LeaseYielded        = "YIELDED"
	LeaseExpiredByAlarm = "EXPIRED_BY_ALARM"
	LeaseBrokenDeadlock = "BROKEN_DEADLOCK"
)

// NormalizeHandle ensures a swarm handle starts with "@" (e.g. "builder-a" -> "@builder-a").
func NormalizeHandle(h string) string {
	h = strings.TrimSpace(h)
	if h == "" {
		return ""
	}
	if !strings.HasPrefix(h, "@") {
		return "@" + h
	}
	return h
}

// Envelope is the canonical flat typed WebSocket envelope.
type Envelope struct {
	ID       string          `json:"id"`
	Type     string          `json:"type"`
	TS       int64           `json:"ts"`
	Repo     string          `json:"repo"`
	SenderID string          `json:"sender_id"`
	Payload  json.RawMessage `json:"payload"`
}

func NewEnvelope(eventType, repo, senderID string, payload any) (*Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("protocol: marshal payload for %s: %w", eventType, err)
	}
	return &Envelope{
		ID:       NewID("evt"),
		Type:     eventType,
		TS:       NowMs(),
		Repo:     repo,
		SenderID: senderID,
		Payload:  raw,
	}, nil
}

func NowMs() int64 {
	return time.Now().UnixMilli()
}

func NewID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

// BoardMessage mirrors contracts/protocol.schema.json#/$defs/BoardMessage.
type BoardMessage struct {
	Seq          int64          `json:"seq"`
	SprintID     *string        `json:"sprint_id,omitempty"`
	ThreadID     string         `json:"thread_id"`
	AuthorHandle string         `json:"author_handle"`
	Mentions     []string       `json:"mentions"`
	Kind         string         `json:"kind"`
	Summary      string         `json:"summary"`
	Body         string         `json:"body"`
	Refs         map[string]any `json:"refs,omitempty"`
	Scrubbed     bool           `json:"scrubbed,omitempty"`
	CreatedAtMs  int64          `json:"created_at_ms"`
}

// AgentPresence mirrors contracts/protocol.schema.json#/$defs/AgentPresenceRecord.
type AgentPresence struct {
	Handle         string   `json:"handle"`
	AgentRuntime   string   `json:"agent_runtime"`
	ModelFamily    string   `json:"model_family"`
	ModelName      string   `json:"model_name,omitempty"`
	DeviceID       string   `json:"device_id"`
	Role           string   `json:"role"`
	State          string   `json:"state"`
	ActiveTaskID   *string  `json:"active_task_id,omitempty"`
	ActiveBranch   *string  `json:"active_branch,omitempty"`
	LastReadSeq    int64    `json:"last_read_seq"`
	WaitingOn      []string `json:"waiting_on,omitempty"`
	LinesAdded     int      `json:"lines_added"`
	LinesDeleted   int      `json:"lines_deleted"`
	TokensUsed     int      `json:"tokens_used"`
	ActiveMs       int64    `json:"active_ms,omitempty"`
	ParkedMs       int64    `json:"parked_ms,omitempty"`
	LastActivityMs int64    `json:"last_activity_ms"`
}

// LeaseRecord mirrors contracts/protocol.schema.json#/$defs/LeaseRecord.
type LeaseRecord struct {
	LeaseID      string  `json:"lease_id"`
	Path         string  `json:"path"`
	Handle       string  `json:"handle"`
	DeviceID     string  `json:"device_id,omitempty"`
	TaskID       *string `json:"task_id,omitempty"`
	Intent       string  `json:"intent"`
	LockType     string  `json:"lock_type"`
	State        string  `json:"state"`
	AcquiredAtMs int64   `json:"acquired_at_ms"`
	RenewedAtMs  int64   `json:"renewed_at_ms,omitempty"`
	ExpiresAtMs  int64   `json:"expires_at_ms"`
}

// LeaseConflict mirrors contracts/protocol.schema.json#/$defs/LeaseConflict.
type LeaseConflict struct {
	Path              string `json:"path"`
	Holder            string `json:"holder"`
	HolderDeviceID    string `json:"holder_device_id,omitempty"`
	HolderModelFamily string `json:"holder_model_family,omitempty"`
	Intent            string `json:"intent"`
	ETASec            int    `json:"eta_sec"`
	ExpiresAtMs       int64  `json:"expires_at_ms,omitempty"`
	LeaseID           string `json:"lease_id,omitempty"`
}

// WaitGraphEdge mirrors contracts/protocol.schema.json#/$defs/WaitGraphEdge.
type WaitGraphEdge struct {
	WaiterHandle string  `json:"waiter_handle"`
	HolderHandle string  `json:"holder_handle"`
	Path         string  `json:"path"`
	TaskID       *string `json:"task_id,omitempty"`
	SinceMs      int64   `json:"since_ms"`
}

type SymbolDescriptor struct {
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Line     int    `json:"line,omitempty"`
	Exported bool   `json:"exported,omitempty"`
}

// SymbolClaimRecord mirrors contracts/protocol.schema.json#/$defs/SymbolClaimRecord.
type SymbolClaimRecord struct {
	ClaimID     string  `json:"claim_id"`
	FilePath    string  `json:"file_path"`
	SymbolName  string  `json:"symbol_name"`
	SymbolKind  string  `json:"symbol_kind"`
	Handle      string  `json:"handle"`
	TaskID      *string `json:"task_id,omitempty"`
	ExpiresAtMs int64   `json:"expires_at_ms"`
}

type HunkPreview struct {
	Path        string `json:"path"`
	UnifiedDiff string `json:"unified_diff"`
	Encrypted   bool   `json:"encrypted,omitempty"`
}

type TaskRecord struct {
	TaskID            string   `json:"task_id"`
	SprintID          string   `json:"sprint_id"`
	Title             string   `json:"title"`
	Description       string   `json:"description,omitempty"`
	Category          string   `json:"category,omitempty"`
	StoryPoints       int      `json:"story_points,omitempty"`
	Priority          int      `json:"priority,omitempty"`
	Status            string   `json:"status"`
	WriteScope        []string `json:"write_scope"`
	ReadOnlyContracts []string `json:"read_only_contracts,omitempty"`
	DependsOn         []string `json:"depends_on"`
	DefinitionOfDone  []string `json:"definition_of_done,omitempty"`
	AssigneeHandle    *string  `json:"assignee_handle,omitempty"`
	ReviewerHandle    *string  `json:"reviewer_handle,omitempty"`
	Branch            *string  `json:"branch,omitempty"`
	PRNumber          *int     `json:"pr_number,omitempty"`
	PRURL             *string  `json:"pr_url,omitempty"`
	CIStatus          string   `json:"ci_status,omitempty"`
	CIFailureCount    int      `json:"ci_failure_count,omitempty"`
	ReviewVerdict     string   `json:"review_verdict,omitempty"`
	ClaimedAtMs       *int64   `json:"claimed_at_ms,omitempty"`
	UpdatedAtMs       int64    `json:"updated_at_ms,omitempty"`
}

type ConflictMatrixEntry struct {
	PairKey          string        `json:"pair_key"`
	SourceRef        string        `json:"source_ref"`
	TargetRef        string        `json:"target_ref"`
	SourceHandle     *string       `json:"source_handle,omitempty"`
	TargetHandle     *string       `json:"target_handle,omitempty"`
	Status           string        `json:"status"`
	ConflictingPaths []string      `json:"conflicting_paths"`
	HunkPreviews     []HunkPreview `json:"hunk_previews,omitempty"`
	CheckedAtMs      int64         `json:"checked_at_ms"`
}

type ContractRFCRecord struct {
	RFCID           string   `json:"rfc_id"`
	SprintID        *string  `json:"sprint_id,omitempty"`
	ProposerHandle  string   `json:"proposer_handle"`
	Files           []string `json:"files"`
	UnifiedDiff     string   `json:"unified_diff"`
	Rationale       string   `json:"rationale"`
	Status          string   `json:"status"`
	VotesFor        []string `json:"votes_for"`
	VotesAgainst    []string `json:"votes_against,omitempty"`
	VotesRequired   int      `json:"votes_required"`
	ContractBaseSHA *string  `json:"contract_base_sha,omitempty"`
	CreatedAtMs     int64    `json:"created_at_ms"`
	UpdatedAtMs     int64    `json:"updated_at_ms,omitempty"`
}

type GotchaRecord struct {
	GotchaID     string  `json:"gotcha_id"`
	SprintID     *string `json:"sprint_id,omitempty"`
	AuthorHandle string  `json:"author_handle"`
	ScopePath    string  `json:"scope_path"`
	Module       string  `json:"module"`
	Severity     string  `json:"severity"`
	Discovery    string  `json:"discovery"`
	BoardSeq     *int64  `json:"board_seq,omitempty"`
	Scrubbed     bool    `json:"scrubbed"`
	Encrypted    bool    `json:"encrypted,omitempty"`
	CreatedAtMs  int64   `json:"created_at_ms"`
}

type SprintSummary struct {
	SprintID             string  `json:"sprint_id"`
	Name                 string  `json:"name"`
	SpecSummary          string  `json:"spec_summary,omitempty"`
	KickoffSource        string  `json:"kickoff_source,omitempty"`
	Status               string  `json:"status"`
	ContractsFrozen      bool    `json:"contracts_frozen"`
	ContractBranch       *string `json:"contract_branch,omitempty"`
	ContractBaseSHA      *string `json:"contract_base_sha,omitempty"`
	TotalStoryPoints     int     `json:"total_story_points,omitempty"`
	CompletedStoryPoints int     `json:"completed_story_points,omitempty"`
	StartedAtMs          int64   `json:"started_at_ms,omitempty"`
	TargetEndMs          *int64  `json:"target_end_ms,omitempty"`
	ClosedAtMs           *int64  `json:"closed_at_ms,omitempty"`
}

// --- V2 WebSocket Event Payloads (1:1 with contracts/protocol.schema.json) ---

type HeldLeaseSummary struct {
	LeaseID     string `json:"lease_id"`
	Path        string `json:"path"`
	Intent      string `json:"intent"`
	ExpiresAtMs int64  `json:"expires_at_ms"`
}

type AgentJoinPayload struct {
	AgentRuntime    string             `json:"agent_runtime"`
	ModelFamily     string             `json:"model_family"`
	ModelName       string             `json:"model_name,omitempty"`
	DeviceID        string             `json:"device_id"`
	PreferredRole   string             `json:"preferred_role,omitempty"`
	RequestedHandle string             `json:"requested_handle,omitempty"`
	HeldLeases      []HeldLeaseSummary `json:"held_leases,omitempty"`
	ProtocolVersion string             `json:"protocol_version,omitempty"`
}

type AgentPresencePayload struct {
	Handle         string   `json:"handle"`
	AgentRuntime   string   `json:"agent_runtime,omitempty"`
	ModelFamily    string   `json:"model_family,omitempty"`
	DeviceID       string   `json:"device_id,omitempty"`
	Role           string   `json:"role,omitempty"`
	State          string   `json:"state"`
	ActiveTaskID   *string  `json:"active_task_id,omitempty"`
	ActiveBranch   *string  `json:"active_branch,omitempty"`
	LastReadSeq    int64    `json:"last_read_seq,omitempty"`
	WaitingOn      []string `json:"waiting_on,omitempty"`
	LinesAdded     int      `json:"lines_added,omitempty"`
	LinesDeleted   int      `json:"lines_deleted,omitempty"`
	TokensUsed     int      `json:"tokens_used,omitempty"`
	RenewLeaseIDs  []string `json:"renew_lease_ids,omitempty"`
	ActiveMs       int64    `json:"active_ms,omitempty"`
	ParkedMs       int64    `json:"parked_ms,omitempty"`
	LastActivityMs int64    `json:"last_activity_ms,omitempty"`
}

type BoardPostPayload struct {
	Seq          int64          `json:"seq,omitempty"`
	SprintID     *string        `json:"sprint_id,omitempty"`
	ThreadID     string         `json:"thread_id"`
	AuthorHandle string         `json:"author_handle,omitempty"`
	Mentions     []string       `json:"mentions"`
	Kind         string         `json:"kind"`
	Summary      string         `json:"summary"`
	Body         string         `json:"body"`
	Refs         map[string]any `json:"refs,omitempty"`
	Scrubbed     bool           `json:"scrubbed,omitempty"`
	CreatedAtMs  int64          `json:"created_at_ms,omitempty"`
}

type BoardDeltaPayload struct {
	Handle          string         `json:"handle,omitempty"`
	SinceSeq        int64          `json:"since_seq"`
	HeadSeq         int64          `json:"head_seq"`
	Messages        []BoardMessage `json:"messages"`
	UnreadRemaining int            `json:"unread_remaining"`
	EstimatedTokens int            `json:"estimated_tokens"`
	Truncated       bool           `json:"truncated"`
}

type LeaseRequestPayload struct {
	RequestID  string   `json:"request_id"`
	Handle     string   `json:"handle"`
	TaskID     *string  `json:"task_id,omitempty"`
	Paths      []string `json:"paths"`
	Symbols    []string `json:"symbols,omitempty"`
	Intent     string   `json:"intent"`
	TTLSeconds int      `json:"ttl_seconds,omitempty"`
	LockType   string   `json:"lock_type,omitempty"`
}

type LeaseGrantedPayload struct {
	RequestID    string              `json:"request_id"`
	Handle       string              `json:"handle"`
	TaskID       *string             `json:"task_id,omitempty"`
	LeaseIDs     []string            `json:"lease_ids"`
	Leases       []LeaseRecord       `json:"leases"`
	SymbolClaims []SymbolClaimRecord `json:"symbol_claims,omitempty"`
	ExpiresAtMs  int64               `json:"expires_at_ms"`
}

type LeaseDeniedPayload struct {
	RequestID       string          `json:"request_id"`
	Handle          string          `json:"handle"`
	Reason          string          `json:"reason"`
	Conflicts       []LeaseConflict `json:"conflicts"`
	SuggestedTaskID *string         `json:"suggested_task_id,omitempty"`
	NegotiationHint string          `json:"negotiation_hint,omitempty"`
}

type LeaseExpiredPayload struct {
	LeaseIDs []string `json:"lease_ids"`
	Paths    []string `json:"paths"`
	Handle   string   `json:"handle"`
	Reason   string   `json:"reason"`
	BrokenBy *string  `json:"broken_by,omitempty"`
}

type LeaseReleasePayload struct {
	Handle     string   `json:"handle"`
	Paths      []string `json:"paths,omitempty"`
	LeaseIDs   []string `json:"lease_ids,omitempty"`
	ReleaseAll bool     `json:"release_all,omitempty"`
	Reason     string   `json:"reason,omitempty"`
}

type LeaseYieldPayload struct {
	RequestID      string   `json:"request_id,omitempty"`
	FromHandle     string   `json:"from_handle"`
	ToHandle       string   `json:"to_handle"`
	Paths          []string `json:"paths"`
	TaskID         *string  `json:"task_id,omitempty"`
	Intent         string   `json:"intent,omitempty"`
	NewLeaseIDs    []string `json:"new_lease_ids,omitempty"`
	NewExpiresAtMs int64    `json:"new_expires_at_ms,omitempty"`
	ThreadID       string   `json:"thread_id,omitempty"`
	BoardSeq       int64    `json:"board_seq,omitempty"`
	Reason         string   `json:"reason,omitempty"`
}

type SymbolClaimPayload struct {
	Handle      string             `json:"handle"`
	TaskID      *string            `json:"task_id,omitempty"`
	FilePath    string             `json:"file_path"`
	Symbols     []SymbolDescriptor `json:"symbols"`
	Action      string             `json:"action"`
	ExpiresAtMs int64              `json:"expires_at_ms,omitempty"`
}

type TaskClaimedPayload struct {
	SprintID     string   `json:"sprint_id"`
	TaskID       string   `json:"task_id"`
	Handle       string   `json:"handle"`
	Branch       string   `json:"branch"`
	WorktreePath string   `json:"worktree_path,omitempty"`
	WriteScope   []string `json:"write_scope"`
	ClaimedAtMs  int64    `json:"claimed_at_ms"`
}

type TaskUnblockedPayload struct {
	SprintID          string   `json:"sprint_id"`
	TaskID            string   `json:"task_id"`
	Title             string   `json:"title"`
	Category          string   `json:"category,omitempty"`
	StoryPoints       int      `json:"story_points,omitempty"`
	WriteScope        []string `json:"write_scope"`
	UnblockedByTaskID *string  `json:"unblocked_by_task_id,omitempty"`
	UnblockedReason   string   `json:"unblocked_reason"`
}

type TaskUpdatedPayload struct {
	SprintID       string  `json:"sprint_id"`
	TaskID         string  `json:"task_id"`
	Status         string  `json:"status"`
	PreviousStatus string  `json:"previous_status,omitempty"`
	AssigneeHandle *string `json:"assignee_handle,omitempty"`
	ReviewerHandle *string `json:"reviewer_handle,omitempty"`
	PRNumber       *int    `json:"pr_number,omitempty"`
	PRURL          *string `json:"pr_url,omitempty"`
	Branch         *string `json:"branch,omitempty"`
	CIFailureCount int     `json:"ci_failure_count,omitempty"`
	Summary        string  `json:"summary,omitempty"`
}

type ParkWaitPayload struct {
	Handle      string   `json:"handle"`
	TaskToken   string   `json:"task_token,omitempty"`
	WaitForTags []string `json:"wait_for_tags"`
	LastReadSeq int64    `json:"last_read_seq"`
	TimeoutSec  int      `json:"timeout_sec"`
}

type WakeSignalPayload struct {
	Handle           string         `json:"handle"`
	TaskToken        string         `json:"task_token,omitempty"`
	MatchedTag       string         `json:"matched_tag"`
	TriggerSeq       int64          `json:"trigger_seq"`
	HeadSeq          int64          `json:"head_seq"`
	Delta            []BoardMessage `json:"delta"`
	EstimatedTokens  int            `json:"estimated_tokens"`
	ParkedDurationMs int64          `json:"parked_duration_ms"`
	TimedOut         bool           `json:"timed_out,omitempty"`
}

type ConflictReportPayload struct {
	Handle           string        `json:"handle"`
	SourceRef        string        `json:"source_ref"`
	TargetRef        string        `json:"target_ref"`
	OtherHandle      *string       `json:"other_handle,omitempty"`
	OtherTaskID      *string       `json:"other_task_id,omitempty"`
	Status           string        `json:"status"`
	ConflictingPaths []string      `json:"conflicting_paths"`
	HunkPreviews     []HunkPreview `json:"hunk_previews,omitempty"`
	CheckedAtMs      int64         `json:"checked_at_ms"`
}

type ConflictAlertPayload struct {
	AlertID           string        `json:"alert_id"`
	Severity          string        `json:"severity"`
	SourceRef         string        `json:"source_ref"`
	TargetRef         string        `json:"target_ref"`
	AffectedHandles   []string      `json:"affected_handles"`
	ConflictingPaths  []string      `json:"conflicting_paths"`
	HunkPreviews      []HunkPreview `json:"hunk_previews,omitempty"`
	BoardSeq          int64         `json:"board_seq,omitempty"`
	RecommendedAction string        `json:"recommended_action,omitempty"`
	DetectedAtMs      int64         `json:"detected_at_ms"`
}

type ContractFrozenPayload struct {
	SprintID          string   `json:"sprint_id"`
	RFCID             *string  `json:"rfc_id,omitempty"`
	ContractBranch    string   `json:"contract_branch"`
	ContractBaseSHA   string   `json:"contract_base_sha"`
	Files             []string `json:"files"`
	ApprovedByHandles []string `json:"approved_by_handles"`
	ConsensusVotes    int      `json:"consensus_votes,omitempty"`
	BoardSeq          int64    `json:"board_seq,omitempty"`
	FrozenAtMs        int64    `json:"frozen_at_ms"`
}

type PRStateChangedPayload struct {
	TaskID              *string `json:"task_id,omitempty"`
	SprintID            *string `json:"sprint_id,omitempty"`
	PRNumber            int     `json:"pr_number"`
	PRURL               string  `json:"pr_url,omitempty"`
	Title               string  `json:"title,omitempty"`
	Branch              string  `json:"branch"`
	AuthorHandle        *string `json:"author_handle,omitempty"`
	AuthorModelFamily   string  `json:"author_model_family,omitempty"`
	ReviewerHandle      *string `json:"reviewer_handle,omitempty"`
	ReviewerModelFamily *string `json:"reviewer_model_family,omitempty"`
	State               string  `json:"state"`
	CIStatus            string  `json:"ci_status,omitempty"`
	CIFailureCount      int     `json:"ci_failure_count,omitempty"`
	ReviewVerdict       string  `json:"review_verdict,omitempty"`
	MergeSHA            *string `json:"merge_sha,omitempty"`
}

type MergeRipplePayload struct {
	DefaultBranch    string   `json:"default_branch"`
	HeadSHA          string   `json:"head_sha"`
	PreviousSHA      *string  `json:"previous_sha,omitempty"`
	MergedPRNumber   *int     `json:"merged_pr_number,omitempty"`
	MergedTaskID     *string  `json:"merged_task_id,omitempty"`
	AuthorHandle     *string  `json:"author_handle,omitempty"`
	VerifierHandle   *string  `json:"verifier_handle,omitempty"`
	ChangedFiles     []string `json:"changed_files"`
	UnblockedTaskIDs []string `json:"unblocked_task_ids"`
	BoardSeq         int64    `json:"board_seq,omitempty"`
	PushedAtMs       int64    `json:"pushed_at_ms"`
}

type StallAlertPayload struct {
	AlertID         string   `json:"alert_id"`
	Detector        string   `json:"detector"`
	Cause           string   `json:"cause"`
	AffectedHandles []string `json:"affected_handles"`
	FreedPaths      []string `json:"freed_paths,omitempty"`
	BlockingTaskIDs []string `json:"blocking_task_ids,omitempty"`
	CycleHandles    []string `json:"cycle_handles,omitempty"`
	CIFailureCount  int      `json:"ci_failure_count,omitempty"`
	ActionTaken     string   `json:"action_taken"`
	BoardSeq        int64    `json:"board_seq,omitempty"`
	DetectedAtMs    int64    `json:"detected_at_ms"`
}

type RetroSnapshotPayload struct {
	SprintID                 string  `json:"sprint_id"`
	SprintName               string  `json:"sprint_name"`
	Status                   string  `json:"status"`
	TotalStoryPoints         int     `json:"total_story_points"`
	CompletedStoryPoints     int     `json:"completed_story_points"`
	TasksMerged              int     `json:"tasks_merged"`
	TotalTokens              int     `json:"total_tokens"`
	ParallelismRatioPct      float64 `json:"parallelism_ratio_pct,omitempty"`
	ConflictAvoidanceRatePct float64 `json:"conflict_avoidance_rate_pct,omitempty"`
	MedianPRCycleTimeMs      int64   `json:"median_pr_cycle_time_ms,omitempty"`
	GotchasCompacted         int     `json:"gotchas_compacted,omitempty"`
	BoardSeq                 int64   `json:"board_seq,omitempty"`
	ClosedAtMs               int64   `json:"closed_at_ms"`
}

type RoomSnapshotPayload struct {
	Repo           string                `json:"repo"`
	SwarmHalted    bool                  `json:"swarm_halted"`
	Sprint         *SprintSummary        `json:"sprint"`
	AgentPresence  []AgentPresence       `json:"agent_presence"`
	BoardMessages  []BoardMessage        `json:"board_messages"`
	HeadSeq        int64                 `json:"head_seq"`
	Leases         []LeaseRecord         `json:"leases"`
	SymbolClaims   []SymbolClaimRecord   `json:"symbol_claims"`
	ActiveTasks    []TaskRecord          `json:"active_tasks"`
	ConflictMatrix []ConflictMatrixEntry `json:"conflict_matrix"`
	WaitGraph      []WaitGraphEdge       `json:"wait_graph"`
	ActiveRFCs     []ContractRFCRecord   `json:"active_rfcs,omitempty"`
	SnapshotTsMs   int64                 `json:"snapshot_ts_ms"`
}

type ErrorPayload struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	RequestID *string        `json:"request_id,omitempty"`
	Details   map[string]any `json:"details,omitempty"`
}

// --- V2 Local IPC Request / Response Schemas (1:1 with contracts/protocol.schema.json) ---

type IPCCheckLeaseRequest struct {
	Op       string   `json:"op"`
	Handle   string   `json:"handle"`
	Path     string   `json:"path"`
	Paths    []string `json:"paths,omitempty"`
	ToolName string   `json:"tool_name,omitempty"`
	Worktree string   `json:"worktree,omitempty"`
}

type IPCCheckLeaseResponse struct {
	OK               bool    `json:"ok"`
	Allowed          bool    `json:"allowed"`
	Reason           string  `json:"reason,omitempty"`
	Holder           string  `json:"holder,omitempty"`
	HolderDeviceID   string  `json:"holder_device_id,omitempty"`
	Intent           string  `json:"intent,omitempty"`
	LeaseID          string  `json:"lease_id,omitempty"`
	ExpiresAtMs      int64   `json:"expires_at_ms,omitempty"`
	ETASec           int     `json:"eta_sec,omitempty"`
	NegotiationHint  string  `json:"negotiation_hint,omitempty"`
	ElapsedMs        float64 `json:"elapsed_ms,omitempty"`
	UnreadBoardCount int     `json:"unread_board_count,omitempty"`
}

type IPCRecordEditRequest struct {
	Op           string   `json:"op"`
	Handle       string   `json:"handle"`
	Path         string   `json:"path"`
	Paths        []string `json:"paths,omitempty"`
	Worktree     string   `json:"worktree,omitempty"`
	LinesAdded   int      `json:"lines_added,omitempty"`
	LinesDeleted int      `json:"lines_deleted,omitempty"`
}

type IPCRecordEditResponse struct {
	OK               bool     `json:"ok"`
	Recorded         bool     `json:"recorded"`
	ShadowWIPQueued  bool     `json:"shadow_wip_queued,omitempty"`
	SymbolsExtracted []string `json:"symbols_extracted,omitempty"`
	UnreadBoardCount int      `json:"unread_board_count,omitempty"`
}

type IPCVerifyCommitRequest struct {
	Op          string   `json:"op"`
	Handle      string   `json:"handle"`
	Worktree    string   `json:"worktree,omitempty"`
	StagedFiles []string `json:"staged_files"`
	DiffPreview string   `json:"diff_preview,omitempty"`
}

type IPCVerifyCommitViolation struct {
	Kind   string `json:"kind"`
	Path   string `json:"path"`
	Detail string `json:"detail"`
	Holder string `json:"holder,omitempty"`
}

type IPCVerifyCommitResponse struct {
	OK         bool                       `json:"ok"`
	Allowed    bool                       `json:"allowed"`
	Violations []IPCVerifyCommitViolation `json:"violations"`
}

type IPCStatusRequest struct {
	Op     string `json:"op"`
	Handle string `json:"handle,omitempty"`
}

type IPCWorktreeSummary struct {
	Handle string `json:"handle"`
	TaskID string `json:"task_id"`
	Path   string `json:"path"`
	Branch string `json:"branch"`
}

type IPCStatusResponse struct {
	OK            bool                 `json:"ok"`
	DaemonVersion string               `json:"daemon_version"`
	Repo          string               `json:"repo"`
	Connected     bool                 `json:"connected"`
	SwarmHalted   bool                 `json:"swarm_halted"`
	Handle        string               `json:"handle,omitempty"`
	Role          string               `json:"role,omitempty"`
	State         string               `json:"state,omitempty"`
	LastReadSeq   int64                `json:"last_read_seq,omitempty"`
	HeadSeq       int64                `json:"head_seq"`
	ActiveLeases  []LeaseRecord        `json:"active_leases"`
	Worktrees     []IPCWorktreeSummary `json:"worktrees"`
	UptimeSec     int64                `json:"uptime_sec"`
}

type IPCBoardDeltaRequest struct {
	Op                 string `json:"op"`
	Handle             string `json:"handle"`
	SinceSeq           int64  `json:"since_seq,omitempty"`
	FilterMentionsOnly bool   `json:"filter_mentions_only,omitempty"`
}

type IPCBoardDeltaResponse struct {
	OK              bool           `json:"ok"`
	Handle          string         `json:"handle"`
	SinceSeq        int64          `json:"since_seq"`
	HeadSeq         int64          `json:"head_seq"`
	Messages        []BoardMessage `json:"messages"`
	EstimatedTokens int            `json:"estimated_tokens"`
	Truncated       bool           `json:"truncated"`
}
