package scrub

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strings"
)

// Finding describes a detected secret or high-entropy token in a text payload.
type Finding struct {
	Rule        string `json:"rule"`
	MatchPrefix string `json:"match_prefix"`
	Line        int    `json:"line"`
	Entropy     float64 `json:"entropy,omitempty"`
}

// Result holds the scrubbed text and metadata about redacted findings.
type Result struct {
	Text      string    `json:"text"`
	Redacted  bool      `json:"redacted"`
	Findings  []Finding `json:"findings,omitempty"`
}

type ruleSpec struct {
	name string
	re   *regexp.Regexp
}

var (
	secretRules = []ruleSpec{
		{
			name: "private_key_pem",
			re:   regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`),
		},
		{
			name: "aws_access_key_id",
			re:   regexp.MustCompile(`\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b`),
		},
		{
			name: "aws_secret_access_key",
			re:   regexp.MustCompile(`(?i)\b(?:aws_secret_access_key|aws_secret_key|secret_access_key)\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?`),
		},
		{
			name: "github_token",
			re:   regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b|\bgithub_pat_[A-Za-z0-9_]{22,255}\b`),
		},
		{
			name: "anthropic_api_key",
			re:   regexp.MustCompile(`\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9\-_]{20,}\b`),
		},
		{
			name: "openai_api_key",
			re:   regexp.MustCompile(`\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9\-_]{20,}\b`),
		},
		{
			name: "gcp_api_key",
			re:   regexp.MustCompile(`\bAIza[0-9A-Za-z\-_]{35}\b`),
		},
		{
			name: "gcp_service_account_key",
			re:   regexp.MustCompile(`"private_key_id"\s*:\s*"[0-9a-f]{40}"`),
		},
		{
			name: "stripe_secret_key",
			re:   regexp.MustCompile(`\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{24,}\b`),
		},
		{
			name: "stripe_webhook_secret",
			re:   regexp.MustCompile(`\bwhsec_[0-9a-zA-Z]{24,}\b`),
		},
		{
			name: "slack_token",
			re:   regexp.MustCompile(`\bxox[baprs]-[0-9A-Za-z\-]{10,}\b`),
		},
		{
			name: "jwt_bearer",
			re:   regexp.MustCompile(`\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b`),
		},
		{
			name: "generic_secret_assignment",
			re:   regexp.MustCompile(`(?i)\b(?:api_key|apikey|secret_key|client_secret|access_token|auth_token|private_token|db_password|password)\s*[:=]\s*["'][^"'\s]{12,}["']`),
		},
	}

	// Candidate token pattern for Shannon entropy scanning (20+ printable non-whitespace token chars).
	entropyTokenRe = regexp.MustCompile(`[A-Za-z0-9+/=_\-]{20,}`)

	// Common benign strings that can cross entropy thresholds (git SHAs, hex digests, UUIDs, paths, URLs).
	pureHexRe     = regexp.MustCompile(`^[0-9a-fA-F]{32,64}$`)
	snakeOrKebab  = regexp.MustCompile(`^[a-z]+(?:[_-][a-z]+){2,}$`)
	camelWordRe   = regexp.MustCompile(`^[A-Za-z]+$`)
)

const (
	// DefaultEntropyThreshold is the Shannon entropy threshold (bits/char) for high-entropy secret detection.
	DefaultEntropyThreshold = 4.5
	// DefaultEntropyMinLen is the minimum token length checked for Shannon entropy.
	DefaultEntropyMinLen = 20
)

// Scrubber redacts known credential formats and high-entropy secrets.
type Scrubber struct {
	EntropyThreshold float64
	EntropyMinLen    int
	Allowlist        []string
}

// New creates a Scrubber with production defaults (Shannon entropy > 4.5 over >= 20 chars).
func New() *Scrubber {
	return &Scrubber{
		EntropyThreshold: DefaultEntropyThreshold,
		EntropyMinLen:    DefaultEntropyMinLen,
	}
}

