package telemetry

import (
	"strings"
	"testing"

	"go.opentelemetry.io/otel/sdk/trace"
	oteltrace "go.opentelemetry.io/otel/trace"
)

func env(kv ...string) func(string) string {
	m := map[string]string{}
	for i := 0; i+1 < len(kv); i += 2 {
		m[kv[i]] = kv[i+1]
	}
	return func(k string) string { return m[k] }
}

func warned(c Config, sub string) bool {
	for _, w := range c.Warnings {
		if strings.Contains(w, sub) {
			return true
		}
	}
	return false
}

func TestOffByDefault(t *testing.T) {
	for name, e := range map[string]func(string) string{
		"nothing set":            env(),
		"endpoint but no switch": env("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
		"switch but no endpoint": env("SHOP_TELEMETRY", "on"),
		"switch off":             env("SHOP_TELEMETRY", "off", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
		"sdk disabled":           env("SHOP_TELEMETRY", "on", "OTEL_SDK_DISABLED", "true", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
		"all exporters none":     env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318", "OTEL_TRACES_EXPORTER", "none", "OTEL_METRICS_EXPORTER", "none", "OTEL_LOGS_EXPORTER", "none"),
		"endpoint is not a URL":  env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "collector:4317"),
		"switch is gibberish":    env("SHOP_TELEMETRY", "maybe", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
		"unsupported exporter":   env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318", "OTEL_TRACES_EXPORTER", "jaeger", "OTEL_METRICS_EXPORTER", "prometheus", "OTEL_LOGS_EXPORTER", "none"),
	} {
		if c := LoadConfig(e, ModeSelfHosted, "shop"); c.Enabled {
			t.Errorf("%s: telemetry must be off, got %+v", name, c)
		}
	}
}

func TestEnabledAndSignals(t *testing.T) {
	c := LoadConfig(env("SHOP_TELEMETRY", "ON", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"), ModeSelfHosted, "shop")
	if !c.Enabled || !c.Traces || !c.Metrics || c.Logs {
		t.Fatalf("traces and metrics on, logs off by default: %+v", c)
	}
	if c.TracesProtocol != "http/protobuf" || c.ServiceName != "shop" || c.Sample != 0.1 || c.SQL != "off" || c.Tenant != "off" || c.TenantMetrics {
		t.Fatalf("defaults: %+v", c)
	}
	h := LoadConfig(env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"), ModeHosted, "shop-hosted")
	if h.Tenant != "hash" || h.ServiceName != "shop-hosted" || h.Mode != ModeHosted {
		t.Fatalf("hosted defaults: %+v", h)
	}
	// per-signal endpoint, per-signal exporter none, logs opt-in
	c = LoadConfig(env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://t.example:4317", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "grpc",
		"OTEL_METRICS_EXPORTER", "none"), ModeSelfHosted, "shop")
	if !c.Enabled || !c.Traces || c.Metrics || c.TracesProtocol != "grpc" {
		t.Fatalf("per signal: %+v", c)
	}
	c = LoadConfig(env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4317", "OTEL_EXPORTER_OTLP_PROTOCOL", "grpc", "SHOP_TELEMETRY_LOGS", "on"), ModeSelfHosted, "shop")
	if !c.Logs || c.LogsProtocol != "grpc" || c.MetricsProtocol != "grpc" {
		t.Fatalf("logs: %+v", c)
	}
	// logs on but no endpoint for logs (exporter none): not active
	c = LoadConfig(env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4317", "SHOP_TELEMETRY_LOGS", "on", "OTEL_LOGS_EXPORTER", "none"), ModeSelfHosted, "shop")
	if c.Logs {
		t.Fatalf("OTEL_LOGS_EXPORTER=none wins: %+v", c)
	}
}

func TestEachVariable(t *testing.T) {
	base := []string{"SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"}
	with := func(kv ...string) Config {
		return LoadConfig(env(append(append([]string{}, base...), kv...)...), ModeSelfHosted, "shop")
	}

	t.Run("OTEL_SERVICE_NAME", func(t *testing.T) {
		if c := with("OTEL_SERVICE_NAME", "my-shop"); c.ServiceName != "my-shop" {
			t.Fatal(c.ServiceName)
		}
	})
	t.Run("SHOP_TELEMETRY_SAMPLE", func(t *testing.T) {
		for in, want := range map[string]float64{"0.25": 0.25, "1": 1, "0": 0, "50%": 0.5, "10%": 0.1} {
			if c := with("SHOP_TELEMETRY_SAMPLE", in); c.Sample != want || len(c.Warnings) != 0 {
				t.Errorf("%s: %+v", in, c)
			}
		}
		for _, bad := range []string{"2", "-1", "abc", "150%", "NaN"} {
			if c := with("SHOP_TELEMETRY_SAMPLE", bad); c.Sample != 0.1 || !warned(c, "SHOP_TELEMETRY_SAMPLE") || !c.Enabled {
				t.Errorf("%s: %+v", bad, c)
			}
		}
	})
	t.Run("OTEL_TRACES_SAMPLER", func(t *testing.T) {
		c := with("OTEL_TRACES_SAMPLER", "parentbased_traceidratio", "OTEL_TRACES_SAMPLER_ARG", "0.5")
		if c.Sample != 0.5 || c.SamplerName != "parentbased_traceidratio" {
			t.Fatalf("%+v", c)
		}
		if c := with("OTEL_TRACES_SAMPLER", "always_on"); c.SamplerName != "always_on" {
			t.Fatalf("%+v", c)
		}
		if c := with("OTEL_TRACES_SAMPLER", "weird"); c.Sample != 0.1 || !warned(c, "OTEL_TRACES_SAMPLER") {
			t.Fatalf("%+v", c)
		}
		if c := with("OTEL_TRACES_SAMPLER", "traceidratio", "OTEL_TRACES_SAMPLER_ARG", "9"); c.Sample != 0.1 || !warned(c, "OTEL_TRACES_SAMPLER_ARG") {
			t.Fatalf("%+v", c)
		}
		// SHOP_TELEMETRY_SAMPLE overrides the standard variable
		if c := with("OTEL_TRACES_SAMPLER", "always_off", "SHOP_TELEMETRY_SAMPLE", "0.3"); c.Sample != 0.3 || c.SamplerName != "parentbased_traceidratio" {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("SHOP_TELEMETRY_SQL", func(t *testing.T) {
		if c := with("SHOP_TELEMETRY_SQL", "sanitised"); c.SQL != "sanitised" {
			t.Fatal(c.SQL)
		}
		if c := with("SHOP_TELEMETRY_SQL", "full"); c.SQL != "off" || !warned(c, "SHOP_TELEMETRY_SQL") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("SHOP_TELEMETRY_TENANT and salt and metrics", func(t *testing.T) {
		c := with("SHOP_TELEMETRY_TENANT", "hash", "SHOP_TELEMETRY_TENANT_SALT", "pepper", "SHOP_TELEMETRY_TENANT_METRICS", "on")
		if c.Tenant != "hash" || c.TenantSalt != "pepper" || !c.TenantMetrics {
			t.Fatalf("%+v", c)
		}
		if c := with("SHOP_TELEMETRY_TENANT", "plain"); c.Tenant != "off" || !warned(c, "SHOP_TELEMETRY_TENANT") {
			t.Fatalf("%+v", c)
		}
		if c := with("SHOP_TELEMETRY_TENANT_METRICS", "on"); c.TenantMetrics || !warned(c, "needs SHOP_TELEMETRY_TENANT=hash") {
			t.Fatalf("metrics label needs hashing: %+v", c)
		}
		if c := with("SHOP_TELEMETRY_TENANT_METRICS", "perhaps"); c.TenantMetrics || !warned(c, "SHOP_TELEMETRY_TENANT_METRICS") {
			t.Fatalf("%+v", c)
		}
		if c := LoadConfig(env(append(base, "SHOP_TELEMETRY_TENANT", "off")...), ModeHosted, "shop-hosted"); c.Tenant != "off" {
			t.Fatalf("hosted can turn it off: %+v", c)
		}
	})
	t.Run("SHOP_TELEMETRY_LOGS", func(t *testing.T) {
		if c := with("SHOP_TELEMETRY_LOGS", "on"); !c.Logs {
			t.Fatal("logs on")
		}
		if c := with("SHOP_TELEMETRY_LOGS", "loud"); c.Logs || !warned(c, "SHOP_TELEMETRY_LOGS") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("protocol and endpoint", func(t *testing.T) {
		if c := with("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"); c.TracesProtocol != "grpc" {
			t.Fatal(c.TracesProtocol)
		}
		if c := with("OTEL_EXPORTER_OTLP_PROTOCOL", "thrift"); c.TracesProtocol != "http/protobuf" || !warned(c, "OTEL_EXPORTER_OTLP_PROTOCOL") {
			t.Fatalf("%+v", c)
		}
		c := LoadConfig(env("SHOP_TELEMETRY", "on", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "nonsense", "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "http://m:4318"), ModeSelfHosted, "shop")
		if c.Traces || !c.Metrics || !c.Enabled || !warned(c, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") {
			t.Fatalf("bad endpoint turns only that signal off: %+v", c)
		}
	})
	t.Run("numeric settings", func(t *testing.T) {
		for _, v := range []string{"OTEL_EXPORTER_OTLP_TIMEOUT", "OTEL_METRIC_EXPORT_INTERVAL", "OTEL_BSP_MAX_QUEUE_SIZE", "OTEL_BSP_MAX_EXPORT_BATCH_SIZE", "OTEL_BSP_SCHEDULE_DELAY", "OTEL_BSP_EXPORT_TIMEOUT"} {
			if c := with(v, "5000"); len(c.Warnings) != 0 {
				t.Errorf("%s=5000 warned: %v", v, c.Warnings)
			}
			if c := with(v, "soon"); !warned(c, v) || !c.Enabled {
				t.Errorf("%s=soon: %v", v, c.Warnings)
			}
		}
	})
	t.Run("OTEL_SDK_DISABLED invalid is ignored with a warning", func(t *testing.T) {
		if c := with("OTEL_SDK_DISABLED", "sure"); !c.Enabled || !warned(c, "OTEL_SDK_DISABLED") {
			t.Fatalf("%+v", c)
		}
	})
	t.Run("OTEL_RESOURCE_ATTRIBUTES and headers are not parsed or logged", func(t *testing.T) {
		c := with("OTEL_EXPORTER_OTLP_HEADERS", "authorization=Basic SECRETVALUE", "SHOP_TELEMETRY_TENANT_SALT", "SALTVALUE", "SHOP_TELEMETRY_SAMPLE", "bad")
		for _, w := range c.Warnings {
			if strings.Contains(w, "SECRETVALUE") || strings.Contains(w, "SALTVALUE") {
				t.Fatalf("a secret is in a warning: %q", w)
			}
		}
	})
}

func TestSampler(t *testing.T) {
	sample := func(c Config, parentSampled *bool) bool {
		p := trace.SamplingParameters{Name: "x", TraceID: oteltrace.TraceID{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16}, ParentContext: t.Context()}
		if parentSampled != nil {
			flags := oteltrace.TraceFlags(0)
			if *parentSampled {
				flags = oteltrace.FlagsSampled
			}
			sc := oteltrace.NewSpanContext(oteltrace.SpanContextConfig{TraceID: p.TraceID, SpanID: oteltrace.SpanID{1}, TraceFlags: flags, Remote: true})
			p.ParentContext = oteltrace.ContextWithSpanContext(t.Context(), sc)
		}
		return c.Sampler().ShouldSample(p).Decision == trace.RecordAndSample
	}
	yes, no := true, false
	zero := LoadConfig(env("SHOP_TELEMETRY_SAMPLE", "0"), ModeSelfHosted, "shop")
	one := LoadConfig(env("SHOP_TELEMETRY_SAMPLE", "1"), ModeSelfHosted, "shop")
	if sample(zero, nil) || !sample(one, nil) {
		t.Fatal("ratio 0 never samples a root, ratio 1 always does")
	}
	if !sample(zero, &yes) {
		t.Fatal("a sampled parent is always followed (parent based)")
	}
	if sample(one, &no) {
		t.Fatal("an unsampled parent is followed too")
	}
	if def := LoadConfig(env(), ModeSelfHosted, "shop"); def.Sample != 0.1 {
		t.Fatalf("default is 10 percent, got %v", def.Sample)
	}
	hits := 0
	def := LoadConfig(env(), ModeSelfHosted, "shop")
	s := def.Sampler()
	for i := 0; i < 20000; i++ {
		id := oteltrace.TraceID{byte(i), byte(i >> 8), byte(i * 7), byte(i * 13), 1, 2, 3, 4, byte(i * 31), byte(i * 17), 5, 6, byte(i * 3), byte(i * 11), 7, 8}
		if s.ShouldSample(trace.SamplingParameters{ParentContext: t.Context(), TraceID: id, Name: "x"}).Decision == trace.RecordAndSample {
			hits++
		}
	}
	if hits < 1000 || hits > 3000 {
		t.Fatalf("expected about 10%% of 20000, got %d", hits)
	}
}
