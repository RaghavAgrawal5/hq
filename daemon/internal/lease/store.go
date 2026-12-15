package lease

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/protocol"
)

const (
	SchemaVersion = 2

	DefaultTTLSeconds       = 90
	DefaultHeartbeatSeconds = 30
	DefaultSweepInterval    = 5 * time.Second

	MaxSummaryChars     = 140
	MaxBodyChars        = 900
	MaxBodyWords        = 160
	MaxBoardDeltaTokens = 400
)

// WakeEvent is delivered to a parked agent channel when a matching mention/tag/WAKE_SIGNAL arrives.
type WakeEvent struct {
	MatchedTag       string
	TriggerSeq       int64
	HeadSeq          int64
	Delta            []protocol.BoardMessage
	EstimatedTokens  int
	ParkedDurationMs int64
	TimedOut         bool
}

type parkedWaiter struct {
	handle      string
	tags        map[string]struct{}
	ch          chan WakeEvent
	parkedAtMs  int64
	lastReadSeq int64
}

// Store is the V2 local pure-Go SQLite mirror + optimistic in-memory lease cache + zero-token parked wait registry,
// mirroring SprintRoomDO SQLite tables (CONTRACT_NOTES.md Section 5.1).
type Store struct {
	db      *sql.DB
	mu      sync.RWMutex
	nowFunc func() time.Time

	swarmHalted atomic.Bool

	// Fast-path <1ms lease lookup cache (normalized path -> active lease).
	leaseCache map[string]protocol.LeaseRecord

	// Zero-token parked waiter channels keyed by normalized handle.
	waiters map[string]*parkedWaiter
}

// EstimateTokens computes deterministic token count: max(ceil(utf8_bytes/3.8), ceil(words*1.35)).
func EstimateTokens(text string) int {
	if text == "" {
		return 0
	}
	byBytes := int(math.Ceil(float64(len(text)) / 3.8))
	words := len(strings.Fields(text))
	byWords := int(math.Ceil(float64(words) * 1.35))
	if byBytes >= byWords {
		return byBytes
	}
	return byWords
}

// Open initializes or opens the local SQLite database at dbPath (use ":memory:" for tests).
func Open(dbPath string) (*Store, error) {
	dsn := dbPath
	if dbPath != ":memory:" && !strings.HasPrefix(dbPath, "file:") {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, fmt.Errorf("lease: mkdir db dir: %w", err)
		}
		dsn = fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=cache_size(-2000)&_pragma=mmap_size(0)", filepath.ToSlash(dbPath))
	} else if dbPath == ":memory:" {
		dsn = "file::memory:?_pragma=busy_timeout(5000)&_pragma=cache_size(-2000)"
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("lease: sql.Open: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("lease: ping sqlite: %w", err)
	}

	s := &Store{
		db:         db,
		nowFunc:    time.Now,
		leaseCache: make(map[string]protocol.LeaseRecord),
		waiters:    make(map[string]*parkedWaiter),
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("MESHHQ_SWARM_HALT")), "true") {
		s.swarmHalted.Store(true)
	}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := s.reloadCaches(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) SetSwarmHalted(halted bool) {
	s.swarmHalted.Store(halted)
}

func (s *Store) IsSwarmHalted() bool {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("MESHHQ_SWARM_HALT")), "true") {
		return true
	}
	return s.swarmHalted.Load()
}

func (s *Store) SetClock(fn func() time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		s.nowFunc = time.Now
	} else {
		s.nowFunc = fn
	}
}

func (s *Store) nowMs() int64 {
	return s.nowFunc().UnixMilli()
}

var canonicalV2Tables = map[string]bool{
	"room_meta":       true,
	"board_messages":  true,
	"agent_presence":  true,
	"leases":          true,
	"lease_waiters":   true,
	"symbol_claims":   true,
	"active_tasks":    true,
	"conflict_matrix": true,
	"contract_rfcs":   true,
	"gotchas_cache":   true,
}

func (s *Store) migrate() error {
	// Exact mirror of V2 SprintRoomDO SQLite tables (CONTRACT_NOTES.md Section 5.1) + local gotchas_cache.
	ddl := `
CREATE TABLE IF NOT EXISTS room_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS board_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sprint_id TEXT,
  thread_id TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_thread ON board_messages(thread_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_board_kind ON board_messages(kind, seq DESC);

CREATE TABLE IF NOT EXISTS agent_presence (
  handle TEXT PRIMARY KEY,
  agent_runtime TEXT NOT NULL,
  model_family TEXT NOT NULL,
  model_name TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  active_task_id TEXT,
  active_branch TEXT,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  waiting_on TEXT NOT NULL DEFAULT '[]',
  lines_added INTEGER NOT NULL DEFAULT 0,
  lines_deleted INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  parked_ms INTEGER NOT NULL DEFAULT 0,
  parked_since_ms INTEGER,
  last_activity_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  task_id TEXT,
  intent TEXT NOT NULL,
  lock_type TEXT NOT NULL DEFAULT 'exclusive',
  state TEXT NOT NULL DEFAULT 'ACTIVE',
  acquired_at_ms INTEGER NOT NULL,
  renewed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leases_expires ON leases(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_leases_handle ON leases(handle);

CREATE TABLE IF NOT EXISTS lease_waiters (
  waiter_handle TEXT NOT NULL,
  holder_handle TEXT NOT NULL,
  path TEXT NOT NULL,
  task_id TEXT,
  since_ms INTEGER NOT NULL,
  PRIMARY KEY (waiter_handle, path)
);

CREATE TABLE IF NOT EXISTS symbol_claims (
  claim_id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  symbol_kind TEXT NOT NULL,
  handle TEXT NOT NULL,
  task_id TEXT,
  expires_at_ms INTEGER NOT NULL,
  UNIQUE(file_path, symbol_name, handle)
);
CREATE INDEX IF NOT EXISTS idx_symbol_claims_expires ON symbol_claims(expires_at_ms);

CREATE TABLE IF NOT EXISTS active_tasks (
  task_id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  story_points INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'backlog',
  write_scope_json TEXT NOT NULL DEFAULT '[]',
  read_only_contracts_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  dod_json TEXT NOT NULL DEFAULT '[]',
  assignee_handle TEXT,
  reviewer_handle TEXT,
  branch TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  ci_status TEXT NOT NULL DEFAULT 'pending',
  ci_failure_count INTEGER NOT NULL DEFAULT 0,
  review_verdict TEXT NOT NULL DEFAULT 'pending',
  claimed_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conflict_matrix (
  pair_key TEXT PRIMARY KEY,
  source_ref TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  source_handle TEXT,
  target_handle TEXT,
  status TEXT NOT NULL,
  conflicting_paths_json TEXT NOT NULL DEFAULT '[]',
  hunk_previews_json TEXT NOT NULL DEFAULT '[]',
  checked_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contract_rfcs (
  rfc_id TEXT PRIMARY KEY,
  sprint_id TEXT,
  proposer_handle TEXT NOT NULL,
  files_json TEXT NOT NULL,
  unified_diff TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  votes_for_json TEXT NOT NULL DEFAULT '[]',
  votes_against_json TEXT NOT NULL DEFAULT '[]',
  votes_required INTEGER NOT NULL DEFAULT 2,
  contract_base_sha TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS gotchas_cache (
  gotcha_id TEXT PRIMARY KEY,
  sprint_id TEXT,
  author_handle TEXT NOT NULL,
  scope_path TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT 'general',
  severity TEXT NOT NULL,
  discovery TEXT NOT NULL,
  board_seq INTEGER,
  scrubbed INTEGER NOT NULL DEFAULT 1,
  encrypted INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gotchas_module ON gotchas_cache(module, created_at_ms DESC);
`
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("lease: begin sqlite migration tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var userVersion int
	if err := tx.QueryRow(`PRAGMA user_version`).Scan(&userVersion); err != nil {
		return fmt.Errorf("lease: read sqlite user_version: %w", err)
	}

	if userVersion < SchemaVersion {
		existingTables, err := listUserTablesTx(tx)
		if err != nil {
			return fmt.Errorf("lease: inspect sqlite tables: %w", err)
		}
		if len(existingTables) > 0 && needsV1ResetTx(tx, existingTables) {
			for _, tbl := range existingTables {
				quoted := `"` + strings.ReplaceAll(tbl, `"`, `""`) + `"`
				if _, err := tx.Exec(`DROP TABLE IF EXISTS ` + quoted); err != nil {
					return fmt.Errorf("lease: drop legacy table %s: %w", tbl, err)
				}
			}
		}
	}

	if _, err := tx.Exec(ddl); err != nil {
		return fmt.Errorf("lease: migrate sqlite schema: %w", err)
	}
	if _, err := tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, SchemaVersion)); err != nil {
		return fmt.Errorf("lease: set sqlite user_version: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("lease: commit sqlite migration: %w", err)
	}
	return nil
}

func listUserTablesTx(tx *sql.Tx) ([]string, error) {
	rows, err := tx.Query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		tables = append(tables, name)
	}
	return tables, rows.Err()
}

func hasColumnTx(tx *sql.Tx, table, wantCol string) bool {
	quoted := `"` + strings.ReplaceAll(table, `"`, `""`) + `"`
	rows, err := tx.Query(`PRAGMA table_info(` + quoted + `)`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err == nil {
			if strings.EqualFold(name, wantCol) {
				return true
			}
		}
	}
	return false
}

func needsV1ResetTx(tx *sql.Tx, existingTables []string) bool {
	present := make(map[string]bool, len(existingTables))
	for _, tbl := range existingTables {
		lower := strings.ToLower(tbl)
		present[lower] = true
		if !canonicalV2Tables[lower] {
			return true
		}
	}
	if present["leases"] && !hasColumnTx(tx, "leases", "handle") {
		return true
	}
	if present["symbol_claims"] && !hasColumnTx(tx, "symbol_claims", "handle") {
		return true
	}
	if present["active_tasks"] && !hasColumnTx(tx, "active_tasks", "assignee_handle") {
		return true
	}
	if present["gotchas_cache"] && !hasColumnTx(tx, "gotchas_cache", "author_handle") {
		return true
	}
	return false
}

