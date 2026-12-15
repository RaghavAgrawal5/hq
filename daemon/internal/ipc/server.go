package ipc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meshhq/daemon/internal/ast"
	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
	"github.com/meshhq/daemon/internal/scrub"
)

// DaemonVersion is reported in IPC status responses.
const DaemonVersion = "2.0.0"

// EditHook is optionally invoked asynchronously when record-edit logs a modified file
// (to emit SYMBOL_CLAIM over WS and push a detached shadow WIP snapshot).
type EditHook func(ctx context.Context, handle, relPath, worktree string, symbols []ast.Symbol)

// Server serves sub-5ms NDJSON requests over a local Named Pipe (Windows) or Unix Domain Socket (Unix).
// V2 IPC ops: check-lease, record-edit, verify-commit, status, board-delta.
type Server struct {
	Endpoint      string
	RepoRoot      string
	Project       *config.ProjectConfig
	Store         *lease.Store
	Git           *gitops.Manager
	Scrubber      *scrub.Scrubber
	DefaultHandle string
	IsConnectedFn func() bool
	OnEdit        EditHook

	startedAt time.Time
	mu        sync.Mutex
	listener  net.Listener
	closed    bool
}

// NewServer constructs a local IPC Server bound to EndpointPath(repoHash).
func NewServer(repoHash, repoRoot string, proj *config.ProjectConfig, store *lease.Store, git *gitops.Manager) *Server {
	return &Server{
		Endpoint:  EndpointPath(repoHash),
		RepoRoot:  repoRoot,
		Project:   proj,
		Store:     store,
		Git:       git,
		Scrubber:  scrub.New(),
		startedAt: time.Now(),
	}
}

// Start opens the local Named Pipe / Unix Domain Socket and begins serving requests asynchronously.
func (s *Server) Start(ctx context.Context) error {
	ln, err := listenPlatform(s.Endpoint)
	if err != nil {
		return fmt.Errorf("ipc: listen %s: %w", s.Endpoint, err)
	}
	s.mu.Lock()
	s.listener = ln
	s.closed = false
	s.mu.Unlock()

	go func() {
		<-ctx.Done()
		_ = s.Close()
	}()

	go s.acceptLoop(ctx, ln)
	return nil
}

// Close shuts down the IPC listener and cleans up socket files.
func (s *Server) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	var err error
	if s.listener != nil {
		err = s.listener.Close()
	}
	cleanupPlatform(s.Endpoint)
	return err
}

func (s *Server) acceptLoop(ctx context.Context, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed || errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		go s.handleConn(ctx, conn)
	}
}

func (s *Server) handleConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	reader := bufio.NewReaderSize(conn, 64*1024)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return
	}
	line = []byte(strings.TrimSpace(string(line)))
	if len(line) == 0 {
		return
	}

	resp := s.dispatch(ctx, line)
	out, err := json.Marshal(resp)
	if err != nil {
		return
	}
	out = append(out, '\n')
	_, _ = conn.Write(out)
}

func (s *Server) dispatch(ctx context.Context, raw []byte) any {
	var header struct {
		Op string `json:"op"`
	}
	if err := json.Unmarshal(raw, &header); err != nil {
		return map[string]any{"ok": false, "error": "invalid json: " + err.Error()}
	}

	switch header.Op {
	case "check-lease":
		var req protocol.IPCCheckLeaseRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return protocol.IPCCheckLeaseResponse{OK: false, Allowed: false, Reason: "INVALID_ENVELOPE"}
		}
		return s.handleCheckLease(req)
	case "record-edit":
		var req protocol.IPCRecordEditRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return protocol.IPCRecordEditResponse{OK: false, Recorded: false}
		}
		return s.handleRecordEdit(ctx, req)
	case "verify-commit":
		var req protocol.IPCVerifyCommitRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return protocol.IPCVerifyCommitResponse{OK: false, Allowed: false, Violations: []protocol.IPCVerifyCommitViolation{}}
		}
		return s.handleVerifyCommit(ctx, req)
	case "status":
		var req protocol.IPCStatusRequest
		_ = json.Unmarshal(raw, &req)
		return s.handleStatus(ctx, req)
	case "board-delta":
		var req protocol.IPCBoardDeltaRequest
		_ = json.Unmarshal(raw, &req)
		return s.handleBoardDelta(req)
	default:
		return map[string]any{"ok": false, "error": "unknown ipc op: " + header.Op}
	}
}

