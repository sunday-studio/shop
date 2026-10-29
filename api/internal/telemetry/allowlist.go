package telemetry

import (
	"regexp"
	"strings"

	"go.opentelemetry.io/otel/attribute"
)

// Attribute keys Shop sets on spans, metrics and exported logs. This file is the ONE place that decides
// what may leave the process: every exporter is wrapped so that a key that is not listed in allowedKeys
// is dropped before export, whoever set it (our code, a library, a future change). Receipt text, product
// or shop names, barcodes, emails, Apple ids, tokens, invite codes, IPs, file names and image paths have
// no key here and must never get one.
const (
	KeyMethod      = "http.request.method"
	KeyRoute       = "http.route"
	KeyStatusCode  = "http.response.status_code"
	KeyStatusClass = "shop.status_class" // 2xx, 3xx, 4xx, 5xx
	KeyRequestSize = "http.request.body.size"
	KeyMode        = "shop.mode"       // self-hosted | hosted
	KeyListener    = "shop.listener"   // public | admin
	KeyPlanState   = "shop.plan_state" // hosted: the plan state name
	KeyGate        = "shop.gate"       // outcome of the plan gate / limit check: the problem code
	KeyLimit       = "shop.limit"      // the name of a limit (max_upload_bytes, ...)
	KeyTenant      = "shop.tenant"     // short salted hash; only when enabled
	KeyPeer        = "shop.peer"       // ocr | ocr_fallback | openfoodfacts | logos | apple | webhook
	KeyOutcome     = "shop.outcome"    // ok | error | retry | failed | ...
	KeyJobKind     = "shop.job.kind"
	KeyJobAttempt  = "shop.job.attempt"
	KeyJobWaitMS   = "shop.job.wait_ms"
	KeyReceiptStat = "shop.receipt.status" // ok | needs_review | failed
	KeyOCREngine   = "shop.ocr.engine"
	KeyMCPTool     = "shop.mcp.tool"
	KeyStep        = "shop.step" // a named step of a run (lifecycle, scheduler)
	KeyDBSystem    = "db.system.name"
	KeyDBOperation = "db.operation.name"
	KeyDBQuery     = "db.query.text" // only with SHOP_TELEMETRY_SQL=sanitised
	KeyDBState     = "db.client.connection.state"
	KeyDBPool      = "db.client.connection.pool.name"
	KeyErrorType   = "error.type"
	KeyExcType     = "exception.type"
	KeyGoMemType   = "go.memory.type"
	KeyGoGCGoal    = "go.config.gogc"
	KeyCount       = "shop.count"
)

var allowedKeys = map[string]bool{
	KeyMethod: true, KeyRoute: true, KeyStatusCode: true, KeyStatusClass: true, KeyRequestSize: true,
	KeyMode: true, KeyListener: true, KeyPlanState: true, KeyGate: true, KeyLimit: true, KeyTenant: true,
	KeyPeer: true, KeyOutcome: true, KeyJobKind: true, KeyJobAttempt: true, KeyJobWaitMS: true, KeyReceiptStat: true,
	KeyOCREngine: true, KeyMCPTool: true, KeyStep: true, KeyDBSystem: true, KeyDBOperation: true,
	KeyDBQuery: true, KeyDBState: true, KeyDBPool: true, KeyErrorType: true, KeyExcType: true,
	KeyGoMemType: true, KeyGoGCGoal: true, KeyCount: true,
}

// AllowedKeys lists the allowed attribute keys (documentation and tests).
func AllowedKeys() []string {
	out := make([]string, 0, len(allowedKeys))
	for k := range allowedKeys {
		out = append(out, k)
	}
	return out
}

const maxValueLen = 120

