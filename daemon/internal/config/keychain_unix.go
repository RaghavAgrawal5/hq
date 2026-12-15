//go:build !windows

package config

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
)

type unixKeychainStore struct {
	service string
}

func newOSKeychainStore(service string) CredentialStore {
	return &unixKeychainStore{service: service}
}

func (u *unixKeychainStore) BackendName() string {
	if runtime.GOOS == "darwin" {
		return "macos-keychain"
	}
	return "linux-secret-service"
}

func (u *unixKeychainStore) Save(account string, creds *Credentials) error {
	raw, err := json.Marshal(creds)
	if err != nil {
		return err
	}
	encoded := base64.StdEncoding.EncodeToString(raw)

	if runtime.GOOS == "darwin" {
		cmd := exec.Command("security", "add-generic-password", "-U", "-s", u.service, "-a", account, "-w", encoded)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("macos keychain save: %w (%s)", err, strings.TrimSpace(string(out)))
		}
		return nil
	}

	if _, err := exec.LookPath("secret-tool"); err != nil {
		return fmt.Errorf("secret-tool not available: %w", err)
	}
	cmd := exec.Command("secret-tool", "store", "--label="+u.service+":"+account, "service", u.service, "account", account)
	cmd.Stdin = strings.NewReader(encoded)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("secret-tool store: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (u *unixKeychainStore) Load(account string) (*Credentials, error) {
	var out []byte
	var err error
	if runtime.GOOS == "darwin" {
		cmd := exec.Command("security", "find-generic-password", "-s", u.service, "-a", account, "-w")
		out, err = cmd.Output()
		if err != nil {
			return nil, ErrCredentialsNotFound
		}
	} else {
		if _, lookErr := exec.LookPath("secret-tool"); lookErr != nil {
			return nil, fmt.Errorf("secret-tool not available: %w", lookErr)
		}
		cmd := exec.Command("secret-tool", "lookup", "service", u.service, "account", account)
		out, err = cmd.Output()
		if err != nil {
			return nil, ErrCredentialsNotFound
		}
	}
	trimmed := strings.TrimSpace(string(bytes.TrimSpace(out)))
	if trimmed == "" {
		return nil, ErrCredentialsNotFound
	}
	raw, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		return nil, fmt.Errorf("unix keychain decode: %w", err)
	}
	var creds Credentials
	if err := json.Unmarshal(raw, &creds); err != nil {
		return nil, fmt.Errorf("unix keychain unmarshal: %w", err)
	}
	return &creds, nil
}

func (u *unixKeychainStore) Delete(account string) error {
	if runtime.GOOS == "darwin" {
		cmd := exec.Command("security", "delete-generic-password", "-s", u.service, "-a", account)
		if err := cmd.Run(); err != nil {
			return ErrCredentialsNotFound
		}
		return nil
	}
	if _, err := exec.LookPath("secret-tool"); err != nil {
		return err
	}
	cmd := exec.Command("secret-tool", "clear", "service", u.service, "account", account)
	if err := cmd.Run(); err != nil {
		return ErrCredentialsNotFound
	}
	return nil
}
