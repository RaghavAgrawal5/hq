package scrub

import (
	"crypto/rand"
	"strings"
	"testing"
)

func TestRegexSecretRedaction(t *testing.T) {
	s := New()

	cases := []struct {
		name string
		text string
		rule string
	}{
		{"aws", "export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE", "aws_access_key_id"},
		{"github", "token=ghp_1234567890abcdefghijklmnopqrstuvwxyz", "github_token"},
		{"openai", "OPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "openai_api_key"},
		{"anthropic", "ANTHROPIC_API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "anthropic_api_key"},
		{"gcp", "key=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe", "gcp_api_key"},
		{"stripe", "STRIPE=" + "sk_" + "live_" + "1234567890abcdefghijklmnop", "stripe_secret_key"},
		{"pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----", "private_key_pem"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := s.Scrub(tc.text)
			if !res.Redacted {
				t.Fatalf("expected redaction for %s, got clean text: %q", tc.name, res.Text)
			}
			if !strings.Contains(res.Text, "[REDACTED:"+tc.rule+"]") {
				t.Fatalf("expected [REDACTED:%s] in %q", tc.rule, res.Text)
			}
			if len(res.Findings) == 0 {
				t.Fatalf("expected at least 1 finding")
			}
		})
	}
}

func TestHighEntropyRedactionAndBenignPass(t *testing.T) {
	s := New()

	// High entropy random-looking secret (>4.5 bits/char over 32 chars)
	secretLine := "custom_cred = 9xK#2pL8vQ4mR7zW1nB5cF0hJ6yT3dG8sA2eU9wP"
	res := s.Scrub(secretLine)
	if !res.Redacted {
		t.Fatalf("expected high entropy token to be redacted: %q", res.Text)
	}
	if !strings.Contains(res.Text, "[REDACTED:high_entropy_secret]") {
		t.Fatalf("unexpected redacted output: %q", res.Text)
	}

	// Benign code & git commit hashes should NOT be falsely redacted
	benign := strings.Join([]string{
		"func HandleLeaseRequestWithPriorityQueue(ctx context.Context) error {",
		"  // commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
		"  return fmt.Errorf(\"lease_conflict_detected_on_write_scope\")",
		"}",
	}, "\n")
	benignRes := s.Scrub(benign)
	if benignRes.Redacted {
		t.Fatalf("expected benign code not to be redacted, findings=%+v, out=%q", benignRes.Findings, benignRes.Text)
	}
}

func TestE2EERoundTripAndTamperDetection(t *testing.T) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	aad := []byte("owner/repo:gotcha")
	plain := "Watch out for WAL lock contention in internal/lease"

	enc, err := EncryptE2EE(key, plain, aad)
	if err != nil {
		t.Fatalf("EncryptE2EE failed: %v", err)
	}
	if !strings.HasPrefix(enc, "enc:v1:") {
		t.Fatalf("unexpected prefix: %q", enc)
	}
	if strings.Contains(enc, "WAL") {
		t.Fatalf("plaintext leaked into ciphertext")
	}

	dec, wasEnc, err := DecryptE2EE(key, enc, aad)
	if err != nil || !wasEnc || dec != plain {
		t.Fatalf("DecryptE2EE mismatch: dec=%q wasEnc=%v err=%v", dec, wasEnc, err)
	}

	// Wrong AAD must fail authentication
	if _, _, err := DecryptE2EE(key, enc, []byte("wrong-aad")); err == nil {
		t.Fatalf("expected authentication error with wrong AAD")
	}

	// Plaintext passthrough
	pass, wasEnc, err := DecryptE2EE(key, "plain text", aad)
	if err != nil || wasEnc || pass != "plain text" {
		t.Fatalf("unexpected passthrough result: %q %v %v", pass, wasEnc, err)
	}
}
