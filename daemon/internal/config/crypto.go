package config

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// DefaultJWTTTL is the 15-minute short-lived Ed25519 JWT lifetime.
	DefaultJWTTTL = 15 * time.Minute
)

// Keypair wraps an Ed25519 private/public keypair for daemon authentication.
type Keypair struct {
	Private ed25519.PrivateKey
	Public  ed25519.PublicKey
	KeyID   string
}

// GenerateKeypair creates a fresh Ed25519 keypair with a deterministic fingerprint kid.
func GenerateKeypair() (*Keypair, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("config: generate ed25519 keypair: %w", err)
	}
	return &Keypair{
		Private: priv,
		Public:  pub,
		KeyID:   PublicKeyFingerprint(pub),
	}, nil
}

// KeypairFromSeedBase64 reconstructs an Ed25519 Keypair from a base64-encoded 32-byte seed.
func KeypairFromSeedBase64(seedB64 string) (*Keypair, error) {
	seed, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(seedB64))
	if err != nil {
		// Also accept standard base64
		seed, err = base64.StdEncoding.DecodeString(strings.TrimSpace(seedB64))
		if err != nil {
			return nil, fmt.Errorf("config: decode ed25519 seed: %w", err)
		}
	}
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("config: invalid ed25519 seed length %d", len(seed))
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	return &Keypair{
		Private: priv,
		Public:  pub,
		KeyID:   PublicKeyFingerprint(pub),
	}, nil
}

// SeedBase64 returns the RawURL base64 encoding of the 32-byte Ed25519 private seed.
func (k *Keypair) SeedBase64() string {
	return base64.RawURLEncoding.EncodeToString(k.Private.Seed())
}

// PublicKeyBase64 returns the RawURL base64 encoding of the 32-byte Ed25519 public key.
func (k *Keypair) PublicKeyBase64() string {
	return base64.RawURLEncoding.EncodeToString(k.Public)
}

// PublicKeyJWK returns the RFC 8037 OKP JWK representation for Edge device registration.
func (k *Keypair) PublicKeyJWK() map[string]string {
	return map[string]string{
		"kty": "OKP",
		"crv": "Ed25519",
		"alg": "EdDSA",
		"kid": k.KeyID,
		"x":   k.PublicKeyBase64(),
	}
}

// PublicKeyFingerprint computes a short stable key identifier from the public key bytes.
func PublicKeyFingerprint(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return "ed25519_" + hex.EncodeToString(sum[:8])
}

// JWTClaims represents the canonical MeshHQ Ed25519 JWT payload (CONTRACT_NOTES.md Section 2.2).
type JWTClaims struct {
	Issuer    string `json:"iss"`
	Subject   string `json:"sub"`
	Audience  string `json:"aud"`
	DeviceID  string `json:"device_id"`
	Repo      string `json:"repo"`
	UserLogin string `json:"user_login,omitempty"`
	IssuedAt  int64  `json:"iat"`
	ExpiresAt int64  `json:"exp"`
	JWTID     string `json:"jti"`
}

type jwtHeader struct {
	Alg string `json:"alg"`
	Typ string `json:"typ"`
	Kid string `json:"kid,omitempty"`
}

// SignJWT creates a compact RFC 8037 EdDSA JWT valid for ttl (capped at 15 minutes per CONTRACT_NOTES.md).
func (k *Keypair) SignJWT(claims JWTClaims, ttl time.Duration) (string, error) {
	if len(k.Private) != ed25519.PrivateKeySize {
		return "", errors.New("config: private key not initialized")
	}
	if ttl <= 0 || ttl > DefaultJWTTTL {
		ttl = DefaultJWTTTL
	}
	now := time.Now().UTC()
	if claims.Issuer == "" {
		claims.Issuer = "meshhq-daemon"
	}
	if claims.Audience == "" {
		claims.Audience = "meshhq-edge"
	}
	if claims.IssuedAt == 0 {
		claims.IssuedAt = now.Unix()
	}
	if claims.ExpiresAt == 0 || claims.ExpiresAt-claims.IssuedAt > int64(DefaultJWTTTL.Seconds()) {
		claims.ExpiresAt = claims.IssuedAt + int64(ttl.Seconds())
	}
	if claims.JWTID == "" {
		var jtiBuf [16]byte
		_, _ = rand.Read(jtiBuf[:])
		claims.JWTID = hex.EncodeToString(jtiBuf[:])
	}

	kid := claims.DeviceID
	if kid == "" {
		kid = k.KeyID
	}

	hdrBytes, err := json.Marshal(jwtHeader{
		Alg: "EdDSA",
		Typ: "JWT",
		Kid: kid,
	})
	if err != nil {
		return "", err
	}
	claimsBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}

	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(claimsBytes)
	sig := ed25519.Sign(k.Private, []byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// VerifyJWT verifies an EdDSA JWT against pub, validates <= 900s lifetime, and checks expiration (30s skew).
func VerifyJWT(token string, pub ed25519.PublicKey, now time.Time) (*JWTClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("config: malformed jwt")
	}
	hdrJSON, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("config: decode jwt header: %w", err)
	}
	var hdr jwtHeader
	if err := json.Unmarshal(hdrJSON, &hdr); err != nil {
		return nil, fmt.Errorf("config: unmarshal jwt header: %w", err)
	}
	if hdr.Alg != "EdDSA" {
		return nil, fmt.Errorf("config: unsupported jwt alg %q", hdr.Alg)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, fmt.Errorf("config: decode jwt sig: %w", err)
	}
	signingInput := parts[0] + "." + parts[1]
	if !ed25519.Verify(pub, []byte(signingInput), sig) {
		return nil, errors.New("config: invalid jwt signature")
	}
	claimsJSON, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("config: decode jwt claims: %w", err)
	}
	var claims JWTClaims
	if err := json.Unmarshal(claimsJSON, &claims); err != nil {
		return nil, fmt.Errorf("config: unmarshal jwt claims: %w", err)
	}
	if claims.ExpiresAt-claims.IssuedAt > int64(DefaultJWTTTL.Seconds()) {
		return nil, errors.New("config: jwt lifetime exceeds 900s maximum")
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if claims.ExpiresAt > 0 && now.Unix() > claims.ExpiresAt+30 {
		return nil, errors.New("config: jwt expired")
	}
	return &claims, nil
}