func (s *Server) handleCheckLease(req protocol.IPCCheckLeaseRequest) protocol.IPCCheckLeaseResponse {
	start := time.Now()
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		handle = protocol.NormalizeHandle(s.DefaultHandle)
	}

	targets := make([]string, 0, 1+len(req.Paths))
	if req.Path != "" {
		targets = append(targets, req.Path)
	}
	targets = append(targets, req.Paths...)

	for _, p := range targets {
		wt := req.Worktree
		if wt == "" {
			wt = InferWorktreeRoot(s.RepoRoot, p, "")
		}
		rel := s.toRepoRelPath(p, wt)
		if rel == "" {
			continue
		}
		res := s.Store.CheckLease(handle, rel)
		if !res.Allowed {
			res.ElapsedMs = float64(time.Since(start).Microseconds()) / 1000.0
			res.UnreadBoardCount = s.Store.UnreadCount(handle)
			return res
		}
	}

	return protocol.IPCCheckLeaseResponse{
		OK:               true,
		Allowed:          true,
		ElapsedMs:        float64(time.Since(start).Microseconds()) / 1000.0,
		UnreadBoardCount: s.Store.UnreadCount(handle),
	}
}

func (s *Server) handleRecordEdit(ctx context.Context, req protocol.IPCRecordEditRequest) protocol.IPCRecordEditResponse {
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		handle = protocol.NormalizeHandle(s.DefaultHandle)
	}
	targets := make([]string, 0, 1+len(req.Paths))
	if req.Path != "" {
		targets = append(targets, req.Path)
	}
	targets = append(targets, req.Paths...)

	var extractedNames []string
	now := protocol.NowMs()
	ttlSec := lease.DefaultTTLSeconds
	if s.Project != nil && s.Project.LeasePolicy.TTLSeconds > 0 {
		ttlSec = s.Project.LeasePolicy.TTLSeconds
	}
	expMs := now + int64(ttlSec)*1000

	for _, rawPath := range targets {
		wt := req.Worktree
		if wt == "" {
			wt = InferWorktreeRoot(s.RepoRoot, rawPath, "")
		}
		rel := s.toRepoRelPath(rawPath, wt)
		absPath := rawPath
		if !filepath.IsAbs(absPath) {
			base := s.RepoRoot
			if wt != "" {
				base = wt
			}
			absPath = filepath.Join(base, filepath.FromSlash(rel))
		}
		syms, err := ast.ExtractFile(absPath)
		if err == nil && len(syms) > 0 {
			claims := make([]protocol.SymbolClaimRecord, 0, len(syms))
			for _, sym := range syms {
				qn := sym.QualifiedName()
				extractedNames = append(extractedNames, qn)
				claims = append(claims, protocol.SymbolClaimRecord{
					ClaimID:     protocol.NewID("sym"),
					FilePath:    rel,
					SymbolName:  qn,
					SymbolKind:  string(sym.Kind),
					Handle:      handle,
					ExpiresAtMs: expMs,
				})
			}
			_ = s.Store.UpsertSymbolClaims(claims)
			if s.OnEdit != nil {
				go s.OnEdit(ctx, handle, rel, wt, syms)
			}
		} else if s.OnEdit != nil {
			go s.OnEdit(ctx, handle, rel, wt, nil)
		}
	}

	return protocol.IPCRecordEditResponse{
		OK:               true,
		Recorded:         true,
		ShadowWIPQueued:  s.OnEdit != nil,
		SymbolsExtracted: extractedNames,
		UnreadBoardCount: s.Store.UnreadCount(handle),
	}
}

