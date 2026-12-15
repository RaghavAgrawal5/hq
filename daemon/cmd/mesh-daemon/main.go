package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/meshhq/daemon/internal/adapters"
	"github.com/meshhq/daemon/internal/ast"
	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/gitops"
	"github.com/meshhq/daemon/internal/ipc"
	"github.com/meshhq/daemon/internal/lease"
	mcpserver "github.com/meshhq/daemon/internal/mcp"
	"github.com/meshhq/daemon/internal/protocol"
	"github.com/meshhq/daemon/internal/scrub"
	syncclient "github.com/meshhq/daemon/internal/sync"
)

const version = "2.0.0"

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]

	var err error
	switch cmd {
	case "run":
		err = runDaemon(args)
	case "login":
		err = runLogin(args)
	case "init":
		err = runInit(args)
	case "sprint":
		err = runSprint(args)
	case "install-integrations", "sync-adapters":
		err = runInstallIntegrations(args)
	case "check-lease":
		err = runCheckLease(args)
	case "record-edit":
		err = runRecordEdit(args)
	case "verify-commit":
		err = runVerifyCommit(args)
	case "status":
		err = runStatus(args)
	case "version", "--version", "-v":
		fmt.Printf("mesh-daemon %s\n", version)
		return
	case "help", "--help", "-h":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", cmd)
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		var exitErr *exitCodeError
		if errors.As(err, &exitErr) {
			if exitErr.msg != "" {
				fmt.Fprintln(os.Stderr, exitErr.msg)
			}
			os.Exit(exitErr.code)
		}
		fmt.Fprintf(os.Stderr, "mesh-daemon %s: %v\n", cmd, err)
		os.Exit(1)
	}
}

type exitCodeError struct {
	code int
	msg  string
}

func (e *exitCodeError) Error() string { return e.msg }

func printUsage() {
	fmt.Fprintf(os.Stderr, `mesh-daemon %s — MeshHQ V2 Autonomous Micro-Swarm Daemon

Usage:
  mesh-daemon <command> [flags]

Commands:
  run                    Start local IPC server, 8-tool MCP server (stdio and/or Streamable HTTP), and Edge WSS sync
  login                  Authenticate via OAuth 2.0 Device Flow and register local Ed25519 keypair
  init                   Initialize .mesh/project.yaml (version 2)
  sprint start           Kick off an autonomous sprint from --spec SPEC.md (single human kickoff input)
  install-integrations   Non-destructively install native plugins for [--claude] [--openai] [--antigravity]
  check-lease            Sub-5ms PreToolUse hook checking exclusive file lease over local IPC (--handle)
  record-edit            PostToolUse hook extracting AST symbols & queuing shadow WIP conflict scan
  verify-commit          Git pre-commit hook verifying leases, frozen contracts, and secret scrubbing
  status                 Query live daemon & swarm status over local IPC
  version                Print daemon version
`, version)
}