func (s *Store) reloadCaches() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowMs()

	s.leaseCache = make(map[string]protocol.LeaseRecord)
	rows, err := s.db.Query(`SELECT lease_id, path, handle, device_id, task_id, intent, lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms FROM leases WHERE expires_at_ms > ? AND state IN ('ACTIVE','RENEWED')`, now)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var rec protocol.LeaseRecord
		var taskID sql.NullString
		if err := rows.Scan(&rec.LeaseID, &rec.Path, &rec.Handle, &rec.DeviceID, &taskID, &rec.Intent, &rec.LockType, &rec.State, &rec.AcquiredAtMs, &rec.RenewedAtMs, &rec.ExpiresAtMs); err != nil {
			return err
		}
		if taskID.Valid {
			v := taskID.String
			rec.TaskID = &v
		}
		s.leaseCache[rec.Path] = rec
	}
	return nil
}

// --- V2 Micro-Swarm Presence & Deterministic Handle Assignment ---

func (s *Store) JoinSwarm(runtimeName, modelFamily, modelName, deviceID, preferredRole, explicitHandle string) (protocol.AgentPresence, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	existing, err := s.listPresenceLocked()
	if err != nil {
		return protocol.AgentPresence{}, err
	}
	byHandle := map[string]protocol.AgentPresence{}
	for _, p := range existing {
		byHandle[p.Handle] = p
	}

	handle := protocol.NormalizeHandle(explicitHandle)
	role := strings.ToLower(strings.TrimSpace(preferredRole))

	if handle == "" {
		switch role {
		case protocol.RoleVerifier:
			if p, taken := byHandle[protocol.HandleVerifier]; !taken || p.State == protocol.PresenceOffline {
				handle = protocol.HandleVerifier
			}
		case protocol.RoleArchitect:
			if p, taken := byHandle[protocol.HandleBuilderA]; !taken || p.State == protocol.PresenceOffline {
				handle = protocol.HandleBuilderA
			}
		}
		if handle == "" {
			for _, candidate := range []string{protocol.HandleBuilderA, protocol.HandleBuilderB, protocol.HandleVerifier} {
				if p, taken := byHandle[candidate]; !taken || p.State == protocol.PresenceOffline {
					handle = candidate
					break
				}
			}
		}
		if handle == "" {
			return protocol.AgentPresence{}, errors.New("SWARM_FULL")
		}
	}

	if role == "" {
		if handle == protocol.HandleVerifier {
			role = protocol.RoleVerifier
		} else {
			sprint := s.getSprintSummaryLocked()
			if len(existing) == 0 && (sprint == nil || !sprint.ContractsFrozen) {
				role = protocol.RoleArchitect
			} else {
				role = protocol.RoleBuilder
			}
		}
	}

	now := s.nowMs()
	var lastRead int64
	if prev, ok := byHandle[handle]; ok {
		lastRead = prev.LastReadSeq
	}
	presence := protocol.AgentPresence{
		Handle:         handle,
		AgentRuntime:   runtimeName,
		ModelFamily:    modelFamily,
		ModelName:      modelName,
		DeviceID:       deviceID,
		Role:           role,
		State:          protocol.PresenceActive,
		LastReadSeq:    lastRead,
		WaitingOn:      []string{},
		LastActivityMs: now,
	}
	if err := s.upsertPresenceLocked(presence); err != nil {
		return protocol.AgentPresence{}, err
	}
	return presence, nil
}

func (s *Store) UpsertPresence(p protocol.AgentPresence) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.upsertPresenceLocked(p)
}

func (s *Store) upsertPresenceLocked(p protocol.AgentPresence) error {
	p.Handle = protocol.NormalizeHandle(p.Handle)
	if p.LastActivityMs == 0 {
		p.LastActivityMs = s.nowMs()
	}
	if p.State == "" {
		p.State = protocol.PresenceActive
	}
	if p.Role == "" {
		if p.Handle == protocol.HandleVerifier {
			p.Role = protocol.RoleVerifier
		} else {
			p.Role = protocol.RoleBuilder
		}
	}
	waitJSON, _ := json.Marshal(p.WaitingOn)
	if len(p.WaitingOn) == 0 {
		waitJSON = []byte("[]")
	}
	var taskVal, branchVal any
	if p.ActiveTaskID != nil {
		taskVal = *p.ActiveTaskID
	}
	if p.ActiveBranch != nil {
		branchVal = *p.ActiveBranch
	}
	_, err := s.db.Exec(`INSERT INTO agent_presence(handle, agent_runtime, model_family, model_name, device_id, role, state, active_task_id, active_branch, last_read_seq, waiting_on, lines_added, lines_deleted, tokens_used, active_ms, parked_ms, last_activity_ms)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(handle) DO UPDATE SET agent_runtime=excluded.agent_runtime, model_family=excluded.model_family, model_name=CASE WHEN excluded.model_name != '' THEN excluded.model_name ELSE agent_presence.model_name END, device_id=excluded.device_id, role=excluded.role, state=excluded.state, active_task_id=COALESCE(excluded.active_task_id, agent_presence.active_task_id), active_branch=COALESCE(excluded.active_branch, agent_presence.active_branch), last_read_seq=MAX(agent_presence.last_read_seq, excluded.last_read_seq), waiting_on=excluded.waiting_on, lines_added=excluded.lines_added, lines_deleted=excluded.lines_deleted, tokens_used=excluded.tokens_used, active_ms=MAX(agent_presence.active_ms, excluded.active_ms), parked_ms=MAX(agent_presence.parked_ms, excluded.parked_ms), last_activity_ms=excluded.last_activity_ms`,
		p.Handle, p.AgentRuntime, p.ModelFamily, p.ModelName, p.DeviceID, p.Role, p.State, taskVal, branchVal, p.LastReadSeq, string(waitJSON), p.LinesAdded, p.LinesDeleted, p.TokensUsed, p.ActiveMs, p.ParkedMs, p.LastActivityMs)
	return err
}

func (s *Store) GetPresence(handle string) (*protocol.AgentPresence, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	list, err := s.listPresenceLocked()
	if err != nil {
		return nil, err
	}
	norm := protocol.NormalizeHandle(handle)
	for _, p := range list {
		if p.Handle == norm {
			cp := p
			return &cp, nil
		}
	}
	return nil, nil
}

func (s *Store) ListPresence() ([]protocol.AgentPresence, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.listPresenceLocked()
}

func (s *Store) listPresenceLocked() ([]protocol.AgentPresence, error) {
	rows, err := s.db.Query(`SELECT handle, agent_runtime, model_family, model_name, device_id, role, state, active_task_id, active_branch, last_read_seq, waiting_on, lines_added, lines_deleted, tokens_used, active_ms, parked_ms, last_activity_ms FROM agent_presence ORDER BY handle`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.AgentPresence
	for rows.Next() {
		var p protocol.AgentPresence
		var taskID, branch sql.NullString
		var waitJSON string
		if err := rows.Scan(&p.Handle, &p.AgentRuntime, &p.ModelFamily, &p.ModelName, &p.DeviceID, &p.Role, &p.State, &taskID, &branch, &p.LastReadSeq, &waitJSON, &p.LinesAdded, &p.LinesDeleted, &p.TokensUsed, &p.ActiveMs, &p.ParkedMs, &p.LastActivityMs); err != nil {
			return nil, err
		}
		if taskID.Valid {
			v := taskID.String
			p.ActiveTaskID = &v
		}
		if branch.Valid {
			v := branch.String
			p.ActiveBranch = &v
		}
		_ = json.Unmarshal([]byte(waitJSON), &p.WaitingOn)
		if p.WaitingOn == nil {
			p.WaitingOn = []string{}
		}
		list = append(list, p)
	}
	if list == nil {
		list = []protocol.AgentPresence{}
	}
	return list, nil
}

// --- Single Shared Chronological Message Board ---

func ValidateBoardMessage(msg protocol.BoardMessage) error {
	if !protocol.ValidBoardKinds[msg.Kind] {
		return fmt.Errorf("INVALID_ENVELOPE: invalid board kind %q", msg.Kind)
	}
	if strings.TrimSpace(msg.ThreadID) == "" {
		return errors.New("INVALID_ENVELOPE: thread_id is required")
	}
	if strings.TrimSpace(msg.AuthorHandle) == "" {
		return errors.New("INVALID_ENVELOPE: author_handle is required")
	}
	sum := strings.TrimSpace(msg.Summary)
	if sum == "" {
		return errors.New("BOARD_LIMIT_EXCEEDED: summary is required")
	}
	if len([]rune(sum)) > MaxSummaryChars {
		return fmt.Errorf("BOARD_LIMIT_EXCEEDED: summary exceeds %d chars (%d)", MaxSummaryChars, len([]rune(sum)))
	}
	body := strings.TrimSpace(msg.Body)
	if body == "" {
		return errors.New("BOARD_LIMIT_EXCEEDED: body is required")
	}
	if len([]rune(body)) > MaxBodyChars {
		return fmt.Errorf("BOARD_LIMIT_EXCEEDED: body exceeds %d chars (%d)", MaxBodyChars, len([]rune(body)))
	}
	if words := len(strings.Fields(body)); words > MaxBodyWords {
		return fmt.Errorf("BOARD_LIMIT_EXCEEDED: body exceeds %d words (%d)", MaxBodyWords, words)
	}
	return nil
}

// PostBoardMessage appends a chronological message to `board_messages`, wakes matching parked agents,
// and returns the saved message plus the list of woken handles.
func (s *Store) PostBoardMessage(msg protocol.BoardMessage) (protocol.BoardMessage, []string, error) {
	msg.AuthorHandle = protocol.NormalizeHandle(msg.AuthorHandle)
	msg.Summary = strings.TrimSpace(msg.Summary)
	msg.Body = strings.TrimSpace(msg.Body)
	normMentions := make([]string, 0, len(msg.Mentions))
	for _, m := range msg.Mentions {
		if nm := protocol.NormalizeHandle(m); nm != "" {
			normMentions = append(normMentions, nm)
		}
	}
	msg.Mentions = normMentions
	if err := ValidateBoardMessage(msg); err != nil {
		return protocol.BoardMessage{}, nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if msg.CreatedAtMs == 0 {
		msg.CreatedAtMs = s.nowMs()
	}
	if msg.SprintID == nil {
		if sp := s.getSprintSummaryLocked(); sp != nil {
			v := sp.SprintID
			msg.SprintID = &v
		}
	}
	var sprintVal any
	if msg.SprintID != nil {
		sprintVal = *msg.SprintID
	}
	mJSON, _ := json.Marshal(msg.Mentions)
	rJSON := []byte("{}")
	if len(msg.Refs) > 0 {
		rJSON, _ = json.Marshal(msg.Refs)
	}

	var seq int64
	if msg.Seq > 0 {
		_, err := s.db.Exec(`INSERT INTO board_messages(seq, sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms)
			VALUES(?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(seq) DO UPDATE SET summary=excluded.summary, body=excluded.body, refs_json=excluded.refs_json`,
			msg.Seq, sprintVal, msg.ThreadID, msg.AuthorHandle, string(mJSON), msg.Kind, msg.Summary, msg.Body, string(rJSON), msg.CreatedAtMs)
		if err != nil {
			return protocol.BoardMessage{}, nil, err
		}
		seq = msg.Seq
	} else {
		res, err := s.db.Exec(`INSERT INTO board_messages(sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms)
			VALUES(?,?,?,?,?,?,?,?,?)`,
			sprintVal, msg.ThreadID, msg.AuthorHandle, string(mJSON), msg.Kind, msg.Summary, msg.Body, string(rJSON), msg.CreatedAtMs)
		if err != nil {
			return protocol.BoardMessage{}, nil, err
		}
		seq, _ = res.LastInsertId()
	}
	msg.Seq = seq
	msg.Scrubbed = true

	_, _ = s.db.Exec(`UPDATE agent_presence SET last_activity_ms = ? WHERE handle = ?`, msg.CreatedAtMs, msg.AuthorHandle)

	woken := s.wakeMatchingParkersLocked(msg)
	return msg, woken, nil
}

func (s *Store) HeadBoardSeq() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.headBoardSeqLocked()
}

func (s *Store) headBoardSeqLocked() int64 {
	var seq int64
	_ = s.db.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM board_messages`).Scan(&seq)
	return seq
}

func (s *Store) UnreadCount(handle string) int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	norm := protocol.NormalizeHandle(handle)
	var lastSeq int64
	if norm != "" {
		_ = s.db.QueryRow(`SELECT COALESCE(last_read_seq, 0) FROM agent_presence WHERE handle = ?`, norm).Scan(&lastSeq)
	}
	var cnt int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM board_messages WHERE seq > ?`, lastSeq).Scan(&cnt)
	return cnt
}

