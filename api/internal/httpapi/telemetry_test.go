package httpapi_test

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"shop/internal/apitypes"
	"shop/internal/telemetry"
	"shop/internal/telemetry/telemetrytest"
)

// A full receipt upload and read flow with telemetry on, against in-memory exporters: the HTTP route
// spans, the job span chain, trace context reaching the OCR sidecar, and no personal data anywhere.
func TestTelemetryReceiptFlow(t *testing.T) {
	x := telemetrytest.Start(t, func(c *telemetry.Config) { c.SQL = "sanitised" })
	e := newEnv(t) // after Start, so the database, OCR client and routes are instrumented
	shop := e.shop("Albert Heijn")
	rec := e.upload(shop.Id, pngBytes(77), nil)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	r := decodeAs[apitypes.Receipt](t, rec)
	e.drain()
	for _, p := range []string{"/v1/receipts", "/v1/receipts/" + telItoa(r.Id), "/v1/receipts/" + telItoa(r.Id) + "/image", "/v1/shops/" + telItoa(shop.Id), "/v1/products?q=melk", "/nope/8710400000017"} {
		e.do("GET", p, nil)
	}
	if cs, err := connectMCP(t, e, e.token); err == nil {
		call[map[string]any](t, cs, "list_shops", nil)
	} else {
		t.Fatalf("mcp: %v", err)
	}

	spans := x.Spans.GetSpans()
	byName := map[string][]tracetest.SpanStub{}
	for _, s := range spans {
		byName[s.Name] = append(byName[s.Name], s)
	}

	// 1. HTTP server spans carry route templates, never raw paths.
	for _, name := range []string{"POST /v1/receipts", "GET /v1/receipts/{id}", "GET /v1/receipts/{id}/image", "GET /v1/shops/{id}", "GET /v1/products", "GET unmatched"} {
		if len(byName[name]) == 0 {
			t.Errorf("no span %q; have %v", name, spanNames(spans))
		}
	}
	for _, s := range spans {
		if s.SpanKind.String() == "server" {
			if regexp.MustCompile(`\d{2,}`).MatchString(s.Name) {
				t.Errorf("server span name looks raw: %q", s.Name)
			}
			if !hasAttr(s, telemetry.KeyRoute) || !hasAttr(s, telemetry.KeyStatusCode) || !hasAttr(s, telemetry.KeyMethod) {
				t.Errorf("server span %q misses method/route/status", s.Name)
			}
		}
	}
	up := byName["POST /v1/receipts"][0]
	if !hasAttr(up, telemetry.KeyRequestSize) {
		t.Error("upload span has no request size")
	}

	// 2. The job chain: job.run > receipt.process > {receipt.ocr > http.client ocr, receipt.parse, receipt.match, receipt.persist}
	job := first(t, byName, "job.run")
	proc := first(t, byName, "receipt.process")
	ocrSpan := first(t, byName, "receipt.ocr")
	client := first(t, byName, "http.client ocr")
	for child, parent := range map[string][2]tracetest.SpanStub{"receipt.process": {proc, job}, "receipt.ocr": {ocrSpan, proc}, "http.client ocr": {client, ocrSpan}} {
		if child == "" || parent[0].Parent.SpanID() != parent[1].SpanContext.SpanID() {
			t.Errorf("%s is not a child of the expected parent", child)
		}
	}
	for _, n := range []string{"receipt.parse", "receipt.match", "receipt.persist"} {
		if s := first(t, byName, n); s.Parent.SpanID() != proc.SpanContext.SpanID() {
			t.Errorf("%s is not a child of receipt.process", n)
		}
	}
	if !hasAttr(job, telemetry.KeyJobKind) || !hasAttr(job, telemetry.KeyJobWaitMS) {
		t.Error("job span lacks kind or wait")
	}
	var sqlUnderJob int
	for n, ss := range byName {
		if strings.HasPrefix(n, "sql.") {
			for _, s := range ss {
				if s.SpanContext.TraceID() == job.SpanContext.TraceID() {
					sqlUnderJob++
				}
			}
		}
	}
	if sqlUnderJob == 0 {
		t.Errorf("no SQL spans in the job trace; spans: %v", spanNames(spans))
	}

	// 3. The OCR sidecar got the trace context of the client span.
	tp, _ := e.ocr.tp.Load().(string)
	if !strings.Contains(tp, job.SpanContext.TraceID().String()) || !strings.Contains(tp, client.SpanContext.SpanID().String()) {
		t.Errorf("sidecar traceparent %q does not match the job trace %s / client span %s", tp, job.SpanContext.TraceID(), client.SpanContext.SpanID())
	}

	// 4. MCP tool span.
	if m := first(t, byName, "mcp.tool"); !hasAttr(m, telemetry.KeyMCPTool) {
		t.Error("mcp span lacks the tool name")
	}

	// 5. Privacy: nothing the instrumentation produced needed filtering, and no personal data in anything.
	if n := x.T.Dropped(); n != 0 {
		t.Errorf("the instrumentation produced %d attributes outside the allowlist", n)
		seen := map[string]bool{}
		for _, s := range x.Raw.GetSpans() {
			for _, a := range s.Attributes {
				if k := string(a.Key); !telemetry.KeepAttr(a, true) && !seen[k] {
					seen[k] = true
					t.Logf("  %s: %s=%q", s.Name, k, a.Value.Emit())
				}
			}
		}
	}
	forbidden := []string{"MELK", "TOTAAL", "Albert", "Heijn", e.token, "8710400000017", "r.png", ".png", ".jpg", "127.0.0.1", "localhost", e.dataDir,
		"Authorization", "Bearer", "@", "q=melk", "pk_test"}
	allowed := map[string]bool{}
	for _, k := range telemetry.AllowedKeys() {
		allowed[k] = true
	}
	scan := func(where, s string) {
		for _, f := range forbidden {
			if strings.Contains(s, f) {
				t.Errorf("%s contains forbidden text %q: %q", where, f, s)
			}
		}
	}
	for _, set := range []*tracetest.InMemoryExporter{x.Raw, x.Spans} {
		for _, s := range set.GetSpans() {
			scan("span name", s.Name)
			scan("status", s.Status.Description)
			for _, a := range s.Attributes {
				if !allowed[string(a.Key)] {
					t.Errorf("span %q has attribute %q outside the allowlist", s.Name, a.Key)
				}
				scan("span "+s.Name+" attr "+string(a.Key), a.Value.Emit())
			}
			for _, ev := range s.Events {
				scan("event", ev.Name)
				for _, a := range ev.Attributes {
					if string(a.Key) != "exception.type" {
						t.Errorf("event attribute %q on %q", a.Key, s.Name)
					}
				}
			}
		}
	}
	for _, sm := range x.Metrics(t).ScopeMetrics {
		for _, m := range sm.Metrics {
			scan("metric name", m.Name)
			for _, kv := range attrsOf(m) {
				if !allowed[string(kv.Key)] {
					t.Errorf("metric %s has attribute %s outside the allowlist", m.Name, kv.Key)
				}
				scan("metric "+m.Name+" attr "+string(kv.Key), kv.Value.Emit())
			}
		}
	}
	// Household identity is absent by default on a self-hosted server.
	for _, s := range spans {
		if hasAttr(s, telemetry.KeyTenant) {
			t.Fatalf("span %q carries a household id although SHOP_TELEMETRY_TENANT is off", s.Name)
		}
	}
	// the request log of a sampled request carries its trace id: see the telemetry package tests for the handler
}

func first(t *testing.T, by map[string][]tracetest.SpanStub, name string) tracetest.SpanStub {
	t.Helper()
	if len(by[name]) == 0 {
		t.Fatalf("no span %q", name)
	}
	return by[name][0]
}

func hasAttr(s tracetest.SpanStub, key string) bool {
	for _, a := range s.Attributes {
		if string(a.Key) == key {
			return true
		}
	}
	return false
}

func spanNames(spans tracetest.SpanStubs) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range spans {
		if !seen[s.Name] {
			seen[s.Name] = true
			out = append(out, s.Name)
		}
	}
	return out
}

func telItoa(n int64) string { return strconv.FormatInt(n, 10) }

func attrsOf(m metricdata.Metrics) []attribute.KeyValue {
	var out []attribute.KeyValue
	add := func(s attribute.Set) { out = append(out, s.ToSlice()...) }
	switch d := m.Data.(type) {
	case metricdata.Sum[int64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	case metricdata.Sum[float64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	case metricdata.Gauge[int64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	case metricdata.Gauge[float64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	case metricdata.Histogram[float64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	case metricdata.Histogram[int64]:
		for _, p := range d.DataPoints {
			add(p.Attributes)
		}
	}
	return out
}
