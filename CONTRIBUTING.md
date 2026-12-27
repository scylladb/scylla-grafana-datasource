# Contributing

## Run the full tests before sending a pull request

Run all of these on the commit you are sending. They must all pass:

```bash
go vet ./pkg/... && go test -race ./pkg/...
npm run typecheck
npm run lint
npm run test:ci
npm run e2e
```

`npm run e2e` builds the plugin and tests it in Docker with Grafana and ScyllaDB; it takes about a
minute. See [End-to-end tests](README.md#end-to-end-tests) for what it needs and its options. If you
changed dependencies, also run it on the newest Grafana: `GRAFANA_VERSION=<version> npm run e2e`.

Use Node.js 24 (`.nvmrc`), the Go version in `go.mod`, and `npm ci` to install the packages.

## Making a change

- Branch from `master`, and open the pull request against `master`.
- Add a test that fails without your change: a Go unit test in `pkg/plugin/`, or an end-to-end test in
  `tests/e2e/plugin.spec.ts` for queries, host selection and the UI.
- Update `README.md` when settings or behavior change for users.
- Keep one topic per commit, and sign your commits.
- Do not commit `dist/` or binaries. They belong only on the release branches.

## The pull request

Describe the problem, its cause, the fix, and how you tested it, including the Grafana and ScyllaDB
versions. Point out any change that users will notice. Do not include customer names or addresses.

A pull request should close a GitHub issue. Open one first if there is none, and add a line to the
description for each issue it closes, so that GitHub closes it on merge:

```
Fixes #123
```

## Claude Code

If you use [Claude Code](https://claude.com/claude-code), the `contribute` skill in `.claude/skills/`
walks it through these steps, including the tests that must pass before a pull request.