func (s *Server) handleVerifyCommit(ctx context.Context, req protocol.IPCVerifyCommitRequest) protocol.IPCVerifyCommitResponse {
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		handle = protocol.NormalizeHandle(s.DefaultHandle)
	}
	violations := make([]protocol.IPCVerifyCommitViolation, 0)

	staged := req.StagedFiles
	workDir := req.Worktree
	if workDir == "" {
		workDir = s.RepoRoot
	}
	if len(staged) == 0 && s.Git != nil {
		if files, err := s.Git.StagedFiles(ctx, workDir); err == nil {
			staged = files
		}
	}

	if s.Store.IsSwarmHalted() {
		violations = append(violations, protocol.IPCVerifyCommitViolation{
			Kind:   "SWARM_HALTED",
			Path:   ".",
			Detail: "Emergency circuit breaker MESHHQ_SWARM_HALT=true is active",
		})
	}

	for _, f := range staged {
		rel := s.toRepoRelPath(f, workDir)
		if rel == "" {
			continue
		}
		if s.Project != nil && s.Project.MatchesContractPath(rel) && os.Getenv("MESHHQ_ALLOW_CONTRACTS") != "1" {
			if sp := s.Store.GetSprintSummary(); sp != nil && sp.ContractsFrozen {
				violations = append(violations, protocol.IPCVerifyCommitViolation{
					Kind:   "CONTRACT_FILE_UNAPPROVED",
					Path:   rel,
					Detail: "Staged file matches frozen contract_paths; obtain 2-of-3 CONTRACT_RFC consensus before editing",
				})
			}
		}
		chk := s.Store.CheckLease(handle, rel)
		if !chk.Allowed && chk.Reason == "LEASE_CONFLICT" {
			violations = append(violations, protocol.IPCVerifyCommitViolation{
				Kind:   "LEASE_HELD_BY_OTHER",
				Path:   rel,
				Detail: fmt.Sprintf("Lease held by %s (%s). %s", chk.Holder, chk.Intent, chk.NegotiationHint),
				Holder: chk.Holder,
			})
		} else if chk.Holder == "" && s.Store.ActiveLeaseCount("") > 0 {
			violations = append(violations, protocol.IPCVerifyCommitViolation{
				Kind:   "UNLEASED_FILE",
				Path:   rel,
				Detail: "Staged file has no active lease owned by " + handle,
			})
		}
	}

	diffText := req.DiffPreview
	if diffText == "" && s.Git != nil {
		if d, err := s.Git.StagedDiff(ctx, workDir); err == nil {
			diffText = d
		}
	}
	if diffText != "" {
		sc := s.Scrubber
		if sc == nil {
			sc = scrub.Default
		}
		findings := sc.Scan(diffText)
		for _, find := range findings {
			violations = append(violations, protocol.IPCVerifyCommitViolation{
				Kind:   "SECRET_DETECTED",
				Path:   fmt.Sprintf("diff:line:%d", find.Line),
				Detail: fmt.Sprintf("Detected %s (%s)", find.Rule, find.MatchPrefix),
			})
		}
	}

	return protocol.IPCVerifyCommitResponse{
		OK:         true,
		Allowed:    len(violations) == 0,
		Violations: violations,
	}
}

func (s *Server) handleStatus(ctx context.Context, req protocol.IPCStatusRequest) protocol.IPCStatusResponse {
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		handle = protocol.NormalizeHandle(s.DefaultHandle)
	}
	repo := "local/workspace"
	if s.Project != nil && s.Project.Repo != "" {
		repo = s.Project.Repo
	}
	connected := false
	if s.IsConnectedFn != nil {
		connected = s.IsConnectedFn()
	}
	var wts []protocol.IPCWorktreeSummary
	if s.Git != nil {
		if list, err := s.Git.ListWorktrees(ctx); err == nil {
			for _, wt := range list {
				sl := filepath.ToSlash(wt.Path)
				if idx := strings.Index(sl, ".mesh/worktrees/"); idx >= 0 {
					tail := strings.TrimPrefix(sl[idx:], ".mesh/worktrees/")
					parts := strings.Split(tail, "/")
					var wtHandle, wtTask string
					if len(parts) >= 2 {
						wtHandle = protocol.NormalizeHandle(parts[0])
						wtTask = parts[1]
					} else {
						wtTask = filepath.Base(wt.Path)
					}
					wts = append(wts, protocol.IPCWorktreeSummary{
						Handle: wtHandle,
						TaskID: wtTask,
						Path:   wt.Path,
						Branch: wt.Branch,
					})
				}
			}
		}
	}
	if wts == nil {
		wts = []protocol.IPCWorktreeSummary{}
	}
	leases := s.Store.ActiveLeases("")
	if leases == nil {
		leases = []protocol.LeaseRecord{}
	}
	var role, state string
	var lastRead int64
	if p, _ := s.Store.GetPresence(handle); p != nil {
		role = p.Role
		state = p.State
		lastRead = p.LastReadSeq
	}
	return protocol.IPCStatusResponse{
		OK:            true,
		DaemonVersion: DaemonVersion,
		Repo:          repo,
		Connected:     connected,
		SwarmHalted:   s.Store.IsSwarmHalted(),
		Handle:        handle,
		Role:          role,
		State:         state,
		LastReadSeq:   lastRead,
		HeadSeq:       s.Store.HeadBoardSeq(),
		ActiveLeases:  leases,
		Worktrees:     wts,
		UptimeSec:     int64(time.Since(s.startedAt).Seconds()),
	}
}

