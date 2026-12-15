package config

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
)

// ProjectConfig mirrors `.mesh/project.yaml` and contracts/project.schema.json (V2).
type ProjectConfig struct {
	Version       int          `yaml:"version" json:"version"`
	Repo          string       `yaml:"repo" json:"repo"`
	DefaultBranch string       `yaml:"default_branch" json:"default_branch"`
	EdgeURL       string       `yaml:"edge_url,omitempty" json:"edge_url,omitempty"`
	ContractPaths []string     `yaml:"contract_paths" json:"contract_paths"`
	Modules       []ModuleSpec `yaml:"modules" json:"modules"`
	SwarmPolicy   SwarmPolicy  `yaml:"swarm_policy" json:"swarm_policy"`
	LeasePolicy   LeasePolicy  `yaml:"lease_policy" json:"lease_policy"`
}

type ModuleSpec struct {
	Name        string   `yaml:"name" json:"name"`
	Description string   `yaml:"description,omitempty" json:"description,omitempty"`
	Paths       []string `yaml:"paths" json:"paths"`
	Verify      []string `yaml:"verify" json:"verify"`
}

type SwarmPolicy struct {
	MaxAgents               int  `yaml:"max_agents" json:"max_agents"`
	RequireCrossModelReview bool `yaml:"require_cross_model_review" json:"require_cross_model_review"`
	ContractConsensusVotes  int  `yaml:"contract_consensus_votes" json:"contract_consensus_votes"`
	MonitorIntervalSeconds  int  `yaml:"monitor_interval_seconds" json:"monitor_interval_seconds"`
	DeadlockBreakSeconds    int  `yaml:"deadlock_break_seconds" json:"deadlock_break_seconds"`
	StallAlertSeconds       int  `yaml:"stall_alert_seconds" json:"stall_alert_seconds"`
	MaxCIRetries            int  `yaml:"max_ci_retries" json:"max_ci_retries"`
}

type LeasePolicy struct {
	TTLSeconds               int  `yaml:"ttl_seconds" json:"ttl_seconds"`
	HeartbeatSeconds         int  `yaml:"heartbeat_seconds" json:"heartbeat_seconds"`
	ShadowWIPIntervalSeconds int  `yaml:"shadow_wip_interval_seconds" json:"shadow_wip_interval_seconds"`
	MaxContextCapsuleTokens  int  `yaml:"max_context_capsule_tokens" json:"max_context_capsule_tokens"`
	MaxBoardDeltaTokens      int  `yaml:"max_board_delta_tokens" json:"max_board_delta_tokens"`
	E2EEEnabled              bool `yaml:"e2ee_enabled,omitempty" json:"e2ee_enabled,omitempty"`
}

var (
	repoSlugRe   = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	moduleNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
)

// DefaultProjectConfig builds a valid V2 `.mesh/project.yaml` for `mesh-daemon init`.
func DefaultProjectConfig(repo, defaultBranch string) *ProjectConfig {
	if repo == "" || !repoSlugRe.MatchString(repo) {
		repo = "local/workspace"
	}
	if defaultBranch == "" {
		defaultBranch = "main"
	}
	return &ProjectConfig{
		Version:       2,
		Repo:          repo,
		DefaultBranch: defaultBranch,
		EdgeURL:       "http://127.0.0.1:8787",
		ContractPaths: []string{
			"contracts/**",
		},
		Modules: []ModuleSpec{
			{
				Name:        "core",
				Description: "Default workspace module",
				Paths:       []string{"**"},
				Verify:      []string{"git status --short"},
			},
		},
		SwarmPolicy: SwarmPolicy{
			MaxAgents:               3,
			RequireCrossModelReview: true,
			ContractConsensusVotes:  2,
			MonitorIntervalSeconds:  120,
			DeadlockBreakSeconds:    30,
			StallAlertSeconds:       300,
			MaxCIRetries:            3,
		},
		LeasePolicy: LeasePolicy{
			TTLSeconds:               90,
			HeartbeatSeconds:         30,
			ShadowWIPIntervalSeconds: 45,
			MaxContextCapsuleTokens:  800,
			MaxBoardDeltaTokens:      400,
			E2EEEnabled:              false,
		},
	}
}

func ProjectFilePath(repoRoot string) string {
	return filepath.Join(repoRoot, ".mesh", "project.yaml")
}

func LoadProject(repoRoot string) (*ProjectConfig, error) {
	p := ProjectFilePath(repoRoot)
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", p, err)
	}
	return ParseProject(data)
}