// ReadBoardDelta performs a cursor-based board read strictly capped at maxTokens (<=400),
// advancing the calling handle's persisted last_read_seq cursor.
func (s *Store) ReadBoardDelta(handle string, sinceSeq *int64, filterMentionsOnly bool, maxTokens int) (protocol.BoardDeltaPayload, error) {
	if maxTokens <= 0 || maxTokens > MaxBoardDeltaTokens {
		maxTokens = MaxBoardDeltaTokens
	}
	norm := protocol.NormalizeHandle(handle)

	s.mu.Lock()
	defer s.mu.Unlock()

	var cursor int64
	if sinceSeq != nil && *sinceSeq >= 0 {
		cursor = *sinceSeq
	} else if norm != "" {
		_ = s.db.QueryRow(`SELECT COALESCE(last_read_seq, 0) FROM agent_presence WHERE handle = ?`, norm).Scan(&cursor)
	}

	rows, err := s.db.Query(`SELECT seq, sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms FROM board_messages WHERE seq > ? ORDER BY seq ASC LIMIT 100`, cursor)
	if err != nil {
		return protocol.BoardDeltaPayload{}, err
	}
	var all []protocol.BoardMessage
	for rows.Next() {
		m, scanErr := scanBoardMessage(rows)
		if scanErr != nil {
			rows.Close()
			return protocol.BoardDeltaPayload{}, scanErr
		}
		if filterMentionsOnly && norm != "" && !messageMentions(m, norm) {
			continue
		}
		all = append(all, m)
	}
	rows.Close()

	headSeq := s.headBoardSeqLocked()

	selected := make([]protocol.BoardMessage, 0, len(all))
	truncated := false
	estTokens := 20
	for _, m := range all {
		raw, _ := json.Marshal(m)
		t := EstimateTokens(string(raw))
		if len(selected) > 0 && estTokens+t > maxTokens {
			truncated = true
			break
		}
		if estTokens+t > maxTokens {
			trimmed := m
			for estTokens+EstimateTokens(mustJSON(trimmed)) > maxTokens && len(trimmed.Body) > 20 {
				trimmed.Body = trimmed.Body[:len(trimmed.Body)/2] + "..."
			}
			selected = append(selected, trimmed)
			estTokens += EstimateTokens(mustJSON(trimmed))
			truncated = len(all) > 1
			break
		}
		selected = append(selected, m)
		estTokens += t
	}

	newCursor := cursor
	if len(selected) > 0 {
		newCursor = selected[len(selected)-1].Seq
	} else if !truncated && headSeq > newCursor {
		newCursor = headSeq
	}
	if norm != "" && newCursor > cursor {
		_, _ = s.db.Exec(`UPDATE agent_presence SET last_read_seq = MAX(last_read_seq, ?), last_activity_ms = ? WHERE handle = ?`, newCursor, s.nowMs(), norm)
	}

	unreadRemaining := len(all) - len(selected)
	if unreadRemaining < 0 {
		unreadRemaining = 0
	}
	if estTokens > maxTokens {
		estTokens = maxTokens
	}
	return protocol.BoardDeltaPayload{
		Handle:          norm,
		SinceSeq:        cursor,
		HeadSeq:         headSeq,
		Messages:        selected,
		UnreadRemaining: unreadRemaining,
		EstimatedTokens: estTokens,
		Truncated:       truncated,
	}, nil
}

