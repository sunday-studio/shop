package composeguard

import (
	"regexp"
	"strings"
	"testing"
)

// Telemetry stays opt-in: the compose files pass the settings through empty and never turn it on.
func TestTelemetryIsOptInInTheComposeFiles(t *testing.T) {
	for _, f := range []string{"deploy/docker-compose.yml", "deploy/hosted/docker-compose.yml"} {
		s := read(t, f)
		if !strings.Contains(s, "SHOP_TELEMETRY: ${SHOP_TELEMETRY:-}") || !strings.Contains(s, "<<: *telemetry-env") {
			t.Errorf("%s must pass the telemetry variables through (empty by default)", f)
		}
		if regexp.MustCompile(`(?m)^\s+SHOP_TELEMETRY:\s+(on|"on"|'on'|\$\{SHOP_TELEMETRY:-on\})`).MatchString(s) {
			t.Errorf("%s must not turn telemetry on", f)
		}
	}
}