func resolveRepoRoot(flagRepo string) (string, error) {
	if flagRepo != "" {
		return filepath.Abs(flagRepo)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	cur := cwd
	for {
		inWorktree := strings.Contains(strings.ToLower(filepath.ToSlash(cur)), "/.mesh/worktrees/")
		if !inWorktree {
			if _, err := os.Stat(filepath.Join(cur, ".mesh", "project.yaml")); err == nil {
				return cur, nil
			}
			if gi, err := os.Stat(filepath.Join(cur, ".git")); err == nil && gi.IsDir() {
				return cur, nil
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return cwd, nil
		}
		cur = parent
	}
}

func loadProjectOrDefault(repoRoot string) *config.ProjectConfig {
	if cfg, err := config.LoadProject(repoRoot); err == nil {
		return cfg
	}
	gitMgr := gitops.NewManager(repoRoot)
	slug, _ := gitMgr.RemoteOwnerRepo(context.Background())
	branch, _ := gitMgr.CurrentBranch(context.Background(), repoRoot)
	cfg := config.DefaultProjectConfig(slug, branch)
	cfg.ApplyDefaults()
	return cfg
}

func computeRepoHash(proj *config.ProjectConfig, repoRoot string) string {
	slug := ""
	if proj != nil && proj.Repo != "" && proj.Repo != "local/workspace" {
		slug = proj.Repo
	}
	return gitops.RepoSlugHash(slug, repoRoot)
}

func resolveHandleFlag(flagHandle, legacyAgentID string) string {
	h := strings.TrimSpace(flagHandle)
	if h == "" || strings.HasPrefix(h, "$") {
		h = strings.TrimSpace(legacyAgentID)
	}
	if h == "" || strings.HasPrefix(h, "$") {
		h = strings.TrimSpace(os.Getenv("MESHHQ_HANDLE"))
	}
	if h == "" {
		h = strings.TrimSpace(os.Getenv("MESHHQ_AGENT_ID"))
	}
	if h == "" {
		h = protocol.HandleBuilderA
	}
	return protocol.NormalizeHandle(h)
}

// --- Subcommand: run ---

func runDaemon(args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory (auto-detected if empty)")
	httpAddr := fs.String("http-addr", envOrDefault("MESHHQ_MCP_ADDR", "127.0.0.1:4789"), "Streamable HTTP MCP listen address")
	stdioMode := fs.Bool("stdio", false, "Serve MCP over stdin/stdout transport")
	noHTTP := fs.Bool("no-http", false, "Disable Streamable HTTP server (use with --stdio)")
	edgeURLFlag := fs.String("edge-url", "", "Override Cloudflare Worker Edge URL (or 'offline')")
	handleFlag := fs.String("handle", envOrDefault("MESHHQ_HANDLE", ""), "Optional swarm handle (@builder-a|@builder-b|@verifier)")
	runtimeFlag := fs.String("runtime", envOrDefault("MESHHQ_RUNTIME", protocol.RuntimeClaudeCode), "Agent runtime (claude_code|codex|chatgpt|antigravity)")
	modelFamilyFlag := fs.String("model-family", envOrDefault("MESHHQ_MODEL_FAMILY", protocol.ModelAnthropic), "Model family (anthropic|openai|google)")
	dbPathFlag := fs.String("db", "", "SQLite state DB path (defaults to .mesh/state.db)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(24 << 20)
	}
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(50)
	}

	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	proj := loadProjectOrDefault(repoRoot)
	if *edgeURLFlag != "" {
		if strings.EqualFold(*edgeURLFlag, "offline") || strings.EqualFold(*edgeURLFlag, "none") {
			proj.EdgeURL = ""
		} else {
			proj.EdgeURL = *edgeURLFlag
		}
	}

	credStore := config.DefaultCredentialStore()
	creds, err := config.EnsureCredentials(credStore, proj.Repo, *handleFlag)
	if err != nil {
		return fmt.Errorf("load credentials: %w", err)
	}
	handle := protocol.NormalizeHandle(*handleFlag)
	kp, err := creds.Keypair()
	if err != nil {
		return fmt.Errorf("load ed25519 keypair: %w", err)
	}
	e2eeKey, _ := creds.E2EEKey()

	dbPath := *dbPathFlag
	if dbPath == "" {
		dbPath = filepath.Join(repoRoot, ".mesh", "state.db")
	}
	store, err := lease.Open(dbPath)
	if err != nil {
		return err
	}
	defer store.Close()

	gitMgr := gitops.NewManager(repoRoot)
	repoHash := computeRepoHash(proj, repoRoot)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var syncCli *syncclient.Client
	if effEdge := proj.EffectiveEdgeURL(); effEdge != "" {
		syncCli = syncclient.NewClient(syncclient.Config{
			EdgeURL:          effEdge,
			Repo:             proj.Repo,
			Handle:           handle,
			AgentRuntime:     *runtimeFlag,
			ModelFamily:      *modelFamilyFlag,
			DeviceID:         creds.DeviceID,
			UserLogin:        creds.GitHubLogin,
			Keypair:          kp,
			E2EEKey:          e2eeKey,
			TTLSeconds:       proj.LeasePolicy.TTLSeconds,
			HeartbeatSeconds: proj.LeasePolicy.HeartbeatSeconds,
		}, store)
		syncCli.SetOnMergeRipple(func(p protocol.MergeRipplePayload) {
			// Background `git fetch origin <default_branch>` + rebase advisory on MERGE_RIPPLE.
			_, _ = gitMgr.FetchAndAdviseRebase(context.Background(), repoRoot, p.DefaultBranch)
		})
		syncCli.Start(ctx)
	}

	store.StartLoops(ctx, handle, proj.LeasePolicy.TTLSeconds, proj.LeasePolicy.HeartbeatSeconds, nil, nil)

	engine := mcpserver.NewEngine(repoRoot, proj, store, gitMgr, syncCli, handle, creds.DeviceID, e2eeKey)

	ipcSrv := ipc.NewServer(repoHash, repoRoot, proj, store, gitMgr)
	ipcSrv.DefaultHandle = handle
	ipcSrv.IsConnectedFn = func() bool {
		return syncCli != nil && syncCli.IsConnected()
	}
	ipcSrv.OnEdit = func(cbCtx context.Context, edHandle, relPath, worktree string, syms []ast.Symbol) {
		if syncCli != nil && syncCli.IsConnected() && len(syms) > 0 {
			descs := make([]protocol.SymbolDescriptor, 0, len(syms))
			for _, s := range syms {
				descs = append(descs, protocol.SymbolDescriptor{
					Name:     s.QualifiedName(),
					Kind:     normalizeProtocolSymbolKind(string(s.Kind)),
					Line:     s.StartLine,
					Exported: s.Exported,
				})
			}
			syncCli.SendAs(edHandle, protocol.EventSymbolClaim, protocol.SymbolClaimPayload{
				Handle:   edHandle,
				FilePath: relPath,
				Symbols:  descs,
				Action:   "claim",
			})
		}
		wt := worktree
		if wt == "" {
			wt = repoRoot
		}
		cleanWT, _ := filepath.Abs(wt)
		cleanRepo, _ := filepath.Abs(repoRoot)
		taskID := filepath.Base(wt)
		if strings.EqualFold(filepath.Clean(cleanWT), filepath.Clean(cleanRepo)) {
			taskID = "workspace"
		}
		_, _ = engine.RunShadowWIPConflictScan(context.Background(), edHandle, taskID, wt)
	}

	if err := ipcSrv.Start(ctx); err != nil {
		return err
	}
	defer ipcSrv.Close()

	if proj.LeasePolicy.ShadowWIPIntervalSeconds > 0 {
		go runShadowWIPRadarLoop(ctx, gitMgr, store, proj.DefaultBranch, time.Duration(proj.LeasePolicy.ShadowWIPIntervalSeconds)*time.Second)
	}

	runtime.GC()
	debug.FreeOSMemory()

	logger := log.New(os.Stderr, "[mesh-daemon] ", log.LstdFlags)
	logger.Printf("v%s started repo=%s handle=%s ipc=%s edge=%s", version, proj.Repo, handle, ipcSrv.Endpoint, proj.EffectiveEdgeURL())

	var httpServer *http.Server
	httpErrCh := make(chan error, 1)
	if !*noHTTP {
		httpServer = &http.Server{
			Addr:              *httpAddr,
			Handler:           engine.HTTPHandler(),
			ReadHeaderTimeout: 10 * time.Second,
		}
		go func() {
			logger.Printf("MCP Streamable HTTP listening on http://%s/mcp", *httpAddr)
			if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				httpErrCh <- err
			}
		}()
	}

	if *stdioMode {
		err := engine.RunStdio(ctx)
		if httpServer != nil {
			shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = httpServer.Shutdown(shutCtx)
			shutCancel()
		}
		return err
	}

	select {
	case <-ctx.Done():
		if httpServer != nil {
			shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = httpServer.Shutdown(shutCtx)
			shutCancel()
		}
		return nil
	case err := <-httpErrCh:
		return err
	}
}