func (s *Store) RecentBoardMessages(limit int) ([]protocol.BoardMessage, error) {
	if limit <= 0 {
		limit = 30
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	rows, err := s.db.Query(`SELECT seq, sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms FROM (SELECT * FROM board_messages ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.BoardMessage
	for rows.Next() {
		m, err := scanBoardMessage(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, m)
	}
	if list == nil {
		list = []protocol.BoardMessage{}
	}
	return list, nil
}

func scanBoardMessage(rows *sql.Rows) (protocol.BoardMessage, error) {
	var m protocol.BoardMessage
	var sprintID sql.NullString
	var mJSON, rJSON string
	if err := rows.Scan(&m.Seq, &sprintID, &m.ThreadID, &m.AuthorHandle, &mJSON, &m.Kind, &m.Summary, &m.Body, &rJSON, &m.CreatedAtMs); err != nil {
		return m, err
	}
	if sprintID.Valid && sprintID.String != "" {
		v := sprintID.String
		m.SprintID = &v
	}
	_ = json.Unmarshal([]byte(mJSON), &m.Mentions)
	if m.Mentions == nil {
		m.Mentions = []string{}
	}
	if rJSON != "" && rJSON != "{}" {
		_ = json.Unmarshal([]byte(rJSON), &m.Refs)
	}
	m.Scrubbed = true
	return m, nil
}

func messageMentions(m protocol.BoardMessage, handle string) bool {
	for _, men := range m.Mentions {
		if strings.EqualFold(men, handle) || strings.EqualFold(men, protocol.HandleAll) {
			return true
		}
	}
	return false
}

// --- Zero-Token Parked Waiter Registry ---

func (s *Store) ParkAgent(ctx context.Context, handle string, waitForTags []string, timeout time.Duration) (WakeEvent, error) {
	norm := protocol.NormalizeHandle(handle)
	if norm == "" {
		return WakeEvent{}, errors.New("lease: handle is required to park")
	}
	if timeout <= 0 {
		timeout = 600 * time.Second
	}

	tagSet := map[string]struct{}{
		strings.ToLower(norm):              {},
		strings.ToLower(protocol.HandleAll): {},
	}
	cleanTags := make([]string, 0, len(waitForTags)+1)
	seenTag := map[string]struct{}{}
	for _, t := range waitForTags {
		t = strings.TrimSpace(t)
		if t == "" {
			continue
		}
		low := strings.ToLower(t)
		tagSet[low] = struct{}{}
		if _, ok := seenTag[low]; !ok {
			seenTag[low] = struct{}{}
			cleanTags = append(cleanTags, t)
		}
	}
	if len(cleanTags) == 0 {
		cleanTags = []string{norm}
	}

	parkedAt := s.nowMs()

	s.mu.Lock()
	var lastSeq int64
	_ = s.db.QueryRow(`SELECT COALESCE(last_read_seq, 0) FROM agent_presence WHERE handle = ?`, norm).Scan(&lastSeq)

	// Immediately check unread messages after cursor so we never miss a pre-park race.
	rows, err := s.db.Query(`SELECT seq, sprint_id, thread_id, author_handle, mentions_json, kind, summary, body, refs_json, created_at_ms FROM board_messages WHERE seq > ? ORDER BY seq ASC`, lastSeq)
	if err == nil {
		var matched []protocol.BoardMessage
		var wokeTag string
		for rows.Next() {
			m, scanErr := scanBoardMessage(rows)
			if scanErr != nil {
				continue
			}
			if strings.EqualFold(m.AuthorHandle, norm) {
				continue
			}
			if tag := matchMessageToTags(m, norm, tagSet); tag != "" {
				if wokeTag == "" {
					wokeTag = tag
				}
				matched = append(matched, m)
			}
		}
		rows.Close()
		if len(matched) > 0 {
			capped, est := capBoardMessages(matched, MaxBoardDeltaTokens)
			maxSeq := capped[len(capped)-1].Seq
			headSeq := s.headBoardSeqLocked()
			_, _ = s.db.Exec(`UPDATE agent_presence SET state = ?, waiting_on = '[]', last_read_seq = MAX(last_read_seq, ?), last_activity_ms = ? WHERE handle = ?`,
				protocol.PresenceActive, maxSeq, s.nowMs(), norm)
			s.mu.Unlock()
			return WakeEvent{
				MatchedTag:       wokeTag,
				TriggerSeq:       maxSeq,
				HeadSeq:          headSeq,
				Delta:            capped,
				EstimatedTokens:  est,
				ParkedDurationMs: 0,
			}, nil
		}
	}

	w := &parkedWaiter{
		handle:      norm,
		tags:        tagSet,
		ch:          make(chan WakeEvent, 1),
		parkedAtMs:  parkedAt,
		lastReadSeq: lastSeq,
	}
	s.waiters[norm] = w
	waitJSON, _ := json.Marshal(cleanTags)
	_, _ = s.db.Exec(`UPDATE agent_presence SET state = ?, waiting_on = ?, parked_since_ms = ?, last_activity_ms = ? WHERE handle = ?`,
		protocol.PresenceParkedWaiting, string(waitJSON), parkedAt, parkedAt, norm)
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.waiters[norm] == w {
			delete(s.waiters, norm)
		}
		dur := s.nowMs() - parkedAt
		if dur < 0 {
			dur = 0
		}
		_, _ = s.db.Exec(`UPDATE agent_presence SET state = ?, waiting_on = '[]', parked_since_ms = NULL, parked_ms = parked_ms + ?, last_activity_ms = ? WHERE handle = ? AND state = ?`,
			protocol.PresenceActive, dur, s.nowMs(), norm, protocol.PresenceParkedWaiting)
		s.mu.Unlock()
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case ev := <-w.ch:
		if ev.ParkedDurationMs == 0 {
			ev.ParkedDurationMs = maxInt64(0, s.nowMs()-parkedAt)
		}
		if ev.HeadSeq == 0 {
			ev.HeadSeq = s.HeadBoardSeq()
		}
		return ev, nil
	case <-timer.C:
		return WakeEvent{
			TimedOut:         true,
			HeadSeq:          s.HeadBoardSeq(),
			Delta:            []protocol.BoardMessage{},
			ParkedDurationMs: maxInt64(0, s.nowMs()-parkedAt),
		}, nil
	case <-ctx.Done():
		return WakeEvent{
			TimedOut:         true,
			HeadSeq:          s.HeadBoardSeq(),
			Delta:            []protocol.BoardMessage{},
			ParkedDurationMs: maxInt64(0, s.nowMs()-parkedAt),
		}, ctx.Err()
	}
}

func (s *Store) NotifyWake(handle string, ev WakeEvent) bool {
	norm := protocol.NormalizeHandle(handle)
	s.mu.Lock()
	defer s.mu.Unlock()
	w, ok := s.waiters[norm]
	if !ok {
		return false
	}
	if ev.Delta == nil {
		ev.Delta = []protocol.BoardMessage{}
	}
	if ev.HeadSeq == 0 {
		ev.HeadSeq = s.headBoardSeqLocked()
	}
	if ev.ParkedDurationMs == 0 {
		ev.ParkedDurationMs = maxInt64(0, s.nowMs()-w.parkedAtMs)
	}
	if ev.TriggerSeq > 0 {
		_, _ = s.db.Exec(`UPDATE agent_presence SET state = ?, waiting_on = '[]', parked_since_ms = NULL, parked_ms = parked_ms + ?, last_read_seq = MAX(last_read_seq, ?), last_activity_ms = ? WHERE handle = ?`,
			protocol.PresenceActive, ev.ParkedDurationMs, ev.TriggerSeq, s.nowMs(), norm)
	}
	delete(s.waiters, norm)
	select {
	case w.ch <- ev:
		return true
	default:
		return false
	}
}

func (s *Store) IsParked(handle string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.waiters[protocol.NormalizeHandle(handle)]
	return ok
}

func (s *Store) wakeMatchingParkersLocked(msg protocol.BoardMessage) []string {
	var woken []string
	headSeq := s.headBoardSeqLocked()
	for h, w := range s.waiters {
		if strings.EqualFold(msg.AuthorHandle, h) {
			continue
		}
		if tag := matchMessageToTags(msg, h, w.tags); tag != "" {
			dur := maxInt64(0, s.nowMs()-w.parkedAtMs)
			capped, est := capBoardMessages([]protocol.BoardMessage{msg}, MaxBoardDeltaTokens)
			_, _ = s.db.Exec(`UPDATE agent_presence SET state = ?, waiting_on = '[]', parked_since_ms = NULL, parked_ms = parked_ms + ?, last_read_seq = MAX(last_read_seq, ?), last_activity_ms = ? WHERE handle = ?`,
				protocol.PresenceActive, dur, msg.Seq, s.nowMs(), h)
			delete(s.waiters, h)
			woken = append(woken, h)
			select {
			case w.ch <- WakeEvent{
				MatchedTag:       tag,
				TriggerSeq:       msg.Seq,
				HeadSeq:          headSeq,
				Delta:            capped,
				EstimatedTokens:  est,
				ParkedDurationMs: dur,
			}:
			default:
			}
		}
	}
	sort.Strings(woken)
	return woken
}

func matchMessageToTags(msg protocol.BoardMessage, handle string, tags map[string]struct{}) string {
	for _, men := range msg.Mentions {
		low := strings.ToLower(strings.TrimSpace(men))
		if low == strings.ToLower(handle) || low == strings.ToLower(protocol.HandleAll) {
			return men
		}
		if _, ok := tags[low]; ok {
			return men
		}
	}
	if _, ok := tags[strings.ToLower(msg.Kind)]; ok {
		return msg.Kind
	}
	if _, ok := tags[strings.ToLower(msg.ThreadID)]; ok {
		return msg.ThreadID
	}
	for k, v := range msg.Refs {
		if _, ok := tags[strings.ToLower(k)]; ok {
			return k
		}
		if sv, ok := v.(string); ok {
			if _, ok2 := tags[strings.ToLower(sv)]; ok2 {
				return sv
			}
		}
	}
	return ""
}

func capBoardMessages(msgs []protocol.BoardMessage, maxTokens int) ([]protocol.BoardMessage, int) {
	if maxTokens <= 0 || maxTokens > MaxBoardDeltaTokens {
		maxTokens = MaxBoardDeltaTokens
	}
	selected := make([]protocol.BoardMessage, 0, len(msgs))
	est := 16
	for _, m := range msgs {
		t := EstimateTokens(mustJSON(m))
		if len(selected) > 0 && est+t > maxTokens {
			break
		}
		if est+t > maxTokens {
			trimmed := m
			for est+EstimateTokens(mustJSON(trimmed)) > maxTokens && len(trimmed.Body) > 20 {
				trimmed.Body = trimmed.Body[:len(trimmed.Body)/2] + "..."
			}
			selected = append(selected, trimmed)
			est += EstimateTokens(mustJSON(trimmed))
			break
		}
		selected = append(selected, m)
		est += t
	}
	if est > maxTokens {
		est = maxTokens
	}
	return selected, est
}

// --- Atomic Lease Acquisition, Release, Autonomous Yield, & Circular Wait Graph ---

type AcquireRequest struct {
	Handle     string
	DeviceID   string
	TaskID     *string
	Paths      []string
	Symbols    []string
	Intent     string
	TTLSeconds int
	LockType   string
}

type AcquireResult struct {
	Granted         bool
	Reason          string
	Leases          []protocol.LeaseRecord
	LeaseIDs        []string
	SymbolClaims    []protocol.SymbolClaimRecord
	Conflicts       []protocol.LeaseConflict
	ExpiresAtMs     int64
	SuggestedTaskID *string
	NegotiationHint string
}

func (s *Store) AcquireBatch(req AcquireRequest) (*AcquireResult, error) {
	if s.IsSwarmHalted() {
		return &AcquireResult{Granted: false, Reason: "SWARM_HALTED"}, nil
	}
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		return nil, errors.New("lease: handle is required")
	}
	if len(req.Paths) == 0 {
		return nil, errors.New("lease: at least one path is required")
	}
	if req.Intent == "" {
		req.Intent = "edit files"
	}
	ttlSec := req.TTLSeconds
	if ttlSec <= 0 {
		ttlSec = DefaultTTLSeconds
	}
	lockType := req.LockType
	if lockType == "" {
		lockType = "exclusive"
	}

	normPaths := make([]string, 0, len(req.Paths))
	seen := make(map[string]struct{}, len(req.Paths))
	for _, raw := range req.Paths {
		if strings.Contains(raw, "..") || filepath.IsAbs(raw) {
			return &AcquireResult{Granted: false, Reason: "INVALID_PATH"}, nil
		}
		p := config.NormalizeRepoPath(raw)
		if p == "" || strings.HasPrefix(p, "..") {
			return &AcquireResult{Granted: false, Reason: "INVALID_PATH"}, nil
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			normPaths = append(normPaths, p)
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowMs()
	expiresAt := now + int64(ttlSec)*1000

	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("lease: begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	_, _ = tx.Exec(`DELETE FROM leases WHERE expires_at_ms <= ?`, now)
	_, _ = tx.Exec(`DELETE FROM symbol_claims WHERE expires_at_ms <= ?`, now)

	var taskVal any
	if req.TaskID != nil {
		taskVal = *req.TaskID
	}

	var conflicts []protocol.LeaseConflict
	for _, p := range normPaths {
		var leaseID, holder, deviceID, intent, existingType string
		var existingExp int64
		err := tx.QueryRow(`SELECT lease_id, handle, device_id, intent, lock_type, expires_at_ms FROM leases WHERE path = ? AND expires_at_ms > ? AND state IN ('ACTIVE','RENEWED')`, p, now).
			Scan(&leaseID, &holder, &deviceID, &intent, &existingType, &existingExp)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return nil, err
		}
		if holder != handle && (lockType == "exclusive" || existingType == "exclusive") {
			eta := int(math.Ceil(float64(existingExp-now) / 1000.0))
			if eta < 0 {
				eta = 0
			}
			var holderFamily string
			_ = tx.QueryRow(`SELECT model_family FROM agent_presence WHERE handle = ?`, holder).Scan(&holderFamily)
			conflicts = append(conflicts, protocol.LeaseConflict{
				Path:              p,
				Holder:            holder,
				HolderDeviceID:    deviceID,
				HolderModelFamily: holderFamily,
				Intent:            intent,
				ETASec:            eta,
				ExpiresAtMs:       existingExp,
				LeaseID:           leaseID,
			})
			_, _ = tx.Exec(`INSERT INTO lease_waiters(waiter_handle, holder_handle, path, task_id, since_ms) VALUES(?,?,?,?,?)
				ON CONFLICT(waiter_handle, path) DO UPDATE SET holder_handle=excluded.holder_handle`,
				handle, holder, p, taskVal, now)
		}
	}

	if len(conflicts) > 0 {
		suggested := s.findSuggestedReadyTaskLocked(tx)
		_ = tx.Commit()
		hint := fmt.Sprintf("Post LEASE_NEGOTIATE mentioning %s on the shared board to request yield of %s.", conflicts[0].Holder, conflicts[0].Path)
		return &AcquireResult{
			Granted:         false,
			Reason:          "CONTENTION",
			Conflicts:       conflicts,
			SuggestedTaskID: suggested,
			NegotiationHint: hint,
		}, nil
	}

	var granted []protocol.LeaseRecord
	var leaseIDs []string

	for _, p := range normPaths {
		var existingID string
		var acquiredAt int64
		err := tx.QueryRow(`SELECT lease_id, acquired_at_ms FROM leases WHERE path = ? AND handle = ?`, p, handle).
			Scan(&existingID, &acquiredAt)

		var rec protocol.LeaseRecord
		if err == nil {
			rec = protocol.LeaseRecord{
				LeaseID:      existingID,
				Path:         p,
				Handle:       handle,
				DeviceID:     req.DeviceID,
				TaskID:       req.TaskID,
				Intent:       req.Intent,
				LockType:     lockType,
				State:        protocol.LeaseRenewed,
				AcquiredAtMs: acquiredAt,
				RenewedAtMs:  now,
				ExpiresAtMs:  expiresAt,
			}
			if _, err := tx.Exec(`UPDATE leases SET device_id=?, task_id=?, intent=?, lock_type=?, state=?, renewed_at_ms=?, expires_at_ms=? WHERE lease_id=?`,
				rec.DeviceID, taskVal, rec.Intent, rec.LockType, rec.State, rec.RenewedAtMs, rec.ExpiresAtMs, rec.LeaseID); err != nil {
				return nil, err
			}
		} else {
			rec = protocol.LeaseRecord{
				LeaseID:      protocol.NewID("ls"),
				Path:         p,
				Handle:       handle,
				DeviceID:     req.DeviceID,
				TaskID:       req.TaskID,
				Intent:       req.Intent,
				LockType:     lockType,
				State:        protocol.LeaseActive,
				AcquiredAtMs: now,
				RenewedAtMs:  now,
				ExpiresAtMs:  expiresAt,
			}
			if _, err := tx.Exec(`INSERT INTO leases(lease_id, path, handle, device_id, task_id, intent, lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
				rec.LeaseID, rec.Path, rec.Handle, rec.DeviceID, taskVal, rec.Intent, rec.LockType, rec.State, rec.AcquiredAtMs, rec.RenewedAtMs, rec.ExpiresAtMs); err != nil {
				return nil, err
			}
		}
		_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE waiter_handle = ? AND path = ?`, handle, p)
		granted = append(granted, rec)
		leaseIDs = append(leaseIDs, rec.LeaseID)
	}

	var symClaims []protocol.SymbolClaimRecord
	primaryPath := normPaths[0]
	for _, rawSym := range req.Symbols {
		rawSym = strings.TrimSpace(rawSym)
		if rawSym == "" {
			continue
		}
		filePath := primaryPath
		symName := rawSym
		if idx := strings.Index(rawSym, ":"); idx > 0 && idx+1 < len(rawSym) {
			filePath = config.NormalizeRepoPath(rawSym[:idx])
			symName = rawSym[idx+1:]
		}
		claim := protocol.SymbolClaimRecord{
			ClaimID:     protocol.NewID("sym"),
			FilePath:    filePath,
			SymbolName:  symName,
			SymbolKind:  "other",
			Handle:      handle,
			TaskID:      req.TaskID,
			ExpiresAtMs: expiresAt,
		}
		if _, err := tx.Exec(`INSERT INTO symbol_claims(claim_id, file_path, symbol_name, symbol_kind, handle, task_id, expires_at_ms) VALUES(?,?,?,?,?,?,?)
			ON CONFLICT(file_path, symbol_name, handle) DO UPDATE SET expires_at_ms=excluded.expires_at_ms, task_id=excluded.task_id`,
			claim.ClaimID, claim.FilePath, claim.SymbolName, claim.SymbolKind, claim.Handle, taskVal, claim.ExpiresAtMs); err != nil {
			return nil, err
		}
		symClaims = append(symClaims, claim)
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("lease: commit acquire: %w", err)
	}

	for pathKey, rec := range s.leaseCache {
		if rec.ExpiresAtMs <= now {
			delete(s.leaseCache, pathKey)
		}
	}
	for _, rec := range granted {
		s.leaseCache[rec.Path] = rec
	}

	return &AcquireResult{
		Granted:      true,
		Leases:       granted,
		LeaseIDs:     leaseIDs,
		SymbolClaims: symClaims,
		ExpiresAtMs:  expiresAt,
	}, nil
}

// YieldLease atomically transfers active lease(s) from fromHandle to toHandle,
// clears wait edges, and wakes toHandle if parked.
func (s *Store) YieldLease(fromHandle, toHandle string, paths []string, intent string, ttlSeconds int) ([]protocol.LeaseRecord, error) {
	fromNorm := protocol.NormalizeHandle(fromHandle)
	toNorm := protocol.NormalizeHandle(toHandle)
	if fromNorm == "" {
		return nil, errors.New("lease: fromHandle is required")
	}
	if len(paths) == 0 {
		return nil, errors.New("lease: at least one path is required to yield")
	}
	if ttlSeconds <= 0 {
		ttlSeconds = DefaultTTLSeconds
	}
	if intent == "" {
		intent = "yielded from " + fromNorm
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowMs()
	exp := now + int64(ttlSeconds)*1000

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var transferred []protocol.LeaseRecord
	for _, raw := range paths {
		p := config.NormalizeRepoPath(raw)
		if p == "" {
			continue
		}
		var existingID, holder string
		err := tx.QueryRow(`SELECT lease_id, handle FROM leases WHERE path = ? AND handle = ?`, p, fromNorm).Scan(&existingID, &holder)
		if err != nil {
			continue
		}
		_, _ = tx.Exec(`DELETE FROM leases WHERE lease_id = ?`, existingID)
		_, _ = tx.Exec(`DELETE FROM symbol_claims WHERE file_path = ? AND handle = ?`, p, fromNorm)
		_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE path = ? AND holder_handle = ?`, p, fromNorm)

		if toNorm != "" {
			rec := protocol.LeaseRecord{
				LeaseID:      protocol.NewID("ls"),
				Path:         p,
				Handle:       toNorm,
				Intent:       intent,
				LockType:     "exclusive",
				State:        protocol.LeaseActive,
				AcquiredAtMs: now,
				RenewedAtMs:  now,
				ExpiresAtMs:  exp,
			}
			if _, err := tx.Exec(`INSERT INTO leases(lease_id, path, handle, device_id, intent, lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`,
				rec.LeaseID, rec.Path, rec.Handle, "", rec.Intent, rec.LockType, rec.State, rec.AcquiredAtMs, rec.RenewedAtMs, rec.ExpiresAtMs); err != nil {
				return nil, err
			}
			transferred = append(transferred, rec)
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}

	for _, raw := range paths {
		p := config.NormalizeRepoPath(raw)
		if rec, ok := s.leaseCache[p]; ok && rec.Handle == fromNorm {
			delete(s.leaseCache, p)
		}
	}
	for _, rec := range transferred {
		s.leaseCache[rec.Path] = rec
	}

	if toNorm != "" && len(transferred) > 0 {
		if w, ok := s.waiters[toNorm]; ok {
			dur := maxInt64(0, s.nowMs()-w.parkedAtMs)
			delete(s.waiters, toNorm)
			select {
			case w.ch <- WakeEvent{
				MatchedTag:       "LEASE_YIELD",
				HeadSeq:          s.headBoardSeqLocked(),
				Delta:            []protocol.BoardMessage{},
				ParkedDurationMs: dur,
			}:
			default:
			}
		}
	}

	return transferred, nil
}