var (
	// A value that looks like personal data is dropped even under an allowed key.
	reEmail   = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	reIP      = regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}\b`)
	reBarcode = regexp.MustCompile(`\b\d{8,14}\b`)
	reBearer  = regexp.MustCompile(`(?i)bearer\s|sa_[a-z0-9]{6,}|sk_[a-z0-9]{6,}`)
	reFile    = regexp.MustCompile(`(?i)\.(jpe?g|png|heic|webp|gif|pdf)\b`)
	reQuery   = regexp.MustCompile(`\?[^ ]*=`)
)

// suspicious reports whether a string value looks like personal data.
func suspicious(v string) bool {
	return reEmail.MatchString(v) || reIP.MatchString(v) || reBarcode.MatchString(v) ||
		reBearer.MatchString(v) || reFile.MatchString(v) || reQuery.MatchString(v)
}

// KeepAttr reports whether one attribute may be exported. keepTenant says whether the tenant hash is
// allowed on this signal (spans: when hashing is on; metrics: only with SHOP_TELEMETRY_TENANT_METRICS).
func KeepAttr(kv attribute.KeyValue, keepTenant bool) bool {
	k := string(kv.Key)
	if !allowedKeys[k] {
		return false
	}
	if k == KeyTenant && !keepTenant {
		return false
	}
	switch kv.Value.Type() {
	case attribute.STRING:
		s := kv.Value.AsString()
		if k == KeyDBQuery { // a sanitised statement has no literals (SanitiseSQL cuts it to 200)
			return len(s) <= 200
		}
		if len(s) > maxValueLen {
			return false
		}
		return !suspicious(s)
	case attribute.STRINGSLICE, attribute.BOOLSLICE, attribute.INT64SLICE, attribute.FLOAT64SLICE, attribute.SLICE, attribute.MAP, attribute.EMPTY:
		return false
	}
	return true
}

// FilterAttrs returns the allowed attributes and how many were dropped.
func FilterAttrs(in []attribute.KeyValue, keepTenant bool) (kept []attribute.KeyValue, dropped int) {
	kept = make([]attribute.KeyValue, 0, len(in))
	for _, kv := range in {
		if KeepAttr(kv, keepTenant) {
			kept = append(kept, kv)
		} else {
			dropped++
		}
	}
	return kept, dropped
}

var reSpanName = regexp.MustCompile(`^[A-Za-z0-9_.:{}/ *-]{1,100}$`)
var reLongDigits = regexp.MustCompile(`\d{5,}`)

// SafeSpanName returns name when it is a fixed, low-cardinality name, else "span". Names are written in
// code (a route template, "job process_receipt"); this refuses anything that looks built from data.
func SafeSpanName(name string) string {
	if reSpanName.MatchString(name) && !reLongDigits.MatchString(name) && !suspicious(name) {
		return name
	}
	return "span"
}

var (
	reURL       = regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"']*`)
	reQuoted    = regexp.MustCompile(`"[^"]*"|'[^']*'|` + "`[^`]*`")
	reDigits    = regexp.MustCompile(`\d{3,}`)
	reTokenLike = regexp.MustCompile(`\b(?:sa|sk|pk)_[A-Za-z0-9]{6,}`)
	reHex       = regexp.MustCompile(`\b[0-9a-fA-F]{16,}\b`)
	reAbsPath   = regexp.MustCompile(`(?:^|\s)/[^\s:]+`)
)

// Scrub makes an error message safe to attach to a span: URLs (and so their query strings), quoted
// strings (SQL arguments, names), emails, long numbers and hex strings (ids, tokens), IPs and file
// paths are replaced, and the result is cut to 120 characters. Prefer ErrorType; Scrub is for the
// status description only.
func Scrub(msg string) string {
	msg = reURL.ReplaceAllString(msg, "<url>")
	msg = reQuoted.ReplaceAllString(msg, "<str>")
	msg = reTokenLike.ReplaceAllString(msg, "<token>")
	msg = reEmail.ReplaceAllString(msg, "<email>")
	msg = reIP.ReplaceAllString(msg, "<ip>")
	msg = reHex.ReplaceAllString(msg, "<id>")
	msg = reAbsPath.ReplaceAllString(msg, " <path>")
	msg = reDigits.ReplaceAllString(msg, "<n>")
	msg = strings.Join(strings.Fields(msg), " ")
	if len(msg) > 120 {
		msg = msg[:120]
	}
	return msg
}

var (
	reSQLString = regexp.MustCompile(`'(?:[^']|'')*'`)
	reSQLNumber = regexp.MustCompile(`\b\d+(?:\.\d+)?\b`)
	reSQLSpace  = regexp.MustCompile(`\s+`)
	reSQLIn     = regexp.MustCompile(`(?i)\bIN\s*\(\s*\?(?:\s*,\s*\?)*\s*\)`)
)

// SanitiseSQL replaces literals in a statement with ? (statements are already parameterised; this is
// belt and braces), collapses whitespace and cuts it to 200 characters. Arguments are never passed here.
func SanitiseSQL(q string) string {
	q = reSQLString.ReplaceAllString(q, "?")
	q = reSQLNumber.ReplaceAllString(q, "?")
	q = reSQLIn.ReplaceAllString(q, "IN (?)")
	q = reSQLSpace.ReplaceAllString(strings.TrimSpace(q), " ")
	if len(q) > 200 {
		q = q[:200]
	}
	return q
}

// SQLOperation is the first word of a statement in lower case (select, insert, ...), or "other".
func SQLOperation(q string) string {
	w, _, _ := strings.Cut(strings.TrimSpace(q), " ")
	w = strings.ToLower(strings.TrimLeft(w, "(-/* \n\t"))
	switch w {
	case "select", "insert", "update", "delete", "with", "pragma", "create", "drop", "alter", "vacuum", "begin", "commit", "rollback", "replace":
		return w
	}
	return "other"
}

var reLabel = regexp.MustCompile(`^[a-z0-9_.-]{1,40}$`)

// Label returns v when it is a short lower-case token (a status name, a limit name), else "other". Use it
// for any value that comes from outside a fixed set.
func Label(v string) string {
	if reLabel.MatchString(v) && !suspicious(v) {
		return v
	}
	return "other"
}