func runShadowWIPRadarLoop(ctx context.Context, gitMgr *gitops.Manager, store *lease.Store, defaultBranch string, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if store.ActiveLeaseCount("") == 0 {
				continue
			}
			conflicts, err := gitMgr.CheckAllShadowWIPConflicts(ctx, defaultBranch)
			if err != nil || len(conflicts) == 0 {
				continue
			}
			now := protocol.NowMs()
			for _, cf := range conflicts {
				var hunks []protocol.HunkPreview
				for _, h := range cf.Hunks {
					hunks = append(hunks, protocol.HunkPreview{
						Path:        h.Path,
						UnifiedDiff: h.Preview,
					})
				}
				_ = store.UpsertConflictMatrix(protocol.ConflictMatrixEntry{
					PairKey:          cf.RefA + "::" + cf.RefB,
					SourceRef:        cf.RefA,
					TargetRef:        cf.RefB,
					Status:           "conflict",
					ConflictingPaths: cf.ConflictingPaths,
					HunkPreviews:     hunks,
					CheckedAtMs:      now,
				})
				_, _, _ = store.PostBoardMessage(protocol.BoardMessage{
					ThreadID:     "conflict-" + filepath.Base(cf.ConflictingPaths[0]),
					AuthorHandle: protocol.HandleMonitor,
					Mentions:     []string{protocol.HandleAll},
					Kind:         protocol.KindConflictAlert,
					Summary:      fmt.Sprintf("Speculative conflict on %s", strings.Join(cf.ConflictingPaths, ", ")),
					Body:         fmt.Sprintf("git merge-tree --write-tree detected conflict between %s and %s.", cf.RefA, cf.RefB),
					Refs:         map[string]any{"paths": cf.ConflictingPaths, "hunk_previews": hunks},
					Scrubbed:     true,
					CreatedAtMs:  now,
				})
			}
		}
	}
}

