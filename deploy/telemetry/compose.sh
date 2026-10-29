#!/usr/bin/env bash
# The ONLY way `make telemetry-check` starts docker compose. It refuses every project name except
# shop-telemetry-test, so the live stack (project "shop", port 8080, volume shop_shop-data), the hosted kit
# ("shop-hosted") and the other test stacks can never be addressed from the check. Throwaway volumes,
# port 127.0.0.1:18510, the locally built image shop-telemetry-test-api:t (never the tag shop-api:latest).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY="$(dirname "$HERE")"
PROJECT="shop-telemetry-test"

if [ "${COMPOSE_PROJECT_NAME:-$PROJECT}" != "$PROJECT" ]; then
  echo "telemetry/compose.sh: refusing to run compose: COMPOSE_PROJECT_NAME is '$COMPOSE_PROJECT_NAME', only '$PROJECT' is allowed" >&2
  exit 64
fi
for a in "$@"; do
  case "$a" in
    -p|--project-name|-p=*|--project-name=*|--project-directory|-f|--file|--env-file)
      echo "telemetry/compose.sh: refusing to run compose: '$a' is not allowed, the project and files are fixed" >&2; exit 64 ;;
  esac
done
case " $* " in
  *" down "*) echo "telemetry/compose.sh: compose project '$PROJECT': down $*" >&2 ;;
esac

export COMPOSE_PROJECT_NAME="$PROJECT"
export TELEMETRY_DIR="$HERE"
cd "$DEPLOY"
exec docker compose -p "$PROJECT" --env-file "$HERE/check.env" \
  -f "$DEPLOY/docker-compose.yml" -f "$DEPLOY/docker-compose.telemetry.yml" -f "$HERE/docker-compose.check.yml" "$@"
