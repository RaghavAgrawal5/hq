//go:build windows

package ipc

import (
	"context"
	"net"
	"time"

	"github.com/Microsoft/go-winio"
)

// EndpointPath returns the canonical Windows Named Pipe path for repoHash.
func EndpointPath(repoHash string) string {
	return `\\.\pipe\meshhq-` + repoHash
}

func listenPlatform(endpoint string) (net.Listener, error) {
	cfg := &winio.PipeConfig{
		InputBufferSize:  65536,
		OutputBufferSize: 65536,
		MessageMode:      false,
	}
	return winio.ListenPipe(endpoint, cfg)
}

func dialPlatform(ctx context.Context, endpoint string) (net.Conn, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
	}
	return winio.DialPipeContext(ctx, endpoint)
}

func cleanupPlatform(endpoint string) {
	// Windows Named Pipes are kernel objects cleaned up automatically when handles close.
}