// CheckLease performs a sub-millisecond optimistic pre-check against the in-memory cache.
func (s *Store) CheckLease(handle, relPath string) protocol.IPCCheckLeaseResponse {
	start := time.Now()
	normPath := config.NormalizeRepoPath(relPath)
	normHandle := protocol.NormalizeHandle(handle)

	if s.IsSwarmHalted() {
		return protocol.IPCCheckLeaseResponse{
			OK:        true,
			Allowed:   false,
			Reason:    "SWARM_HALTED",
			ElapsedMs: float64(time.Since(start).Microseconds()) / 1000.0,
		}
	}

	s.mu.RLock()
	rec, held := s.leaseCache[normPath]
	now := s.nowMs()
	s.mu.RUnlock()

	elapsed := float64(time.Since(start).Microseconds()) / 1000.0
	if !held || rec.ExpiresAtMs <= now || (rec.State != protocol.LeaseActive && rec.State != protocol.LeaseRenewed) {
		return protocol.IPCCheckLeaseResponse{
			OK:        true,
			Allowed:   true,
			ElapsedMs: elapsed,
		}
	}
	if rec.Handle == normHandle || rec.LockType == "shared" {
		return protocol.IPCCheckLeaseResponse{
			OK:          true,
			Allowed:     true,
			Holder:      rec.Handle,
			Intent:      rec.Intent,
			LeaseID:     rec.LeaseID,
			ExpiresAtMs: rec.ExpiresAtMs,
			ElapsedMs:   elapsed,
		}
	}

	eta := int(math.Ceil(float64(rec.ExpiresAtMs-now) / 1000.0))
	if eta < 0 {
		eta = 0
	}
	return protocol.IPCCheckLeaseResponse{
		OK:              true,
		Allowed:         false,
		Reason:          "LEASE_CONFLICT",
		Holder:          rec.Handle,
		HolderDeviceID:  rec.DeviceID,
		Intent:          rec.Intent,
		LeaseID:         rec.LeaseID,
		ExpiresAtMs:     rec.ExpiresAtMs,
		ETASec:          eta,
		NegotiationHint: fmt.Sprintf("Post LEASE_NEGOTIATE mentioning %s on the shared board to request yield of %s.", rec.Handle, normPath),
		ElapsedMs:       elapsed,
	}
}

