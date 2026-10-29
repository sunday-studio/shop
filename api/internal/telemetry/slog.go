package telemetry

import (
	"context"
	"log/slog"
	"os"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	otellog "go.opentelemetry.io/otel/log"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	"go.opentelemetry.io/otel/sdk/resource"
)

// WrapHandler returns h with trace_id and span_id added to every record logged inside a span (use the
// *Context logging calls), and, when SHOP_TELEMETRY_LOGS=on, a second copy of each record exported over
// OTLP with only allowlisted fields. With telemetry off (nil receiver) it returns h unchanged.
func (t *Telemetry) WrapHandler(h slog.Handler) slog.Handler {
	if t == nil {
		return h
	}
	var out slog.Handler = &traceHandler{inner: h}
	if t.lp != nil {
		out = &fanout{a: out, b: &exportHandler{lg: t.lp.Logger(scope)}}
	}
	return out
}

// TraceHandler is the handler wrapper alone (used by tests and by callers without a Telemetry).
func TraceHandler(h slog.Handler) slog.Handler { return &traceHandler{inner: h} }

type traceHandler struct{ inner slog.Handler }

func (h *traceHandler) Enabled(ctx context.Context, l slog.Level) bool {
	return h.inner.Enabled(ctx, l)
}

func (h *traceHandler) Handle(ctx context.Context, r slog.Record) error {
	if tid, sid := TraceIDs(ctx); tid != "" {
		r = r.Clone()
		r.AddAttrs(slog.String("trace_id", tid), slog.String("span_id", sid))
	}
	return h.inner.Handle(ctx, r)
}

func (h *traceHandler) WithAttrs(a []slog.Attr) slog.Handler {
	return &traceHandler{inner: h.inner.WithAttrs(a)}
}

func (h *traceHandler) WithGroup(n string) slog.Handler {
	return &traceHandler{inner: h.inner.WithGroup(n)}
}

// fanout sends a record to two handlers; a failure of b never affects a.
type fanout struct{ a, b slog.Handler }

func (f *fanout) Enabled(ctx context.Context, l slog.Level) bool {
	return f.a.Enabled(ctx, l) || f.b.Enabled(ctx, l)
}

func (f *fanout) Handle(ctx context.Context, r slog.Record) error {
	var err error
	if f.a.Enabled(ctx, r.Level) {
		err = f.a.Handle(ctx, r)
	}
	if f.b.Enabled(ctx, r.Level) {
		_ = f.b.Handle(ctx, r)
	}
	return err
}

func (f *fanout) WithAttrs(a []slog.Attr) slog.Handler {
	return &fanout{a: f.a.WithAttrs(a), b: f.b.WithAttrs(a)}
}

func (f *fanout) WithGroup(n string) slog.Handler {
	return &fanout{a: f.a.WithGroup(n), b: f.b.WithGroup(n)}
}

// logKeys are the only fields of a log record that are exported over OTLP. The message (a fixed text in
// the code) is exported scrubbed; error texts, paths and ids are not exported at all.
var logKeys = map[string]bool{"method": true, "status": true, "ms": true, "kind": true, "attempt": true,
	"count": true, "schema_version": true, "mode": true, "version": true, "job": true}

type exportHandler struct {
	lg    otellog.Logger
	attrs []slog.Attr
}

func (h *exportHandler) Enabled(_ context.Context, l slog.Level) bool { return l >= slog.LevelInfo }

func (h *exportHandler) Handle(ctx context.Context, r slog.Record) error {
	var rec otellog.Record
	rec.SetTimestamp(r.Time)
	rec.SetObservedTimestamp(time.Now())
	rec.SetBody(attribute.StringValue(Scrub(r.Message)))
	switch {
	case r.Level >= slog.LevelError:
		rec.SetSeverity(otellog.SeverityError)
	case r.Level >= slog.LevelWarn:
		rec.SetSeverity(otellog.SeverityWarn)
	default:
		rec.SetSeverity(otellog.SeverityInfo)
	}
	add := func(a slog.Attr) bool {
		if !logKeys[a.Key] {
			return true
		}
		switch a.Value.Kind() {
		case slog.KindInt64:
			rec.AddAttributes(attribute.Int64(a.Key, a.Value.Int64()))
		case slog.KindString:
			if !suspicious(a.Value.String()) && len(a.Value.String()) <= maxValueLen {
				rec.AddAttributes(attribute.String(a.Key, a.Value.String()))
			}
		}
		return true
	}
	for _, a := range h.attrs {
		add(a)
	}
	r.Attrs(add)
	h.lg.Emit(ctx, rec)
	return nil
}

func (h *exportHandler) WithAttrs(a []slog.Attr) slog.Handler {
	return &exportHandler{lg: h.lg, attrs: append(append([]slog.Attr{}, h.attrs...), a...)}
}

func (h *exportHandler) WithGroup(string) slog.Handler { return h }

func newLoggerProvider(ctx context.Context, cfg Config, res *resource.Resource, exp sdklog.Exporter) (*sdklog.LoggerProvider, error) {
	if exp == nil {
		var err error
		timeout := os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_LOGS_TIMEOUT") == ""
		if cfg.LogsProtocol == "grpc" {
			o := []otlploggrpc.Option{}
			if timeout {
				o = append(o, otlploggrpc.WithTimeout(5*time.Second))
			}
			exp, err = otlploggrpc.New(ctx, o...)
		} else {
			o := []otlploghttp.Option{}
			if timeout {
				o = append(o, otlploghttp.WithTimeout(5*time.Second))
			}
			exp, err = otlploghttp.New(ctx, o...)
		}
		if err != nil {
			return nil, err
		}
	}
	proc := sdklog.NewBatchProcessor(exp, sdklog.WithExportTimeout(5*time.Second), sdklog.WithMaxQueueSize(2048))
	return sdklog.NewLoggerProvider(sdklog.WithResource(res), sdklog.WithProcessor(proc)), nil
}
