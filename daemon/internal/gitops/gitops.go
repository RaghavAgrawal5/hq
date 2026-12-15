package gitops

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/meshhq/daemon/internal/scrub"
)

const (
	// MinGitMajor / MinGitMinor is the minimum Git version required for `git merge-tree --write-tree`.
	MinGitMajor = 2
	MinGitMinor = 38

	// ContextRefName is the Git ref where compacted sprint context & gotchas live.
	ContextRefName = "refs/mesh/context"
	// WIPRefPrefix is the Git ref namespace for shadow WIP snapshots.
	WIPRefPrefix = "refs/mesh/wip/"
)

// Manager encapsulates all Git operations rooted at a repository.
type Manager struct {
	RepoRoot string
	Scrubber *scrub.Scrubber
}

// NewManager creates a Git Manager for the given repository root.
func NewManager(repoRoot string) *Manager {
	abs, err := filepath.Abs(repoRoot)
	if err == nil {
		repoRoot = abs
	}
	return &Manager{
		RepoRoot: repoRoot,
		Scrubber: scrub.New(),
	}
}

// RepoHash returns a deterministic 12-hex-character identifier for a repository root path,
// suitable for Unix socket and Windows Named Pipe names.
func RepoHash(repoRoot string) string {
	abs, err := filepath.Abs(repoRoot)
	if err != nil {
		abs = repoRoot
	}
	cleaned := filepath.Clean(abs)
	if runtime.GOOS == "windows" {
		cleaned = strings.ToLower(cleaned)
	}
	sum := sha256.Sum256([]byte(cleaned))
	return hex.EncodeToString(sum[:6])
}

// RepoSlugHash computes the canonical IPC repo_hash per CONTRACT_NOTES.md Section 1:
// sha256(lowercase(repo_slug))[:12], falling back to RepoHash(repoRoot) if slug is empty.
func RepoSlugHash(repoSlug, repoRoot string) string {
	slug := strings.ToLower(strings.TrimSpace(repoSlug))
	if slug != "" {
		sum := sha256.Sum256([]byte(slug))
		return hex.EncodeToString(sum[:6])
	}
	return RepoHash(repoRoot)
}

var gitVersionRe = regexp.MustCompile(`git version (\d+)\.(\d+)(?:\.(\d+))?`)

// CheckGitVersion verifies that `git` is installed and >= 2.38.
func CheckGitVersion(ctx context.Context) (string, error) {
	out, _, err := runGit(ctx, "", nil, "--version")
	if err != nil {
		return "", fmt.Errorf("gitops: git not available: %w", err)
	}
	ver := strings.TrimSpace(out)
	m := gitVersionRe.FindStringSubmatch(ver)
	if m == nil {
		return ver, fmt.Errorf("gitops: unable to parse git version %q", ver)
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	if major < MinGitMajor || (major == MinGitMajor && minor < MinGitMinor) {
		return ver, fmt.Errorf("gitops: git >= %d.%d required, found %s", MinGitMajor, MinGitMinor, ver)
	}
	return ver, nil
}

// WorktreeInfo describes an existing Git worktree.
type WorktreeInfo struct {
	Path   string `json:"path"`
	Head   string `json:"head"`
	Branch string `json:"branch"`
	Bare   bool   `json:"bare"`
}

var slugBadRe = regexp.MustCompile(`[^a-z0-9]+`)

// SanitizeSlug turns a free-form title into a safe Git branch slug.
func SanitizeSlug(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = slugBadRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 36 {
		s = strings.TrimRight(s[:36], "-")
	}
	if s == "" {
		return "work"
	}
	return s
}

func sanitizeRefToken(s string) string {
	s = strings.TrimSpace(s)
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' {
			out = append(out, c)
		} else {
			out = append(out, '-')
		}
	}
	res := strings.Trim(string(out), "-.")
	if res == "" {
		return "unknown"
	}
	return res
}