func (s *Store) RenewAgentLeases(handle string, ttlSeconds int) (renewedIDs []string, nextExpiresAtMs int64, err error) {
	norm := protocol.NormalizeHandle(handle)
	if ttlSeconds <= 0 {
		ttlSeconds = DefaultTTLSeconds
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowMs()
	newExp := now + int64(ttlSeconds)*1000

	tx, err := s.db.Begin()
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.Query(`SELECT lease_id, path FROM leases WHERE handle = ? AND expires_at_ms > ? AND state IN ('ACTIVE','RENEWED')`, norm, now)
	if err != nil {
		return nil, 0, err
	}
	var paths []string
	for rows.Next() {
		var id, p string
		if err := rows.Scan(&id, &p); err != nil {
			rows.Close()
			return nil, 0, err
		}
		renewedIDs = append(renewedIDs, id)
		paths = append(paths, p)
	}
	rows.Close()

	if len(renewedIDs) == 0 {
		return nil, 0, nil
	}

	if _, err := tx.Exec(`UPDATE leases SET state = ?, renewed_at_ms = ?, expires_at_ms = ? WHERE handle = ? AND expires_at_ms > ? AND state IN ('ACTIVE','RENEWED')`,
		protocol.LeaseRenewed, now, newExp, norm, now); err != nil {
		return nil, 0, err
	}
	if _, err := tx.Exec(`UPDATE symbol_claims SET expires_at_ms = ? WHERE handle = ? AND expires_at_ms > ?`, newExp, norm, now); err != nil {
		return nil, 0, err
	}
	if err := tx.Commit(); err != nil {
		return nil, 0, err
	}

	for _, p := range paths {
		if rec, ok := s.leaseCache[p]; ok && rec.Handle == norm {
			rec.State = protocol.LeaseRenewed
			rec.RenewedAtMs = now
			rec.ExpiresAtMs = newExp
			s.leaseCache[p] = rec
		}
	}
	return renewedIDs, newExp, nil
}

func (s *Store) Release(handle string, paths, leaseIDs []string, releaseAll bool) (releasedPaths, releasedIDs []string, remaining int, err error) {
	norm := protocol.NormalizeHandle(handle)
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, nil, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	normPaths := make(map[string]struct{}, len(paths))
	for _, p := range paths {
		normPaths[config.NormalizeRepoPath(p)] = struct{}{}
	}
	idSet := make(map[string]struct{}, len(leaseIDs))
	for _, id := range leaseIDs {
		idSet[id] = struct{}{}
	}

	rows, err := tx.Query(`SELECT lease_id, path FROM leases WHERE handle = ?`, norm)
	if err != nil {
		return nil, nil, 0, err
	}
	var toDelete []struct{ id, path string }
	for rows.Next() {
		var id, p string
		if err := rows.Scan(&id, &p); err != nil {
			rows.Close()
			return nil, nil, 0, err
		}
		_, matchPath := normPaths[p]
		_, matchID := idSet[id]
		if releaseAll || matchPath || matchID {
			toDelete = append(toDelete, struct{ id, path string }{id, p})
		}
	}
	rows.Close()

	for _, item := range toDelete {
		_, _ = tx.Exec(`DELETE FROM leases WHERE lease_id = ?`, item.id)
		_, _ = tx.Exec(`DELETE FROM symbol_claims WHERE file_path = ? AND handle = ?`, item.path, norm)
		_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE path = ? AND holder_handle = ?`, item.path, norm)
		releasedIDs = append(releasedIDs, item.id)
		releasedPaths = append(releasedPaths, item.path)
	}
	if releaseAll {
		_, _ = tx.Exec(`DELETE FROM symbol_claims WHERE handle = ?`, norm)
		_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE holder_handle = ?`, norm)
	}

	now := s.nowMs()
	if err := tx.QueryRow(`SELECT COUNT(*) FROM leases WHERE handle = ? AND expires_at_ms > ?`, norm, now).Scan(&remaining); err != nil {
		return nil, nil, 0, err
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, 0, err
	}

	for _, p := range releasedPaths {
		if rec, ok := s.leaseCache[p]; ok && rec.Handle == norm {
			delete(s.leaseCache, p)
		}
	}
	return releasedPaths, releasedIDs, remaining, nil
}

