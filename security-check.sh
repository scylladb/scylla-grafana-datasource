#!/usr/bin/env bash
# Look for known vulnerabilities in the latest release of the plugin: the Go
# binary, and the npm packages that are bundled in module.js.
# Usage: ./security-check.sh [release tag]
#
# Prints JSON to stdout with the high and critical findings. For Go, "called"
# is true if govulncheck finds that the plugin calls the vulnerable code, false
# if it knows the vulnerability and finds no call, and null if it does not know
# it. npm packages that Grafana provides at run time are not part of the plugin
# and are not reported.
# Exits with 1 if anything was not scanned.
# Needs docker, jq, go and npm. The vulnerability database is cached in
# ~/.local/share/security-check (SECURITY_CHECK_DIR).
set -euo pipefail
cd "$(dirname "$0")"

TRIVY=ghcr.io/aquasecurity/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36 # 0.77.0
DATA="${SECURITY_CHECK_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/security-check}"
mkdir -p "$DATA/sbom" "$DATA/trivy"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/out"

trivy() {
	docker run --rm --user "$(id -u):$(id -g)" -e TRIVY_CACHE_DIR=/cache \
		-v "$DATA/trivy:/cache:z" -v "$TMP:/in:ro,z" "$TRIVY" "$@"
}

# not_scanned <artifact> <version> <target> <reason>
not_scanned() {
	echo "$1 $2 ($3): not scanned: $4" >&2
	jq -n --arg a "$1" --arg v "$2" --arg t "$3" --arg r "$4" \
		'{artifact: $a, version: $v, target: $t, status: "not_scanned", reason: $r}' >"$(mktemp -p "$TMP/out")"
}

