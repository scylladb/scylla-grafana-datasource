---
name: contribute
description: How to make a change and send a pull request in scylla-grafana-datasource. Use when fixing a bug or adding a feature in this repository, before committing, and always before opening or updating a PR. The full test run is mandatory before a PR.
---

# Contributing to scylla-grafana-datasource

`CONTRIBUTING.md` has the rules for everyone; this adds the details.

## Rule: no PR without a full test run

Before opening a PR, and before pushing new commits to an open one, run **all** of
this on the exact commit being sent. Everything must pass.

```
go vet ./pkg/... && go test -race ./pkg/...
npm run typecheck
npm run lint          # 0 errors; 2 known deprecation warnings (Select, DataQuery)
npm run test:ci       # no unit tests yet: passing proves nothing about the UI
npm run e2e           # builds the plugin; needs Docker; about a minute
```

- The first four are independent, so run them in parallel.
- Do not replace the full `npm run e2e` with `--grep` or an old run. A code change
  after the run means running it again.
- If something fails or cannot run (e.g. no Docker), do not open the PR. Tell the
  user what failed, with the output.
- Changed dependencies, or anything that depends on the Grafana version: also run
  `GRAFANA_VERSION=<newest> npm run e2e`. The default is the minimum supported one.

## Making the change

1. Branch from an up-to-date `master` (`git fetch origin`). Never commit on `master`.
2. A bug fix comes with a test that fails without the fix. See it fail first.
   - Logic without a cluster: Go unit test in `pkg/plugin/`.
   - Queries, types, host selection, UI: `tests/e2e/plugin.spec.ts`. Tables are in
     `schema.cql`, data sources in `provisioning/datasources.yaml`.
   - A known bug that is not fixed yet: `test.fail()` with the reason.
3. Update `README.md` when settings or behavior change for users.
4. Commit only the files of the change, one topic per commit. Never commit `dist/`,
   binaries, or untracked files that are not part of the change.
5. Commits must be signed (`git log --format='%h %G? %s'` shows `G`).
6. Subject: `fix: ...`, `docs: ...`, `e2e: ...`, or a plain sentence. The body says
   why, and names any change users will notice.

### Describe the change, not the process

Code, code comments, commit messages and the PR describe what the code does now and
why. They do not tell how it got there: no earlier attempts, review rounds, who
suggested what, or "now fixed" remarks.

- **Squash a fix for a review comment into the commit it belongs to**; no "address
  review" commits. `git commit --fixup <commit>`, then
  `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash <base>`. Check that the commits
  are still signed, and push with `--force-with-lease`.
- The same goes for a bug in code that the PR itself adds: fix it in that commit.
- After such a change, update the commit message and the PR title and description
  so they match the new code. Do not append a list of review changes.
- Answers to reviewers go in the review thread, not in the code or the description.

### Things that are easy to break

- Connection scopes are a security boundary: `cluster_only` and `specified_list` must
  never reach a node outside the cluster or the list.
- Consecutive queries on a session can run on different nodes. `system.local` and
  `system.peers` read that way do not add up to the cluster; use `session.GetHosts()`.
- `getTypeArray` and `toValue` must agree on the Go type of each CQL type, also for
  nulls. A mismatch panics and fails the whole request.

## Pull request

- Push to the contributor's fork (check `git remote -v`); the PR goes to `master` of
  `scylladb/scylla-grafana-datasource`. Ask the user before pushing
  and before opening the PR.
- Description: Problem, Cause, Fix, Testing. Under Testing, list what was run, with
  the Grafana and ScyllaDB versions, and what was not tested (e2e has no TLS).
- The PR should close a GitHub issue: put `Fixes #<number>` in the description, on a line
  of its own for each issue. Search for an existing issue first (`gh issue list --search`).
  If there is none, ask the user before opening one.
- Keep it in line with the code after every push (see "Describe the change").
- State behavior changes plainly, e.g. errors that used to be hidden.
- No real customer addresses, host names or cluster names.
