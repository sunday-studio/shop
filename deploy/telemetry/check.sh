#!/usr/bin/env bash
# `make telemetry-check`: starts the stack with the telemetry overlay in its own compose project
# (shop-telemetry-test, 127.0.0.1:18510, throwaway volumes, a locally built image under its own tag, a fake
# OCR sidecar), uploads one receipt, reads it back, and asserts that the Collector received traces and
# metrics for it and that no personal data appears in what it received. Every compose call goes through
# telemetry/compose.sh, which refuses any other project name. Never touches the live stack (project shop,
# port 8080, volume shop_shop-data).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="shop-telemetry-test"
PORT=18510
BASE="http://127.0.0.1:$PORT"
TC="$HERE/compose.sh"
TMP="$(mktemp -d)"

pass=0; failn=0
ok()   { echo "  PASS  $*"; pass=$((pass+1)); }
fail() { echo "  FAIL  $*"; failn=$((failn+1)); }
section() { printf '\n== %s\n' "$*"; }
c() { "$TC" "$@"; }

echo "telemetry-check: compose project is '$PROJECT' (the only name telemetry/compose.sh accepts)"
[ "$PROJECT" = shop-telemetry-test ] || { echo "wrong project name"; exit 1; }

# The live stack: remember it, compare at the end. Read-only commands only.
live_id_before="$(docker ps -q --filter 'name=^shop-api-1$' || true)"
live_vol_before="$(docker volume ls -q --filter 'name=^shop_shop-data$' || true)"
live_img_before="$(docker image inspect -f '{{.Id}}' shop-api:latest 2>/dev/null || true)"
echo "live stack before: api container '${live_id_before:-none}', volume '${live_vol_before:-none}' (not touched)"

cleanup() {
  rc=$?
  set +e
  if [ "${TELEMETRY_KEEP:-0}" = 1 ]; then
    echo "TELEMETRY_KEEP=1: leaving project $PROJECT running (remove with: deploy/telemetry/compose.sh down -v --remove-orphans)"
  else
    section "teardown"
    echo "compose project to remove: $PROJECT (down -v --remove-orphans)"
    c --profile telemetry down -v --remove-orphans >/dev/null 2>&1
    docker image rm -f shop-telemetry-test-api:t >/dev/null 2>&1
    left=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | wc -l | tr -d ' ')
    vols=$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" | wc -l | tr -d ' ')
    if [ "$left" = 0 ] && [ "$vols" = 0 ]; then ok "torn down: no containers or volumes left in $PROJECT"; else fail "leftovers: $left containers, $vols volumes"; fi
  fi
  live_id_after="$(docker ps -q --filter 'name=^shop-api-1$' || true)"
  live_vol_after="$(docker volume ls -q --filter 'name=^shop_shop-data$' || true)"
  live_img_after="$(docker image inspect -f '{{.Id}}' shop-api:latest 2>/dev/null || true)"
  if [ "$live_id_before" = "$live_id_after" ] && [ "$live_vol_before" = "$live_vol_after" ] && [ "$live_img_before" = "$live_img_after" ]; then
    ok "live stack untouched (same api container, volume and image tag)"; else fail "LIVE STACK CHANGED"; fi
  rm -rf "$TMP"
  echo
  echo "telemetry-check: $pass passed, $failn failed"
  [ "$rc" = 0 ] && [ "$failn" = 0 ] || exit 1
}
trap cleanup EXIT

section "static checks"
c config --format json >"$TMP/config.json"
python3 - "$TMP/config.json" "$HERE" <<'PY' && ok "compose renders under $PROJECT; only 127.0.0.1 ports; own image tag; collector config lists agree" || fail "static checks (see message above)"
import json, re, sys
d = json.load(open(sys.argv[1])); here = sys.argv[2]
assert d["name"] == "shop-telemetry-test", d["name"]
for name, svc in d["services"].items():
    for p in svc.get("ports", []) or []:
        assert p.get("host_ip") == "127.0.0.1", f"{name} publishes {p}"
assert d["services"]["api"]["image"] == "shop-telemetry-test-api:t", d["services"]["api"]["image"]
assert not any(v.get("name", "").startswith("shop_") for v in d.get("volumes", {}).values())
def keys(path):
    s = open(path).read()
    return re.search(r"allowed_keys:\n((?:\s+- .*\n)+)", s).group(1)
assert keys(f"{here}/collector.yaml") == keys(f"{here}/collector-check.yaml"), "allowed_keys differ between collector.yaml and collector-check.yaml"
PY

section "start the stack"
c --profile telemetry up -d --build >"$TMP/up.log" 2>&1 && ok "stack started" || { tail -30 "$TMP/up.log"; fail "stack did not start"; exit 1; }
for i in $(seq 1 90); do
  curl -fsS "$BASE/healthz" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$BASE/healthz" >/dev/null 2>&1 && ok "api healthy on $BASE" || { c logs --tail 40 api; fail "api not healthy"; exit 1; }