// --- Subcommand: sprint start --spec SPEC.md ---

func runSprint(args []string) error {
	if len(args) == 0 || args[0] != "start" {
		return errors.New("usage: mesh-daemon sprint start --spec SPEC.md [--name \"Sprint Name\"] [--edge-url ...]")
	}
	fs := flag.NewFlagSet("sprint start", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	specFlag := fs.String("spec", "", "Path to Markdown sprint specification (SPEC.md)")
	nameFlag := fs.String("name", "", "Optional sprint display name")
	sprintIDFlag := fs.String("sprint-id", "", "Optional explicit sprint_id")
	edgeURLFlag := fs.String("edge-url", "", "Override MeshHQ Edge URL")
	localOnly := fs.Bool("local", false, "Initialize local SQLite kickoff sprint without contacting Edge")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if strings.TrimSpace(*specFlag) == "" {
		return errors.New("--spec SPEC.md is required")
	}
	specBytes, err := os.ReadFile(*specFlag)
	if err != nil {
		return fmt.Errorf("read spec %s: %w", *specFlag, err)
	}
	specText := scrub.Text(strings.TrimSpace(string(specBytes)))
	if specText == "" {
		return errors.New("spec file is empty")
	}

	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	proj := loadProjectOrDefault(repoRoot)
	edgeURL := *edgeURLFlag
	if edgeURL == "" {
		edgeURL = proj.EffectiveEdgeURL()
	}

	sprintName := *nameFlag
	if sprintName == "" {
		sprintName = strings.TrimSuffix(filepath.Base(*specFlag), filepath.Ext(*specFlag))
	}
	sprintID := *sprintIDFlag
	if sprintID == "" {
		sprintID = protocol.NewID("sprint")
	}

	if !*localOnly && edgeURL != "" && !strings.EqualFold(edgeURL, "offline") {
		credStore := config.DefaultCredentialStore()
		creds, _ := config.EnsureCredentials(credStore, proj.Repo, protocol.HandleBuilderA)
		var kp *config.Keypair
		var devID, login string
		if creds != nil {
			kp, _ = creds.Keypair()
			devID = creds.DeviceID
			login = creds.GitHubLogin
		}
		cli := syncclient.NewClient(syncclient.Config{
			EdgeURL:   edgeURL,
			Repo:      proj.Repo,
			Handle:    protocol.HandleBuilderA,
			DeviceID:  devID,
			UserLogin: login,
			Keypair:   kp,
		}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		resp, err := cli.KickoffSprint(ctx, syncclient.KickoffSprintRequest{
			SprintID:      sprintID,
			Name:          sprintName,
			SpecMarkdown:  specText,
			KickoffSource: "cli_spec",
		})
		if err == nil {
			out, _ := json.MarshalIndent(resp, "", "  ")
			fmt.Println(string(out))
			return nil
		}
		if *edgeURLFlag != "" {
			return err
		}
	}

	// Local SQLite kickoff fallback (first joining agent receives ephemeral architect role!).
	dbPath := filepath.Join(repoRoot, ".mesh", "state.db")
	store, err := lease.Open(dbPath)
	if err != nil {
		return err
	}
	defer store.Close()

	summaryLine := specText
	if idx := strings.IndexByte(summaryLine, '\n'); idx > 0 {
		summaryLine = summaryLine[:idx]
	}
	summaryLine = strings.TrimLeft(strings.TrimSpace(summaryLine), "# ")
	if len([]rune(summaryLine)) > 120 {
		summaryLine = string([]rune(summaryLine)[:117]) + "..."
	}

	sp := &protocol.SprintSummary{
		SprintID:        sprintID,
		Name:            sprintName,
		SpecSummary:     summaryLine,
		KickoffSource:   "cli_spec",
		Status:          "kickoff",
		ContractsFrozen: false,
		StartedAtMs:     protocol.NowMs(),
	}
	if err := store.SetSprintSummary(sp); err != nil {
		return err
	}

	body := specText
	if len([]rune(body)) > 880 {
		body = string([]rune(body)[:877]) + "..."
	}
	words := strings.Fields(body)
	if len(words) > 155 {
		body = strings.Join(words[:155], " ") + "..."
	}
	msg, _, err := store.PostBoardMessage(protocol.BoardMessage{
		SprintID:     &sprintID,
		ThreadID:     sprintID,
		AuthorHandle: protocol.HandleMonitor,
		Mentions:     []string{protocol.HandleAll},
		Kind:         protocol.KindBrief,
		Summary:      "Sprint kickoff: " + summaryLine,
		Body:         body,
		Scrubbed:     true,
	})
	if err != nil {
		return err
	}

	out, _ := json.MarshalIndent(map[string]any{
		"sprint":                     sp,
		"assigned_architect_pending": true,
		"board_seq":                  msg.Seq,
	}, "", "  ")
	fmt.Println(string(out))
	return nil
}

// --- Subcommand: install-integrations ---

func runInstallIntegrations(args []string) error {
	fs := flag.NewFlagSet("install-integrations", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Target repository root directory")
	sourceFlag := fs.String("source", "", "Optional path to meshhq/integrations/ bundle directory")
	mcpURL := fs.String("mcp-url", "http://127.0.0.1:4789/mcp", "Local MCP Streamable HTTP URL")
	daemonBin := fs.String("daemon-bin", "mesh-daemon", "Daemon binary name/path for hooks")
	claude := fs.Bool("claude", false, "Install Claude Code & Desktop integration")
	openai := fs.Bool("openai", false, "Install ChatGPT & OpenAI Codex integration")
	antigravity := fs.Bool("antigravity", false, "Install Google Antigravity integration")
	installHooks := fs.Bool("hooks", true, "Install Git pre-commit hook")
	if err := fs.Parse(args); err != nil {
		return err
	}

	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	proj := loadProjectOrDefault(repoRoot)

	res, err := adapters.InstallIntegrations(adapters.InstallOptions{
		RepoRoot:     repoRoot,
		SourceDir:    *sourceFlag,
		Project:      proj,
		MCPHTTPURL:   *mcpURL,
		DaemonBinary: *daemonBin,
		Claude:       *claude,
		OpenAI:       *openai,
		Antigravity:  *antigravity,
		InstallHooks: *installHooks,
	})
	if err != nil {
		return err
	}
	for _, f := range res.UpdatedFiles {
		fmt.Printf("installed %s\n", f)
	}
	return nil
}

// --- Subcommand: login ---

func runLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	edgeURLFlag := fs.String("edge-url", "", "MeshHQ Edge base URL")
	runtimeFlag := fs.String("runtime", protocol.RuntimeClaudeCode, "Agent runtime (claude_code|codex|chatgpt|antigravity)")
	handleFlag := fs.String("handle", "", "Optional swarm handle")
	if err := fs.Parse(args); err != nil {
		return err
	}

	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	proj := loadProjectOrDefault(repoRoot)
	edgeURL := *edgeURLFlag
	if edgeURL == "" {
		edgeURL = proj.EffectiveEdgeURL()
	}
	if edgeURL == "" {
		return errors.New("edge URL required via --edge-url, MESHHQ_EDGE_URL, or .mesh/project.yaml")
	}

	credStore := config.DefaultCredentialStore()
	creds, err := config.EnsureCredentials(credStore, proj.Repo, *handleFlag)
	if err != nil {
		return err
	}
	kp, err := creds.Keypair()
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	dc, err := syncclient.StartDeviceAuth(ctx, edgeURL, creds.DeviceID, kp.PublicKeyBase64(), proj.Repo, *runtimeFlag)
	if err != nil {
		return err
	}

	fmt.Printf("MeshHQ V2 Device Authorization\n")
	fmt.Printf("  Device ID : %s\n", creds.DeviceID)
	fmt.Printf("  User Code : %s\n", dc.UserCode)
	fmt.Printf("  Verify URL: %s\n\n", dc.VerificationURIComplete)
	fmt.Printf("Waiting for one-time device approval...\n")

	interval := time.Duration(dc.Interval) * time.Second
	if interval < 2*time.Second {
		interval = 5 * time.Second
	}
	deadline := time.Now().Add(time.Duration(dc.ExpiresIn) * time.Second)

	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(interval):
		}
		tok, status, err := syncclient.PollDeviceToken(ctx, edgeURL, dc.DeviceCode)
		if err != nil {
			continue
		}
		switch status {
		case http.StatusOK:
			creds.GitHubLogin = tok.UserLogin
			creds.EdgeURL = edgeURL
			creds.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			if err := credStore.Save(proj.Repo, creds); err != nil {
				return err
			}
			fmt.Printf("Authenticated as %s (device=%s, repo=%s, store=%s)\n", creds.GitHubLogin, creds.DeviceID, proj.Repo, credStore.BackendName())
			return nil
		case http.StatusAccepted:
			continue
		case http.StatusForbidden:
			return errors.New("device authorization denied")
		case http.StatusGone:
			return errors.New("device code expired; run mesh-daemon login again")
		}
	}
	return errors.New("device authorization timed out")
}

