package telemetry

import (
	"context"
	"errors"
	"net"
	"reflect"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// Span is a started span. A nil *Span (telemetry off) is valid and does nothing.
type Span struct{ sp trace.Span }

// Start starts an internal span named by a fixed string (see SafeSpanName) as a child of the span in
// ctx. With telemetry off it returns ctx unchanged and a nil Span, without allocating.
func Start(ctx context.Context, name string, kv ...attribute.KeyValue) (context.Context, *Span) {
	s := cur()
	if s == nil {
		return ctx, nil
	}
	ctx, sp := s.tracer.Start(ctx, SafeSpanName(name), trace.WithAttributes(kv...))
	return ctx, &Span{sp}
}

// Set adds attributes (only allowlisted keys are exported).
func (s *Span) Set(kv ...attribute.KeyValue) {
	if s != nil {
		s.sp.SetAttributes(kv...)
	}
}

// End ends the span; a non-nil err marks it failed with a scrubbed description and the error class.
func (s *Span) End(err error) {
	if s == nil {
		return
	}
	if err != nil {
		s.sp.SetAttributes(attribute.String(KeyErrorType, ErrorType(err)))
		s.sp.SetStatus(codes.Error, Scrub(err.Error()))
	}
	s.sp.End()
}

// annotate sets attributes on the span in ctx.
func annotate(ctx context.Context, kv ...attribute.KeyValue) {
	if sp := trace.SpanFromContext(ctx); sp.IsRecording() {
		sp.SetAttributes(kv...)
	}
}

// Annotate adds attributes to the span in ctx (for example the plan state in hosted mode).
func Annotate(ctx context.Context, kv ...attribute.KeyValue) {
	if cur() != nil {
		annotate(ctx, kv...)
	}
}

// PlanState tags the current request span with the account's plan state (hosted).
func PlanState(ctx context.Context, state string) {
	if cur() != nil {
		annotate(ctx, attribute.String(KeyPlanState, Label(state)))
	}
}

// TenantAttr is the household attribute: a short salted hash of id, or an invalid KeyValue when
// SHOP_TELEMETRY_TENANT is off (the default on a self-hosted server). Pass it to Start only when Valid().
func TenantAttr(id string) attribute.KeyValue {
	s := cur()
	if s == nil || s.cfg.Tenant != "hash" || id == "" {
		return attribute.KeyValue{}
	}
	return attribute.String(KeyTenant, s.hashTenant(id))
}

// Tenant tags the span in ctx with the hashed household, when that is enabled.
func Tenant(ctx context.Context, id string) {
	if kv := TenantAttr(id); kv.Valid() {
		annotate(ctx, kv)
	}
}

// TraceIDs returns the trace and span id of the span in ctx (empty strings when there is none).
func TraceIDs(ctx context.Context) (traceID, spanID string) {
	sc := trace.SpanContextFromContext(ctx)
	if !sc.IsValid() {
		return "", ""
	}
	return sc.TraceID().String(), sc.SpanID().String()
}

// ErrorType classifies an error without using its message: the message may hold SQL arguments, URLs or
// names; the class never does.
func ErrorType(err error) string {
	var ne net.Error
	switch {
	case err == nil:
		return ""
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	case errors.As(err, new(*net.OpError)), errors.As(err, new(*net.DNSError)):
		return "connection"
	}
	t := reflect.TypeOf(err)
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	return Label(lowerType(t.String()))
}

func lowerType(s string) string {
	b := []byte(s)
	for i, c := range b {
		switch {
		case c >= 'A' && c <= 'Z':
			b[i] = c + 32
		case c == '*' || c == ' ':
			b[i] = '_'
		}
	}
	return string(b)
}

// statusClass is "2xx".."5xx".
func statusClass(code int) string {
	if code < 100 || code > 599 {
		return "other"
	}
	return string(rune('0'+code/100)) + "xx"
}

// Outcome is the shop.outcome attribute.
func Outcome(o string) attribute.KeyValue { return attribute.String(KeyOutcome, Label(o)) }

// Peer is the shop.peer attribute.
func Peer(p string) attribute.KeyValue { return attribute.String(KeyPeer, Label(p)) }

// JobAttrs are the span attributes of a job run: kind, attempt and the time it waited in the queue.
func JobAttrs(kind string, attempt int64, wait time.Duration) []attribute.KeyValue {
	return []attribute.KeyValue{attribute.String(KeyJobKind, Label(kind)), attribute.Int64(KeyJobAttempt, attempt),
		attribute.Int64(KeyJobWaitMS, wait.Milliseconds())}
}

// Step is the shop.step attribute.
func Step(s string) attribute.KeyValue { return attribute.String(KeyStep, Label(s)) }

// Count is the shop.count attribute (a number of things handled, never an id).
func Count(n int) attribute.KeyValue { return attribute.Int(KeyCount, n) }
