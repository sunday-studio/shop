// Package telemetrytest starts telemetry against in-memory exporters for tests.
package telemetrytest

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"shop/internal/telemetry"
)

// T is a running in-memory telemetry setup.
type T struct {
	T *telemetry.Telemetry
	// Spans holds the spans AFTER the allowlist filter (what an OTLP endpoint would receive).
	Spans *tracetest.InMemoryExporter
	// Raw holds the spans exactly as the instrumentation produced them, before the filter.
	Raw    *tracetest.InMemoryExporter
	Reader *metric.ManualReader
}

// Start sets telemetry up for the test (sampling everything) and shuts it down at the end. mut may
// change the configuration.
func Start(tb testing.TB, mut func(*telemetry.Config)) *T {
	tb.Helper()
	cfg := telemetry.LoadConfig(func(k string) string {
		return map[string]string{"SHOP_TELEMETRY": "on", "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:1", "OTEL_TRACES_SAMPLER": "always_on"}[k]
	}, telemetry.ModeSelfHosted, "shop")
	if mut != nil {
		mut(&cfg)
	}
	x := &T{Spans: tracetest.NewInMemoryExporter(), Raw: tracetest.NewInMemoryExporter(), Reader: metric.NewManualReader()}
	t, err := telemetry.Setup(context.Background(), cfg, telemetry.Options{SpanExporter: x.Spans, Raw: x.Raw, MetricReader: x.Reader,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil || t == nil {
		tb.Fatalf("telemetry setup: %v", err)
	}
	x.T = t
	tb.Cleanup(func() { _ = t.Shutdown(context.Background()) })
	return x
}

// Metrics collects the current metrics.
func (x *T) Metrics(tb testing.TB) metricdata.ResourceMetrics {
	tb.Helper()
	var rm metricdata.ResourceMetrics
	if err := x.Reader.Collect(context.Background(), &rm); err != nil {
		tb.Fatalf("collect metrics: %v", err)
	}
	return rm
}
