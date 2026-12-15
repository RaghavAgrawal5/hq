package config

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const (
	// DefaultCredentialService is the OS keychain service / target identifier.
	DefaultCredentialService = "MeshHQ-Daemon"
)

// ErrCredentialsNotFound is returned when no credentials have been stored yet.
var ErrCredentialsNotFound = errors.New("config: credentials not found")

// Credentials holds daemon identity, Ed25519 key material, edge token, and optional E2EE key.
type Credentials struct {
	UserID            string `json:"user_id,omitempty"`
	GitHubLogin       string `json:"github_login,omitempty"`
	DeviceID          string `json:"device_id"`
	AgentID           string `json:"agent_id"`
	EdgeURL           string `json:"edge_url,omitempty"`
	AccessToken       string `json:"access_token,omitempty"`
	PrivateKeySeedB64 string `json:"private_key_seed_b64"`
	PublicKeyB64      string `json:"public_key_b64"`
	KeyID             string `json:"key_id"`
	E2EEKeyB64        string `json:"e2ee_key_b64,omitempty"`
	UpdatedAt         string `json:"updated_at"`
}

// Keypair reconstructs the stored Ed25519 keypair.
func (c *Credentials) Keypair() (*Keypair, error) {
	return KeypairFromSeedBase64(c.PrivateKeySeedB64)
}

// E2EEKey decodes the optional 32-byte AES-256-GCM key, returning nil if E2EE is not configured.
func (c *Credentials) E2EEKey() ([]byte, error) {
	if c.E2EEKeyB64 == "" {
		return nil, nil
	}
	raw, err := base64.StdEncoding.DecodeString(c.E2EEKeyB64)
	if err != nil {
		raw, err = base64.RawURLEncoding.DecodeString(c.E2EEKeyB64)
		if err != nil {
			return nil, fmt.Errorf("config: decode e2ee key: %w", err)
		}
	}
	if len(raw) != 32 {
		return nil, fmt.Errorf("config: e2ee key must be 32 bytes, got %d", len(raw))
	}
	return raw, nil
}

// CredentialStore persists and retrieves daemon credentials.
type CredentialStore interface {
	Save(account string, creds *Credentials) error
	Load(account string) (*Credentials, error)
	Delete(account string) error
	BackendName() string
}

// DefaultCredentialStore returns the OS-native keychain store with automatic
// AES-256-GCM encrypted file fallback when OS keychains are unavailable.
func DefaultCredentialStore() CredentialStore {
	fallbackPath := DefaultEncryptedCredentialsPath()
	return &ChainedCredentialStore{
		Primary:  newOSKeychainStore(DefaultCredentialService),
		Fallback: NewEncryptedFileStore(fallbackPath, ""),
	}
}

// DefaultEncryptedCredentialsPath returns the platform-appropriate encrypted credentials file path.
func DefaultEncryptedCredentialsPath() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".config")
	}
	return filepath.Join(dir, "meshhq", "credentials.enc")
}

// EnsureCredentials loads existing credentials for account or generates a fresh
// local Ed25519 identity and persists it.
func EnsureCredentials(store CredentialStore, account, defaultAgentID string) (*Credentials, error) {
	if creds, err := store.Load(account); err == nil {
		if creds.PrivateKeySeedB64 != "" {
			return creds, nil
		}
	}
	kp, err := GenerateKeypair()
	if err != nil {
		return nil, err
	}
	host, _ := os.Hostname()
	if host == "" {
		host = runtime.GOOS
	}
	deviceID := fmt.Sprintf("dev_%s_%s", sanitizeID(host), kp.KeyID[len(kp.KeyID)-6:])
	agentID := defaultAgentID
	if agentID == "" {
		agentID = fmt.Sprintf("agent_%s", kp.KeyID[len(kp.KeyID)-8:])
	}
	creds := &Credentials{
		DeviceID:          deviceID,
		AgentID:           agentID,
		PrivateKeySeedB64: kp.SeedBase64(),
		PublicKeyB64:      kp.PublicKeyBase64(),
		KeyID:             kp.KeyID,
		UpdatedAt:         time.Now().UTC().Format(time.RFC3339),
	}
	if err := store.Save(account, creds); err != nil {
		return nil, err
	}
	return creds, nil
}

func sanitizeID(s string) string {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' {
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		return "local"
	}
	if len(out) > 16 {
		out = out[:16]
	}
	return string(out)
}

// ChainedCredentialStore tries Primary (OS keychain) and seamlessly falls back to Fallback (encrypted file).
type ChainedCredentialStore struct {
	Primary  CredentialStore
	Fallback CredentialStore
}

