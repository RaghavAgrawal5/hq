package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestProjectConfigParseAndGlobMatching(t *testing.T) {
	yamlDoc := `
version: 2
repo: meshhq/meshhq
default_branch: main
edge_url: http://127.0.0.1:8787
contract_paths:
  - "contracts/**"
  - "edge/src/types.ts"
modules:
  - name: daemon
    paths: ["daemon/**"]
    verify: ["go test ./..."]
  - name: edge
    paths: ["edge/**"]
    verify: ["npm test"]
swarm_policy:
  max_agents: 3
  require_cross_model_review: true
  contract_consensus_votes: 2
  monitor_interval_seconds: 120
  deadlock_break_seconds: 30
  stall_alert_seconds: 300
  max_ci_retries: 3
lease_policy:
  ttl_seconds: 90
  heartbeat_seconds: 30
  shadow_wip_interval_seconds: 45
  max_context_capsule_tokens: 800
  max_board_delta_tokens: 400
`
	cfg, err := ParseProject([]byte(yamlDoc))
	if err != nil {
		t.Fatalf("ParseProject failed: %v", err)
	}
	if !cfg.MatchesContractPath("contracts/protocol.schema.json") {
		t.Fatalf("expected contracts/protocol.schema.json to match contract_paths")
	}
	if !cfg.MatchesContractPath("contracts\\mcp-tools.schema.json") {
		t.Fatalf("expected windows backslash path to match contract_paths")
	}
	if cfg.MatchesContractPath("daemon/internal/lease/store.go") {
		t.Fatalf("daemon file should not match contract_paths")
	}
	if mod := cfg.ModuleForPath("daemon/internal/lease/store.go"); mod != "daemon" {
		t.Fatalf("expected module daemon, got %q", mod)
	}
	cmds := cfg.VerifyCommandsForPaths([]string{"daemon/cmd/mesh-daemon/main.go", "edge/src/index.ts"})
	if len(cmds) != 2 {
		t.Fatalf("expected 2 verify commands, got %v", cmds)
	}
	if cfg.SwarmPolicy.MaxAgents != 3 || cfg.LeasePolicy.MaxBoardDeltaTokens != 400 {
		t.Fatalf("unexpected V2 policy values: %+v %+v", cfg.SwarmPolicy, cfg.LeasePolicy)
	}
}

func TestEd25519KeypairAndJWTSignVerify(t *testing.T) {
	kp, err := GenerateKeypair()
	if err != nil {
		t.Fatalf("GenerateKeypair: %v", err)
	}
	restored, err := KeypairFromSeedBase64(kp.SeedBase64())
	if err != nil {
		t.Fatalf("KeypairFromSeedBase64: %v", err)
	}
	if restored.KeyID != kp.KeyID || restored.PublicKeyBase64() != kp.PublicKeyBase64() {
		t.Fatalf("restored keypair mismatch")
	}

	tok, err := kp.SignJWT(JWTClaims{
		Subject:   "@builder-a",
		DeviceID:  "dev-laptop-1",
		Repo:      "meshhq/meshhq",
		UserLogin: "raghav",
	}, 15*time.Minute)
	if err != nil {
		t.Fatalf("SignJWT: %v", err)
	}

	claims, err := VerifyJWT(tok, kp.Public, time.Now().UTC())
	if err != nil {
		t.Fatalf("VerifyJWT failed: %v", err)
	}
	if claims.Subject != "@builder-a" || claims.Repo != "meshhq/meshhq" || claims.Audience != "meshhq-edge" || claims.JWTID == "" {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	if _, err := VerifyJWT(tok, kp.Public, time.Now().UTC().Add(20*time.Minute)); err == nil {
		t.Fatalf("expected expired JWT to fail verification")
	}

	other, _ := GenerateKeypair()
	if _, err := VerifyJWT(tok, other.Public, time.Now().UTC()); err == nil {
		t.Fatalf("expected JWT verified with wrong key to fail")
	}
}

func TestEncryptedFileCredentialStoreRoundTrip(t *testing.T) {
	store := NewEncryptedFileStore(filepath.Join(t.TempDir(), "creds.enc"), "test-passphrase-123")
	creds, err := EnsureCredentials(store, "meshhq/meshhq", "@builder-a")
	if err != nil {
		t.Fatalf("EnsureCredentials: %v", err)
	}
	if creds.AgentID != "@builder-a" || creds.PrivateKeySeedB64 == "" {
		t.Fatalf("unexpected creds: %+v", creds)
	}

	loaded, err := store.Load("meshhq/meshhq")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if loaded.KeyID != creds.KeyID || loaded.PrivateKeySeedB64 != creds.PrivateKeySeedB64 {
		t.Fatalf("loaded creds mismatch")
	}

	wrong := NewEncryptedFileStore(store.Path, "wrong-passphrase")
	if _, err := wrong.Load("meshhq/meshhq"); err == nil {
		t.Fatalf("expected wrong passphrase to fail decryption")
	}
}

func TestLoadMonorepoProjectYAMLIfPresent(t *testing.T) {
	monorepoRoot := filepath.Clean(filepath.Join("..", "..", ".."))
	if _, err := os.Stat(ProjectFilePath(monorepoRoot)); err != nil {
		t.Skip("monorepo .mesh/project.yaml not present")
	}
	cfg, err := LoadProject(monorepoRoot)
	if err != nil {
		t.Fatalf("LoadProject(monorepo): %v", err)
	}
	if cfg.Version != 2 || cfg.Repo != "meshhq/meshhq" || cfg.SwarmPolicy.MaxAgents != 3 || cfg.LeasePolicy.MaxBoardDeltaTokens != 400 {
		t.Fatalf("unexpected monorepo project config: %+v", cfg)
	}
}
