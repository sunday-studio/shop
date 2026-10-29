package hostedapi_test

import (
	"regexp"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"shop/internal/hosted/hostedapi"
	w "shop/internal/hosted/hostedworld"
	"shop/internal/telemetry"
	"shop/internal/telemetry/telemetrytest"
)

// Hosted mode: the plan gate and limit outcomes land on the request span and in counters, the household
// appears only as a short hash, and invite codes, tokens and ids never reach a span or metric.
func TestTelemetryHosted(t *testing.T) {
	x := telemetrytest.Start(t, func(c *telemetry.Config) {
		c.Mode = telemetry.ModeHosted
		c.Tenant = "hash"
		c.TenantSalt = "test-salt"
	})
	world := w.New(t, w.NoRates, func(c *hostedapi.Config) {
		c.Limits.ReceiptsPerMonth, c.Limits.ReceiptsPerMonthSoft, c.Limits.ReceiptsPerDay = 1, 1, 25
	})
	ama := world.SignIn("sub-ama", "Ama")
	want(t, world.Do("GET", "/v1/shops", ama.Token, nil), 403, "plan_required")
	world.Subscribe(ama, "otx-ama")
	want(t, world.Do("GET", "/v1/shops", ama.Token, nil), 200, "")
	inv := world.Do("POST", "/v1/household/invites", ama.Token, nil)
	want(t, inv, 201, "")
	code := inv.JSON()["code"].(string)
	want(t, world.Do("GET", "/v1/household/invites/"+code, "", nil), 200, "")
	want(t, upload(world, ama.Token, png1(1)), 202, "")
	want(t, upload(world, ama.Token, png1(2)), 429, "limit_reached")

	gates := map[string]bool{}
	var tenants, plans int
	re := regexp.MustCompile(`^[0-9a-f]{10}$`)
	for _, s := range x.Spans.GetSpans() {
		for _, a := range s.Attributes {
			switch string(a.Key) {
			case telemetry.KeyGate:
				gates[a.Value.AsString()] = true
			case telemetry.KeyTenant:
				tenants++
				if !re.MatchString(a.Value.AsString()) {
					t.Errorf("tenant attribute is not a short hash: %q", a.Value.AsString())
				}
			case telemetry.KeyPlanState:
				plans++
			}
			v := a.Value.Emit()
			for _, bad := range []string{code, ama.Token, "sub-ama", "Ama", "@"} {
				if strings.Contains(v, bad) {
					t.Errorf("span %q attribute %s leaks %q", s.Name, a.Key, bad)
				}
			}
		}
		if strings.Contains(s.Name, code) {
			t.Errorf("span name leaks the invite code: %s", s.Name)
		}
	}
	if !gates["plan_required"] || !gates["limit_reached"] {
		t.Errorf("gate outcomes missing on spans: %v", gates)
	}
	if tenants == 0 || plans == 0 {
		t.Errorf("hosted spans should carry the tenant hash (%d) and plan state (%d)", tenants, plans)
	}
	if x.T.Dropped() != 0 {
		t.Errorf("%d attributes outside the allowlist", x.T.Dropped())
		for _, s := range x.Raw.GetSpans() {
			for _, a := range s.Attributes {
				if !telemetry.KeepAttr(a, true) {
					t.Logf("  %s: %s=%q", s.Name, a.Key, a.Value.Emit())
				}
			}
			for _, ev := range s.Events {
				for _, a := range ev.Attributes {
					if !telemetry.KeepAttr(a, true) {
						t.Logf("  %s event %s: %s=%q", s.Name, ev.Name, a.Key, a.Value.Emit())
					}
				}
			}
		}
	}
	limitNames := map[string]bool{}
	for _, sm := range x.Metrics(t).ScopeMetrics {
		for _, m := range sm.Metrics {
			if m.Name == "shop.limit.reached" {
				if sum, ok := m.Data.(metricdata.Sum[int64]); ok {
					for _, p := range sum.DataPoints {
						if v, ok := p.Attributes.Value(attribute.Key(telemetry.KeyLimit)); ok {
							limitNames[v.AsString()] = true
						}
					}
				}
			}
			for _, set := range metricAttrs(m) {
				if _, has := set.Value(attribute.Key(telemetry.KeyTenant)); has {
					t.Errorf("metric %s carries the household label without SHOP_TELEMETRY_TENANT_METRICS", m.Name)
				}
			}
		}
	}
	if !limitNames["receipts_per_month"] {
		t.Errorf("limit_reached counter lacks the limit name: %v", limitNames)
	}
}

func metricAttrs(m metricdata.Metrics) []attribute.Set {
	var out []attribute.Set
	switch d := m.Data.(type) {
	case metricdata.Sum[int64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	case metricdata.Histogram[float64]:
		for _, p := range d.DataPoints {
			out = append(out, p.Attributes)
		}
	}
	return out
}