section "upload a receipt and read it"
TOKEN="$(c exec -T api /usr/local/bin/shop token create "check-$$" 2>"$TMP/token.err" | tail -n 1 | tr -d '\r' || true)"
[ -n "$TOKEN" ] && ok "api token created" || { cat "$TMP/token.err"; fail "no token"; exit 1; }
python3 - "$TMP/check-receipt.png" <<'PY'
import struct, sys, zlib
w = h = 16
raw = b"".join(b"\x00" + bytes((x * 16 + y) % 256 for x in range(w)) for y in range(h))
def chunk(t, d): return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
open(sys.argv[1], "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
PY
H=(-H "Authorization: Bearer $TOKEN")
SHOP_JSON="$(curl -fsS "${H[@]}" -H 'Content-Type: application/json' -d '{"name":"Zeldzame Winkel Naam","city":"Utrecht"}' "$BASE/v1/shops")"
SHOP_ID="$(printf %s "$SHOP_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
UP="$(curl -fsS "${H[@]}" -F "shop_id=$SHOP_ID" -F "image=@$TMP/check-receipt.png;type=image/png" "$BASE/v1/receipts")"
RID="$(printf %s "$UP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
[ -n "$RID" ] && ok "receipt $RID uploaded" || fail "upload failed: $UP"
status=pending
for i in $(seq 1 60); do
  status="$(curl -fsS "${H[@]}" "$BASE/v1/receipts/$RID" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
  case "$status" in ok|needs_review|failed) break ;; esac
  sleep 1
done
case "$status" in ok|needs_review) ok "receipt processed (status $status)" ;; *) fail "receipt ended as '$status'" ;; esac
curl -fsS "${H[@]}" "$BASE/v1/receipts" >/dev/null && curl -fsS "${H[@]}" "$BASE/v1/shops/$SHOP_ID" >/dev/null && ok "receipt and shop read back"

section "what the Collector received"
need_spans=("POST /v1/receipts" "job.run" "receipt.process" "receipt.ocr" "http.client ocr" "GET /v1/receipts/{id}")
need_metrics=("http.server.request.duration" "http.server.active_requests" "shop.jobs.duration" "shop.jobs.wait" "shop.receipts.processed" "shop.ocr.duration" "go.goroutine.count")
got=""
for i in $(seq 1 45); do
  c logs --no-color otel-collector 2>&1 | sed 's/^otel-collector-[0-9]* *| //' >"$TMP/collector.log" || true
  all=1
  for s in "${need_spans[@]}"; do grep -qF "Name           : $s" "$TMP/collector.log" || all=0; done
  for m in "${need_metrics[@]}"; do grep -qF "Name: $m" "$TMP/collector.log" || all=0; done
  grep -q "Body: Str(job done)" "$TMP/collector.log" || all=0
  [ "$all" = 1 ] && { got=1; break; }
  sleep 2
done
for s in "${need_spans[@]}"; do
  grep -qF "Name           : $s" "$TMP/collector.log" && ok "trace span: $s" || fail "no trace span: $s"
done
for m in "${need_metrics[@]}"; do
  grep -qF "Name: $m" "$TMP/collector.log" && ok "metric: $m" || fail "no metric: $m"
done
grep -q "Body: Str(job done)" "$TMP/collector.log" && ok "log record exported (job done)" || fail "no exported log record"
python3 - "$TMP/collector.log" <<'PY' && ok "the OCR call, the job and the processing share one trace; log records carry trace ids" || fail "trace structure"
import re, sys
t = open(sys.argv[1]).read()
spans = re.split(r"\n\s*Span #\d+\n", t)[1:]
by = {}
for s in spans:
    name = re.search(r"Name\s+: (.*)", s).group(1).strip()
    tid = re.search(r"Trace ID\s+: (\w+)", s).group(1)
    by.setdefault(name, set()).add(tid)
assert by["job.run"] & by["receipt.process"] & by["receipt.ocr"] & by["http.client ocr"], "job spans are not in one trace"
logs = re.split(r"\n\s*LogRecord #\d+\n", t)[1:]
assert any(re.search(r"Trace ID\s*: [0-9a-f]{32}", l) for l in logs if "job done" in l), "log record without trace id"
PY

section "what the Collector did NOT receive"
python3 - "$TMP/collector.log" "$TOKEN" "$$" <<'PY' && ok "no receipt text, shop names, token, file names, paths, IPs or query strings in anything received" || fail "personal data found (see above)"
import re, sys
t = open(sys.argv[1]).read(); token = sys.argv[2]
t = t.replace("0.0.0.0", "")
bad = ["ALBERT HEIJN", "HALFVOLLE MELK", "BROOD SPECIAAL", "TOTAAL", "Zeldzame Winkel", "Utrecht", token, "Bearer", "check-receipt", ".png",
       "/data/images", "/data/", "check-" + sys.argv[3], "8710400000017", "authorization", "Authorization"]
found = [b for b in bad if b in t]
ips = re.findall(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", t)
emails = re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}", t)
if found or ips or emails:
    print("  found:", found, ips[:3], emails[:3]); sys.exit(1)
PY
python3 - "$TMP/collector.log" "$HERE/collector.yaml" <<'PY' && ok "every attribute key received is on the allowlist (traces, metrics, logs)" || fail "attribute outside the allowlist (see above)"
import re, sys
t = open(sys.argv[1]).read()
allow = set(re.findall(r"^\s+- ([\w.]+)\s*$", re.search(r"allowed_keys:\n((?:\s+- .*\n)+)", open(sys.argv[2]).read()).group(1), re.M))
# resource and scope attributes are set by the operator / the SDK; metrics have their own list
resource_ok = {"go.memory.type", "db.client.connection.state", "db.client.connection.pool.name", "service.name", "service.version", "vcs.ref.head.revision", "deployment.environment.name", "shop.mode", "telemetry.sdk.language", "telemetry.sdk.name", "telemetry.sdk.version"}
keys = set(re.findall(r"^\s+-> ([\w.]+): (?:Str|Int|Double|Bool|Empty|Slice|Map|Bytes)\(", t, re.M))
extra = keys - allow - resource_ok
if extra:
    print("  attribute keys not on the allowlist:", sorted(extra))
    for l in t.splitlines():
        if "redaction." in l: print("   ", l.strip())
    sys.exit(1)
PY
echo
