// Package telemetry is Shop's OpenTelemetry: traces, metrics and trace-correlated logs over OTLP.
//
// It is OFF by default. It starts only when SHOP_TELEMETRY=on and an OTLP endpoint is set through the
// standard OTEL_EXPORTER_OTLP_* variables; until then no exporter, goroutine or connection exists and
// every helper in this package is a cheap no-op. It never blocks a request: exporters are batched with
// bounded queues and timeouts, and a collector that is down only means lost telemetry.
//
// What may leave the process is decided in allowlist.go and enforced by wrapping every exporter.
package telemetry

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/runtime"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
	oteltrace "go.opentelemetry.io/otel/trace"

	"shop/internal/version"
)

const scope = "shop"

// Options are for tests: they replace the OTLP exporters (and make spans export at once).
type Options struct {
	SpanExporter sdktrace.SpanExporter // replaces the OTLP trace exporter
	MetricReader sdkmetric.Reader      // replaces the OTLP metric reader
	LogExporter  sdklog.Exporter       // replaces the OTLP log exporter
	Log          *slog.Logger          // for the exporter error report; default slog.Default()
	// Raw, when set, receives every span as the instrumentation produced it, before the allowlist
	// filter (tests assert that nothing needed filtering).
	Raw sdktrace.SpanExporter
}

// Telemetry is a running setup. A nil *Telemetry is valid and does nothing.
type Telemetry struct {
	cfg      Config
	tp       *sdktrace.TracerProvider
	mp       *sdkmetric.MeterProvider
	lp       *sdklog.LoggerProvider
	filter   *spanFilter
	salt     []byte
	shutOnce sync.Once
	errState errReport
}

// Dropped is the number of attributes the allowlist removed from exported spans (0 means the
// instrumentation never produced a forbidden attribute).
func (t *Telemetry) Dropped() int64 {
	if t == nil || t.filter == nil {
		return 0
	}
	return t.filter.dropped.Load()
}

// Enabled reports whether telemetry is running.
func (t *Telemetry) Enabled() bool { return t != nil }

var current atomic.Pointer[state]

type state struct {
	t      *Telemetry
	tracer oteltrace.Tracer
	in     *instruments
	salt   []byte
	cfg    Config
}

func cur() *state { return current.Load() }

// Init reads the configuration from the environment and starts telemetry when it is enabled. It always
// returns a usable (possibly nil) *Telemetry and never an error that should stop the server: problems
// are logged once as warnings.
func Init(ctx context.Context, mode, defaultService string, log *slog.Logger) *Telemetry {
	cfg := LoadConfig(os.Getenv, mode, defaultService)
	for _, w := range cfg.Warnings {
		log.Warn("telemetry: " + w)
	}
	if !cfg.Enabled {
		log.Info("telemetry is off", "why", cfg.Why)
		return nil
	}
	t, err := Setup(ctx, cfg, Options{Log: log})
	if err != nil {
		log.Warn("telemetry could not start; running without it", "err", Scrub(err.Error()))
		return nil
	}
	log.Info("telemetry is on", "service", cfg.ServiceName, "traces", cfg.Traces, "metrics", cfg.Metrics, "logs", cfg.Logs,
		"sample", cfg.Sample, "sql", cfg.SQL, "tenant", cfg.Tenant)
	return t
}