func (s *Server) handleBoardDelta(req protocol.IPCBoardDeltaRequest) protocol.IPCBoardDeltaResponse {
	handle := protocol.NormalizeHandle(req.Handle)
	if handle == "" {
		handle = protocol.NormalizeHandle(s.DefaultHandle)
	}
	var sincePtr *int64
	if req.SinceSeq > 0 {
		v := req.SinceSeq
		sincePtr = &v
	}
	delta, err := s.Store.ReadBoardDelta(handle, sincePtr, req.FilterMentionsOnly, lease.MaxBoardDeltaTokens)
	if err != nil {
		return protocol.IPCBoardDeltaResponse{OK: false, Handle: handle, Messages: []protocol.BoardMessage{}}
	}
	return protocol.IPCBoardDeltaResponse{
		OK:              true,
		Handle:          handle,
		SinceSeq:        delta.SinceSeq,
		HeadSeq:         delta.HeadSeq,
		Messages:        delta.Messages,
		EstimatedTokens: delta.EstimatedTokens,
		Truncated:       delta.Truncated,
	}
}

func (s *Server) toRepoRelPath(p, worktree string) string {
	if p == "" {
		return ""
	}
	if filepath.IsAbs(p) {
		for _, base := range []string{worktree, s.RepoRoot} {
			if base == "" {
				continue
			}
			if rel, err := filepath.Rel(base, p); err == nil && !strings.HasPrefix(rel, "..") {
				return config.NormalizeRepoPath(rel)
			}
		}
	}
	return config.NormalizeRepoPath(p)
}