// CreateWorktree provisions an isolated worktree at `.mesh/worktrees/{handle}/{task_id}` on branch
// `agent/{handle}/{task_id}-{slug}` starting at baseRef (defaults to HEAD).
// If the worktree already exists and is registered, it returns its info idempotently.
func (m *Manager) CreateWorktree(ctx context.Context, handle, taskID, slug, baseRef string) (*WorktreeInfo, error) {
	safeHandle := sanitizeRefToken(strings.TrimPrefix(handle, "@"))
	safeTask := sanitizeRefToken(taskID)
	safeSlug := SanitizeSlug(slug)
	if baseRef == "" {
		baseRef = "HEAD"
	}

	wtRel := filepath.Join(".mesh", "worktrees", safeHandle, safeTask)
	wtAbs := filepath.Join(m.RepoRoot, wtRel)
	branch := fmt.Sprintf("agent/%s/%s-%s", safeHandle, safeTask, safeSlug)

	// Check if worktree already exists and is valid.
	existing, err := m.ListWorktrees(ctx)
	if err == nil {
		normTarget := normalizePathForCompare(wtAbs)
		for _, wt := range existing {
			if normalizePathForCompare(wt.Path) == normTarget {
				return &wt, nil
			}
		}
	}

	if err := os.MkdirAll(filepath.Dir(wtAbs), 0o755); err != nil {
		return nil, fmt.Errorf("gitops: mkdir worktree parent: %w", err)
	}

	// If branch already exists (e.g. re-attaching after crash), attach it without -b.
	_, _, branchErr := runGit(ctx, m.RepoRoot, nil, "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
	var args []string
	if branchErr == nil {
		args = []string{"worktree", "add", wtAbs, branch}
	} else {
		args = []string{"worktree", "add", "-b", branch, wtAbs, baseRef}
	}

	if _, stderr, err := runGit(ctx, m.RepoRoot, nil, args...); err != nil {
		return nil, fmt.Errorf("gitops: worktree add failed: %w (%s)", err, strings.TrimSpace(stderr))
	}

	head, _ := m.HeadSHA(ctx, wtAbs)
	return &WorktreeInfo{
		Path:   wtAbs,
		Head:   head,
		Branch: branch,
	}, nil
}

// ListWorktrees parses `git worktree list --porcelain`.
// HideFromCommits keeps a file the daemon writes into a worktree (the task-scoped AGENTS.md)
// out of the agent's commits. Tracked at the branch: skip-worktree in that worktree's own
// index, so the repo's real copy is never rewritten on merge. Untracked: an entry in the
// shared info/exclude.
// ponytail: info/exclude is repo-wide, so an untracked root copy in the main checkout is
// ignored by `git add -A` too; per-worktree excludes need extensions.worktreeConfig.
func (m *Manager) HideFromCommits(ctx context.Context, worktreeDir, rel string) error {
	if _, _, err := runGit(ctx, worktreeDir, nil, "ls-files", "--error-unmatch", "--", rel); err == nil {
		_, stderr, err := runGit(ctx, worktreeDir, nil, "update-index", "--skip-worktree", "--", rel)
		if err != nil {
			return fmt.Errorf("gitops: skip-worktree %s: %v: %s", rel, err, strings.TrimSpace(stderr))
		}
		return nil
	}
	common, _, err := runGit(ctx, worktreeDir, nil, "rev-parse", "--git-common-dir")
	if err != nil {
		return fmt.Errorf("gitops: locate common git dir: %w", err)
	}
	common = strings.TrimSpace(common)
	if !filepath.IsAbs(common) {
		common = filepath.Join(worktreeDir, common)
	}
	excludePath := filepath.Join(common, "info", "exclude")
	pattern := "/" + filepath.ToSlash(rel)
	existing, _ := os.ReadFile(excludePath)
	for _, line := range strings.Split(string(existing), "\n") {
		if strings.TrimSpace(line) == pattern {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(excludePath), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(excludePath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = fmt.Fprintf(f, "\n# mesh-daemon: task-scoped file written into agent worktrees\n%s\n", pattern)
	return err
}

func (m *Manager) ListWorktrees(ctx context.Context) ([]WorktreeInfo, error) {
	out, stderr, err := runGit(ctx, m.RepoRoot, nil, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("gitops: worktree list: %w (%s)", err, strings.TrimSpace(stderr))
	}
	var list []WorktreeInfo
	var cur *WorktreeInfo
	scanner := bufio.NewScanner(strings.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			if cur != nil {
				list = append(list, *cur)
				cur = nil
			}
			continue
		}
		if strings.HasPrefix(line, "worktree ") {
			if cur != nil {
				list = append(list, *cur)
			}
			cur = &WorktreeInfo{Path: strings.TrimPrefix(line, "worktree ")}
		} else if cur != nil {
			switch {
			case strings.HasPrefix(line, "HEAD "):
				cur.Head = strings.TrimPrefix(line, "HEAD ")
			case strings.HasPrefix(line, "branch "):
				ref := strings.TrimPrefix(line, "branch ")
				cur.Branch = strings.TrimPrefix(ref, "refs/heads/")
			case line == "bare":
				cur.Bare = true
			}
		}
	}
	if cur != nil {
		list = append(list, *cur)
	}
	return list, nil
}

// RemoveWorktree removes `.mesh/worktrees/{handle}/{task_id}` (or legacy `.mesh/worktrees/{task_id}`) and prunes.
func (m *Manager) RemoveWorktree(ctx context.Context, handle, taskID string, force bool) error {
	safeHandle := sanitizeRefToken(strings.TrimPrefix(handle, "@"))
	safeTask := sanitizeRefToken(taskID)
	wtAbs := filepath.Join(m.RepoRoot, ".mesh", "worktrees", safeHandle, safeTask)
	if _, err := os.Stat(wtAbs); os.IsNotExist(err) {
		wtAbs = filepath.Join(m.RepoRoot, ".mesh", "worktrees", safeTask)
	}
	args := []string{"worktree", "remove"}
	if force {
		args = append(args, "--force")
	}
	args = append(args, wtAbs)
	if _, stderr, err := runGit(ctx, m.RepoRoot, nil, args...); err != nil {
		return fmt.Errorf("gitops: worktree remove: %w (%s)", err, strings.TrimSpace(stderr))
	}
	_, _, _ = runGit(ctx, m.RepoRoot, nil, "worktree", "prune")
	return nil
}

// RebaseAdvisory describes the result of a background fetch + merge-tree check after MERGE_RIPPLE.
type RebaseAdvisory struct {
	DefaultBranch    string   `json:"default_branch"`
	Fetched          bool     `json:"fetched"`
	BehindCount      int      `json:"behind_count"`
	NeedsRebase      bool     `json:"needs_rebase"`
	ConflictingPaths []string `json:"conflicting_paths,omitempty"`
}

// FetchAndAdviseRebase runs a background `git fetch origin <defaultBranch>` (if origin exists)
// and computes whether worktreeDir is behind or conflicts with the updated integration branch.
func (m *Manager) FetchAndAdviseRebase(ctx context.Context, worktreeDir, defaultBranch string) (*RebaseAdvisory, error) {
	if worktreeDir == "" {
		worktreeDir = m.RepoRoot
	}
	if defaultBranch == "" {
		defaultBranch = "main"
	}
	adv := &RebaseAdvisory{DefaultBranch: defaultBranch}

	targetRef := defaultBranch
	if _, _, remoteErr := runGit(ctx, worktreeDir, nil, "remote", "get-url", "origin"); remoteErr == nil {
		if _, _, fetchErr := runGit(ctx, worktreeDir, nil, "fetch", "origin", defaultBranch); fetchErr == nil {
			adv.Fetched = true
			targetRef = "origin/" + defaultBranch
		}
	}

	if countOut, _, err := runGit(ctx, worktreeDir, nil, "rev-list", "--count", "HEAD.."+targetRef); err == nil {
		if n, convErr := strconv.Atoi(strings.TrimSpace(countOut)); convErr == nil {
			adv.BehindCount = n
			adv.NeedsRebase = n > 0
		}
	}

	if adv.NeedsRebase {
		if res, err := m.CheckConflicts(ctx, "HEAD", targetRef, ""); err == nil && res.HasConflicts {
			adv.ConflictingPaths = res.ConflictingPaths
		}
	}
	return adv, nil
}

// ShadowWIPResult describes a pushed shadow WIP snapshot.
type ShadowWIPResult struct {
	Ref       string `json:"ref"`
	CommitSHA string `json:"commit_sha"`
	TreeSHA   string `json:"tree_sha"`
	ParentSHA string `json:"parent_sha"`
	Pushed    bool   `json:"pushed"`
}

// PushShadowWIP snapshots all working-tree changes in worktreeDir into
// `refs/mesh/wip/{agent_id}/{task_id}` using a temporary GIT_INDEX_FILE,
// write-tree, and commit-tree without EVER mutating HEAD or the real Git index.
func (m *Manager) PushShadowWIP(ctx context.Context, worktreeDir, agentID, taskID string, pushRemote bool) (*ShadowWIPResult, error) {
	if worktreeDir == "" {
		worktreeDir = m.RepoRoot
	}
	parentSHA, err := m.HeadSHA(ctx, worktreeDir)
	if err != nil {
		return nil, fmt.Errorf("gitops: resolve HEAD for shadow wip: %w", err)
	}

	// Create an isolated temporary directory for the ephemeral index file.
	tmpDir, err := os.MkdirTemp("", "meshhq-wip-index-*")
	if err != nil {
		return nil, fmt.Errorf("gitops: temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	tmpIndex := filepath.Join(tmpDir, "index")
	env := append(os.Environ(),
		"GIT_INDEX_FILE="+tmpIndex,
		"GIT_AUTHOR_NAME=MeshHQ Daemon",
		"GIT_AUTHOR_EMAIL=daemon@meshhq.local",
		"GIT_COMMITTER_NAME=MeshHQ Daemon",
		"GIT_COMMITTER_EMAIL=daemon@meshhq.local",
	)

	// 1. Seed temporary index from HEAD.
	if _, stderr, err := runGit(ctx, worktreeDir, env, "read-tree", parentSHA); err != nil {
		return nil, fmt.Errorf("gitops: read-tree HEAD: %w (%s)", err, strings.TrimSpace(stderr))
	}

	// 2. Stage all working-tree modifications/additions/deletions into the temporary index,
	//    explicitly excluding `.mesh/` internal metadata and worktree-local generated Codex `AGENTS.md`
	//    so ephemeral per-task briefings never cause false-positive merge-tree conflicts across peers.
	addArgs := []string{"add", "-A", "--", ".", ":(exclude).mesh"}
	if agentsBytes, readErr := os.ReadFile(filepath.Join(worktreeDir, "AGENTS.md")); readErr == nil {
		if strings.Contains(string(agentsBytes), "# MeshHQ Worktree Task Scope:") {
			addArgs = append(addArgs, ":(exclude)AGENTS.md")
		}
	}
	if _, stderr, err := runGit(ctx, worktreeDir, env, addArgs...); err != nil {
		// Fallback for older pathspec behavior if `.mesh` does not exist yet
		if _, stderr2, err2 := runGit(ctx, worktreeDir, env, "add", "-A"); err2 != nil {
			return nil, fmt.Errorf("gitops: stage temp index: %w (%s / %s)", err2, strings.TrimSpace(stderr), strings.TrimSpace(stderr2))
		}
		_, _, _ = runGit(ctx, worktreeDir, env, "rm", "-rf", "--cached", "--ignore-unmatch", ".mesh")
	}

	// 3. Write tree object directly into Git object DB.
	treeOut, stderr, err := runGit(ctx, worktreeDir, env, "write-tree")
	if err != nil {
		return nil, fmt.Errorf("gitops: write-tree: %w (%s)", err, strings.TrimSpace(stderr))
	}
	treeSHA := strings.TrimSpace(treeOut)

	// 4. Create commit object parented to HEAD (preserves exact merge-base for merge-tree).
	msg := fmt.Sprintf("mesh: shadow wip agent=%s task=%s ts=%s", agentID, taskID, time.Now().UTC().Format(time.RFC3339))
	commitOut, stderr, err := runGitWithStdin(ctx, worktreeDir, env, msg, "commit-tree", treeSHA, "-p", parentSHA)
	if err != nil {
		return nil, fmt.Errorf("gitops: commit-tree: %w (%s)", err, strings.TrimSpace(stderr))
	}
	commitSHA := strings.TrimSpace(commitOut)

	// 5. Atomically update refs/mesh/wip/{handle}/{task_id} (never touches HEAD).
	safeHandle := sanitizeRefToken(strings.TrimPrefix(agentID, "@"))
	ref := fmt.Sprintf("%s%s/%s", WIPRefPrefix, safeHandle, sanitizeRefToken(taskID))
	if _, stderr, err := runGit(ctx, worktreeDir, nil, "update-ref", ref, commitSHA); err != nil {
		return nil, fmt.Errorf("gitops: update-ref %s: %w (%s)", ref, err, strings.TrimSpace(stderr))
	}

	res := &ShadowWIPResult{
		Ref:       ref,
		CommitSHA: commitSHA,
		TreeSHA:   treeSHA,
		ParentSHA: parentSHA,
	}

	if pushRemote {
		if _, _, remoteErr := runGit(ctx, worktreeDir, nil, "remote", "get-url", "origin"); remoteErr == nil {
			if _, _, pushErr := runGit(ctx, worktreeDir, nil, "push", "--force", "origin", ref+":"+ref); pushErr == nil {
				res.Pushed = true
			}
		}
	}

	return res, nil
}

// WIPRef identifies an existing shadow WIP ref in the repository.
type WIPRef struct {
	Ref       string `json:"ref"`
	AgentID   string `json:"agent_id"`
	TaskID    string `json:"task_id"`
	CommitSHA string `json:"commit_sha"`
}

// ListShadowWIPRefs enumerates all local refs under `refs/mesh/wip/`.
func (m *Manager) ListShadowWIPRefs(ctx context.Context) ([]WIPRef, error) {
	out, stderr, err := runGit(ctx, m.RepoRoot, nil, "for-each-ref", "--format=%(refname) %(objectname)", WIPRefPrefix)
	if err != nil {
		return nil, fmt.Errorf("gitops: list wip refs: %w (%s)", err, strings.TrimSpace(stderr))
	}
	var refs []WIPRef
	scanner := bufio.NewScanner(strings.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		parts := strings.Fields(line)
		if len(parts) < 2 {
			continue
		}
		refName, sha := parts[0], parts[1]
		trimmed := strings.TrimPrefix(refName, WIPRefPrefix)
		segs := strings.SplitN(trimmed, "/", 2)
		agentID, taskID := trimmed, ""
		if len(segs) == 2 {
			agentID, taskID = segs[0], segs[1]
		}
		refs = append(refs, WIPRef{
			Ref:       refName,
			AgentID:   agentID,
			TaskID:    taskID,
			CommitSHA: sha,
		})
	}
	return refs, nil
}

// ConflictHunk holds a scrubbed preview of a merge conflict region in a file.
type ConflictHunk struct {
	Path    string `json:"path"`
	Preview string `json:"preview"`
}

// MergeConflictResult is the output of speculative `git merge-tree --write-tree`.
type MergeConflictResult struct {
	RefA             string         `json:"ref_a"`
	RefB             string         `json:"ref_b"`
	HasConflicts     bool           `json:"has_conflicts"`
	MergedTreeSHA    string         `json:"merged_tree_sha,omitempty"`
	ConflictingPaths []string       `json:"conflicting_paths,omitempty"`
	Hunks            []ConflictHunk `json:"hunks,omitempty"`
	Messages         []string       `json:"messages,omitempty"`
}

var conflictMsgPathRe = regexp.MustCompile(`CONFLICT \([^)]+\): .* in (.+)$`)

// CheckConflicts runs `git merge-tree --write-tree` between refA and refB without touching
// any working tree or index, returning conflicting file paths and scrubbed hunk previews.
func (m *Manager) CheckConflicts(ctx context.Context, refA, refB, mergeBase string) (*MergeConflictResult, error) {
	args := []string{"merge-tree", "--write-tree"}
	if mergeBase != "" {
		args = append(args, "--merge-base="+mergeBase)
	}
	args = append(args, refA, refB)

	stdout, stderr, exitCode, err := runGitRaw(ctx, m.RepoRoot, nil, args...)
	if err != nil && exitCode != 1 {
		return nil, fmt.Errorf("gitops: merge-tree failed (exit %d): %w (%s)", exitCode, err, strings.TrimSpace(stderr))
	}

	res := &MergeConflictResult{
		RefA:         refA,
		RefB:         refB,
		HasConflicts: exitCode == 1,
	}

	lines := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")
	if len(lines) > 0 {
		res.MergedTreeSHA = strings.TrimSpace(lines[0])
	}
	if !res.HasConflicts {
		return res, nil
	}

	pathSet := map[string]struct{}{}
	inMessages := false
	for _, line := range lines[1:] {
		if line == "" {
			inMessages = true
			continue
		}
		if !inMessages {
			// Format: <mode> <object> <stage>\t<file>
			if tab := strings.IndexByte(line, '\t'); tab >= 0 && tab+1 < len(line) {
				p := strings.TrimSpace(line[tab+1:])
				if p != "" {
					pathSet[p] = struct{}{}
				}
			}
		} else {
			res.Messages = append(res.Messages, m.scrubText(strings.TrimSpace(line)))
			if match := conflictMsgPathRe.FindStringSubmatch(line); match != nil {
				p := strings.TrimSpace(match[1])
				if p != "" {
					pathSet[p] = struct{}{}
				}
			}
		}
	}

	paths := make([]string, 0, len(pathSet))
	for p := range pathSet {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	res.ConflictingPaths = paths

	// Extract scrubbed hunk previews from the merged conflict tree object.
	if res.MergedTreeSHA != "" {
		for _, p := range paths {
			blob, _, showErr := runGit(ctx, m.RepoRoot, nil, "show", res.MergedTreeSHA+":"+p)
			if showErr != nil {
				continue
			}
			preview := extractConflictHunkPreview(blob, 24)
			if preview != "" {
				res.Hunks = append(res.Hunks, ConflictHunk{
					Path:    p,
					Preview: m.scrubText(preview),
				})
			}
		}
	}

	return res, nil
}

// CheckAllShadowWIPConflicts runs pairwise speculative merge-tree checks across all
// `refs/mesh/wip/*/*` refs (and optionally against targetRef if non-empty).
func (m *Manager) CheckAllShadowWIPConflicts(ctx context.Context, targetRef string) ([]MergeConflictResult, error) {
	refs, err := m.ListShadowWIPRefs(ctx)
	if err != nil {
		return nil, err
	}
	var conflicts []MergeConflictResult
	for i := 0; i < len(refs); i++ {
		for j := i + 1; j < len(refs); j++ {
			res, err := m.CheckConflicts(ctx, refs[i].Ref, refs[j].Ref, "")
			if err != nil {
				continue
			}
			if res.HasConflicts {
				conflicts = append(conflicts, *res)
			}
		}
		if targetRef != "" {
			res, err := m.CheckConflicts(ctx, refs[i].Ref, targetRef, "")
			if err == nil && res.HasConflicts {
				conflicts = append(conflicts, *res)
			}
		}
	}
	return conflicts, nil
}

func extractConflictHunkPreview(content string, maxLines int) string {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	var out []string
	capturing := false
	for i, line := range lines {
		if strings.HasPrefix(line, "<<<<<<<") {
			capturing = true
			if i > 0 && len(out) == 0 {
				out = append(out, lines[i-1])
			}
		}
		if capturing {
			out = append(out, line)
			if len(out) >= maxLines {
				out = append(out, "... (truncated)")
				break
			}
			if strings.HasPrefix(line, ">>>>>>>") {
				capturing = false
				if i+1 < len(lines) && len(out) < maxLines {
					out = append(out, lines[i+1])
				}
				break
			}
		}
	}
	if len(out) == 0 && len(lines) > 0 {
		limit := len(lines)
		if limit > maxLines {
			limit = maxLines
		}
		return strings.Join(lines[:limit], "\n")
	}
	return strings.Join(out, "\n")
}

// ContextGotcha is a persistent architectural gotcha stored inside `refs/mesh/context`.
type ContextGotcha struct {
	ID        string `json:"id"`
	ScopePath string `json:"scope_path"`
	Severity  string `json:"severity"`
	Discovery string `json:"discovery"`
	Author    string `json:"author,omitempty"`
	SprintID  string `json:"sprint_id,omitempty"`
	CreatedAt string `json:"created_at"`
}

// ContextArchive is the JSON document compacted into `refs/mesh/context`.
type ContextArchive struct {
	Version       int             `json:"version"`
	UpdatedAt     string          `json:"updated_at"`
	SprintSummary string          `json:"sprint_summary,omitempty"`
	Gotchas       []ContextGotcha `json:"gotchas"`
}

// ReadContext reads the compacted context archive from `refs/mesh/context`.
// If the ref does not exist yet, it returns an empty archive with nil error.
func (m *Manager) ReadContext(ctx context.Context) (*ContextArchive, error) {
	out, _, err := runGit(ctx, m.RepoRoot, nil, "show", ContextRefName+":context.json")
	if err != nil {
		return &ContextArchive{Version: 1, Gotchas: []ContextGotcha{}}, nil
	}
	var archive ContextArchive
	if err := json.Unmarshal([]byte(out), &archive); err != nil {
		return nil, fmt.Errorf("gitops: decode refs/mesh/context: %w", err)
	}
	return &archive, nil
}

// CompactContext merges newGotchas and sprintSummary into `refs/mesh/context`,
// scrubbing all secrets, deduplicating gotchas, and capping retained entries without touching working files.
func (m *Manager) CompactContext(ctx context.Context, newGotchas []ContextGotcha, sprintSummary string) (string, error) {
	existing, err := m.ReadContext(ctx)
	if err != nil {
		existing = &ContextArchive{Version: 1}
	}

	seen := map[string]struct{}{}
	merged := make([]ContextGotcha, 0, len(existing.Gotchas)+len(newGotchas))
	addUnique := func(g ContextGotcha) {
		g.Discovery = m.scrubText(strings.TrimSpace(g.Discovery))
		g.ScopePath = strings.TrimSpace(g.ScopePath)
		if g.Discovery == "" {
			return
		}
		key := g.ScopePath + "|" + g.Discovery
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		if g.CreatedAt == "" {
			g.CreatedAt = time.Now().UTC().Format(time.RFC3339)
		}
		merged = append(merged, g)
	}

	for _, g := range existing.Gotchas {
		addUnique(g)
	}
	for _, g := range newGotchas {
		addUnique(g)
	}

	// Keep the most recent 200 compacted gotchas to maintain bounded capsule latency.
	if len(merged) > 200 {
		merged = merged[len(merged)-200:]
	}

	archive := ContextArchive{
		Version:       1,
		UpdatedAt:     time.Now().UTC().Format(time.RFC3339),
		SprintSummary: m.scrubText(strings.TrimSpace(sprintSummary)),
		Gotchas:       merged,
	}
	payload, err := json.MarshalIndent(archive, "", "  ")
	if err != nil {
		return "", fmt.Errorf("gitops: marshal context archive: %w", err)
	}

	// Store blob via hash-object
	blobOut, stderr, err := runGitWithStdin(ctx, m.RepoRoot, nil, string(payload), "hash-object", "-w", "--stdin")
	if err != nil {
		return "", fmt.Errorf("gitops: hash-object context: %w (%s)", err, strings.TrimSpace(stderr))
	}
	blobSHA := strings.TrimSpace(blobOut)

	tmpDir, err := os.MkdirTemp("", "meshhq-ctx-index-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmpDir)

	env := append(os.Environ(),
		"GIT_INDEX_FILE="+filepath.Join(tmpDir, "index"),
		"GIT_AUTHOR_NAME=MeshHQ Compactor",
		"GIT_AUTHOR_EMAIL=daemon@meshhq.local",
		"GIT_COMMITTER_NAME=MeshHQ Compactor",
		"GIT_COMMITTER_EMAIL=daemon@meshhq.local",
	)

	if _, stderr, err := runGit(ctx, m.RepoRoot, env, "update-index", "--add", "--cacheinfo", "100644", blobSHA, "context.json"); err != nil {
		return "", fmt.Errorf("gitops: update-index context: %w (%s)", err, strings.TrimSpace(stderr))
	}
	treeOut, stderr, err := runGit(ctx, m.RepoRoot, env, "write-tree")
	if err != nil {
		return "", fmt.Errorf("gitops: write-tree context: %w (%s)", err, strings.TrimSpace(stderr))
	}
	treeSHA := strings.TrimSpace(treeOut)

	commitArgs := []string{"commit-tree", treeSHA}
	if prevOut, _, prevErr := runGit(ctx, m.RepoRoot, nil, "rev-parse", "--verify", "--quiet", ContextRefName); prevErr == nil {
		prevSHA := strings.TrimSpace(prevOut)
		if prevSHA != "" {
			commitArgs = append(commitArgs, "-p", prevSHA)
		}
	}

	commitOut, stderr, err := runGitWithStdin(ctx, m.RepoRoot, env, "mesh: compact sprint context", commitArgs...)
	if err != nil {
		return "", fmt.Errorf("gitops: commit-tree context: %w (%s)", err, strings.TrimSpace(stderr))
	}
	commitSHA := strings.TrimSpace(commitOut)

	if _, stderr, err := runGit(ctx, m.RepoRoot, nil, "update-ref", ContextRefName, commitSHA); err != nil {
		return "", fmt.Errorf("gitops: update-ref context: %w (%s)", err, strings.TrimSpace(stderr))
	}
	return commitSHA, nil
}

// HeadSHA returns the full SHA of HEAD in dir (defaults to RepoRoot).
func (m *Manager) HeadSHA(ctx context.Context, dir string) (string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	out, stderr, err := runGit(ctx, dir, nil, "rev-parse", "HEAD")
	if err != nil {
		return "", fmt.Errorf("gitops: rev-parse HEAD: %w (%s)", err, strings.TrimSpace(stderr))
	}
	return strings.TrimSpace(out), nil
}

// CurrentBranch returns the active branch name in dir.
func (m *Manager) CurrentBranch(ctx context.Context, dir string) (string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	out, stderr, err := runGit(ctx, dir, nil, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return "", fmt.Errorf("gitops: current branch: %w (%s)", err, strings.TrimSpace(stderr))
	}
	return strings.TrimSpace(out), nil
}

// StagedFiles returns the list of staged file paths relative to dir.
func (m *Manager) StagedFiles(ctx context.Context, dir string) ([]string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	out, stderr, err := runGit(ctx, dir, nil, "diff", "--cached", "--name-only")
	if err != nil {
		return nil, fmt.Errorf("gitops: staged files: %w (%s)", err, strings.TrimSpace(stderr))
	}
	return splitNonEmptyLines(out), nil
}

// StagedDiff returns the unified diff of staged changes in dir.
func (m *Manager) StagedDiff(ctx context.Context, dir string) (string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	out, stderr, err := runGit(ctx, dir, nil, "diff", "--cached")
	if err != nil {
		return "", fmt.Errorf("gitops: staged diff: %w (%s)", err, strings.TrimSpace(stderr))
	}
	return out, nil
}

// BranchDiff returns the files and unified diff the branch checked out in dir committed
// since it left base (three-dot: relative to the merge-base, so later commits on base don't show).
func (m *Manager) BranchDiff(ctx context.Context, dir, base string) ([]string, string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	if base == "" {
		base = "main"
	}
	names, stderr, err := runGit(ctx, dir, nil, "diff", "--name-only", base+"...HEAD")
	if err != nil {
		return nil, "", fmt.Errorf("gitops: branch diff vs %s: %w (%s)", base, err, strings.TrimSpace(stderr))
	}
	diff, _, err := runGit(ctx, dir, nil, "diff", base+"...HEAD")
	if err != nil {
		return nil, "", err
	}
	var files []string
	for _, f := range strings.Split(names, "\n") {
		if f = strings.TrimSpace(f); f != "" {
			files = append(files, filepath.ToSlash(f))
		}
	}
	return files, diff, nil
}

// ChangedFiles returns modified + untracked files in dir (excluding .mesh/).
func (m *Manager) ChangedFiles(ctx context.Context, dir string) ([]string, error) {
	if dir == "" {
		dir = m.RepoRoot
	}
	out, stderr, err := runGit(ctx, dir, nil, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("gitops: git status: %w (%s)", err, strings.TrimSpace(stderr))
	}
	var files []string
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if len(line) < 4 {
			continue
		}
		path := strings.TrimSpace(line[3:])
		if idx := strings.Index(path, " -> "); idx >= 0 {
			path = path[idx+4:]
		}
		path = filepath.ToSlash(strings.Trim(path, `"`))
		if strings.HasPrefix(path, ".mesh/") || path == ".mesh" {
			continue
		}
		files = append(files, path)
	}
	return files, nil
}

// RemoteOwnerRepo parses `owner/repo` from the `origin` remote URL if configured.
func (m *Manager) RemoteOwnerRepo(ctx context.Context) (string, error) {
	out, _, err := runGit(ctx, m.RepoRoot, nil, "remote", "get-url", "origin")
	if err != nil {
		return "", err
	}
	raw := strings.TrimSpace(out)
	raw = strings.TrimSuffix(raw, ".git")
	// Handle git@github.com:owner/repo and https://github.com/owner/repo
	if idx := strings.Index(raw, ":"); idx >= 0 && !strings.Contains(raw[:idx], "://") {
		return strings.TrimPrefix(raw[idx+1:], "/"), nil
	}
	parts := strings.Split(raw, "/")
	if len(parts) >= 2 {
		return parts[len(parts)-2] + "/" + parts[len(parts)-1], nil
	}
	return "", errors.New("gitops: unable to parse owner/repo from origin url")
}

func (m *Manager) scrubText(s string) string {
	if m.Scrubber != nil {
		return m.Scrubber.Scrub(s).Text
	}
	return scrub.Text(s)
}

func runGit(ctx context.Context, dir string, env []string, args ...string) (string, string, error) {
	stdout, stderr, _, err := runGitRaw(ctx, dir, env, args...)
	return stdout, stderr, err
}

func runGitRaw(ctx context.Context, dir string, env []string, args ...string) (string, string, int, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	if len(env) > 0 {
		cmd.Env = env
	}
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}
	return outBuf.String(), errBuf.String(), exitCode, err
}

func runGitWithStdin(ctx context.Context, dir string, env []string, stdin string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	if len(env) > 0 {
		cmd.Env = env
	}
	cmd.Stdin = strings.NewReader(stdin)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return outBuf.String(), errBuf.String(), err
}

func splitNonEmptyLines(s string) []string {
	var out []string
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		t := filepath.ToSlash(strings.TrimSpace(line))
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func normalizePathForCompare(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		cleaned = resolved
	}
	cleaned = filepath.ToSlash(cleaned)
	if runtime.GOOS == "windows" {
		cleaned = strings.ToLower(cleaned)
	}
	return cleaned
}
