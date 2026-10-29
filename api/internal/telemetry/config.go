package telemetry

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"

	"go.opentelemetry.io/otel/sdk/trace"
)

// Mode values for Config.Mode.
const (
	ModeSelfHosted = "self-hosted"
	ModeHosted     = "hosted"
)

// DefaultSample is the share of new traces that are recorded (10 percent). A trace whose parent was
// sampled is always sampled (parent based), so a trace is never cut in half.
const DefaultSample = 0.1

// Config is the whole telemetry configuration. It comes from environment variables only (see
// docs/operations.md, "Telemetry"); there is no file and no flag. Every field has a safe default and an
// invalid value never stops the server: it produces one warning in Warnings and the default is used.
type Config struct {
	// Enabled is true only when SHOP_TELEMETRY=on, OTEL_SDK_DISABLED is not true and at least one signal
	// has an exporter and an endpoint. Otherwise nothing is created and nothing is sent.
	Enabled bool
	// Why says, when Enabled is false, in one line why (for the start-up log).
	Why string

	ServiceName string
	Mode        string // ModeSelfHosted | ModeHosted

	Traces, Metrics, Logs bool // signal active: exporter not "none", endpoint known, SHOP_TELEMETRY_LOGS for logs
	// Protocol per signal: "grpc" or "http/protobuf".
	TracesProtocol, MetricsProtocol, LogsProtocol string

	// Sampler
	Sample        float64 // SHOP_TELEMETRY_SAMPLE (or the ratio of OTEL_TRACES_SAMPLER_ARG)
	SamplerName   string  // "parentbased_traceidratio" unless OTEL_TRACES_SAMPLER says otherwise
	samplerCustom bool

	SQL           string // "off" | "sanitised"
	Tenant        string // "off" | "hash"
	TenantSalt    string // never logged
	TenantMetrics bool

	// Warnings are the messages for values that were invalid (and replaced by the default).
	Warnings []string
}