// Setup starts telemetry for cfg. With cfg.Enabled false it returns (nil, nil) and creates nothing.
func Setup(ctx context.Context, cfg Config, o Options) (*Telemetry, error) {
	if !cfg.Enabled {
		return nil, nil
	}
	if o.Log == nil {
		o.Log = slog.Default()
	}
	res, err := buildResource(ctx, cfg)
	if err != nil {
		return nil, err
	}
	t := &Telemetry{cfg: cfg}
	t.errState.log = o.Log
	otel.SetErrorHandler(otel.ErrorHandlerFunc(t.errState.handle))
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{}))

	if cfg.Tenant == "hash" {
		t.salt = []byte(cfg.TenantSalt)
		if len(t.salt) == 0 {
			t.salt = make([]byte, 16)
			_, _ = rand.Read(t.salt) // random per process: hashes cannot be linked across restarts
		}
	}

	// Traces
	tpOpts := []sdktrace.TracerProviderOption{sdktrace.WithResource(res), sdktrace.WithSampler(cfg.Sampler())}
	if cfg.Traces || o.SpanExporter != nil {
		exp := o.SpanExporter
		if exp == nil {
			if exp, err = newTraceExporter(ctx, cfg); err != nil {
				return nil, err
			}
		}
		t.filter = &spanFilter{inner: exp, keepTenant: cfg.Tenant == "hash", raw: o.Raw}
		if o.SpanExporter != nil {
			tpOpts = append(tpOpts, sdktrace.WithSyncer(t.filter))
		} else {
			bsp := []sdktrace.BatchSpanProcessorOption{}
			if os.Getenv("OTEL_BSP_EXPORT_TIMEOUT") == "" {
				bsp = append(bsp, sdktrace.WithExportTimeout(5*time.Second))
			}
			tpOpts = append(tpOpts, sdktrace.WithBatcher(t.filter, bsp...))
		}
	}
	t.tp = sdktrace.NewTracerProvider(tpOpts...)

	// Metrics
	mpOpts := []sdkmetric.Option{sdkmetric.WithResource(res), sdkmetric.WithView(metricView(cfg))}
	if cfg.Metrics || o.MetricReader != nil {
		rd := o.MetricReader
		if rd == nil {
			exp, err := newMetricExporter(ctx, cfg)
			if err != nil {
				return nil, err
			}
			ro := []sdkmetric.PeriodicReaderOption{}
			if os.Getenv("OTEL_METRIC_EXPORT_TIMEOUT") == "" {
				ro = append(ro, sdkmetric.WithTimeout(5*time.Second))
			}
			rd = sdkmetric.NewPeriodicReader(exp, ro...)
		}
		mpOpts = append(mpOpts, sdkmetric.WithReader(rd))
	}
	t.mp = sdkmetric.NewMeterProvider(mpOpts...)

	in, err := newInstruments(t.mp.Meter(scope))
	if err != nil {
		return nil, err
	}
	if err := runtime.Start(runtime.WithMeterProvider(t.mp)); err != nil {
		o.Log.Warn("telemetry: go runtime metrics unavailable", "err", Scrub(err.Error()))
	}

	if cfg.Logs || o.LogExporter != nil {
		if lp, err := newLoggerProvider(ctx, cfg, res, o.LogExporter); err != nil {
			o.Log.Warn("telemetry: log export unavailable", "err", Scrub(err.Error()))
		} else {
			t.lp = lp
		}
	}

	current.Store(&state{t: t, tracer: t.tp.Tracer(scope), in: in, salt: t.salt, cfg: cfg})
	registerGauges(t.mp.Meter(scope), in)
	return t, nil
}

// Shutdown flushes and stops the exporters, waiting at most the context's deadline (default 5 s). It
// returns an error when the flush did not finish; callers log it and carry on.
func (t *Telemetry) Shutdown(ctx context.Context) error {
	if t == nil {
		return nil
	}
	var err error
	t.shutOnce.Do(func() {
		if _, has := ctx.Deadline(); !has {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
		}
		current.CompareAndSwap(current.Load(), nil)
		var errs []error
		if t.tp != nil {
			errs = append(errs, t.tp.Shutdown(ctx))
		}
		if t.mp != nil {
			errs = append(errs, t.mp.Shutdown(ctx))
		}
		if t.lp != nil {
			errs = append(errs, t.lp.Shutdown(ctx))
		}
		err = errors.Join(errs...)
	})
	return err
}

