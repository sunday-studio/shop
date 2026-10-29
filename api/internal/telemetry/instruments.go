package telemetry

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// instruments are the metrics Shop records. They belong to one Setup; helpers read them through cur().
type instruments struct {
	httpDur      metric.Float64Histogram
	httpActive   metric.Int64UpDownCounter
	httpBody     metric.Int64Histogram
	uploadBytes  metric.Int64Counter
	clientDur    metric.Float64Histogram
	jobWait      metric.Float64Histogram
	jobDur       metric.Float64Histogram
	ocrDur       metric.Float64Histogram
	receipts     metric.Int64Counter
	rateLimited  metric.Int64Counter
	limitReached metric.Int64Counter
	backupRuns   metric.Int64Counter
	mcpCalls     metric.Int64Counter
	mcpDur       metric.Float64Histogram
	runs         metric.Int64Counter
	pending      sync.Map     // job kind -> *atomic.Int64
	backupOKAt   atomic.Int64 // unix seconds of the last successful backup (0: none yet)
	mu           sync.Mutex
	tenantsOpen  func() int64
	backupOK     func() (time.Time, bool)
	planStates   func(context.Context) map[string]int64
}

func newInstruments(m metric.Meter) (*instruments, error) {
	var err error
	in := &instruments{}
	h := func(name, unit, desc string) metric.Float64Histogram {
		if err != nil {
			return nil
		}
		var x metric.Float64Histogram
		x, err = m.Float64Histogram(name, metric.WithUnit(unit), metric.WithDescription(desc),
			metric.WithExplicitBucketBoundaries(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120))
		return x
	}
	c := func(name, unit, desc string) metric.Int64Counter {
		if err != nil {
			return nil
		}
		var x metric.Int64Counter
		x, err = m.Int64Counter(name, metric.WithUnit(unit), metric.WithDescription(desc))
		return x
	}
	in.httpDur = h("http.server.request.duration", "s", "HTTP server request duration by route and status class")
	in.clientDur = h("shop.http.client.duration", "s", "Outbound HTTP call duration by peer")
	in.jobWait = h("shop.jobs.wait", "s", "Time a job waited in the queue")
	in.jobDur = h("shop.jobs.duration", "s", "Job run time")
	in.ocrDur = h("shop.ocr.duration", "s", "OCR call duration")
	in.mcpDur = h("shop.mcp.tool.duration", "s", "MCP tool call duration")
	in.uploadBytes = c("shop.upload.bytes", "By", "Receipt upload bytes")
	in.receipts = c("shop.receipts.processed", "{receipt}", "Receipts processed by resulting status")
	in.rateLimited = c("shop.ratelimit.rejected", "{request}", "Requests refused by a rate limit")
	in.limitReached = c("shop.limit.reached", "{request}", "Requests refused because a plan limit was reached")
	in.backupRuns = c("shop.backup.runs", "{run}", "Backup runs by outcome")
	in.mcpCalls = c("shop.mcp.tool.calls", "{call}", "MCP tool calls by tool and outcome")
	in.runs = c("shop.runs", "{run}", "Scheduler and lifecycle runs by step and outcome")
	if err != nil {
		return nil, err
	}
	if in.httpActive, err = m.Int64UpDownCounter("http.server.active_requests", metric.WithUnit("{request}"), metric.WithDescription("In-flight HTTP requests")); err != nil {
		return nil, err
	}
	if in.httpBody, err = m.Int64Histogram("http.server.request.body.size", metric.WithUnit("By"), metric.WithDescription("Request body size by route"),
		metric.WithExplicitBucketBoundaries(1<<10, 16<<10, 128<<10, 512<<10, 1<<20, 2<<20, 5<<20, 10<<20, 20<<20)); err != nil {
		return nil, err
	}
	return in, nil
}

// registerGauges adds the observable gauges (read when a metric export happens).
func registerGauges(m metric.Meter, in *instruments) {
	pend, _ := m.Int64ObservableGauge("shop.jobs.pending", metric.WithUnit("{job}"),
		metric.WithDescription("Jobs queued or running in this process, by kind"))
	age, _ := m.Float64ObservableGauge("shop.backup.last_success_age", metric.WithUnit("s"),
		metric.WithDescription("Seconds since the last successful backup run of this process (absent before the first one)"))
	open, _ := m.Int64ObservableGauge("shop.tenants.open", metric.WithUnit("{household}"),
		metric.WithDescription("Households whose database is open (hosted LRU size)"))
	plans, _ := m.Int64ObservableGauge("shop.plan.households", metric.WithUnit("{account}"),
		metric.WithDescription("Households per plan state (hosted)"))
	_, _ = m.RegisterCallback(func(ctx context.Context, o metric.Observer) error {
		in.pending.Range(func(k, v any) bool {
			n := max(v.(*atomic.Int64).Load(), 0)
			o.ObserveInt64(pend, n, metric.WithAttributes(attribute.String(KeyJobKind, k.(string))))
			return true
		})
		in.mu.Lock()
		fo, fp, fb := in.tenantsOpen, in.planStates, in.backupOK
		in.mu.Unlock()
		if fb != nil {
			if at, ok := fb(); ok {
				o.ObserveFloat64(age, time.Since(at).Seconds())
			}
		} else if at := in.backupOKAt.Load(); at > 0 {
			o.ObserveFloat64(age, time.Since(time.Unix(at, 0)).Seconds())
		}
		if fo != nil {
			o.ObserveInt64(open, fo())
		}
		if fp != nil {
			for state, n := range fp(ctx) {
				o.ObserveInt64(plans, n, metric.WithAttributes(attribute.String(KeyPlanState, Label(state))))
			}
		}
		return nil
	}, pend, age, open, plans)
}