func ParseProject(data []byte) (*ProjectConfig, error) {
	var cfg ProjectConfig
	dec := yaml.NewDecoder(strings.NewReader(string(data)))
	dec.KnownFields(true)
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("config: parse project.yaml: %w", err)
	}
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func SaveProject(repoRoot string, cfg *ProjectConfig) error {
	cfg.ApplyDefaults()
	if err := cfg.Validate(); err != nil {
		return err
	}
	p := ProjectFilePath(repoRoot)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return fmt.Errorf("config: mkdir .mesh: %w", err)
	}
	out, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("config: marshal project.yaml: %w", err)
	}
	return os.WriteFile(p, out, 0o644)
}

func (c *ProjectConfig) ApplyDefaults() {
	if c.DefaultBranch == "" {
		c.DefaultBranch = "main"
	}
	if envURL := strings.TrimSpace(os.Getenv("MESHHQ_EDGE_URL")); envURL != "" {
		c.EdgeURL = envURL
	}
	if c.SwarmPolicy.MaxAgents == 0 {
		c.SwarmPolicy.MaxAgents = 3
	}
	if c.SwarmPolicy.ContractConsensusVotes == 0 {
		c.SwarmPolicy.ContractConsensusVotes = 2
	}
	if c.SwarmPolicy.MonitorIntervalSeconds == 0 {
		c.SwarmPolicy.MonitorIntervalSeconds = 120
	}
	if c.SwarmPolicy.DeadlockBreakSeconds == 0 {
		c.SwarmPolicy.DeadlockBreakSeconds = 30
	}
	if c.SwarmPolicy.StallAlertSeconds == 0 {
		c.SwarmPolicy.StallAlertSeconds = 300
	}
	if c.SwarmPolicy.MaxCIRetries == 0 {
		c.SwarmPolicy.MaxCIRetries = 3
	}
	if c.LeasePolicy.TTLSeconds == 0 {
		c.LeasePolicy.TTLSeconds = 90
	}
	if c.LeasePolicy.HeartbeatSeconds == 0 {
		c.LeasePolicy.HeartbeatSeconds = 30
	}
	if c.LeasePolicy.ShadowWIPIntervalSeconds == 0 {
		c.LeasePolicy.ShadowWIPIntervalSeconds = 45
	}
	if c.LeasePolicy.MaxContextCapsuleTokens == 0 {
		c.LeasePolicy.MaxContextCapsuleTokens = 800
	}
	if c.LeasePolicy.MaxBoardDeltaTokens == 0 {
		c.LeasePolicy.MaxBoardDeltaTokens = 400
	}
}