func (s *Store) ExpireByIDsOrPaths(leaseIDs, paths []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, id := range leaseIDs {
		_, _ = tx.Exec(`DELETE FROM leases WHERE lease_id = ?`, id)
	}
	for _, raw := range paths {
		p := config.NormalizeRepoPath(raw)
		_, _ = tx.Exec(`DELETE FROM leases WHERE path = ?`, p)
		_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE path = ?`, p)
		delete(s.leaseCache, p)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	idSet := map[string]struct{}{}
	for _, id := range leaseIDs {
		idSet[id] = struct{}{}
	}
	for p, rec := range s.leaseCache {
		if _, ok := idSet[rec.LeaseID]; ok {
			delete(s.leaseCache, p)
		}
	}
	return nil
}

func (s *Store) SweepExpired() ([]protocol.LeaseRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowMs()
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.Query(`SELECT lease_id, path, handle, device_id, task_id, intent, lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms FROM leases WHERE expires_at_ms <= ?`, now)
	if err != nil {
		return nil, err
	}
	var expired []protocol.LeaseRecord
	for rows.Next() {
		var rec protocol.LeaseRecord
		var taskID sql.NullString
		if err := rows.Scan(&rec.LeaseID, &rec.Path, &rec.Handle, &rec.DeviceID, &taskID, &rec.Intent, &rec.LockType, &rec.State, &rec.AcquiredAtMs, &rec.RenewedAtMs, &rec.ExpiresAtMs); err != nil {
			rows.Close()
			return nil, err
		}
		if taskID.Valid {
			v := taskID.String
			rec.TaskID = &v
		}
		rec.State = protocol.LeaseExpiredByAlarm
		expired = append(expired, rec)
	}
	rows.Close()

	if len(expired) > 0 {
		_, _ = tx.Exec(`DELETE FROM leases WHERE expires_at_ms <= ?`, now)
		for _, rec := range expired {
			_, _ = tx.Exec(`DELETE FROM lease_waiters WHERE path = ? AND holder_handle = ?`, rec.Path, rec.Handle)
		}
	}
	_, _ = tx.Exec(`DELETE FROM symbol_claims WHERE expires_at_ms <= ?`, now)
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	for _, rec := range expired {
		delete(s.leaseCache, rec.Path)
	}
	return expired, nil
}

func (s *Store) ListWaitGraph() ([]protocol.WaitGraphEdge, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rows, err := s.db.Query(`SELECT waiter_handle, holder_handle, path, task_id, since_ms FROM lease_waiters ORDER BY since_ms ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var edges []protocol.WaitGraphEdge
	for rows.Next() {
		var e protocol.WaitGraphEdge
		var tid sql.NullString
		if err := rows.Scan(&e.WaiterHandle, &e.HolderHandle, &e.Path, &tid, &e.SinceMs); err != nil {
			return nil, err
		}
		if tid.Valid {
			v := tid.String
			e.TaskID = &v
		}
		edges = append(edges, e)
	}
	if edges == nil {
		edges = []protocol.WaitGraphEdge{}
	}
	return edges, nil
}

func (s *Store) ActiveLeases(handle string) []protocol.LeaseRecord {
	norm := protocol.NormalizeHandle(handle)
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.nowMs()
	out := make([]protocol.LeaseRecord, 0, len(s.leaseCache))
	for _, rec := range s.leaseCache {
		if rec.ExpiresAtMs <= now {
			continue
		}
		if norm != "" && rec.Handle != norm {
			continue
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func (s *Store) ActiveLeaseCount(handle string) int {
	return len(s.ActiveLeases(handle))
}

func (s *Store) ApplyRemoteLeases(leases []protocol.LeaseRecord, replaceAll bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if replaceAll {
		if _, err := tx.Exec(`DELETE FROM leases`); err != nil {
			return err
		}
	}
	for _, rec := range leases {
		rec.Path = config.NormalizeRepoPath(rec.Path)
		rec.Handle = protocol.NormalizeHandle(rec.Handle)
		var taskVal any
		if rec.TaskID != nil {
			taskVal = *rec.TaskID
		}
		if rec.RenewedAtMs == 0 {
			rec.RenewedAtMs = rec.AcquiredAtMs
		}
		if _, err := tx.Exec(`INSERT INTO leases(lease_id, path, handle, device_id, task_id, intent, lock_type, state, acquired_at_ms, renewed_at_ms, expires_at_ms)
			VALUES(?,?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(path) DO UPDATE SET lease_id=excluded.lease_id, handle=excluded.handle, device_id=excluded.device_id, task_id=excluded.task_id, intent=excluded.intent, lock_type=excluded.lock_type, state=excluded.state, renewed_at_ms=excluded.renewed_at_ms, expires_at_ms=excluded.expires_at_ms`,
			rec.LeaseID, rec.Path, rec.Handle, rec.DeviceID, taskVal, rec.Intent, rec.LockType, rec.State, rec.AcquiredAtMs, rec.RenewedAtMs, rec.ExpiresAtMs); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}

	if replaceAll {
		s.leaseCache = make(map[string]protocol.LeaseRecord, len(leases))
	}
	now := s.nowMs()
	for _, rec := range leases {
		rec.Path = config.NormalizeRepoPath(rec.Path)
		rec.Handle = protocol.NormalizeHandle(rec.Handle)
		if rec.ExpiresAtMs > now && (rec.State == protocol.LeaseActive || rec.State == protocol.LeaseRenewed) {
			s.leaseCache[rec.Path] = rec
		} else {
			delete(s.leaseCache, rec.Path)
		}
	}
	return nil
}

// --- Symbol Claims, Tasks, Conflict Matrix, RFCs, Gotchas, Sprint Meta ---

func (s *Store) UpsertSymbolClaims(claims []protocol.SymbolClaimRecord) error {
	if len(claims) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, c := range claims {
		var taskVal any
		if c.TaskID != nil {
			taskVal = *c.TaskID
		}
		if _, err := tx.Exec(`INSERT INTO symbol_claims(claim_id, file_path, symbol_name, symbol_kind, handle, task_id, expires_at_ms) VALUES(?,?,?,?,?,?,?)
			ON CONFLICT(file_path, symbol_name, handle) DO UPDATE SET symbol_kind=excluded.symbol_kind, task_id=excluded.task_id, expires_at_ms=excluded.expires_at_ms`,
			c.ClaimID, config.NormalizeRepoPath(c.FilePath), c.SymbolName, c.SymbolKind, protocol.NormalizeHandle(c.Handle), taskVal, c.ExpiresAtMs); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) ListSymbolClaims() ([]protocol.SymbolClaimRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := s.nowMs()
	rows, err := s.db.Query(`SELECT claim_id, file_path, symbol_name, symbol_kind, handle, task_id, expires_at_ms FROM symbol_claims WHERE expires_at_ms > ? ORDER BY file_path, symbol_name`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.SymbolClaimRecord
	for rows.Next() {
		var c protocol.SymbolClaimRecord
		var taskID sql.NullString
		if err := rows.Scan(&c.ClaimID, &c.FilePath, &c.SymbolName, &c.SymbolKind, &c.Handle, &taskID, &c.ExpiresAtMs); err != nil {
			return nil, err
		}
		if taskID.Valid {
			v := taskID.String
			c.TaskID = &v
		}
		list = append(list, c)
	}
	if list == nil {
		list = []protocol.SymbolClaimRecord{}
	}
	return list, nil
}

func (s *Store) UpsertTask(t protocol.TaskRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t.UpdatedAtMs == 0 {
		t.UpdatedAtMs = s.nowMs()
	}
	if t.Priority == 0 {
		t.Priority = 100
	}
	if t.CIStatus == "" {
		t.CIStatus = "pending"
	}
	if t.ReviewVerdict == "" {
		t.ReviewVerdict = "pending"
	}
	wsJSON, _ := json.Marshal(t.WriteScope)
	rcJSON, _ := json.Marshal(t.ReadOnlyContracts)
	depJSON, _ := json.Marshal(t.DependsOn)
	dodJSON, _ := json.Marshal(t.DefinitionOfDone)
	var assignee, reviewer, branch, prURL, prNum, claimedAt any
	if t.AssigneeHandle != nil {
		assignee = protocol.NormalizeHandle(*t.AssigneeHandle)
	}
	if t.ReviewerHandle != nil {
		reviewer = protocol.NormalizeHandle(*t.ReviewerHandle)
	}
	if t.Branch != nil {
		branch = *t.Branch
	}
	if t.PRNumber != nil {
		prNum = *t.PRNumber
	}
	if t.PRURL != nil {
		prURL = *t.PRURL
	}
	if t.ClaimedAtMs != nil {
		claimedAt = *t.ClaimedAtMs
	}
	_, err := s.db.Exec(`INSERT INTO active_tasks(task_id, sprint_id, title, description, category, story_points, priority, status, write_scope_json, read_only_contracts_json, depends_on_json, dod_json, assignee_handle, reviewer_handle, branch, pr_number, pr_url, ci_status, ci_failure_count, review_verdict, claimed_at_ms, updated_at_ms)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(task_id) DO UPDATE SET sprint_id=excluded.sprint_id, title=excluded.title, description=excluded.description, category=excluded.category, story_points=excluded.story_points, priority=excluded.priority, status=excluded.status, write_scope_json=excluded.write_scope_json, read_only_contracts_json=excluded.read_only_contracts_json, depends_on_json=excluded.depends_on_json, dod_json=excluded.dod_json, assignee_handle=excluded.assignee_handle, reviewer_handle=excluded.reviewer_handle, branch=excluded.branch, pr_number=excluded.pr_number, pr_url=excluded.pr_url, ci_status=excluded.ci_status, ci_failure_count=excluded.ci_failure_count, review_verdict=excluded.review_verdict, claimed_at_ms=COALESCE(excluded.claimed_at_ms, active_tasks.claimed_at_ms), updated_at_ms=excluded.updated_at_ms`,
		t.TaskID, t.SprintID, t.Title, t.Description, t.Category, t.StoryPoints, t.Priority, t.Status, string(wsJSON), string(rcJSON), string(depJSON), string(dodJSON), assignee, reviewer, branch, prNum, prURL, t.CIStatus, t.CIFailureCount, t.ReviewVerdict, claimedAt, t.UpdatedAtMs)
	return err
}

func (s *Store) ListTasks() ([]protocol.TaskRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rows, err := s.db.Query(`SELECT task_id, sprint_id, title, description, category, story_points, priority, status, write_scope_json, read_only_contracts_json, depends_on_json, dod_json, assignee_handle, reviewer_handle, branch, pr_number, pr_url, ci_status, ci_failure_count, review_verdict, claimed_at_ms, updated_at_ms FROM active_tasks ORDER BY priority ASC, task_id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.TaskRecord
	for rows.Next() {
		var t protocol.TaskRecord
		var wsJSON, rcJSON, depJSON, dodJSON string
		var assignee, reviewer, branch, prURL sql.NullString
		var prNum, claimedAt sql.NullInt64
		if err := rows.Scan(&t.TaskID, &t.SprintID, &t.Title, &t.Description, &t.Category, &t.StoryPoints, &t.Priority, &t.Status, &wsJSON, &rcJSON, &depJSON, &dodJSON, &assignee, &reviewer, &branch, &prNum, &prURL, &t.CIStatus, &t.CIFailureCount, &t.ReviewVerdict, &claimedAt, &t.UpdatedAtMs); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(wsJSON), &t.WriteScope)
		_ = json.Unmarshal([]byte(rcJSON), &t.ReadOnlyContracts)
		_ = json.Unmarshal([]byte(depJSON), &t.DependsOn)
		_ = json.Unmarshal([]byte(dodJSON), &t.DefinitionOfDone)
		if t.WriteScope == nil {
			t.WriteScope = []string{}
		}
		if t.DependsOn == nil {
			t.DependsOn = []string{}
		}
		if assignee.Valid {
			v := assignee.String
			t.AssigneeHandle = &v
		}
		if reviewer.Valid {
			v := reviewer.String
			t.ReviewerHandle = &v
		}
		if branch.Valid {
			v := branch.String
			t.Branch = &v
		}
		if prNum.Valid {
			v := int(prNum.Int64)
			t.PRNumber = &v
		}
		if prURL.Valid {
			v := prURL.String
			t.PRURL = &v
		}
		if claimedAt.Valid {
			v := claimedAt.Int64
			t.ClaimedAtMs = &v
		}
		list = append(list, t)
	}
	if list == nil {
		list = []protocol.TaskRecord{}
	}
	return list, nil
}

func (s *Store) GetTask(taskID string) (*protocol.TaskRecord, error) {
	tasks, err := s.ListTasks()
	if err != nil {
		return nil, err
	}
	for _, t := range tasks {
		if t.TaskID == taskID {
			cp := t
			return &cp, nil
		}
	}
	return nil, nil
}

func (s *Store) ClaimNextReadyTask(handle, explicitTaskID string) (*protocol.TaskRecord, []string, error) {
	if s.IsSwarmHalted() {
		return nil, nil, errors.New("SWARM_HALTED")
	}
	norm := protocol.NormalizeHandle(handle)
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback() }()

	inProgRows, err := tx.Query(`SELECT write_scope_json, assignee_handle FROM active_tasks WHERE status = 'in_progress'`)
	if err != nil {
		return nil, nil, err
	}
	var occupiedScopes []string
	for inProgRows.Next() {
		var wsJSON string
		var assignee sql.NullString
		if err := inProgRows.Scan(&wsJSON, &assignee); err != nil {
			inProgRows.Close()
			return nil, nil, err
		}
		if assignee.Valid && assignee.String == norm {
			continue
		}
		var sc []string
		_ = json.Unmarshal([]byte(wsJSON), &sc)
		occupiedScopes = append(occupiedScopes, sc...)
	}
	inProgRows.Close()

	rows, err := tx.Query(`SELECT task_id, sprint_id, title, description, category, story_points, priority, status, write_scope_json, read_only_contracts_json, depends_on_json, dod_json FROM active_tasks WHERE status = 'ready' ORDER BY priority ASC, story_points DESC, task_id ASC`)
	if err != nil {
		return nil, nil, err
	}
	var candidates []protocol.TaskRecord
	for rows.Next() {
		var t protocol.TaskRecord
		var wsJSON, rcJSON, depJSON, dodJSON string
		if err := rows.Scan(&t.TaskID, &t.SprintID, &t.Title, &t.Description, &t.Category, &t.StoryPoints, &t.Priority, &t.Status, &wsJSON, &rcJSON, &depJSON, &dodJSON); err != nil {
			rows.Close()
			return nil, nil, err
		}
		_ = json.Unmarshal([]byte(wsJSON), &t.WriteScope)
		_ = json.Unmarshal([]byte(rcJSON), &t.ReadOnlyContracts)
		_ = json.Unmarshal([]byte(depJSON), &t.DependsOn)
		_ = json.Unmarshal([]byte(dodJSON), &t.DefinitionOfDone)
		candidates = append(candidates, t)
	}
	rows.Close()

	var chosen *protocol.TaskRecord
	var suggested []string
	for i := range candidates {
		c := &candidates[i]
		overlaps := scopesOverlap(c.WriteScope, occupiedScopes)
		if !overlaps {
			suggested = append(suggested, c.TaskID)
		}
		if explicitTaskID != "" {
			if c.TaskID == explicitTaskID && !overlaps {
				chosen = c
				break
			}
		} else if chosen == nil && !overlaps {
			chosen = c
		}
	}

	if chosen == nil {
		return nil, suggested, nil
	}

	now := s.nowMs()
	chosen.Status = "in_progress"
	chosen.AssigneeHandle = &norm
	chosen.ClaimedAtMs = &now
	chosen.UpdatedAtMs = now
	if _, err := tx.Exec(`UPDATE active_tasks SET status='in_progress', assignee_handle=?, claimed_at_ms=?, updated_at_ms=? WHERE task_id=?`, norm, now, now, chosen.TaskID); err != nil {
		return nil, nil, err
	}
	_, _ = tx.Exec(`UPDATE agent_presence SET active_task_id=?, state=?, last_activity_ms=? WHERE handle=?`, chosen.TaskID, protocol.PresenceActive, now, norm)
	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	return chosen, suggested, nil
}

func (s *Store) findSuggestedReadyTaskLocked(tx *sql.Tx) *string {
	rows, err := tx.Query(`SELECT task_id, write_scope_json FROM active_tasks WHERE status = 'ready' ORDER BY priority ASC, task_id ASC`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	now := s.nowMs()
	activePaths := make([]string, 0, len(s.leaseCache))
	for p, rec := range s.leaseCache {
		if rec.ExpiresAtMs > now {
			activePaths = append(activePaths, p)
		}
	}
	for rows.Next() {
		var tid, wsJSON string
		if err := rows.Scan(&tid, &wsJSON); err != nil {
			continue
		}
		var scope []string
		_ = json.Unmarshal([]byte(wsJSON), &scope)
		if !scopesOverlap(scope, activePaths) {
			return &tid
		}
	}
	return nil
}

func scopesOverlap(a, b []string) bool {
	for _, sa := range a {
		na := config.NormalizeRepoPath(sa)
		for _, sb := range b {
			nb := config.NormalizeRepoPath(sb)
			if na == nb || config.GlobMatch(na, nb) || config.GlobMatch(nb, na) {
				return true
			}
		}
	}
	return false
}

func (s *Store) UpsertConflictMatrix(entry protocol.ConflictMatrixEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	pathsJSON, _ := json.Marshal(entry.ConflictingPaths)
	hunksJSON, _ := json.Marshal(entry.HunkPreviews)
	var srcH, tgtH any
	if entry.SourceHandle != nil {
		srcH = protocol.NormalizeHandle(*entry.SourceHandle)
	}
	if entry.TargetHandle != nil {
		tgtH = protocol.NormalizeHandle(*entry.TargetHandle)
	}
	_, err := s.db.Exec(`INSERT INTO conflict_matrix(pair_key, source_ref, target_ref, source_handle, target_handle, status, conflicting_paths_json, hunk_previews_json, checked_at_ms)
		VALUES(?,?,?,?,?,?,?,?,?)
		ON CONFLICT(pair_key) DO UPDATE SET source_ref=excluded.source_ref, target_ref=excluded.target_ref, source_handle=excluded.source_handle, target_handle=excluded.target_handle, status=excluded.status, conflicting_paths_json=excluded.conflicting_paths_json, hunk_previews_json=excluded.hunk_previews_json, checked_at_ms=excluded.checked_at_ms`,
		entry.PairKey, entry.SourceRef, entry.TargetRef, srcH, tgtH, entry.Status, string(pathsJSON), string(hunksJSON), entry.CheckedAtMs)
	return err
}

func (s *Store) ListConflictMatrix() ([]protocol.ConflictMatrixEntry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rows, err := s.db.Query(`SELECT pair_key, source_ref, target_ref, source_handle, target_handle, status, conflicting_paths_json, hunk_previews_json, checked_at_ms FROM conflict_matrix ORDER BY checked_at_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.ConflictMatrixEntry
	for rows.Next() {
		var e protocol.ConflictMatrixEntry
		var srcH, tgtH sql.NullString
		var pathsJSON, hunksJSON string
		if err := rows.Scan(&e.PairKey, &e.SourceRef, &e.TargetRef, &srcH, &tgtH, &e.Status, &pathsJSON, &hunksJSON, &e.CheckedAtMs); err != nil {
			return nil, err
		}
		if srcH.Valid {
			v := srcH.String
			e.SourceHandle = &v
		}
		if tgtH.Valid {
			v := tgtH.String
			e.TargetHandle = &v
		}
		_ = json.Unmarshal([]byte(pathsJSON), &e.ConflictingPaths)
		_ = json.Unmarshal([]byte(hunksJSON), &e.HunkPreviews)
		if e.ConflictingPaths == nil {
			e.ConflictingPaths = []string{}
		}
		list = append(list, e)
	}
	if list == nil {
		list = []protocol.ConflictMatrixEntry{}
	}
	return list, nil
}

func (s *Store) UpsertGotcha(g protocol.GotchaRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if g.CreatedAtMs == 0 {
		g.CreatedAtMs = s.nowMs()
	}
	if g.Module == "" {
		g.Module = "general"
	}
	var sprintVal, boardSeqVal any
	if g.SprintID != nil {
		sprintVal = *g.SprintID
	}
	if g.BoardSeq != nil {
		boardSeqVal = *g.BoardSeq
	}
	scrubInt, encInt := 0, 0
	if g.Scrubbed {
		scrubInt = 1
	}
	if g.Encrypted {
		encInt = 1
	}
	_, err := s.db.Exec(`INSERT INTO gotchas_cache(gotcha_id, sprint_id, author_handle, scope_path, module, severity, discovery, board_seq, scrubbed, encrypted, created_at_ms)
		VALUES(?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(gotcha_id) DO UPDATE SET discovery=excluded.discovery, severity=excluded.severity`,
		g.GotchaID, sprintVal, protocol.NormalizeHandle(g.AuthorHandle), g.ScopePath, g.Module, g.Severity, g.Discovery, boardSeqVal, scrubInt, encInt, g.CreatedAtMs)
	return err
}

func (s *Store) ListGotchas(module string) ([]protocol.GotchaRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var rows *sql.Rows
	var err error
	if module == "" || module == "all" || module == "*" {
		rows, err = s.db.Query(`SELECT gotcha_id, sprint_id, author_handle, scope_path, module, severity, discovery, board_seq, scrubbed, encrypted, created_at_ms FROM gotchas_cache ORDER BY created_at_ms DESC LIMIT 200`)
	} else {
		rows, err = s.db.Query(`SELECT gotcha_id, sprint_id, author_handle, scope_path, module, severity, discovery, board_seq, scrubbed, encrypted, created_at_ms FROM gotchas_cache WHERE module = ? ORDER BY created_at_ms DESC LIMIT 200`, module)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []protocol.GotchaRecord
	for rows.Next() {
		var g protocol.GotchaRecord
		var sprintID sql.NullString
		var boardSeq sql.NullInt64
		var scrubInt, encInt int
		if err := rows.Scan(&g.GotchaID, &sprintID, &g.AuthorHandle, &g.ScopePath, &g.Module, &g.Severity, &g.Discovery, &boardSeq, &scrubInt, &encInt, &g.CreatedAtMs); err != nil {
			return nil, err
		}
		if sprintID.Valid {
			v := sprintID.String
			g.SprintID = &v
		}
		if boardSeq.Valid {
			v := boardSeq.Int64
			g.BoardSeq = &v
		}
		g.Scrubbed = scrubInt != 0
		g.Encrypted = encInt != 0
		list = append(list, g)
	}
	if list == nil {
		list = []protocol.GotchaRecord{}
	}
	return list, nil
}

func (s *Store) UpsertContractRFC(rfc protocol.ContractRFCRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	filesJSON, _ := json.Marshal(rfc.Files)
	forJSON, _ := json.Marshal(rfc.VotesFor)
	againstJSON, _ := json.Marshal(rfc.VotesAgainst)
	var sprintVal, shaVal any
	if rfc.SprintID != nil {
		sprintVal = *rfc.SprintID
	}
	if rfc.ContractBaseSHA != nil {
		shaVal = *rfc.ContractBaseSHA
	}
	if rfc.UpdatedAtMs == 0 {
		rfc.UpdatedAtMs = rfc.CreatedAtMs
	}
	if rfc.VotesRequired == 0 {
		rfc.VotesRequired = 2
	}
	_, err := s.db.Exec(`INSERT INTO contract_rfcs(rfc_id, sprint_id, proposer_handle, files_json, unified_diff, rationale, status, votes_for_json, votes_against_json, votes_required, contract_base_sha, created_at_ms, updated_at_ms)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(rfc_id) DO UPDATE SET status=excluded.status, votes_for_json=excluded.votes_for_json, votes_against_json=excluded.votes_against_json, contract_base_sha=excluded.contract_base_sha, updated_at_ms=excluded.updated_at_ms`,
		rfc.RFCID, sprintVal, protocol.NormalizeHandle(rfc.ProposerHandle), string(filesJSON), rfc.UnifiedDiff, rfc.Rationale, rfc.Status, string(forJSON), string(againstJSON), rfc.VotesRequired, shaVal, rfc.CreatedAtMs, rfc.UpdatedAtMs)
	return err
}

func (s *Store) SetMeta(key, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`INSERT INTO room_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value)
	return err
}

func (s *Store) GetMeta(key string) (string, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var val string
	if err := s.db.QueryRow(`SELECT value FROM room_meta WHERE key = ?`, key).Scan(&val); err != nil {
		return "", false
	}
	return val, true
}

func (s *Store) SetSprintSummary(sp *protocol.SprintSummary) error {
	if sp == nil {
		return nil
	}
	raw, err := json.Marshal(sp)
	if err != nil {
		return err
	}
	return s.SetMeta("sprint_summary", string(raw))
}

func (s *Store) GetSprintSummary() *protocol.SprintSummary {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.getSprintSummaryLocked()
}

func (s *Store) getSprintSummaryLocked() *protocol.SprintSummary {
	var raw string
	if err := s.db.QueryRow(`SELECT value FROM room_meta WHERE key = 'sprint_summary'`).Scan(&raw); err != nil || raw == "" {
		return nil
	}
	var sp protocol.SprintSummary
	if err := json.Unmarshal([]byte(raw), &sp); err != nil {
		return nil
	}
	return &sp
}

func (s *Store) ApplyRoomSnapshot(snap *protocol.RoomSnapshotPayload) error {
	if snap == nil {
		return nil
	}
	s.SetSwarmHalted(snap.SwarmHalted)
	if snap.Sprint != nil {
		if err := s.SetSprintSummary(snap.Sprint); err != nil {
			return err
		}
	}
	for _, p := range snap.AgentPresence {
		if err := s.UpsertPresence(p); err != nil {
			return err
		}
	}
	for _, m := range snap.BoardMessages {
		_, _, _ = s.PostBoardMessage(m)
	}
	if err := s.ApplyRemoteLeases(snap.Leases, true); err != nil {
		return err
	}
	if len(snap.SymbolClaims) > 0 {
		_ = s.UpsertSymbolClaims(snap.SymbolClaims)
	}
	for _, t := range snap.ActiveTasks {
		_ = s.UpsertTask(t)
	}
	for _, cm := range snap.ConflictMatrix {
		_ = s.UpsertConflictMatrix(cm)
	}
	for _, rfc := range snap.ActiveRFCs {
		_ = s.UpsertContractRFC(rfc)
	}
	return nil
}

// --- Background Loops: TTL Expiry Sweeper & Idle-Suppressed Heartbeat Loop ---

type HeartbeatCallback func(ctx context.Context, renewedLeaseIDs []string, nextExpiresAtMs int64)

func (s *Store) StartLoops(ctx context.Context, handle string, ttlSec, heartbeatSec int, onHeartbeat HeartbeatCallback, onExpired func([]protocol.LeaseRecord)) {
	if ttlSec <= 0 {
		ttlSec = DefaultTTLSeconds
	}
	if heartbeatSec <= 0 {
		heartbeatSec = DefaultHeartbeatSeconds
	}
	norm := protocol.NormalizeHandle(handle)

	go func() {
		ticker := time.NewTicker(DefaultSweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				expired, err := s.SweepExpired()
				if err == nil && len(expired) > 0 && onExpired != nil {
					onExpired(expired)
				}
			}
		}
	}()

	go func() {
		ticker := time.NewTicker(time.Duration(heartbeatSec) * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if norm == "" || s.ActiveLeaseCount(norm) == 0 || s.IsParked(norm) {
					continue
				}
				ids, nextExp, err := s.RenewAgentLeases(norm, ttlSec)
				if err == nil && len(ids) > 0 && onHeartbeat != nil {
					onHeartbeat(ctx, ids, nextExp)
				}
			}
		}
	}()
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