// InferWorktreeRoot resolves the worktree root directory for a file path or cwd when
// --worktree is omitted. It prefers `.mesh/worktrees/<handle>/<task_id>` (V2) or
// `.mesh/worktrees/<task_id>` (legacy), and also detects arbitrary Git worktrees via
// their `.git` regular file pointer.
func InferWorktreeRoot(repoRoot, targetPath, cwd string) string {
	candidates := make([]string, 0, 2)
	if tp := strings.TrimSpace(targetPath); tp != "" {
		p := tp
		if !filepath.IsAbs(p) {
			if cwd != "" {
				p = filepath.Join(cwd, p)
			} else if repoRoot != "" {
				p = filepath.Join(repoRoot, p)
			}
		}
		candidates = append(candidates, p)
	}
	if cw := strings.TrimSpace(cwd); cw != "" {
		candidates = append(candidates, cw)
	}

	cleanRepo := ""
	if repoRoot != "" {
		if abs, err := filepath.Abs(repoRoot); err == nil {
			cleanRepo = filepath.Clean(abs)
		} else {
			cleanRepo = filepath.Clean(repoRoot)
		}
	}

	for _, cand := range candidates {
		absCand, err := filepath.Abs(cand)
		if err != nil {
			absCand = filepath.Clean(cand)
		}
		if wt := extractMeshWorktreeRoot(absCand); wt != "" {
			return wt
		}
		dir := absCand
		if info, err := os.Stat(dir); err == nil {
			if !info.IsDir() {
				dir = filepath.Dir(dir)
			}
		} else {
			dir = filepath.Dir(dir)
		}
		for {
			if cleanRepo != "" && strings.EqualFold(filepath.Clean(dir), cleanRepo) {
				break
			}
			if gi, err := os.Stat(filepath.Join(dir, ".git")); err == nil && !gi.IsDir() {
				return dir
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return ""
}

func extractMeshWorktreeRoot(absPath string) string {
	sl := filepath.ToSlash(filepath.Clean(absPath))
	const marker = "/.mesh/worktrees/"
	idx := strings.Index(strings.ToLower(sl), marker)
	if idx < 0 {
		return ""
	}
	prefix := sl[:idx]
	rest := strings.Trim(sl[idx+len(marker):], "/")
	if rest == "" {
		return ""
	}
	segs := strings.Split(rest, "/")

	if len(segs) >= 2 {
		cand2 := filepath.FromSlash(prefix + "/.mesh/worktrees/" + segs[0] + "/" + segs[1])
		if _, err := os.Stat(filepath.Join(cand2, ".git")); err == nil {
			return cand2
		}
	}
	if len(segs) >= 1 {
		cand1 := filepath.FromSlash(prefix + "/.mesh/worktrees/" + segs[0])
		if _, err := os.Stat(filepath.Join(cand1, ".git")); err == nil {
			return cand1
		}
	}
	if len(segs) >= 2 {
		h := strings.ToLower(segs[0])
		cand2 := filepath.FromSlash(prefix + "/.mesh/worktrees/" + segs[0] + "/" + segs[1])
		if h == "builder-a" || h == "builder-b" || h == "verifier" || strings.HasPrefix(h, "agent-") {
			return cand2
		}
		if fi, err := os.Stat(cand2); err == nil && fi.IsDir() {
			return cand2
		}
	}
	return filepath.FromSlash(prefix + "/.mesh/worktrees/" + segs[0])
}

// --- Local IPC Client ---

type Client struct {
	Endpoint string
}

func NewClient(repoHash string) *Client {
	return &Client{Endpoint: EndpointPath(repoHash)}
}

func (c *Client) RoundTrip(ctx context.Context, req any, respOut any) error {
	conn, err := dialPlatform(ctx, c.Endpoint)
	if err != nil {
		return fmt.Errorf("ipc: dial %s: %w", c.Endpoint, err)
	}
	defer conn.Close()

	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	} else {
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	}

	payload, err := json.Marshal(req)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	if _, err := conn.Write(payload); err != nil {
		return fmt.Errorf("ipc: write: %w", err)
	}

	reader := bufio.NewReader(conn)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("ipc: read: %w", err)
	}
	if err := json.Unmarshal(line, respOut); err != nil {
		return fmt.Errorf("ipc: decode response: %w", err)
	}
	return nil
}

func (c *Client) CheckLease(ctx context.Context, req protocol.IPCCheckLeaseRequest) (*protocol.IPCCheckLeaseResponse, error) {
	req.Op = "check-lease"
	var resp protocol.IPCCheckLeaseResponse
	if err := c.RoundTrip(ctx, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) RecordEdit(ctx context.Context, req protocol.IPCRecordEditRequest) (*protocol.IPCRecordEditResponse, error) {
	req.Op = "record-edit"
	var resp protocol.IPCRecordEditResponse
	if err := c.RoundTrip(ctx, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) VerifyCommit(ctx context.Context, req protocol.IPCVerifyCommitRequest) (*protocol.IPCVerifyCommitResponse, error) {
	req.Op = "verify-commit"
	var resp protocol.IPCVerifyCommitResponse
	if err := c.RoundTrip(ctx, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) Status(ctx context.Context, handle string) (*protocol.IPCStatusResponse, error) {
	var resp protocol.IPCStatusResponse
	if err := c.RoundTrip(ctx, protocol.IPCStatusRequest{Op: "status", Handle: handle}, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) BoardDelta(ctx context.Context, req protocol.IPCBoardDeltaRequest) (*protocol.IPCBoardDeltaResponse, error) {
	req.Op = "board-delta"
	var resp protocol.IPCBoardDeltaResponse
	if err := c.RoundTrip(ctx, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
