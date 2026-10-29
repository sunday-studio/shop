package telemetry

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/trace"
)

func TestTraceHandlerAddsIDsInsideASpan(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(TraceHandler(slog.NewJSONHandler(&buf, nil))).With("component", "x")
	tid := trace.TraceID{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}
	sid := trace.SpanID{1, 2, 3, 4, 5, 6, 7, 8}
	ctx := trace.ContextWithSpanContext(context.Background(), trace.NewSpanContext(trace.SpanContextConfig{TraceID: tid, SpanID: sid, TraceFlags: trace.FlagsSampled}))

	log.InfoContext(ctx, "inside", "n", 1)
	log.Info("outside")
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	var in, out map[string]any
	_ = json.Unmarshal([]byte(lines[0]), &in)
	_ = json.Unmarshal([]byte(lines[1]), &out)
	if in["trace_id"] != tid.String() || in["span_id"] != sid.String() || in["component"] != "x" || in["n"].(float64) != 1 {
		t.Fatalf("inside a span: %v", in)
	}
	if _, has := out["trace_id"]; has {
		t.Fatalf("no span, no ids: %v", out)
	}
}

func TestWrapHandlerOffReturnsTheSameHandler(t *testing.T) {
	h := slog.NewJSONHandler(&bytes.Buffer{}, nil)
	var tel *Telemetry
	if tel.WrapHandler(h) != slog.Handler(h) {
		t.Fatal("telemetry off must not wrap the logger")
	}
}
