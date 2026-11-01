package httpapi_test

import (
	"compress/gzip"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"shop/internal/apitypes"
	"shop/internal/telemetry"
)

// otlpReceiver is an in-process OTLP/HTTP endpoint: it decodes what the real exporters send.
type otlpReceiver struct {
	mu      sync.Mutex
	traces  []*coltrace.ExportTraceServiceRequest
	metrics []*colmetrics.ExportMetricsServiceRequest
	logs    []*collogs.ExportLogsServiceRequest
}

func (o *otlpReceiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body io.Reader = r.Body
	if r.Header.Get("Content-Encoding") == "gzip" {
		gz, err := gzip.NewReader(r.Body)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		body = gz
	}
	b, _ := io.ReadAll(body)
	o.mu.Lock()
	defer o.mu.Unlock()
	var msg proto.Message
	var resp proto.Message
	switch r.URL.Path {
	case "/v1/traces":
		m := &coltrace.ExportTraceServiceRequest{}
		o.traces, msg, resp = append(o.traces, m), m, &coltrace.ExportTraceServiceResponse{}
	case "/v1/metrics":
		m := &colmetrics.ExportMetricsServiceRequest{}
		o.metrics, msg, resp = append(o.metrics, m), m, &colmetrics.ExportMetricsServiceResponse{}
	case "/v1/logs":
		m := &collogs.ExportLogsServiceRequest{}
		o.logs, msg, resp = append(o.logs, m), m, &collogs.ExportLogsServiceResponse{}
	default:
		http.NotFound(w, r)
		return
	}
	if err := proto.Unmarshal(b, msg); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	out, _ := proto.Marshal(resp)
	w.Header().Set("Content-Type", "application/x-protobuf")
	_, _ = w.Write(out)
}

// logFields are the only fields a log line may carry over OTLP (see docs/operations.md).
var logFields = map[string]bool{"method": true, "status": true, "ms": true, "kind": true, "attempt": true, "count": true,
	"schema_version": true, "mode": true, "version": true, "job": true}