// Default is the package-level default scrubber instance.
var Default = New()

// Text scrubs a string using the default Scrubber and returns only the sanitized text.
func Text(input string) string {
	return Default.Scrub(input).Text
}

// Scan inspects input and returns detailed findings without modifying the caller's string.
func (s *Scrubber) Scan(input string) []Finding {
	return s.Scrub(input).Findings
}

// Scrub redacts regex-matched secrets and high-entropy tokens from input.
func (s *Scrubber) Scrub(input string) Result {
	if input == "" {
		return Result{Text: ""}
	}

	threshold := s.EntropyThreshold
	if threshold <= 0 {
		threshold = DefaultEntropyThreshold
	}
	minLen := s.EntropyMinLen
	if minLen <= 0 {
		minLen = DefaultEntropyMinLen
	}

	var findings []Finding
	out := input

	// Pass 1: Deterministic regex rules.
	for _, rule := range secretRules {
		out = rule.re.ReplaceAllStringFunc(out, func(match string) string {
			if s.isAllowlisted(match) {
				return match
			}
			line := lineNumberForSubstring(input, match)
			findings = append(findings, Finding{
				Rule:        rule.name,
				MatchPrefix: safePrefix(match),
				Line:        line,
			})
			return fmt.Sprintf("[REDACTED:%s]", rule.name)
		})
	}

	// Pass 2: Shannon entropy scan per line to preserve line numbers and avoid touching already-redacted markers.
	lines := strings.Split(out, "\n")
	for i, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		// Skip git diff index/object header lines (e.g. "index abcdef..123456 100644").
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "index ") || strings.HasPrefix(trimmed, "commit ") || strings.HasPrefix(trimmed, "tree ") || strings.HasPrefix(trimmed, "parent ") {
			continue
		}
		lines[i] = entropyTokenRe.ReplaceAllStringFunc(line, func(tok string) string {
			if len(tok) < minLen {
				return tok
			}
			if strings.Contains(tok, "REDACTED") || s.isAllowlisted(tok) {
				return tok
			}
			if isBenignToken(tok, line) {
				return tok
			}
			ent := ShannonEntropy(tok)
			if ent > threshold {
				findings = append(findings, Finding{
					Rule:        "high_entropy_secret",
					MatchPrefix: safePrefix(tok),
					Line:        i + 1,
					Entropy:     math.Round(ent*100) / 100,
				})
				return "[REDACTED:high_entropy_secret]"
			}
			return tok
		})
	}
	out = strings.Join(lines, "\n")

	return Result{
		Text:     out,
		Redacted: len(findings) > 0,
		Findings: findings,
	}
}

// ScrubSlice scrubs each element of a string slice, returning a new slice and whether anything changed.
func (s *Scrubber) ScrubSlice(items []string) ([]string, []Finding) {
	if len(items) == 0 {
		return nil, nil
	}
	out := make([]string, len(items))
	var all []Finding
	for i, item := range items {
		res := s.Scrub(item)
		out[i] = res.Text
		all = append(all, res.Findings...)
	}
	return out, all
}

// ShannonEntropy computes the base-2 Shannon entropy in bits per character.
func ShannonEntropy(s string) float64 {
	if len(s) == 0 {
		return 0
	}
	var counts [256]int
	for i := 0; i < len(s); i++ {
		counts[s[i]]++
	}
	n := float64(len(s))
	var entropy float64
	for _, c := range counts {
		if c == 0 {
			continue
		}
		p := float64(c) / n
		entropy -= p * math.Log2(p)
	}
	return entropy
}

func (s *Scrubber) isAllowlisted(tok string) bool {
	for _, allowed := range s.Allowlist {
		if allowed != "" && strings.Contains(tok, allowed) {
			return true
		}
	}
	return false
}

