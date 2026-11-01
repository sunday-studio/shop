package telemetry_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"shop/internal/telemetry"
	"shop/internal/telemetry/telemetrytest"
)

func settle() int {
	for i := 0; i < 20; i++ {
		runtime.GC()
		time.Sleep(10 * time.Millisecond)
	}
	return runtime.NumGoroutine()
}

func TestDisabledCreatesNothing(t *testing.T) {
	before := settle()
	cfg := telemetry.LoadConfig(func(string) string { return "" }, telemetry.ModeSelfHosted, "shop")
	tel, err := telemetry.Setup(context.Background(), cfg, telemetry.Options{})
	if tel != nil || err != nil {
		t.Fatalf("disabled setup must create nothing, got %v %v", tel, err)
	}
	if got := telemetry.Init(context.Background(), telemetry.ModeSelfHosted, "shop", slog.New(slog.NewTextHandler(io.Discard, nil))); got != nil {
		t.Fatal("Init without SHOP_TELEMETRY must return nil")
	}
	ctx, sp := telemetry.Start(context.Background(), "x")
	if sp != nil || ctx == nil {
		t.Fatal("Start is a no-op")
	}
	sp.Set()
	sp.End(errors.New("e"))
	telemetry.JobEnqueued("k")
	telemetry.Gate(ctx, "limit_reached", "x")
	var nilTel *telemetry.Telemetry
	if err := nilTel.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	// the wrappers are transparent
	h := telemetry.HTTPServer("public", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/x", nil))
	if rec.Code != 204 {
		t.Fatal(rec.Code)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("traceparent") != "" {
			t.Error("no trace header while off")
		}
	}))
	defer srv.Close()
	c := &http.Client{Transport: telemetry.Transport("ocr", true, nil)}
	if resp, err := c.Get(srv.URL); err == nil {
		resp.Body.Close()
	}
	srv.Close()
	c.CloseIdleConnections()
	if after := settle(); after > before+1 {
		t.Fatalf("goroutines: %d before, %d after (nothing should have started)", before, after)
	}
}

func TestShutdownLeavesNoGoroutines(t *testing.T) {
	before := settle()
	x := telemetrytest.Start(t, nil)
	_ = x
	if err := x.T.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if after := settle(); after > before+2 {
		t.Fatalf("goroutines after shutdown: %d, before %d", after, before)
	}
}

func TestRouteTemplateNeverRawPath(t *testing.T) {
	x := telemetrytest.Start(t, nil)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/receipts/{id}", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) })
	mux.HandleFunc("GET /v1/household/invites/{code}", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(404) })
	h := telemetry.HTTPServer("public", telemetry.Routes(mux))
	for _, p := range []string{"/v1/receipts/12345678", "/v1/household/invites/ABCD-EFGH-1234", "/nothing/here/9999999"} {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", p+"?token=secret", nil))
	}
	got := map[string]int64{}
	for _, s := range x.Spans.GetSpans() {
		var route string
		var code int64
		for _, a := range s.Attributes {
			switch a.Key {
			case telemetry.KeyRoute:
				route = a.Value.AsString()
			case telemetry.KeyStatusCode:
				code = a.Value.AsInt64()
			}
		}
		got[s.Name+"|"+route] = code
		if strings.ContainsAny(s.Name, "0123456789") && !strings.Contains(s.Name, "{") {
			t.Errorf("span name has data: %s", s.Name)
		}
	}
	want := map[string]int64{"GET /v1/receipts/{id}|/v1/receipts/{id}": 200, "GET /v1/household/invites/{code}|/v1/household/invites/{code}": 404, "GET unmatched|unmatched": 404}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s: got %d want %d (all: %v)", k, got[k], v, got)
		}
	}
	if x.T.Dropped() != 0 {
		t.Errorf("the middleware produced %d forbidden attributes", x.T.Dropped())
	}
}

func TestTransportPropagatesOnlyWhenAsked(t *testing.T) {
	x := telemetrytest.Start(t, nil)
	var seen string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen = r.Header.Get("traceparent") }))
	defer srv.Close()
	ctx, parent := telemetry.Start(context.Background(), "job.run")
	for _, tc := range []struct {
		propagate bool
		peer      string
	}{{true, "ocr"}, {false, "openfoodfacts"}} {
		seen = ""
		req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v2/product/8710400000017.json?fields=secret", nil)
		resp, err := (&http.Client{Transport: telemetry.Transport(tc.peer, tc.propagate, nil)}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if (seen != "") != tc.propagate {
			t.Errorf("%s: traceparent %q, propagate=%v", tc.peer, seen, tc.propagate)
		}
	}
	parent.End(nil)
	var clients int
	for _, s := range x.Spans.GetSpans() {
		if strings.HasPrefix(s.Name, "http.client ") {
			clients++
			for _, a := range s.Attributes {
				if strings.Contains(a.Value.Emit(), "8710400000017") || strings.Contains(a.Value.Emit(), "secret") || strings.Contains(a.Value.Emit(), "127.0.0.1") {
					t.Errorf("client span leaks the URL: %v", a)
				}
			}
		}
	}
	if clients != 2 {
		t.Fatalf("want 2 client spans, got %d", clients)
	}
	if x.T.Dropped() != 0 {
		t.Errorf("dropped %d", x.T.Dropped())
	}
}

