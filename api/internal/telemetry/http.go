package telemetry

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/XSAM/otelsql"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"
)

type routeKey struct{}

type routeState struct{ route atomic.Pointer[string] }

// Routes wraps a ServeMux so that the request span learns the route TEMPLATE ("/v1/receipts/{id}"),
// never the raw path. Several muxes may be nested (gateway, household API): the innermost match wins.
// With telemetry off it costs one atomic load.
func Routes(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if st, ok := r.Context().Value(routeKey{}).(*routeState); ok {
			if _, pat := mux.Handler(r); pat != "" {
				if i := strings.IndexByte(pat, ' '); i >= 0 && !strings.HasPrefix(pat, "/") {
					pat = pat[i+1:]
				}
				if pat != "/" && pat != "" {
					st.route.Store(&pat)
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// HTTPServer is the middleware that makes one server span and the request metrics per request.
// listener is "public" or "admin". It is a no-op while telemetry is off and when a request already
// has a server span (nested use).
func HTTPServer(listener string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s := cur()
		if s == nil {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/healthz" || r.URL.Path == "/version" { // container health probes: not worth a trace
			next.ServeHTTP(w, r)
			return
		}
		ctx := r.Context()
		if _, nested := ctx.Value(routeKey{}).(*routeState); nested {
			next.ServeHTTP(w, r)
			return
		}
		ctx = otel.GetTextMapPropagator().Extract(ctx, propagation.HeaderCarrier(r.Header))
		st := &routeState{}
		ctx = context.WithValue(ctx, routeKey{}, st)
		method := Label(strings.ToLower(r.Method))
		method = strings.ToUpper(method)
		if method == "OTHER" {
			method = "_OTHER"
		}
		ctx, sp := s.tracer.Start(ctx, method+" unmatched", trace.WithSpanKind(trace.SpanKindServer),
			trace.WithAttributes(attribute.String(KeyMethod, method), attribute.String(KeyMode, s.cfg.Mode), attribute.String(KeyListener, listener)))
		start := time.Now()
		active := metric.WithAttributes(attribute.String(KeyMethod, method), attribute.String(KeyListener, listener))
		s.in.httpActive.Add(ctx, 1, active)
		sw := &statusWriter{ResponseWriter: w}
		defer func() {
			s.in.httpActive.Add(ctx, -1, active)
			rec := recover()
			status := sw.status
			if status == 0 {
				status = http.StatusOK
			}
			if rec != nil {
				status = http.StatusInternalServerError
			}
			route := "unmatched"
			if p := st.route.Load(); p != nil {
				route = *p
			}
			class := statusClass(status)
			sp.SetName(method + " " + route)
			sp.SetAttributes(attribute.String(KeyRoute, route), attribute.Int(KeyStatusCode, status), attribute.String(KeyStatusClass, class))
			if r.ContentLength > 0 {
				sp.SetAttributes(attribute.Int64(KeyRequestSize, r.ContentLength))
			}
			if status >= 500 {
				sp.SetStatus(codes.Error, "")
			}
			sp.End()
			attrs := metric.WithAttributes(attribute.String(KeyMethod, method), attribute.String(KeyRoute, route),
				attribute.String(KeyStatusClass, class), attribute.String(KeyMode, s.cfg.Mode), attribute.String(KeyListener, listener))
			s.in.httpDur.Record(ctx, time.Since(start).Seconds(), attrs)
			if r.ContentLength > 0 {
				s.in.httpBody.Record(ctx, r.ContentLength, metric.WithAttributes(attribute.String(KeyRoute, route), attribute.String(KeyMethod, method)))
				if method == http.MethodPost && route == "/v1/receipts" {
					s.in.uploadBytes.Add(ctx, r.ContentLength)
				}
			}
			if rec != nil {
				panic(rec)
			}
		}()
		next.ServeHTTP(sw, r.WithContext(ctx))
	})
}

type transport struct {
	peer      string
	propagate bool
	base      http.RoundTripper
}

// Transport wraps an outbound HTTP client transport: one client span per call named by the peer
// ("ocr", "openfoodfacts", ...), never by host, path or query; the status and duration are recorded.
// propagate adds the W3C trace context headers to the request; use it only for services we run (the OCR
// sidecar), never for third parties. base may be nil (http.DefaultTransport).
func Transport(peer string, propagate bool, base http.RoundTripper) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	return &transport{peer: Label(peer), propagate: propagate, base: base}
}

func (t *transport) RoundTrip(req *http.Request) (*http.Response, error) {
	s := cur()
	if s == nil {
		return t.base.RoundTrip(req)
	}
	ctx, sp := s.tracer.Start(req.Context(), "http.client "+t.peer, trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(attribute.String(KeyPeer, t.peer), attribute.String(KeyMethod, req.Method)))
	req = req.Clone(ctx)
	if t.propagate {
		otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(req.Header))
	}
	start := time.Now()
	resp, err := t.base.RoundTrip(req)
	attrs := []attribute.KeyValue{attribute.String(KeyPeer, t.peer)}
	switch {
	case err != nil:
		attrs = append(attrs, attribute.String(KeyOutcome, "error"), attribute.String(KeyErrorType, ErrorType(err)))
		sp.SetStatus(codes.Error, Scrub(err.Error()))
	default:
		attrs = append(attrs, attribute.Int(KeyStatusCode, resp.StatusCode), attribute.String(KeyStatusClass, statusClass(resp.StatusCode)))
		if resp.StatusCode >= 500 {
			sp.SetStatus(codes.Error, "")
		}
	}
	sp.SetAttributes(attrs...)
	sp.End()
	s.in.clientDur.Record(ctx, time.Since(start).Seconds(), metric.WithAttributes(attrs[:1]...), metric.WithAttributes(attrs[1:2]...))
	return resp, err
}

