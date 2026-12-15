package sync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/meshhq/daemon/internal/protocol"
)

type DeviceCodeResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type DeviceTokenResponse struct {
	Status           string `json:"status"`
	DeviceID         string `json:"device_id,omitempty"`
	Repo             string `json:"repo,omitempty"`
	UserLogin        string `json:"user_login,omitempty"`
	PubkeyRegistered bool   `json:"pubkey_registered,omitempty"`
	WSURL            string `json:"ws_url,omitempty"`
	Interval         int    `json:"interval,omitempty"`
}

type InstallationTokenRequest struct {
	Repo         string   `json:"repo"`
	Action       string   `json:"action"`
	Branch       string   `json:"branch"`
	TouchedFiles []string `json:"touched_files"`
	DeleteTag    bool     `json:"delete_tag,omitempty"`
}

type InstallationTokenResponse struct {
	Token       string            `json:"token"`
	ExpiresAt   string            `json:"expires_at"`
	ExpiresAtMs int64             `json:"expires_at_ms"`
	Repo        string            `json:"repo"`
	Permissions map[string]string `json:"permissions"`
}

type KickoffSprintRequest struct {
	SprintID      string `json:"sprint_id,omitempty"`
	Name          string `json:"name"`
	SpecMarkdown  string `json:"spec_markdown"`
	KickoffSource string `json:"kickoff_source,omitempty"`
	IssueNumber   int    `json:"issue_number,omitempty"`
}

type KickoffSprintResponse struct {
	Sprint                   *protocol.SprintSummary `json:"sprint,omitempty"`
	AssignedArchitectPending bool                    `json:"assigned_architect_pending,omitempty"`
}

func StartDeviceAuth(ctx context.Context, edgeURL, deviceID, pubKeyEd25519B64, repo, agentRuntime string) (*DeviceCodeResponse, error) {
	body := map[string]string{
		"device_id":      deviceID,
		"pubkey_ed25519": pubKeyEd25519B64,
		"repo":           repo,
		"agent_runtime":  agentRuntime,
		"agent_type":     agentRuntime,
	}
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(edgeURL, "/")+"/auth/device/code", bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sync: device code request failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var out DeviceCodeResponse
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func PollDeviceToken(ctx context.Context, edgeURL, deviceCode string) (*DeviceTokenResponse, int, error) {
	raw, _ := json.Marshal(map[string]string{"device_code": deviceCode})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(edgeURL, "/")+"/auth/device/token", bytes.NewReader(raw))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	var out DeviceTokenResponse
	_ = json.Unmarshal(data, &out)
	return &out, resp.StatusCode, nil
}

// KickoffSprint submits the single human kickoff spec (`mesh-daemon sprint start --spec SPEC.md`)
// to POST /api/repos/:owner/:repo/sprints/kickoff.
func (c *Client) KickoffSprint(ctx context.Context, reqBody KickoffSprintRequest) (*KickoffSprintResponse, error) {
	if c.cfg.EdgeURL == "" {
		return nil, ErrOffline
	}
	tok, err := c.buildAuthToken()
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(c.cfg.EdgeURL, "/") + "/api/repos/" + c.cfg.Repo + "/sprints/kickoff"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sync: kickoff sprint failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var out KickoffSprintResponse
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// RequestInstallationToken requests a short-lived 15-min repo-scoped GitHub App installation token.
func (c *Client) RequestInstallationToken(ctx context.Context, payload InstallationTokenRequest) (*InstallationTokenResponse, error) {
	if c.cfg.EdgeURL == "" {
		return nil, ErrOffline
	}
	jwtTok, err := c.buildAuthToken()
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(c.cfg.EdgeURL, "/") + "/api/github/installation-token"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if jwtTok != "" {
		req.Header.Set("Authorization", "Bearer "+jwtTok)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sync: installation-token failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var out InstallationTokenResponse
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// FetchRoomState fetches GET /api/repos/:owner/:repo/state and reconciles into local store.
func (c *Client) FetchRoomState(ctx context.Context) (*protocol.RoomSnapshotPayload, error) {
	if c.cfg.EdgeURL == "" {
		return nil, ErrOffline
	}
	jwtTok, err := c.buildAuthToken()
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(c.cfg.EdgeURL, "/") + "/api/repos/" + c.cfg.Repo + "/state"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if jwtTok != "" {
		req.Header.Set("Authorization", "Bearer "+jwtTok)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sync: fetch state (%d): %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var snap protocol.RoomSnapshotPayload
	if err := json.Unmarshal(data, &snap); err != nil {
		return nil, err
	}
	_ = c.store.ApplyRoomSnapshot(&snap)
	return &snap, nil
}

// FetchGotchas queries GET /api/repos/:owner/:repo/gotchas?scope=... from Edge.
func (c *Client) FetchGotchas(ctx context.Context, scope string) ([]protocol.GotchaRecord, error) {
	if c.cfg.EdgeURL == "" {
		return nil, ErrOffline
	}
	jwtTok, err := c.buildAuthToken()
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(c.cfg.EdgeURL, "/") + "/api/repos/" + c.cfg.Repo + "/gotchas"
	if scope != "" && scope != "all" {
		endpoint += "?scope=" + url.QueryEscape(scope)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if jwtTok != "" {
		req.Header.Set("Authorization", "Bearer "+jwtTok)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("sync: fetch gotchas (%d): %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var out struct {
		Gotchas []protocol.GotchaRecord `json:"gotchas"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return nil, err
	}
	for _, g := range out.Gotchas {
		_ = c.store.UpsertGotcha(g)
	}
	return out.Gotchas, nil
}