// RegisterTenantsOpen reports the number of open household databases (hosted).
func RegisterTenantsOpen(f func() int64) {
	if s := cur(); s != nil {
		s.in.mu.Lock()
		s.in.tenantsOpen = f
		s.in.mu.Unlock()
	}
}

// RegisterBackupSuccess tells how to find the time of the last successful backup (the server reads the
// backup status file, since backups run in another process). Without it, only backups run by this
// process count.
func RegisterBackupSuccess(f func() (time.Time, bool)) {
	if s := cur(); s != nil {
		s.in.mu.Lock()
		s.in.backupOK = f
		s.in.mu.Unlock()
	}
}

// RegisterPlanStates reports accounts per plan state (hosted; low cardinality). It is called at each
// metric export, so it must be cheap.
func RegisterPlanStates(f func(context.Context) map[string]int64) {
	if s := cur(); s != nil {
		s.in.mu.Lock()
		s.in.planStates = f
		s.in.mu.Unlock()
	}
}

func (in *instruments) pendingFor(kind string) *atomic.Int64 {
	v, _ := in.pending.LoadOrStore(kind, new(atomic.Int64))
	return v.(*atomic.Int64)
}

// JobEnqueued counts a job as pending.
func JobEnqueued(kind string) {
	if s := cur(); s != nil {
		s.in.pendingFor(Label(kind)).Add(1)
	}
}

// JobStarted records that a worker claimed a job after it waited in the queue.
func JobStarted(kind string, wait time.Duration) {
	if s := cur(); s != nil {
		k := Label(kind)
		s.in.pendingFor(k).Add(-1)
		s.in.jobWait.Record(context.Background(), wait.Seconds(), metric.WithAttributes(attribute.String(KeyJobKind, k)))
	}
}

// JobFinished records a job run. outcome: ok, retry or failed.
func JobFinished(kind, outcome string, d time.Duration) {
	if s := cur(); s != nil {
		k := Label(kind)
		if outcome == "retry" {
			s.in.pendingFor(k).Add(1)
		}
		s.in.jobDur.Record(context.Background(), d.Seconds(), metric.WithAttributes(attribute.String(KeyJobKind, k), attribute.String(KeyOutcome, Label(outcome))))
	}
}

// OCRDone records one OCR call (peer is "ocr" or "ocr_fallback").
func OCRDone(peer string, d time.Duration, err error) {
	if s := cur(); s != nil {
		s.in.ocrDur.Record(context.Background(), d.Seconds(), metric.WithAttributes(attribute.String(KeyPeer, Label(peer)), attribute.String(KeyOutcome, outcome(err))))
	}
}

// ReceiptProcessed counts a receipt by the status it ended in (ok, needs_review, failed).
func ReceiptProcessed(status string) {
	if s := cur(); s != nil {
		s.in.receipts.Add(context.Background(), 1, metric.WithAttributes(attribute.String(KeyReceiptStat, Label(status))))
	}
}

// BackupDone records a backup run.
func BackupDone(ok bool) {
	if s := cur(); s != nil {
		o := "ok"
		if ok {
			s.in.backupOKAt.Store(time.Now().Unix())
		} else {
			o = "error"
		}
		s.in.backupRuns.Add(context.Background(), 1, metric.WithAttributes(attribute.String(KeyOutcome, o)))
	}
}

// RunDone counts a scheduler or lifecycle step.
func RunDone(step string, err error) {
	if s := cur(); s != nil {
		s.in.runs.Add(context.Background(), 1, metric.WithAttributes(attribute.String(KeyStep, Label(step)), attribute.String(KeyOutcome, outcome(err))))
	}
}

// MCPCall records one MCP tool call.
func MCPCall(tool string, d time.Duration, err error) {
	if s := cur(); s != nil {
		a := metric.WithAttributes(attribute.String(KeyMCPTool, Label(tool)), attribute.String(KeyOutcome, outcome(err)))
		s.in.mcpCalls.Add(context.Background(), 1, a)
		s.in.mcpDur.Record(context.Background(), d.Seconds(), a)
	}
}

// Gate records a refusal by the plan gate, a rate limit or a plan limit, from the problem code and the
// limit name of the answer (both come from a fixed set in the code), and tags the current span.
func Gate(ctx context.Context, code, limit string) {
	s := cur()
	if s == nil || code == "" {
		return
	}
	attrs := []attribute.KeyValue{attribute.String(KeyGate, Label(code))}
	if limit != "" {
		attrs = append(attrs, attribute.String(KeyLimit, Label(limit)))
	}
	annotate(ctx, attrs...)
	switch code {
	case "rate_limited":
		s.in.rateLimited.Add(ctx, 1)
	case "limit_reached", "file_too_large":
		s.in.limitReached.Add(ctx, 1, metric.WithAttributes(attribute.String(KeyLimit, Label(limit))))
	}
}

func outcome(err error) string {
	if err != nil {
		return "error"
	}
	return "ok"
}