// OpenSQL opens a database/sql connection pool for driver. With telemetry off (or no SQL tracing) it is
// sql.Open. With telemetry on, statements get child spans inside sampled traces (and a pool metrics
// registration). Statement text is not recorded unless SHOP_TELEMETRY_SQL=sanitised, and then only with
// literals removed; arguments are never recorded. pool is "household" or "control".
func OpenSQL(driverName, dsn, pool string) (*sql.DB, error) {
	s := cur()
	if s == nil {
		return sql.Open(driverName, dsn)
	}
	sanitised := s.cfg.SQL == "sanitised"
	opts := []otelsql.Option{
		otelsql.WithTracerProvider(s.t.tp),
		otelsql.WithMeterProvider(s.t.mp),
		otelsql.WithAttributes(attribute.String(KeyDBSystem, "sqlite")),
		otelsql.WithSpanOptions(otelsql.SpanOptions{
			DisableQuery: true, OmitConnResetSession: true, OmitConnPrepare: true, DisableErrSkip: true,
			// No exception events (their messages can hold SQL text); the span status and error.type say it failed.
			RecordError: func(error) bool { return false },
			// Only inside a sampled request or job; no background poll creates root spans.
			SpanFilter: func(ctx context.Context, _ otelsql.Method, _ string, _ []driver.NamedValue) bool {
				return trace.SpanFromContext(ctx).IsRecording()
			},
		}),
		otelsql.WithAttributesGetter(func(_ context.Context, _ otelsql.Method, query string, _ []driver.NamedValue) []attribute.KeyValue {
			kv := []attribute.KeyValue{attribute.String(KeyDBOperation, SQLOperation(query))}
			if sanitised {
				kv = append(kv, attribute.String(KeyDBQuery, SanitiseSQL(query)))
			}
			return kv
		}),
		otelsql.WithSpanErrorAttributesGetter(func(err error) []attribute.KeyValue {
			return []attribute.KeyValue{attribute.String(KeyErrorType, ErrorType(err))}
		}),
		otelsql.WithSpanNameFormatter(func(_ context.Context, m otelsql.Method, _ string) string { return string(m) }),
	}
	db, err := otelsql.Open(driverName, dsn, opts...)
	if err != nil {
		return nil, err
	}
	if s.cfg.Mode == ModeSelfHosted || pool == "control" {
		_, _ = otelsql.RegisterDBStatsMetrics(db, otelsql.WithMeterProvider(s.t.mp), otelsql.WithAttributes(attribute.String(KeyDBPool, Label(pool))))
	}
	return db, nil
}