// --- Subcommand: init ---

func runInit(args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	slugFlag := fs.String("slug", "", "GitHub owner/repo slug")
	branchFlag := fs.String("branch", "", "Default branch name")
	edgeURLFlag := fs.String("edge-url", "http://127.0.0.1:8787", "Edge Worker base URL")
	force := fs.Bool("force", false, "Overwrite existing .mesh/project.yaml")
	if err := fs.Parse(args); err != nil {
		return err
	}

	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	projFile := config.ProjectFilePath(repoRoot)
	if _, err := os.Stat(projFile); err == nil && !*force {
		fmt.Printf("Already initialized: %s (use --force to overwrite)\n", projFile)
		return nil
	}

	gitMgr := gitops.NewManager(repoRoot)
	slug := *slugFlag
	if slug == "" {
		slug, _ = gitMgr.RemoteOwnerRepo(context.Background())
	}
	branch := *branchFlag
	if branch == "" {
		branch, _ = gitMgr.CurrentBranch(context.Background(), repoRoot)
	}
	cfg := config.DefaultProjectConfig(slug, branch)
	cfg.EdgeURL = *edgeURLFlag

	if err := config.SaveProject(repoRoot, cfg); err != nil {
		return err
	}
	fmt.Printf("Initialized %s (version=2, repo=%s, default_branch=%s)\n", projFile, cfg.Repo, cfg.DefaultBranch)
	return nil
}