func (c *ChainedCredentialStore) BackendName() string {
	if c.Primary != nil {
		return c.Primary.BackendName() + "+" + c.Fallback.BackendName()
	}
	return c.Fallback.BackendName()
}

func (c *ChainedCredentialStore) Save(account string, creds *Credentials) error {
	if c.Primary != nil {
		if err := c.Primary.Save(account, creds); err == nil {
			return nil
		}
	}
	return c.Fallback.Save(account, creds)
}

func (c *ChainedCredentialStore) Load(account string) (*Credentials, error) {
	if c.Primary != nil {
		if creds, err := c.Primary.Load(account); err == nil {
			return creds, nil
		}
	}
	return c.Fallback.Load(account)
}

func (c *ChainedCredentialStore) Delete(account string) error {
	var firstErr error
	if c.Primary != nil {
		if err := c.Primary.Delete(account); err != nil && !errors.Is(err, ErrCredentialsNotFound) {
			firstErr = err
		}
	}
	if err := c.Fallback.Delete(account); err != nil && !errors.Is(err, ErrCredentialsNotFound) && firstErr == nil {
		firstErr = err
	}
	return firstErr
}

// EncryptedFileStore stores credentials in an AES-256-GCM encrypted JSON envelope with 0600 permissions.
type EncryptedFileStore struct {
	Path       string
	Passphrase string
}

// NewEncryptedFileStore constructs an encrypted file credential store at path.
func NewEncryptedFileStore(path, passphrase string) *EncryptedFileStore {
	return &EncryptedFileStore{
		Path:       path,
		Passphrase: passphrase,
	}
}

func (e *EncryptedFileStore) BackendName() string {
	return "encrypted-file"
}

type encryptedFileEnvelope struct {
	Version  int               `json:"version"`
	Accounts map[string]string `json:"accounts"`
}

func (e *EncryptedFileStore) deriveKey() []byte {
	secret := e.Passphrase
	if secret == "" {
		if envKey := os.Getenv("MESHHQ_CREDENTIAL_KEY"); envKey != "" {
			secret = envKey
		} else {
			host, _ := os.Hostname()
			home, _ := os.UserHomeDir()
			secret = fmt.Sprintf("meshhq-v1:%s:%s:%s", runtime.GOOS, host, home)
		}
	}
	sum := sha256.Sum256([]byte(secret))
	return sum[:]
}

func (e *EncryptedFileStore) Save(account string, creds *Credentials) error {
	env := e.readEnvelope()
	if env.Accounts == nil {
		env.Accounts = map[string]string{}
	}
	plain, err := json.Marshal(creds)
	if err != nil {
		return fmt.Errorf("config: marshal creds: %w", err)
	}
	enc, err := encryptAESGCM(e.deriveKey(), plain, []byte(account))
	if err != nil {
		return err
	}
	env.Version = 1
	env.Accounts[account] = enc

	data, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(e.Path), 0o700); err != nil {
		return fmt.Errorf("config: mkdir creds dir: %w", err)
	}
	return os.WriteFile(e.Path, data, 0o600)
}

func (e *EncryptedFileStore) Load(account string) (*Credentials, error) {
	env := e.readEnvelope()
	enc, ok := env.Accounts[account]
	if !ok || enc == "" {
		return nil, ErrCredentialsNotFound
	}
	plain, err := decryptAESGCM(e.deriveKey(), enc, []byte(account))
	if err != nil {
		return nil, fmt.Errorf("config: decrypt creds for %q: %w", account, err)
	}
	var creds Credentials
	if err := json.Unmarshal(plain, &creds); err != nil {
		return nil, fmt.Errorf("config: unmarshal creds: %w", err)
	}
	return &creds, nil
}

func (e *EncryptedFileStore) Delete(account string) error {
	env := e.readEnvelope()
	if _, ok := env.Accounts[account]; !ok {
		return ErrCredentialsNotFound
	}
	delete(env.Accounts, account)
	data, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(e.Path, data, 0o600)
}

func (e *EncryptedFileStore) readEnvelope() encryptedFileEnvelope {
	data, err := os.ReadFile(e.Path)
	if err != nil {
		return encryptedFileEnvelope{Version: 1, Accounts: map[string]string{}}
	}
	var env encryptedFileEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		return encryptedFileEnvelope{Version: 1, Accounts: map[string]string{}}
	}
	if env.Accounts == nil {
		env.Accounts = map[string]string{}
	}
	return env
}

func encryptAESGCM(key, plaintext, aad []byte) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, plaintext, aad)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func decryptAESGCM(key []byte, encoded string, aad []byte) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	ns := gcm.NonceSize()
	if len(raw) < ns+gcm.Overhead() {
		return nil, errors.New("ciphertext too short")
	}
	return gcm.Open(nil, raw[:ns], raw[ns:], aad)
}