// A full receipt upload and read with telemetry on and the real OTLP/HTTP exporters pointed at an
// in-process receiver (no Docker): what arrives is complete, correlated and passes the allowlist.
func TestTelemetryExportsOverOTLP(t *testing.T) {
	rcv := &otlpReceiver{}
	srv := httptest.NewServer(rcv)
	defer srv.Close()
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", srv.URL)
	t.Setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
	env := map[string]string{"SHOP_TELEMETRY": "on", "SHOP_TELEMETRY_LOGS": "on", "SHOP_TELEMETRY_SAMPLE": "1",
		"OTEL_EXPORTER_OTLP_ENDPOINT": srv.URL, "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf"}
	cfg := telemetry.LoadConfig(func(k string) string { return env[k] }, telemetry.ModeSelfHosted, "shop")
	tel, err := telemetry.Setup(context.Background(), cfg, telemetry.Options{Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil || tel == nil {
		t.Fatalf("setup: %v", err)
	}
	shutDown := false
	defer func() {
		if !shutDown {
			_ = tel.Shutdown(context.Background())
		}
	}()
	logger := slog.New(tel.WrapHandler(slog.NewTextHandler(io.Discard, nil)))

	e := newEnv(t)
	shop := e.shop("Albert Heijn")
	rec := e.upload(shop.Id, pngBytes(77), nil)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	r := decodeAs[apitypes.Receipt](t, rec)
	// Process the job inside one root span, so the job, OCR and processing spans (and a log line) share a trace.
	ctx, root := telemetry.Start(context.Background(), "flow")
	for e.queue.RunOne(ctx) {
	}
	wantTrace, _ := telemetry.TraceIDs(ctx)
	logger.InfoContext(ctx, "receipt processed", "status", 200, "ms", 12)
	root.End(nil)
	e.do("GET", "/v1/receipts/"+telItoa(r.Id), nil)
	e.do("GET", "/v1/receipts", nil)

	// Flush everything explicitly: shutdown exports the queued spans, a last metric reading and the logs.
	if err := tel.Shutdown(context.Background()); err != nil {
		t.Fatalf("flush: %v", err)
	}
	shutDown = true

	rcv.mu.Lock()
	defer rcv.mu.Unlock()
	forbidden := []string{"MELK", "TOTAAL", "Albert", "Heijn", e.token, "8710400000017", "r.png", ".png", ".jpg", e.dataDir, "Authorization", "Bearer", "@", "pk_test", "q=melk"}
	scan := func(where, s string) {
		for _, f := range forbidden {
			if strings.Contains(s, f) {
				t.Errorf("%s contains forbidden text %q: %q", where, f, s)
			}
		}
	}
	// attrs checks every attribute: the key and value pass the allowlist. Resource attributes (service name, version) are
	// the deployment's, not data, so they are only scanned.
	attrs := func(where string, kvs []*commonpb.KeyValue, allowEvent bool) {
		for _, kv := range kvs {
			k := kv.Key
			var a attribute.KeyValue
			switch v := kv.Value.GetValue().(type) {
			case *commonpb.AnyValue_StringValue:
				a = attribute.String(k, v.StringValue)
				scan(where+" "+k, v.StringValue)
			case *commonpb.AnyValue_IntValue:
				a = attribute.Int64(k, v.IntValue)
			case *commonpb.AnyValue_BoolValue:
				a = attribute.Bool(k, v.BoolValue)
			case *commonpb.AnyValue_DoubleValue:
				a = attribute.Float64(k, v.DoubleValue)
			default:
				t.Errorf("%s: attribute %q has an unexpected value type", where, k)
				continue
			}
			if allowEvent && k == "exception.type" {
				continue
			}
			if !telemetry.KeepAttr(a, false) {
				t.Errorf("%s: attribute %q=%q is outside the allowlist", where, k, a.Value.Emit())
			}
		}
	}
	resource := func(kvs []*commonpb.KeyValue) {
		for _, kv := range kvs {
			scan("resource "+kv.Key, kv.Value.GetStringValue())
		}
	}

	// Traces
	if len(rcv.traces) == 0 {
		t.Fatal("no traces arrived")
	}
	spans := map[string][]*tracepb.Span{}
	for _, req := range rcv.traces {
		for _, rs := range req.ResourceSpans {
			resource(rs.Resource.GetAttributes())
			for _, ss := range rs.ScopeSpans {
				for _, s := range ss.Spans {
					spans[s.Name] = append(spans[s.Name], s)
					scan("span name", s.Name)
					scan("span status", s.GetStatus().GetMessage())
					attrs("span "+s.Name, s.Attributes, false)
					for _, ev := range s.Events {
						scan("event", ev.Name)
						attrs("event "+ev.Name, ev.Attributes, true)
					}
					for _, l := range s.Links {
						attrs("link", l.Attributes, false)
					}
				}
			}
		}
	}
	for _, n := range []string{"POST /v1/receipts", "GET /v1/receipts/{id}", "flow", "job.run", "receipt.process", "receipt.ocr", "http.client ocr"} {
		if len(spans[n]) == 0 {
			t.Errorf("span %q did not arrive", n)
		}
	}
	chain := map[string]string{}
	for _, n := range []string{"flow", "job.run", "receipt.process", "receipt.ocr", "http.client ocr"} {
		if len(spans[n]) > 0 {
			chain[n] = string(spans[n][0].TraceId)
		}
	}
	for n, tid := range chain {
		if tid != chain["flow"] {
			t.Errorf("span %q is not in the trace of the job (%x vs %x)", n, tid, chain["flow"])
		}
	}
	if len(spans["job.run"]) > 0 {
		jr, pr, oc := spans["job.run"][0], spans["receipt.process"][0], spans["receipt.ocr"][0]
		if string(pr.ParentSpanId) != string(jr.SpanId) || string(oc.ParentSpanId) != string(pr.SpanId) {
			t.Error("job.run > receipt.process > receipt.ocr parent chain is broken")
		}
	}
	if len(spans["POST /v1/receipts"]) > 0 && len(spans["POST /v1/receipts"][0].TraceId) != 16 {
		t.Error("request span has no trace id")
	}

	// Metrics
	names := map[string]bool{}
	for _, req := range rcv.metrics {
		for _, rm := range req.ResourceMetrics {
			resource(rm.Resource.GetAttributes())
			for _, sm := range rm.ScopeMetrics {
				for _, m := range sm.Metrics {
					names[m.Name] = true
					scan("metric name", m.Name)
					var dps [][]*commonpb.KeyValue
					switch d := m.Data.(type) {
					case *metricspb.Metric_Sum:
						for _, p := range d.Sum.DataPoints {
							dps = append(dps, p.Attributes)
						}
					case *metricspb.Metric_Gauge:
						for _, p := range d.Gauge.DataPoints {
							dps = append(dps, p.Attributes)
						}
					case *metricspb.Metric_Histogram:
						for _, p := range d.Histogram.DataPoints {
							dps = append(dps, p.Attributes)
						}
					case *metricspb.Metric_ExponentialHistogram:
						for _, p := range d.ExponentialHistogram.DataPoints {
							dps = append(dps, p.Attributes)
						}
					}
					for _, a := range dps {
						attrs("metric "+m.Name, a, false)
					}
				}
			}
		}
	}
	for _, n := range []string{"shop.jobs.duration", "shop.ocr.duration", "shop.receipts.processed", "shop.upload.bytes", "shop.http.client.duration"} {
		if !names[n] {
			t.Errorf("metric %q did not arrive; have %v", n, names)
		}
	}

	// Logs
	var logged bool
	for _, req := range rcv.logs {
		for _, rl := range req.ResourceLogs {
			resource(rl.Resource.GetAttributes())
			for _, sl := range rl.ScopeLogs {
				for _, lr := range sl.LogRecords {
					scan("log body", lr.Body.GetStringValue())
					for _, kv := range lr.Attributes { // log lines have their own short list of fields
						if !logFields[kv.Key] {
							t.Errorf("log attribute %q is not an exported log field", kv.Key)
						}
						scan("log attr "+kv.Key, kv.Value.GetStringValue())
					}
					if len(lr.TraceId) == 16 && string(lr.TraceId) == chain["flow"] && lr.Body.GetStringValue() == "receipt processed" {
						logged = true
					}
				}
			}
		}
	}
	if !logged {
		t.Errorf("no log record with the trace id of the job (%s) arrived", wantTrace)
	}
}