// LoadConfig reads the configuration from getenv (os.Getenv in production). mode is ModeSelfHosted or
// ModeHosted; defaultService is the OTEL_SERVICE_NAME default ("shop" or "shop-hosted").
func LoadConfig(getenv func(string) string, mode, defaultService string) Config {
	if getenv == nil {
		getenv = os.Getenv
	}
	c := Config{Mode: mode, ServiceName: defaultService, Sample: DefaultSample, SamplerName: "parentbased_traceidratio",
		SQL: "off", Tenant: "off", TenantSalt: getenv("SHOP_TELEMETRY_TENANT_SALT")}
	if mode == ModeHosted {
		c.Tenant = "hash"
	}
	warn := func(format string, a ...any) { c.Warnings = append(c.Warnings, fmt.Sprintf(format, a...)) }
	val := func(name string) string { return strings.TrimSpace(getenv(name)) }

	if n := val("OTEL_SERVICE_NAME"); n != "" {
		c.ServiceName = n
	}

	// The master switch. Anything but an explicit "on" leaves telemetry off.
	switch b, ok := parseBool(val("SHOP_TELEMETRY")); {
	case val("SHOP_TELEMETRY") == "":
		c.Why = "SHOP_TELEMETRY is not set"
	case !ok:
		warn("SHOP_TELEMETRY=%q is not on or off; telemetry stays off", val("SHOP_TELEMETRY"))
		c.Why = "SHOP_TELEMETRY is invalid"
	case !b:
		c.Why = "SHOP_TELEMETRY=off"
	default:
		c.Enabled = true
	}
	if b, ok := parseBool(val("OTEL_SDK_DISABLED")); ok && b {
		c.Enabled, c.Why = false, "OTEL_SDK_DISABLED=true"
	} else if !ok && val("OTEL_SDK_DISABLED") != "" {
		warn("OTEL_SDK_DISABLED=%q is not true or false; ignored", val("OTEL_SDK_DISABLED"))
	}

	// Sampler: SHOP_TELEMETRY_SAMPLE wins over OTEL_TRACES_SAMPLER.
	if s := val("SHOP_TELEMETRY_SAMPLE"); s != "" {
		if f, ok := parseRatio(s); ok {
			c.Sample = f
		} else {
			warn("SHOP_TELEMETRY_SAMPLE=%q is not a number from 0 to 1 (or 0%%..100%%); using %v", s, DefaultSample)
		}
	} else if s := val("OTEL_TRACES_SAMPLER"); s != "" {
		arg := val("OTEL_TRACES_SAMPLER_ARG")
		switch s {
		case "always_on", "always_off", "parentbased_always_on", "parentbased_always_off":
			c.SamplerName, c.samplerCustom = s, true
		case "traceidratio", "parentbased_traceidratio":
			c.SamplerName, c.samplerCustom = s, true
			if arg != "" {
				if f, ok := parseRatio(arg); ok {
					c.Sample = f
				} else {
					warn("OTEL_TRACES_SAMPLER_ARG=%q is not a number from 0 to 1; using %v", arg, DefaultSample)
				}
			}
		default:
			warn("OTEL_TRACES_SAMPLER=%q is not supported; using parentbased_traceidratio at %v", s, DefaultSample)
		}
	}

	switch v := strings.ToLower(val("SHOP_TELEMETRY_SQL")); v {
	case "":
	case "off", "sanitised", "sanitized":
		if v == "sanitized" {
			v = "sanitised"
		}
		c.SQL = v
	default:
		warn("SHOP_TELEMETRY_SQL=%q is not off or sanitised; statements are not recorded", val("SHOP_TELEMETRY_SQL"))
	}
	switch v := strings.ToLower(val("SHOP_TELEMETRY_TENANT")); v {
	case "":
	case "off", "hash":
		c.Tenant = v
	default:
		warn("SHOP_TELEMETRY_TENANT=%q is not off or hash; using %s", val("SHOP_TELEMETRY_TENANT"), c.Tenant)
	}
	if v := val("SHOP_TELEMETRY_TENANT_METRICS"); v != "" {
		if b, ok := parseBool(v); ok {
			c.TenantMetrics = b
		} else {
			warn("SHOP_TELEMETRY_TENANT_METRICS=%q is not on or off; metrics carry no household label", v)
		}
	}
	if c.TenantMetrics && c.Tenant != "hash" {
		warn("SHOP_TELEMETRY_TENANT_METRICS=on needs SHOP_TELEMETRY_TENANT=hash; metrics carry no household label")
		c.TenantMetrics = false
	}
	wantLogs := false
	if v := val("SHOP_TELEMETRY_LOGS"); v != "" {
		if b, ok := parseBool(v); ok {
			wantLogs = b
		} else {
			warn("SHOP_TELEMETRY_LOGS=%q is not on or off; logs are not exported", v)
		}
	}

	// Per signal: exporter, endpoint, protocol.
	signal := func(sig, exporterVar string) (active bool, protocol string) {
		exp := strings.ToLower(val(exporterVar))
		switch exp {
		case "", "otlp":
		case "none":
			return false, ""
		default:
			warn("%s=%q is not supported (only otlp or none); the %s signal is off", exporterVar, exp, sig)
			return false, ""
		}
		ep := val("OTEL_EXPORTER_OTLP_" + strings.ToUpper(sig) + "_ENDPOINT")
		name := "OTEL_EXPORTER_OTLP_" + strings.ToUpper(sig) + "_ENDPOINT"
		if ep == "" {
			ep, name = val("OTEL_EXPORTER_OTLP_ENDPOINT"), "OTEL_EXPORTER_OTLP_ENDPOINT"
		}
		if ep == "" {
			return false, ""
		}
		if u, err := url.Parse(ep); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			warn("%s is not a valid http:// or https:// URL; the %s signal is off", name, sig)
			return false, ""
		}
		protocol = strings.ToLower(val("OTEL_EXPORTER_OTLP_" + strings.ToUpper(sig) + "_PROTOCOL"))
		if protocol == "" {
			protocol = strings.ToLower(val("OTEL_EXPORTER_OTLP_PROTOCOL"))
		}
		switch protocol {
		case "grpc", "http/protobuf":
		case "":
			protocol = "http/protobuf" // the OpenTelemetry default
		default:
			warn("OTEL_EXPORTER_OTLP_PROTOCOL=%q is not grpc or http/protobuf; using http/protobuf", protocol)
			protocol = "http/protobuf"
		}
		return true, protocol
	}
	c.Traces, c.TracesProtocol = signal("traces", "OTEL_TRACES_EXPORTER")
	c.Metrics, c.MetricsProtocol = signal("metrics", "OTEL_METRICS_EXPORTER")
	c.Logs, c.LogsProtocol = signal("logs", "OTEL_LOGS_EXPORTER")
	c.Logs = c.Logs && wantLogs

	for _, name := range []string{"OTEL_EXPORTER_OTLP_TIMEOUT", "OTEL_METRIC_EXPORT_INTERVAL", "OTEL_BSP_MAX_QUEUE_SIZE", "OTEL_BSP_MAX_EXPORT_BATCH_SIZE", "OTEL_BSP_SCHEDULE_DELAY", "OTEL_BSP_EXPORT_TIMEOUT"} {
		if v := val(name); v != "" {
			if n, err := strconv.Atoi(v); err != nil || n <= 0 {
				warn("%s=%q is not a positive whole number; the default is used", name, v)
			}
		}
	}

	if c.Enabled && !c.Traces && !c.Metrics && !c.Logs {
		c.Enabled, c.Why = false, "SHOP_TELEMETRY=on but no OTLP endpoint is set (OTEL_EXPORTER_OTLP_ENDPOINT) or every exporter is none"
	}
	return c
}

func parseBool(s string) (val, ok bool) {
	switch strings.ToLower(s) {
	case "on", "true", "1", "yes":
		return true, true
	case "off", "false", "0", "no":
		return false, true
	}
	return false, false
}

// parseRatio accepts 0.1, 1, or 10% (a percentage).
func parseRatio(s string) (float64, bool) {
	pct := strings.HasSuffix(s, "%")
	f, err := strconv.ParseFloat(strings.TrimSuffix(s, "%"), 64)
	if err != nil || f != f {
		return 0, false
	}
	if pct {
		f /= 100
	}
	if f < 0 || f > 1 {
		return 0, false
	}
	return f, true
}

// Sampler builds the trace sampler for the configuration.
func (c Config) Sampler() trace.Sampler {
	switch c.SamplerName {
	case "always_on":
		return trace.AlwaysSample()
	case "always_off":
		return trace.NeverSample()
	case "traceidratio":
		return trace.TraceIDRatioBased(c.Sample)
	case "parentbased_always_on":
		return trace.ParentBased(trace.AlwaysSample())
	case "parentbased_always_off":
		return trace.ParentBased(trace.NeverSample())
	}
	return trace.ParentBased(trace.TraceIDRatioBased(c.Sample))
}