func isBenignToken(tok, line string) bool {
	// Pure hex of exact hash lengths (MD5=32, SHA1=40, SHA256=64) outside explicit secret assignments.
	if pureHexRe.MatchString(tok) && !looksLikeSecretContext(line) {
		return true
	}
	// Pure snake_case or kebab-case identifiers with no digits.
	if snakeOrKebab.MatchString(tok) {
		return true
	}
	// Pure alphabetic identifier (CamelCase symbols, Go type names, long English words).
	if camelWordRe.MatchString(tok) {
		return true
	}
	// Must have character-class diversity (at least 2 of: lowercase, uppercase, digit, symbol).
	var classes int
	hasLower, hasUpper, hasDigit, hasSym := false, false, false, false
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		switch {
		case c >= 'a' && c <= 'z':
			hasLower = true
		case c >= 'A' && c <= 'Z':
			hasUpper = true
		case c >= '0' && c <= '9':
			hasDigit = true
		default:
			hasSym = true
		}
	}
	if hasLower {
		classes++
	}
	if hasUpper {
		classes++
	}
	if hasDigit {
		classes++
	}
	if hasSym {
		classes++
	}
	if classes < 2 {
		return true
	}
	// File paths or module import paths without secret keywords.
	if strings.Contains(tok, "/") && !strings.Contains(tok, "+") && !strings.Contains(tok, "=") && !looksLikeSecretContext(line) {
		parts := strings.Split(tok, "/")
		if len(parts) >= 3 {
			return true
		}
	}
	return false
}

func looksLikeSecretContext(line string) bool {
	lower := strings.ToLower(line)
	for _, kw := range []string{"secret", "token", "apikey", "api_key", "password", "passwd", "bearer", "authorization", "credential", "private_key"} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func safePrefix(match string) string {
	match = strings.TrimSpace(match)
	if len(match) <= 6 {
		return "***"
	}
	return match[:4] + "..."
}

func lineNumberForSubstring(full, sub string) int {
	idx := strings.Index(full, sub)
	if idx < 0 {
		return 1
	}
	return strings.Count(full[:idx], "\n") + 1
}

// E2EE provides optional AES-256-GCM authenticated encryption for sensitive gotchas and hunk previews.
// Wire format: "enc:v1:<base64(nonce || ciphertext || tag)>"
const e2eePrefix = "enc:v1:"

// ErrInvalidKey is returned when the AES-256 key is not exactly 32 bytes.
var ErrInvalidKey = errors.New("scrub: AES-256-GCM key must be exactly 32 bytes")

// EncryptE2EE encrypts plaintext using AES-256-GCM with a random 12-byte nonce and optional AAD.
func EncryptE2EE(key []byte, plaintext string, aad []byte) (string, error) {
	if len(key) != 32 {
		return "", ErrInvalidKey
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("scrub: new cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("scrub: new gcm: %w", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("scrub: generate nonce: %w", err)
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), aad)
	return e2eePrefix + base64.StdEncoding.EncodeToString(sealed), nil
}

// DecryptE2EE decrypts a payload created by EncryptE2EE.
// If the input does not carry the "enc:v1:" prefix, it is returned unmodified with encrypted=false.
func DecryptE2EE(key []byte, payload string, aad []byte) (plaintext string, encrypted bool, err error) {
	if !strings.HasPrefix(payload, e2eePrefix) {
		return payload, false, nil
	}
	if len(key) != 32 {
		return "", true, ErrInvalidKey
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(payload, e2eePrefix))
	if err != nil {
		return "", true, fmt.Errorf("scrub: decode e2ee payload: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", true, fmt.Errorf("scrub: new cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", true, fmt.Errorf("scrub: new gcm: %w", err)
	}
	nonceSize := gcm.NonceSize()
	if len(raw) < nonceSize+gcm.Overhead() {
		return "", true, errors.New("scrub: ciphertext too short")
	}
	nonce, ciphertext := raw[:nonceSize], raw[nonceSize:]
	plain, err := gcm.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return "", true, fmt.Errorf("scrub: decrypt failed: %w", err)
	}
	return string(plain), true, nil
}