func TestMetricsRecorded(t *testing.T) {
	x := telemetrytest.Start(t, nil)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/receipts", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(201) })
	h := telemetry.HTTPServer("public", telemetry.Routes(mux))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/v1/receipts", strings.NewReader("12345")))
	telemetry.JobEnqueued("process_receipt")
	telemetry.JobStarted("process_receipt", time.Second)
	telemetry.JobFinished("process_receipt", "ok", 2*time.Second)
	telemetry.ReceiptProcessed("needs_review")
	telemetry.OCRDone("ocr", time.Second, errors.New("x"))
	telemetry.Gate(context.Background(), "limit_reached", "max_receipts_per_month")
	telemetry.Gate(context.Background(), "rate_limited", "")
	telemetry.BackupDone(true)
	names := map[string]bool{}
	for _, sm := range x.Metrics(t).ScopeMetrics {
		for _, m := range sm.Metrics {
			names[m.Name] = true
			checkAttrs(t, m)
		}
	}
	for _, n := range []string{"http.server.request.duration", "http.server.active_requests", "http.server.request.body.size", "shop.upload.bytes",
		"shop.jobs.wait", "shop.jobs.duration", "shop.receipts.processed", "shop.ocr.duration", "shop.limit.reached", "shop.ratelimit.rejected",
		"shop.backup.runs", "shop.backup.last_success_age", "shop.jobs.pending"} {
		if !names[n] {
			t.Errorf("metric %s missing (have %v)", n, names)
		}
	}
	hasRuntime := false
	for n := range names {
		hasRuntime = hasRuntime || strings.HasPrefix(n, "go.")
	}
	if !hasRuntime {
		t.Error("no Go runtime metrics")
	}
}

func checkAttrs(t *testing.T, m metricdata.Metrics) {
	t.Helper()
	allowed := map[string]bool{}
	for _, k := range telemetry.AllowedKeys() {
		allowed[k] = true
	}
	for _, set := range metricAttrSets(m) {
		for _, kv := range set.ToSlice() {
			if !allowed[string(kv.Key)] {
				t.Errorf("metric %s has attribute %s", m.Name, kv.Key)
			}
		}
	}
}

func metricAttrSets(m metricdata.Metrics) []attribute.Set {
	var out []attribute.Set
	switch d := m.Data.(type) {
	case metricdata.Sum[int64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Sum[float64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Gauge[int64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Gauge[float64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Histogram[float64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Histogram[int64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	}
	return out
}

// An endpoint that is down, or that accepts connections and never answers, must not slow requests.
func TestUnreachableEndpointDoesNotSlowRequests(t *testing.T) {
	black, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer black.Close()
	go func() { // accept and hold: an endpoint that hangs
		for {
			c, err := black.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	for name, endpoint := range map[string]string{"closed port": "http://127.0.0.1:1", "black hole": "http://" + black.Addr().String()} {
		t.Run(name, func(t *testing.T) {
			env := map[string]string{"SHOP_TELEMETRY": "on", "OTEL_EXPORTER_OTLP_ENDPOINT": endpoint, "OTEL_TRACES_SAMPLER": "always_on",
				"OTEL_METRIC_EXPORT_INTERVAL": "100", "OTEL_BSP_SCHEDULE_DELAY": "50", "SHOP_TELEMETRY_LOGS": "on"}
			cfg := telemetry.LoadConfig(func(k string) string { return env[k] }, telemetry.ModeSelfHosted, "shop")
			for k, v := range env {
				t.Setenv(k, v)
			}
			tel, err := telemetry.Setup(context.Background(), cfg, telemetry.Options{Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
			if err != nil || tel == nil {
				t.Fatalf("setup: %v", err)
			}
			h := telemetry.HTTPServer("public", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
			start := time.Now()
			const n = 3000
			for i := 0; i < n; i++ {
				_, sp := telemetry.Start(context.Background(), "job.run")
				h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/healthz", nil))
				sp.End(nil)
				if i == n/2 {
					time.Sleep(300 * time.Millisecond) // let exports run and fail meanwhile
				}
			}
			per := (time.Since(start) - 300*time.Millisecond) / n
			if per > 2*time.Millisecond {
				t.Fatalf("requests slowed down: %v each", per)
			}
			sctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
			defer cancel()
			t0 := time.Now()
			_ = tel.Shutdown(sctx) // may report that the flush did not finish
			if d := time.Since(t0); d > 2*time.Second {
				t.Fatalf("shutdown took %v although its deadline was 700ms", d)
			}
		})
	}
}