func buildResource(ctx context.Context, cfg Config) (*resource.Resource, error) {
	def := resource.NewSchemaless(
		semconv.ServiceName(cfg.ServiceName),
		semconv.ServiceVersion(version.Version),
		attribute.String("vcs.ref.head.revision", version.Commit),
		attribute.String("deployment.environment.name", "production"),
		attribute.String(KeyMode, cfg.Mode),
	)
	// OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES win over the defaults. No host, process or
	// container detector runs: the resource says nothing about the machine.
	env, err := resource.New(ctx, resource.WithFromEnv())
	if err != nil {
		return def, nil
	}
	return resource.Merge(def, env)
}

func newTraceExporter(ctx context.Context, cfg Config) (sdktrace.SpanExporter, error) {
	if cfg.TracesProtocol == "grpc" {
		o := []otlptracegrpc.Option{}
		if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT") == "" {
			o = append(o, otlptracegrpc.WithTimeout(5*time.Second))
		}
		return otlptracegrpc.New(ctx, o...)
	}
	o := []otlptracehttp.Option{}
	if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT") == "" {
		o = append(o, otlptracehttp.WithTimeout(5*time.Second))
	}
	return otlptracehttp.New(ctx, o...)
}

func newMetricExporter(ctx context.Context, cfg Config) (sdkmetric.Exporter, error) {
	if cfg.MetricsProtocol == "grpc" {
		o := []otlpmetricgrpc.Option{}
		if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_METRICS_TIMEOUT") == "" {
			o = append(o, otlpmetricgrpc.WithTimeout(5*time.Second))
		}
		return otlpmetricgrpc.New(ctx, o...)
	}
	o := []otlpmetrichttp.Option{}
	if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_METRICS_TIMEOUT") == "" {
		o = append(o, otlpmetrichttp.WithTimeout(5*time.Second))
	}
	return otlpmetrichttp.New(ctx, o...)
}

// metricView applies the attribute allowlist to every instrument, ours and the libraries'.
func metricView(cfg Config) sdkmetric.View {
	keepTenant := cfg.TenantMetrics
	return sdkmetric.NewView(sdkmetric.Instrument{Name: "*"}, sdkmetric.Stream{
		AttributeFilter: func(kv attribute.KeyValue) bool { return KeepAttr(kv, keepTenant) },
	})
}

// spanFilter wraps the span exporter: span names and attributes (also on events and links) pass the
// allowlist, span status descriptions are scrubbed, and exception messages are removed.
type spanFilter struct {
	inner      sdktrace.SpanExporter
	keepTenant bool
	raw        sdktrace.SpanExporter
	dropped    atomic.Int64
}

func (f *spanFilter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if f.raw != nil {
		_ = f.raw.ExportSpans(ctx, spans)
	}
	stubs := tracetest.SpanStubsFromReadOnlySpans(spans)
	for i := range stubs {
		s := &stubs[i]
		s.Name = SafeSpanName(s.Name)
		var d int
		s.Attributes, d = FilterAttrs(s.Attributes, f.keepTenant)
		f.dropped.Add(int64(d))
		for j := range s.Events {
			s.Events[j].Attributes, d = FilterAttrs(s.Events[j].Attributes, f.keepTenant)
			f.dropped.Add(int64(d))
		}
		s.Links = nil
		s.Status.Description = Scrub(s.Status.Description)
	}
	return f.inner.ExportSpans(ctx, stubs.Snapshots())
}

func (f *spanFilter) Shutdown(ctx context.Context) error { return f.inner.Shutdown(ctx) }

// errReport rate-limits exporter errors to one warning per minute (the message is scrubbed).
type errReport struct {
	log  *slog.Logger
	mu   sync.Mutex
	last time.Time
}

func (e *errReport) handle(err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if time.Since(e.last) < time.Minute {
		return
	}
	e.last = time.Now()
	e.log.Warn("telemetry export problem (telemetry is lost, the app is not affected)", "err", Scrub(err.Error()))
}

// hashTenant returns the short salted hash of a household id.
func (s *state) hashTenant(id string) string {
	h := sha256.New()
	h.Write(s.salt)
	h.Write([]byte{0})
	h.Write([]byte(id))
	return hex.EncodeToString(h.Sum(nil))[:10]
}