func (c *ProjectConfig) Validate() error {
	if c.Version != 2 {
		return fmt.Errorf("config: version must be 2, got %d", c.Version)
	}
	if !repoSlugRe.MatchString(c.Repo) {
		return fmt.Errorf("config: repo %q must match owner/repo", c.Repo)
	}
	if strings.TrimSpace(c.DefaultBranch) == "" {
		return errors.New("config: default_branch is required")
	}
	if len(c.Modules) == 0 {
		return errors.New("config: at least one module is required")
	}
	seenMod := map[string]struct{}{}
	for _, m := range c.Modules {
		if !moduleNameRe.MatchString(m.Name) {
			return fmt.Errorf("config: invalid module name %q", m.Name)
		}
		if _, dup := seenMod[m.Name]; dup {
			return fmt.Errorf("config: duplicate module %q", m.Name)
		}
		seenMod[m.Name] = struct{}{}
		if len(m.Paths) == 0 {
			return fmt.Errorf("config: module %q must declare at least one path", m.Name)
		}
		if len(m.Verify) == 0 {
			return fmt.Errorf("config: module %q must declare at least one verify command", m.Name)
		}
	}
	sp := c.SwarmPolicy
	if sp.MaxAgents < 2 || sp.MaxAgents > 3 {
		return fmt.Errorf("config: swarm_policy.max_agents (%d) must be 2 or 3", sp.MaxAgents)
	}
	if sp.ContractConsensusVotes < 2 || sp.ContractConsensusVotes > 3 {
		return fmt.Errorf("config: swarm_policy.contract_consensus_votes (%d) must be 2 or 3", sp.ContractConsensusVotes)
	}
	if sp.MonitorIntervalSeconds < 30 || sp.MonitorIntervalSeconds > 300 {
		return fmt.Errorf("config: swarm_policy.monitor_interval_seconds (%d) must be in [30, 300]", sp.MonitorIntervalSeconds)
	}
	if sp.DeadlockBreakSeconds < 10 || sp.DeadlockBreakSeconds > 120 {
		return fmt.Errorf("config: swarm_policy.deadlock_break_seconds (%d) must be in [10, 120]", sp.DeadlockBreakSeconds)
	}
	if sp.StallAlertSeconds < 60 || sp.StallAlertSeconds > 1800 {
		return fmt.Errorf("config: swarm_policy.stall_alert_seconds (%d) must be in [60, 1800]", sp.StallAlertSeconds)
	}
	if sp.MaxCIRetries < 1 || sp.MaxCIRetries > 10 {
		return fmt.Errorf("config: swarm_policy.max_ci_retries (%d) must be in [1, 10]", sp.MaxCIRetries)
	}

	lp := c.LeasePolicy
	if lp.TTLSeconds < 15 || lp.TTLSeconds > 600 {
		return fmt.Errorf("config: lease_policy.ttl_seconds (%d) must be in [15, 600]", lp.TTLSeconds)
	}
	if lp.HeartbeatSeconds < 5 || lp.HeartbeatSeconds > 120 {
		return fmt.Errorf("config: lease_policy.heartbeat_seconds (%d) must be in [5, 120]", lp.HeartbeatSeconds)
	}
	if lp.ShadowWIPIntervalSeconds < 10 || lp.ShadowWIPIntervalSeconds > 300 {
		return fmt.Errorf("config: lease_policy.shadow_wip_interval_seconds (%d) must be in [10, 300]", lp.ShadowWIPIntervalSeconds)
	}
	if lp.MaxContextCapsuleTokens < 200 || lp.MaxContextCapsuleTokens > 800 {
		return fmt.Errorf("config: lease_policy.max_context_capsule_tokens (%d) must be in [200, 800]", lp.MaxContextCapsuleTokens)
	}
	if lp.MaxBoardDeltaTokens < 100 || lp.MaxBoardDeltaTokens > 400 {
		return fmt.Errorf("config: lease_policy.max_board_delta_tokens (%d) must be in [100, 400]", lp.MaxBoardDeltaTokens)
	}
	return nil
}

func (c *ProjectConfig) EffectiveEdgeURL() string {
	if envURL := strings.TrimSpace(os.Getenv("MESHHQ_EDGE_URL")); envURL != "" {
		return strings.TrimRight(envURL, "/")
	}
	return strings.TrimRight(c.EdgeURL, "/")
}

func (c *ProjectConfig) MatchesContractPath(relPath string) bool {
	return MatchAnyGlob(c.ContractPaths, relPath)
}

func (c *ProjectConfig) ModuleForPath(relPath string) string {
	for _, m := range c.Modules {
		if MatchAnyGlob(m.Paths, relPath) {
			return m.Name
		}
	}
	return "general"
}

func (c *ProjectConfig) VerifyCommandsForPaths(paths []string) []string {
	seen := map[string]struct{}{}
	var cmds []string
	for _, p := range paths {
		for _, m := range c.Modules {
			if MatchAnyGlob(m.Paths, p) {
				for _, cmd := range m.Verify {
					if _, ok := seen[cmd]; !ok {
						seen[cmd] = struct{}{}
						cmds = append(cmds, cmd)
					}
				}
			}
		}
	}
	return cmds
}

func MatchAnyGlob(patterns []string, relPath string) bool {
	norm := NormalizeRepoPath(relPath)
	for _, pat := range patterns {
		if GlobMatch(NormalizeRepoPath(pat), norm) {
			return true
		}
	}
	return false
}

func NormalizeRepoPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	p = strings.TrimPrefix(p, "./")
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return ""
	}
	return path.Clean(p)
}

func GlobMatch(pattern, target string) bool {
	if pattern == "**" || pattern == target {
		return true
	}
	patSegs := strings.Split(pattern, "/")
	tgtSegs := strings.Split(target, "/")
	return matchSegments(patSegs, tgtSegs)
}

func matchSegments(pat, tgt []string) bool {
	for len(pat) > 0 {
		if pat[0] == "**" {
			for len(pat) > 1 && pat[1] == "**" {
				pat = pat[1:]
			}
			if len(pat) == 1 {
				return true
			}
			for i := 0; i <= len(tgt); i++ {
				if matchSegments(pat[1:], tgt[i:]) {
					return true
				}
			}
			return false
		}
		if len(tgt) == 0 {
			return false
		}
		ok, err := path.Match(pat[0], tgt[0])
		if err != nil || !ok {
			return false
		}
		pat = pat[1:]
		tgt = tgt[1:]
	}
	return len(tgt) == 0
}
