#!/usr/bin/env bash
# Builds the plugin, starts ScyllaDB and Grafana in docker, runs the tests, cleans up.
#   GRAFANA_VERSION, SCYLLA_VERSION  image versions to test against
#   E2E_PORT                         local Grafana port (default 13000)
#   E2E_SKIP_BUILD=1                 test the existing dist/ as it is
# Arguments are passed to playwright.
set -euo pipefail
cd "$(dirname "$0")/../.."

compose=(docker compose -f tests/e2e/docker-compose.yaml)
export E2E_PORT=${E2E_PORT:-13000}

if [ -z "${E2E_SKIP_BUILD:-}" ]; then
  npm run build
  CGO_ENABLED=0 GOOS=linux go build -o "dist/gpx_scylladb_linux_$(go env GOARCH)" ./pkg
fi
npx playwright install chromium

cleanup() {
  status=$?
  [ $status -eq 0 ] || "${compose[@]}" logs --tail 60 grafana || true
  "${compose[@]}" down -v
  exit $status
}
trap cleanup EXIT

"${compose[@]}" up -d --wait
"${compose[@]}" exec -T scylla1 sh -c 'cqlsh -u e2e -p e2e-password $(hostname -i)' <tests/e2e/schema.cql

npx playwright test "$@"