# scan_sbom <artifact> <version> <target> <sbom file>
scan_sbom() {
	local in
	in="$(mktemp -p "$TMP")"
	if ! jq -e '.components | length > 0' "$4" >/dev/null 2>&1; then
		not_scanned "$1" "$2" "$3" "the SBOM is empty or not valid"
		return
	fi
	if [ -n "$DB_ERROR" ]; then
		not_scanned "$1" "$2" "$3" "the vulnerability database could not be updated"
		return
	fi
	cp "$4" "$in"
	if ! trivy sbom -q --cache-backend memory --skip-db-update --format json "/in/${in##*/}" >"$in.result" ||
		! jq --arg a "$1" --arg v "$2" --arg t "$3" '
			[.Results[]? | .Target as $file | .Vulnerabilities[]?
				| {id: .VulnerabilityID, package: .PkgName, severity: .Severity, installed: .InstalledVersion,
				   fixed: (.FixedVersion // ""), title: (.Title // ""), url: (.PrimaryURL // ""),
				   file: (if (.PkgPath // "") != "" then .PkgPath else $file end)}]
			| unique_by([.id, .package, .installed, .file]) as $all
			| {artifact: $a, version: $v, target: $t, status: "scanned",
			   lower_severity: ([$all[] | select(.severity | IN("HIGH", "CRITICAL") | not)] | length),
			   findings: [$all[] | select(.severity | IN("HIGH", "CRITICAL"))]}' "$in.result" >"$in.json"; then
		not_scanned "$1" "$2" "$3" "trivy failed"
		return
	fi
	mv "$in.json" "$(mktemp -p "$TMP/out")"
}

# report <project> <release>: print the result; exit 1 if anything was not scanned
report() {
	jq -s --arg p "$1" --arg r "$2" --arg d "$(date +%F)" \
		'{project: $p, release: $r, date: $d, artifacts: sort_by(.artifact, .target)}' "$TMP"/out/* >"$TMP/report.json"
	cat "$TMP/report.json"
	jq -e 'all(.artifacts[]; .status == "scanned")' "$TMP/report.json" >/dev/null
}

# One download at a time: the checks of several repositories share the database.
# An old database would make a new vulnerability look like a clean result.
DB_ERROR=
flock "$DATA/trivy.lock" docker run --rm --user "$(id -u):$(id -g)" -e TRIVY_CACHE_DIR=/cache \
	-v "$DATA/trivy:/cache:z" "$TRIVY" image --download-db-only -q --timeout 30m >&2 || DB_ERROR=1

GOVULNCHECK=golang.org/x/vuln/cmd/govulncheck@v1.11.0
RELEASE="${1:-}"
if [ -z "$RELEASE" ]; then
	RELEASE="$(git ls-remote --tags --refs origin | sed 's#.*refs/tags/##' |
		grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)"
	# Only this tag: fetching all of them fails if any old local tag differs.
	git fetch -q origin "refs/tags/$RELEASE:refs/tags/$RELEASE"
elif ! git rev-parse -q --verify "$RELEASE^{commit}" >/dev/null; then
	git fetch -q origin "refs/tags/$RELEASE:refs/tags/$RELEASE"
fi
SRC="$TMP/src"
mkdir "$SRC" "$TMP/bin"
git archive "$RELEASE" | tar -x -C "$SRC"

check_go() {
	local result version
	cp "$SRC/dist/gpx_scylladb_linux_amd64" "$TMP/bin/"
	if ! trivy rootfs -q --cache-backend memory --format cyclonedx /in/bin >"$TMP/go.json"; then
		not_scanned go "$RELEASE" released "trivy failed"
		return
	fi
	# With another Go version than the one of the binary, govulncheck would miss
	# calls to standard library code that is fixed in that version.
	version="$(go version "$TMP/bin/gpx_scylladb_linux_amd64" | awk '{print $2}')"
	if ! (cd "$SRC" && GOTOOLCHAIN="$version" go run "$GOVULNCHECK" -format json ./pkg/...) >"$TMP/govulncheck.json"; then
		not_scanned go "$RELEASE" released "govulncheck failed"
		return
	fi
	scan_sbom go "$RELEASE" released "$TMP/go.json"
	result="$(grep -l '"artifact": "go"' "$TMP"/out/*)"
	jq -s '
		([.[] | .osv // empty | {key: .id, value: [.id, .aliases[]?]}] | from_entries) as $ids
		| [.[] | .finding // empty | select(.trace[0].function) | $ids[.osv][]?] as $called
		| {known: [$ids[][]], called: $called}' "$TMP/govulncheck.json" >"$TMP/calls.json"
	jq --slurpfile c "$TMP/calls.json" '
		if .status == "scanned" then .findings |= map(.id as $id | .called =
			(if ($c[0].called | index($id)) then true elif ($c[0].known | index($id)) then false else null end))
		else . end' "$result" >"$TMP/go.report"
	mv "$TMP/go.report" "$result"
}

check_npm() {
	# npm audit exits with 1 when it finds vulnerabilities, so check its output.
	(cd "$SRC" && npm audit --package-lock-only --omit=dev --json) >"$TMP/audit.json" || true
	if ! jq -e '.vulnerabilities' "$TMP/audit.json" >/dev/null 2>&1 ||
		! jq -e '.sources | length > 0' "$SRC/dist/module.js.map" >/dev/null 2>&1; then
		not_scanned npm "$RELEASE" released "npm audit failed or module.js.map is missing"
		return
	fi
	jq -n --arg v "$RELEASE" --slurpfile audit "$TMP/audit.json" --slurpfile map "$SRC/dist/module.js.map" '
		[$map[0].sources[] | select(contains("node_modules/")) | split("node_modules/")[-1] | split("/")
			| if .[0] | startswith("@") then .[0:2] | join("/") else .[0] end] | unique as $bundled
		| [$audit[0].vulnerabilities[] | select(.name | IN($bundled[])) | .name as $name | .via[] | objects
			| {id: (.url | split("/")[-1]), package: $name, severity: (.severity | ascii_upcase),
			   installed: "", affected: .range, fixed: "", title, url}] | unique as $all
		| {artifact: "npm", version: $v, target: "released", status: "scanned", bundled: $bundled,
		   lower_severity: ([$all[] | select(.severity | IN("HIGH", "CRITICAL") | not)] | length),
		   findings: [$all[] | select(.severity | IN("HIGH", "CRITICAL"))]}' >"$TMP/npm.report"
	mv "$TMP/npm.report" "$(mktemp -p "$TMP/out")"
}

check_go &
go_job=$!
check_npm &
npm_job=$!
# A check that dies without a result must not hide the result of the other one.
wait "$go_job" || not_scanned go "$RELEASE" released "the check failed"
wait "$npm_job" || not_scanned npm "$RELEASE" released "the check failed"
report scylla-grafana-datasource "$RELEASE"