// --- Subcommand: check-lease (PreToolUse <5ms IPC) ---

func runCheckLease(args []string) error {
	fs := flag.NewFlagSet("check-lease", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	worktreeFlag := fs.String("worktree", "", "Worktree directory (inferred from --path or cwd if omitted)")
	pathFlag := fs.String("path", "", "File path to check")
	handleFlag := fs.String("handle", "", "Calling swarm handle (@builder-a|@builder-b|@verifier)")
	agentIDAlias := fs.String("agent-id", "", "Alias for --handle")
	toolName := fs.String("tool", "Edit", "Tool name (Edit|Write|MultiEdit)")
	hookStdin := fs.Bool("hook-stdin", false, "Read PreToolUse hook JSON payload from stdin")
	if err := fs.Parse(args); err != nil {
		return err
	}

	targetPath := strings.TrimSpace(*pathFlag)
	if strings.HasPrefix(targetPath, "$") {
		targetPath = ""
	}
	tName := *toolName
	if *hookStdin {
		if p, tn := parseHookStdin(); p != "" {
			if targetPath == "" {
				targetPath = p
			}
			if tn != "" {
				tName = tn
			}
		}
	}
	if targetPath == "" && fs.NArg() > 0 {
		targetPath = fs.Arg(0)
	}
	if targetPath == "" {
		return nil
	}

	handle := resolveHandleFlag(*handleFlag, *agentIDAlias)
	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	wtDir := strings.TrimSpace(*worktreeFlag)
	if wtDir == "" {
		cwd, _ := os.Getwd()
		wtDir = ipc.InferWorktreeRoot(repoRoot, targetPath, cwd)
	}
	proj := loadProjectOrDefault(repoRoot)
	cli := ipc.NewClient(computeRepoHash(proj, repoRoot))

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	resp, err := cli.CheckLease(ctx, protocol.IPCCheckLeaseRequest{
		Handle:   handle,
		Path:     targetPath,
		ToolName: tName,
		Worktree: wtDir,
	})
	if err != nil {
		return nil
	}

	enc, _ := json.Marshal(resp)
	fmt.Println(string(enc))
	if !resp.Allowed {
		return &exitCodeError{
			code: 2,
			msg: fmt.Sprintf("LEASE BLOCKED (%s): %s held by %s (intent: %q, eta: %ds). %s",
				resp.Reason, targetPath, resp.Holder, resp.Intent, resp.ETASec, resp.NegotiationHint),
		}
	}
	return nil
}

// --- Subcommand: record-edit (PostToolUse IPC) ---

func runRecordEdit(args []string) error {
	fs := flag.NewFlagSet("record-edit", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	worktreeFlag := fs.String("worktree", "", "Worktree directory (inferred from --path or cwd if omitted)")
	pathFlag := fs.String("path", "", "Modified file path")
	handleFlag := fs.String("handle", "", "Calling swarm handle")
	agentIDAlias := fs.String("agent-id", "", "Alias for --handle")
	hookStdin := fs.Bool("hook-stdin", false, "Read PostToolUse hook JSON payload from stdin")
	if err := fs.Parse(args); err != nil {
		return err
	}

	targetPath := strings.TrimSpace(*pathFlag)
	if strings.HasPrefix(targetPath, "$") {
		targetPath = ""
	}
	if *hookStdin {
		if p, _ := parseHookStdin(); p != "" && targetPath == "" {
			targetPath = p
		}
	}
	if targetPath == "" && fs.NArg() > 0 {
		targetPath = fs.Arg(0)
	}
	if targetPath == "" {
		return nil
	}

	handle := resolveHandleFlag(*handleFlag, *agentIDAlias)
	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	wtDir := strings.TrimSpace(*worktreeFlag)
	if wtDir == "" {
		cwd, _ := os.Getwd()
		wtDir = ipc.InferWorktreeRoot(repoRoot, targetPath, cwd)
	}
	proj := loadProjectOrDefault(repoRoot)
	cli := ipc.NewClient(computeRepoHash(proj, repoRoot))

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	resp, err := cli.RecordEdit(ctx, protocol.IPCRecordEditRequest{
		Handle:   handle,
		Path:     targetPath,
		Worktree: wtDir,
	})
	if err != nil {
		return nil
	}
	enc, _ := json.Marshal(resp)
	fmt.Println(string(enc))
	return nil
}

// --- Subcommand: verify-commit (Git pre-commit hook) ---

func runVerifyCommit(args []string) error {
	fs := flag.NewFlagSet("verify-commit", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	worktreeFlag := fs.String("worktree", "", "Worktree directory (defaults to current directory)")
	handleFlag := fs.String("handle", "", "Calling swarm handle")
	agentIDAlias := fs.String("agent-id", "", "Alias for --handle")
	if err := fs.Parse(args); err != nil {
		return err
	}

	handle := resolveHandleFlag(*handleFlag, *agentIDAlias)
	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	wtDir := *worktreeFlag
	if wtDir == "" {
		wtDir, _ = os.Getwd()
	}
	proj := loadProjectOrDefault(repoRoot)
	gitMgr := gitops.NewManager(repoRoot)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	stagedFiles, _ := gitMgr.StagedFiles(ctx, wtDir)
	stagedDiff, _ := gitMgr.StagedDiff(ctx, wtDir)

	cli := ipc.NewClient(computeRepoHash(proj, repoRoot))
	resp, err := cli.VerifyCommit(ctx, protocol.IPCVerifyCommitRequest{
		Handle:      handle,
		Worktree:    wtDir,
		StagedFiles: stagedFiles,
		DiffPreview: stagedDiff,
	})
	if err != nil {
		// Offline fallback: ALWAYS enforce secret scrubbing even when daemon is stopped.
		var violations []protocol.IPCVerifyCommitViolation
		for _, find := range scrub.Default.Scan(stagedDiff) {
			violations = append(violations, protocol.IPCVerifyCommitViolation{
				Kind:   "SECRET_DETECTED",
				Path:   fmt.Sprintf("diff:line:%d", find.Line),
				Detail: fmt.Sprintf("Secret detected: %s (%s)", find.Rule, find.MatchPrefix),
			})
		}
		if len(violations) > 0 {
			for _, v := range violations {
				fmt.Fprintf(os.Stderr, "[%s] %s: %s\n", v.Kind, v.Path, v.Detail)
			}
			return &exitCodeError{code: 1, msg: "commit blocked by mesh-daemon verify-commit"}
		}
		return nil
	}

	enc, _ := json.Marshal(resp)
	fmt.Println(string(enc))
	if !resp.Allowed {
		for _, v := range resp.Violations {
			fmt.Fprintf(os.Stderr, "[%s] %s: %s\n", v.Kind, v.Path, v.Detail)
		}
		return &exitCodeError{code: 1, msg: "commit blocked by mesh-daemon verify-commit"}
	}
	return nil
}

// --- Subcommand: status ---

func runStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	repoFlag := fs.String("repo", "", "Repository root directory")
	handleFlag := fs.String("handle", "", "Swarm handle")
	agentIDAlias := fs.String("agent-id", "", "Alias for --handle")
	if err := fs.Parse(args); err != nil {
		return err
	}
	handle := resolveHandleFlag(*handleFlag, *agentIDAlias)
	repoRoot, err := resolveRepoRoot(*repoFlag)
	if err != nil {
		return err
	}
	proj := loadProjectOrDefault(repoRoot)
	cli := ipc.NewClient(computeRepoHash(proj, repoRoot))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	resp, err := cli.Status(ctx, handle)
	if err != nil {
		return err
	}
	out, _ := json.MarshalIndent(resp, "", "  ")
	fmt.Println(string(out))
	return nil
}

func parseHookStdin() (filePath string, toolName string) {
	info, err := os.Stdin.Stat()
	if err != nil || (info.Mode()&os.ModeCharDevice) != 0 {
		return "", ""
	}
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, 256*1024))
	if err != nil || len(raw) == 0 {
		return "", ""
	}
	var hook struct {
		ToolName  string `json:"tool_name"`
		ToolInput struct {
			FilePath string `json:"file_path"`
			Path     string `json:"path"`
		} `json:"tool_input"`
	}
	if err := json.Unmarshal(raw, &hook); err != nil {
		return "", ""
	}
	p := hook.ToolInput.FilePath
	if p == "" {
		p = hook.ToolInput.Path
	}
	return p, hook.ToolName
}

func normalizeProtocolSymbolKind(k string) string {
	switch k {
	case "function":
		return "func"
	case "func", "method", "struct", "interface", "class", "type", "const", "var":
		return k
	default:
		return "other"
	}
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
