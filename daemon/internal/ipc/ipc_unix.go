//go:build !windows

package ipc

import (
	"context"
	"net"
	"os"
	"time"
)

// EndpointPath returns the canonical Unix Domain Socket path for repoHash.
func EndpointPath(repoHash string) string {
	return "/tmp/meshhq-" + repoHash + ".sock"
}

func listenPlatform(endpoint string) (net.Listener, error) {
	_ = os.Remove(endpoint)
	ln, err := net.Listen("unix", endpoint)
	if err != nil {
		return nil, err
	}
	_ = os.Chmod(endpoint, 0o600)
	return ln, nil
}

func dialPlatform(ctx context.Context, endpoint string) (net.Conn, error) {
	d := net.Dialer{Timeout: 2 * time.Second}
	return d.DialContext(ctx, "unix", endpoint)
}

func cleanupPlatform(endpoint string) {
	_ = os.Remove(endpoint)
}
