package mcpserver

import (
	"context"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel/attribute"

	"shop/internal/telemetry"
)

// telemetryMiddleware times every tools/call: one span and metric per call, labelled with the tool name
// only (never its arguments or result). A client can send any tool name, so at most 64 different names
// are told apart; the rest count as "other".
func telemetryMiddleware() mcp.Middleware {
	var mu sync.Mutex
	seen := map[string]bool{}
	label := func(name string) string {
		mu.Lock()
		defer mu.Unlock()
		if seen[name] {
			return name
		}
		if len(seen) >= 64 {
			return "other"
		}
		seen[name] = true
		return name
	}
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if method != "tools/call" {
				return next(ctx, method, req)
			}
			name := "other"
			if r, ok := req.(*mcp.CallToolRequest); ok && r.Params != nil {
				name = label(telemetry.Label(r.Params.Name))
			}
			ctx, span := telemetry.Start(ctx, "mcp.tool", attribute.String(telemetry.KeyMCPTool, name))
			start := time.Now()
			res, err := next(ctx, method, req)
			terr := err // a tool that answers with an error result counts as failed; the answer itself is untouched
			if cr, ok := res.(*mcp.CallToolResult); ok && terr == nil && cr != nil && cr.IsError {
				terr = errToolResult
			}
			span.End(terr)
			telemetry.MCPCall(name, time.Since(start), terr)
			return res, err
		}
	}
}

type toolResultError struct{}

func (toolResultError) Error() string { return "tool returned an error result" }

var errToolResult error = toolResultError{}
