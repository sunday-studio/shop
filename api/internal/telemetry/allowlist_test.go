package telemetry

import (
	"strings"
	"testing"

	"go.opentelemetry.io/otel/attribute"
)

func TestAllowlistDropsForbiddenKeys(t *testing.T) {
	in := []attribute.KeyValue{
		attribute.String("http.route", "/v1/receipts/{id}"),
		attribute.String("http.request.method", "GET"),
		attribute.Int("http.response.status_code", 200),
		attribute.String("url.path", "/v1/receipts/123"),
		attribute.String("url.full", "https://x/y?token=abc"),
		attribute.String("receipt.text", "MELK 1,29"),
		attribute.String("product.name", "Halfvolle melk"),
		attribute.String("shop.name", "Albert Heijn"),
		attribute.String("barcode", "8710400000017"),
		attribute.String("user.email", "a@b.nl"),
		attribute.String("client.address", "10.1.2.3"),
		attribute.String("file.name", "r.png"),
		attribute.String("authorization", "Bearer sa_abcdef123456"),
		attribute.String("db.statement", "select 1"),
		attribute.String("exception.message", "boom"),
		attribute.String("server.address", "img.logo.dev"),
	}
	kept, dropped := FilterAttrs(in, false)
	if len(kept) != 3 || dropped != len(in)-3 {
		t.Fatalf("kept %v dropped %d", kept, dropped)
	}
}

func TestAllowlistDropsSuspiciousValuesUnderAllowedKeys(t *testing.T) {
	for _, v := range []string{"a@b.nl", "10.0.0.1", "8710400000017", "Bearer abc", "sa_abcdefgh", "r.jpg", "/x?a=b", strings.Repeat("a", 200)} {
		if KeepAttr(attribute.String(KeyOutcome, v), false) {
			t.Errorf("value %q must be dropped", v)
		}
	}
	for _, v := range []string{"ok", "needs_review", "/v1/receipts/{id}", "max_upload_bytes"} {
		if !KeepAttr(attribute.String(KeyOutcome, v), false) {
			t.Errorf("value %q must pass", v)
		}
	}
	if KeepAttr(attribute.StringSlice(KeyOutcome, []string{"a"}), false) {
		t.Error("slices are not allowed")
	}
}

func TestTenantKeyGating(t *testing.T) {
	kv := attribute.String(KeyTenant, "ab12cd34ef")
	if KeepAttr(kv, false) || !KeepAttr(kv, true) {
		t.Fatal("tenant hash only where it is enabled")
	}
}

func TestEveryAllowedKeyIsHarmless(t *testing.T) {
	bad := map[string]bool{"text": true, "email": true, "token": true, "path": true, "url": true, "address": true, "ip": true,
		"file": true, "barcode": true, "apple": true, "invite": true, "image": true, "body": true, "header": true}
	for _, k := range AllowedKeys() {
		for _, seg := range strings.FieldsFunc(k, func(r rune) bool { return r == '.' || r == '_' }) {
			if bad[seg] && k != KeyDBQuery && k != KeyRequestSize {
				t.Errorf("allowed key %q looks like it could carry personal data (%s)", k, seg)
			}
		}
	}
}

func TestScrub(t *testing.T) {
	cases := map[string]string{
		`Get "https://world.openfoodfacts.org/api/v2/product/8710400000017.json?fields=x": dial tcp 1.2.3.4:443: refused`: "Get <str>: dial tcp <ip>:<n>: refused",
		`UNIQUE constraint failed: shops.name ('Albert Heijn')`:                                                           "UNIQUE constraint failed: shops.name (<str>)",
		`open /data/images/2026/10/abc.png: no such file`:                                                                 "open <path>: no such file",
		`user a@b.nl not found, token sa_0123456789abcdef0123`:                                                            "user <email> not found, token <token>",
	}
	for in, want := range cases {
		got := Scrub(in)
		if got != want {
			t.Errorf("Scrub(%q)\n got %q\nwant %q", in, got, want)
		}
		for _, leak := range []string{"openfoodfacts", "Albert", "a@b.nl", "abc.png", "8710400000017", "1.2.3.4"} {
			if strings.Contains(got, leak) {
				t.Errorf("Scrub(%q) leaks %q: %q", in, leak, got)
			}
		}
	}
	if got := Scrub(strings.Repeat("x ", 200)); len(got) > 120 {
		t.Errorf("long message not cut: %d", len(got))
	}
	if got := Scrub("see https://x.example/a?b=c now"); strings.Contains(got, "?") || strings.Contains(got, "x.example") {
		t.Errorf("url with query: %q", got)
	}
}

func TestSanitiseSQL(t *testing.T) {
	got := SanitiseSQL("SELECT * FROM shops WHERE name = 'Albert ''Heijn''' AND id IN (?, ?, ?) AND n > 42\n  AND price = 1.29")
	want := "SELECT * FROM shops WHERE name = ? AND id IN (?) AND n > ? AND price = ?"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	if SQLOperation("  SELECT 1") != "select" || SQLOperation("weird") != "other" {
		t.Fatal("operation")
	}
}

func TestSafeSpanName(t *testing.T) {
	for _, ok := range []string{"GET /v1/receipts/{id}", "job.run", "http.client ocr", "receipt.process"} {
		if SafeSpanName(ok) != ok {
			t.Errorf("%q must pass", ok)
		}
	}
	for _, bad := range []string{"GET /v1/receipts/1234567", "ocr for a@b.nl", "select * from shops where name='x'", "", strings.Repeat("a", 200)} {
		if SafeSpanName(bad) != "span" {
			t.Errorf("%q must be replaced", bad)
		}
	}
}

func TestLabelAndErrorType(t *testing.T) {
	if Label("limit_reached") != "limit_reached" || Label("Albert Heijn") != "other" || Label("a@b.nl") != "other" || Label("") != "other" {
		t.Fatal("label")
	}
	if ErrorType(nil) != "" {
		t.Fatal("nil")
	}
	if got := ErrorType(&attributeErr{}); got == "" || strings.ContainsAny(got, " *") {
		t.Fatalf("type name: %q", got)
	}
}

type attributeErr struct{}

func (*attributeErr) Error() string { return "secret text a@b.nl" }
