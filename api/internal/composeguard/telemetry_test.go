package composeguard

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// `make telemetry-check` is a shell script (deploy/telemetry/check.sh): it may start docker compose only
// through deploy/telemetry/compose.sh, which pins project shop-telemetry-test and refuses any other.
func TestTelemetryCheckCallsComposeOnlyThroughItsWrapper(t *testing.T) {
	composeCall := regexp.MustCompile(`docker\s+compose(\s|$)|docker-compose(\s|$)`)
	destructive := regexp.MustCompile(`docker\s+(stop|kill|rm|restart|pause)\b|docker\s+system\s+prune|docker\s+volume\s+(rm|prune)|docker\s+container\s+(rm|prune|stop|kill)|docker\s+network\s+(rm|prune)`)
	files, _ := filepath.Glob(filepath.Join("..", "..", "..", "deploy", "telemetry", "*.sh"))
	if len(files) < 2 {
		t.Fatalf("deploy/telemetry scripts not found: %v", files)
	}
	for _, f := range files {
		b, _ := os.ReadFile(f)
		wrapper := filepath.Base(f) == "compose.sh"
		for i, l := range strings.Split(string(b), "\n") {
			code := strings.TrimSpace(l)
			if strings.HasPrefix(code, "#") {
				continue
			}
			if composeCall.MatchString(code) && !wrapper {
				t.Errorf("%s:%d: compose call outside the guarded wrapper: %s", f, i+1, code)
			}
			if destructive.MatchString(code) {
				t.Errorf("%s:%d: raw docker stop/kill/rm/prune is not allowed: %s", f, i+1, code)
			}
			// the one image removal allowed is the check's own tag
			if strings.Contains(code, "docker image rm") && !strings.Contains(code, "shop-telemetry-test-api:t") {
				t.Errorf("%s:%d: image removal must name shop-telemetry-test-api:t only: %s", f, i+1, code)
			}
			// the live image tag must never be built, tagged or removed
			if strings.Contains(code, "shop-api:latest") && !strings.Contains(code, "docker image inspect") {
				t.Errorf("%s:%d: the live image tag must only be read: %s", f, i+1, code)
			}
		}
	}
	w, _ := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "telemetry", "compose.sh"))
	src := string(w)
	for _, must := range []string{`PROJECT="shop-telemetry-test"`, "refusing to run compose", `-p "$PROJECT"`, "--project-name", "--env-file"} {
		if !strings.Contains(src, must) {
			t.Errorf("deploy/telemetry/compose.sh must contain %q", must)
		}
	}
	cf := read(t, "deploy/telemetry/docker-compose.check.yml")
	if !regexp.MustCompile(`(?m)^name: shop-telemetry-test\s*(#.*)?$`).MatchString(cf) {
		t.Error("docker-compose.check.yml must set name: shop-telemetry-test")
	}
	for _, bad := range []string{"image: shop-api:latest", "shop_shop-data", "8080:8080"} {
		if strings.Contains(cf, bad) {
			t.Errorf("docker-compose.check.yml must not contain %q (the live stack's tag, volume or port)", bad)
		}
	}
	if !strings.Contains(cf, "image: shop-telemetry-test-api:t") || !strings.Contains(cf, "127.0.0.1:18510:8080") {
		t.Error("docker-compose.check.yml must build its own image tag and publish only on 127.0.0.1:18510")
	}
	mk := read(t, "Makefile")
	m := regexp.MustCompile(`(?m)^telemetry-check:.*\n((?:\t.*\n?)+)`).FindStringSubmatch(mk)
	if m == nil {
		t.Fatal("Makefile target telemetry-check not found")
	}
	if strings.Contains(m[1], "compose") || regexp.MustCompile(`docker\s+(stop|kill|rm|restart)`).MatchString(m[1]) || !strings.Contains(m[1], "deploy/telemetry/check.sh") {
		t.Errorf("target telemetry-check must only run deploy/telemetry/check.sh, got:\n%s", m[1])
	}
}

// Telemetry stays opt-in everywhere: the normal compose files pass the variables through empty, only the
// overlay turns it on, the viewer is bound to the loopback, and the hosted wrapper adds the overlay only
// when asked while keeping its fixed project.
func TestTelemetryIsOptInInTheComposeFiles(t *testing.T) {
	for _, f := range []string{"deploy/docker-compose.yml", "deploy/hosted/docker-compose.yml"} {
		s := read(t, f)
		if !strings.Contains(s, "SHOP_TELEMETRY: ${SHOP_TELEMETRY:-}") || !strings.Contains(s, "<<: *telemetry-env") {
			t.Errorf("%s must pass the telemetry variables through (empty by default)", f)
		}
		if regexp.MustCompile(`(?m)^\s+SHOP_TELEMETRY:\s+(on|"on"|'on'|\$\{SHOP_TELEMETRY:-on\})`).MatchString(s) {
			t.Errorf("%s must not turn telemetry on", f)
		}
		if strings.Contains(s, "otel-collector") || strings.Contains(s, "otel-lgtm") {
			t.Errorf("%s must not contain the telemetry services (they live in the overlay)", f)
		}
	}
	ov := read(t, "deploy/docker-compose.telemetry.yml")
	if regexp.MustCompile(`(?m)^name:`).MatchString(ov) {
		t.Error("the telemetry overlay must not set a project name (it follows the stack it is added to)")
	}
	if !strings.Contains(ov, `"127.0.0.1:${GRAFANA_PORT:-3000}:3000"`) {
		t.Error("Grafana must be published on 127.0.0.1 only")
	}
	if n := len(regexp.MustCompile(`(?m)^\s+ports:`).FindAllString(ov, -1)); n != 1 {
		t.Errorf("the overlay publishes exactly one port (Grafana on 127.0.0.1), found %d ports: keys", n)
	}
	if regexp.MustCompile(`image: \S+:(latest|)\s*$`).MatchString(ov) {
		t.Error("overlay images must be pinned by tag")
	}
	hc := read(t, "deploy/hosted/compose.sh")
	for _, must := range []string{`HOSTED_TELEMETRY`, `-p "$PROJECT"`, `PROJECT="shop-hosted"`, "docker-compose.telemetry.yml"} {
		if !strings.Contains(hc, must) {
			t.Errorf("deploy/hosted/compose.sh lost %q", must)
		}
	}
	if !regexp.MustCompile(`(?s)if \[ "\$telemetry" = 1 \].*?files\+=\(-f "\$HERE/\.\./docker-compose\.telemetry\.yml"\).*?fi`).MatchString(hc) {
		t.Error("the hosted wrapper must add the overlay only inside the HOSTED_TELEMETRY condition")
	}
}
