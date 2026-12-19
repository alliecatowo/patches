# Continuous integration

Describes the GitHub Actions setup in `.github/workflows/` per `INITIAL_VISION.md` §120
(required PR checks) and §121 (dependency security). **Status: implemented and
actionlint-clean.** The protobuf-format and platform-sensitive TUI portability failures from
the latest `main` run have been fixed and the full local equivalent now passes. A new
successful GitHub `main` run has not yet validated this revision, and none of its downstream
publish workflows has run.

## Workflows

- **`.github/workflows/ci.yml`** — runs on every pull request and on push to `main`.
  Required for branch protection (see below).
- **`.github/workflows/deploy.yml`** (added 2026-08-25, B-145 companion work) — deploys
  Fly after a successful push-triggered CI run for this repository's `main`, guarded by
  the production environment and both `FLY_DEPLOY_ENABLED` and
  `AUTH_CODE_ENVELOPE_ROLLOUT_COMPLETE`. The first gate is the operator's explicit switch
  for routine Fly deployment; the second confirms the one-time auth-code-envelope
  rollout is complete. Both must be `true` for deploy and healthz-verify steps; either
  being unset or false leaves the workflow as a safe no-op. **This is not yet the only
  thing deploying `patches-social`** — see `docs/operations/deployment.md`'s "Deploy
  paths" section for the still-connected, ungated Fly GitHub App that races it.
- **`.github/workflows/{web,site,site-gh-pages}.yml`** — build/publish the production web
  and site artifacts only after a successful push-triggered CI run for this repository's
  `main`; Cloudflare publishing remains separately variable-gated.
- **`.github/actions/setup/action.yml`** — the composite action every CI job (except
  `actionlint`) uses to install the toolchain and dependencies. It does **not** check
  out the repo itself: a local composite action (`uses: ./...`) can only be resolved
  once the repo is already on disk, so every job that uses it runs `actions/checkout@v7`
  as its own first step, before `uses: ./.github/actions/setup`.

## What each `ci.yml` job does

| Job           | What it runs                                                                                                                                        | Notes                                                                                                                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quality`     | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`                                                                                                  | `typecheck` is a Turbo task that depends on `^build` + `gen`, so it pulls in generated protobuf code automatically.                                                                                                                                                                                           |
| `proto`       | `pnpm proto:format`, `pnpm proto:lint`, `pnpm proto:breaking` (PRs only), `pnpm proto:gen` + `git diff --exit-code -- packages/proto/src/generated` | Proves buf-generated TypeScript is committed and up to date. Checks out full history (`fetch-depth: 0`) and fetches `main` explicitly so `buf breaking --against '.git#branch=main,subdir=packages/proto'` has something to diff against. Skipped on push to `main` itself (no meaningful self-diff).         |
| `build-test`  | `pnpm build`, bundle checks, `pnpm test`                                                                                                            | Unit tests only (vitest, no external services). Also exports the iOS and Android Metro bundles (`@patches/mobile bundle:check`, #725), which does not prove native startup. Uploads any `**/coverage/**` output as an artifact — best-effort, does not fail if a project has no coverage provider configured. |
| `integration` | `pnpm build`, migration validation, `pnpm test:integration`                                                                                         | `needs: build-test` (added 2026-08-25) — shares its turbo cache scope with `build-test` instead of racing it (see "Caching" below). See "Migration validation" and "Why one database" below. Runs against a `postgres:17-alpine` service container.                                                           |
| `actionlint`  | `actionlint .github/workflows/*.yml`                                                                                                                | Lightweight job — just checkout + mise (actionlint only), no workspace install.                                                                                                                                                                                                                               |
| `ci-ok`       | Aggregates the result of every job above                                                                                                            | The single required status check for branch protection (see below). Uses `if: always()` so it still runs and reports failure even if an earlier job failed, was cancelled, or was skipped.                                                                                                                    |

### Migration validation

`INITIAL_VISION.md` §120 requires a "migration validation" check. The `integration` job
does, in order:

1. `pnpm build`
2. `pnpm db:migrate` — apply all migrations.
3. `pnpm db:show` — informational; logged for humans reading the run, not parsed.
4. `pnpm db:migrate` **again** — this is the actual assertion. TypeORM 1.x's
   `migration:run` exits `0` and logs that nothing is pending when there's nothing left
   to apply, rather than erroring, so a second consecutive successful run proves zero
   migrations are pending without depending on `db:show`'s exact output string (which
   `packages/database` hadn't defined yet at the time this workflow was written —
   **reconcile this assertion once that script exists**, e.g. by grepping `db:show`'s
   output for a real "0 pending" marker if one turns out to be easy to match).
5. `pnpm db:revert` — proves the down migration works. A migration whose `down()`
   throws with the literal marker "irreversible by design" (ADR 0033 §5's clean break
   is the first) satisfies this step by declaration: the revert must still have failed
   with exactly that error, and any other revert failure fails the job. The re-apply
   step below is skipped in that case — nothing was reverted.
6. `pnpm db:migrate` — proves the up migration works again (skipped when step 5 ended
   at a deliberately-irreversible migration, since nothing was reverted).

Before any of that, a "Create per-project test databases" step provisions
`patches_test_server`, `patches_test_worker`, `patches_test_admin`, and
`patches_testkit_test` (the `services:` postgres container only creates
`POSTGRES_DB`, i.e. `patches_test`, on boot) — see "Why one database" below.

7. `pnpm test:integration`.

### Why one database

`DATABASE_URL` and `TEST_DATABASE_URL` both point at the same `patches_test` database
(created by the `services:` postgres container's `POSTGRES_DB`). Migration validation
(which reads `DATABASE_URL`) runs to completion before `test:integration` (which reads
`TEST_DATABASE_URL`) starts, so by the time tests connect the schema is already
migrated. Sharing a database between migration validation and the integration suite is
fine — nothing requires them to be isolated from each other.

The `database`, `server-integration`, `worker-integration`, `admin-integration`, and
`testkit` vitest projects each get their **own** database now (B-012 closed out the
last gap — `testkit` used to share `patches_test` with `database`, see "History"
below).

Root `pnpm test:integration` (`package.json`) selects these with
`--project database --project testkit --project '*-integration'` — the `*-integration`
glob (vitest supports wildcard `--project` filters) picks up any future
`<workspace>-integration` project automatically, so adding one only means naming its
vitest project that way, not also editing this script (H-022). `database` and `testkit`
stay listed by their literal names since they're single hybrid unit+integration
projects (see their own `vitest.config.ts` doc comments) rather than following the
`-integration` suffix convention.

Today that resolves to:

- `database` uses `patches_test` (`TEST_DATABASE_URL`, the one the `services:` postgres
  container provisions on boot).
- `server-integration` uses `patches_test_server` via `TEST_DATABASE_URL_SERVER` (falls
  back to `TEST_DATABASE_URL` with the database name swapped — see
  `apps/server/vitest.integration.config.mts`).
- `worker-integration` uses `patches_test_worker` via `TEST_DATABASE_URL_WORKER`, same
  pattern (`apps/worker/vitest.integration.config.mts`).
- `admin-integration` uses `patches_test_admin` via `TEST_DATABASE_URL_ADMIN`, same
  pattern (`apps/admin/vitest.integration.config.mts`) — the admin CLI's own
  integration suite exercises its command handlers against a real database.
- `testkit` uses `patches_testkit_test` via `TEST_DATABASE_URL_TESTKIT`, same pattern
  again (`packages/testkit/vitest.config.ts`). Named with a `_test` **suffix**, not
  `patches_test_testkit`'s infix — `createTestDataSource()`'s own guard (the thing this
  project's suite is actually testing) requires the database name to _end_ in `_test`
  (`INITIAL_VISION.md` §119), and it would be circular for `testkit`'s tests to work
  around their own package's safety check instead of satisfying it.

All five databases are provisioned by the "Create per-project test databases" step (CI)
or `infra/compose/postgres/init/01-test-db.sql` (local `mise run compose -- up -d`).

`test:integration` still runs with `--no-file-parallelism` even though no project shares
a database with another anymore. This was tested and kept deliberately: running all five
projects' test files fully in parallel (no `--no-file-parallelism`) reproducibly fails
several `server-integration` specs (`feeds.integration.test.ts`,
`posts.integration.test.ts`) that pass reliably with it — most likely resource
contention (concurrent real Nest microservice boots + Postgres connections under full
parallel load) rather than a database-sharing race, but the fix for a flaky-under-load
suite is the same either way: don't run it under full load. Revisit if `test:integration`
becomes a bottleneck worth the investigation.

### History

`testkit` used to share `patches_test` with `database` (both call `dropDatabase()`,
`database` directly and `testkit` via `createTestDataSource()`), which is exactly the
class of race `--no-file-parallelism` existed to prevent (tasks.md A-006). Fixed by
B-012 giving `testkit` its own database once someone owned `packages/testkit`'s vitest
config — see the git history of this file for the pre-B-012 version of this section.

### Toolchain setup (composite action)

`.github/actions/setup/action.yml` (checkout happens in the calling job, not here —
see "Workflows" above):

1. `jdx/mise-action` (pinned to a SHA) installs Node, pnpm and buf from `mise.toml`'s pins
   (`install_args: node pnpm buf`), so CI, local dev and the Dockerfile share one set of
   versions. `env: false` keeps `mise.toml`'s `[env]` (the local-build escape hatch and the
   shared turbo cache dir) out of CI. There is no `setup-node`, `pnpm/setup`, buildx or
   `buf-action` step and no version-check job. The `actionlint` job uses the same action with
   `install_args: actionlint`; Postgres runs as a native `services:` container, not compose.
2. `pnpm install --frozen-lockfile`.
3. Restores the pnpm store and the Turborepo local cache (see "Caching" below).

Every third-party action in `.github/` is pinned to a commit SHA with the tag in a trailing
comment (Dependabot keeps both current).

## Caching

- **pnpm store** — `actions/cache` on `pnpm store path`, keyed on `pnpm-lock.yaml`.
- **mise tool cache** — via `jdx/mise-action`'s `cache: true`.
- **Turbo local cache** — `actions/cache@v4` on `.turbo`, key
  `turbo-<runner.os>-<scope>-<sha>`, restore-keys `turbo-<runner.os>-<scope>-`, where
  `<scope>` defaults to the calling job's own name (`.github/actions/setup`'s
  `cache-scope` input). **Changed 2026-08-25** (B-145 companion CI cleanup): earlier
  this key was shared across every job unscoped
  (`turbo-<runner.os>-<sha>`) on the theory that a same-commit `build`/`gen` result
  computed in one job is reusable by any other job needing the same inputs. That's
  true of the cache _contents_, but not of `actions/cache`'s save semantics: every job
  in a run restores near-simultaneously (before any of them has saved yet), and
  `actions/cache` silently skips a save once a cache already exists under that exact
  key — so in practice only the FIRST job to finish successfully persisted its `.turbo`
  output per commit, and every other job's freshly-computed cache entries were
  dropped. Scoping the key by job name means every job persists its own cache on
  every run. The `integration` job is the one deliberate exception: it passes
  `cache-scope: build-test` and is sequenced `needs: build-test` (see the job table
  above), since both jobs run the literal same full-workspace `pnpm build` — this
  guarantees `integration` restores a cache `build-test` has _already_ saved, instead
  of computing (and then dropping) its own redundant one.

## Branch protection

Configure the repository's branch protection rule for `main` to require the single
`ci-ok` status check (not each individual job) — that's the aggregator job, and it fails
if any of `quality`, `proto`, `build-test`, `integration`, or `actionlint` failed, was
cancelled, or was skipped. Requiring `ci-ok` alone (rather than listing every job) means
adding a new job to `ci.yml` later doesn't require updating the branch protection rule
too, as long as the new job is added to `ci-ok`'s `needs:` list.

The Fly deploy also requires the one-time encrypted-auth-envelope rollout to have completed:
`AUTH_CODE_ENVELOPE_ROLLOUT_COMPLETE=true` is deliberately separate from the routine
`FLY_DEPLOY_ENABLED=true` switch. The migration and envelope-aware server/worker code pass
locally, but the quiesced live rollout has not run, so the completion variable must remain
unset/false and the workflow must remain a no-op. Cloudflare publish workflows are likewise
implemented but have not published this revision.

### Merging: `mise run merge-pr`

`main`'s `protect-main` ruleset requires `ci-ok` **and** grants the `admin` repository
role `bypass_mode: always`. That bypass is deliberate — a required check that can never
report (a stalled Actions queue, a run that is created but never dispatched) would
otherwise leave `main` unmergeable with no way out. The cost is that an admin merging
through `gh pr merge` is never told the gate was skipped.

`mise run merge-pr -- <pr-number>` closes that gap locally. It reads the PR's
`statusCheckRollup`, and refuses unless a check named `ci-ok` has `COMPLETED` with
`SUCCESS`, naming what it actually saw (no checks at all, still running, or a non-success
conclusion). To use the bypass you have to ask for it by name:

```sh
mise run merge-pr -- 125                                    # merges only if ci-ok is green
mise run merge-pr -- 125 --bypass "Actions queue stalled"   # merges anyway, loudly
```

A bypass prints a banner and records the reason in the merge commit body, so the decision
is visible afterwards rather than indistinguishable from a normal merge. `--bypass` with
no reason is rejected. The script is `infra/scripts/merge-pr.mjs`; it shells out to `gh`,
so it inherits whatever `gh` is authenticated as.

Note that a _stale_ required check is not the same as a missing one: GitHub has been
observed leaving runs `queued` for tens of minutes and surfacing them as `completed` to
the cancel endpoint while `gh run list` still shows them queued. Those zombies cannot be
deleted (`DELETE /actions/runs/:id` returns 403) and simply age out; they do not block
newly dispatched runs.

### `workflow_run` deploys run _main's_ workflow against an _older_ checkout

`web.yml`, `site.yml` and `deploy.yml` all trigger on `workflow_run` after CI completes,
and check out `ref: ${{ github.event.workflow_run.head_sha }}`. GitHub always uses the
workflow **definition** from the default branch, so a run can execute a step that main has
but the checked-out commit does not.

Seen 2026-08-26: the `dist:check` step B-201 added to `web.yml` fired against a replayed
run for a commit that predated the `dist:check` script, and failed with
`[ERR_PNPM_RECURSIVE_RUN_NO_SCRIPT] None of the selected packages has a "dist:check"
script`. It is self-limiting — every commit from B-201 onward has the script — but it bites
any time a backlogged or manually re-run deploy targets an older sha. If you add a workflow
step that invokes a **new** package script, expect replayed runs for older commits to fail
until they age out, and don't mistake it for a broken gate. `workflow_dispatch` against
`main` is the clean way to force a deploy of current `main` when this happens.

## Reproducing CI locally

```bash
# quality
pnpm verify              # format:check + lint + typecheck + test, in one command
                          # (`pnpm test` builds every workspace package first via
                          # turbo, so this also works right after a fresh clone —
                          # tests resolve @patches/* packages via their built dist/)

# proto
pnpm proto:format
pnpm proto:lint
pnpm proto:breaking -- --against '.git#branch=main,subdir=packages/proto'
pnpm proto:gen && git diff --exit-code -- packages/proto/src/generated

# integration (needs Postgres)
mise run compose -- up -d   # also creates patches_test_server/patches_test_worker/
                             # patches_test_admin/patches_testkit_test, see
                             # infra/compose/postgres/init/01-test-db.sql
pnpm db:migrate
pnpm test:integration       # runs database + testkit + server-integration +
                             # worker-integration + admin-integration serially
                             # (--no-file-parallelism) — see "Why one database" above

# actionlint
mise exec -- actionlint .github/workflows/*.yml
```

## Dependabot

`.github/dependabot.yml` configures weekly, grouped updates for the `npm` (pnpm
lockfile) and `github-actions` ecosystems. See the caveat comment in that file about
pnpm 11's multi-document lockfile and `catalog:` entries occasionally tripping up
Dependabot's parser upstream — review pnpm lockfile PRs from Dependabot by hand rather
than auto-merging them. Major-version updates to `typescript` are excluded (ADR 0009
pins the 5.9.x line).

## Notes on script wiring

- `pnpm proto:breaking` runs `packages/proto/scripts/breaking.sh`, which resolves the diff
  target itself (`main`, falling back to `origin/main`) and skips with a message when the
  base branch has no protobuf module yet (the first proto commit) or the ref isn't fetched.
- Migration validation asserts "0 pending" by running `pnpm db:migrate` twice (the second
  run must succeed with nothing to apply); `pnpm db:show` prints `[X]`/`[ ]` per migration
  and is shown for human readability.
- Every root script referenced here (`format:check`, `lint`, `typecheck`, `build`, `test`,
  `test:integration`, `proto:*`, `db:*`) has been run locally against the wired repo
  (2026-08-17); the workflow itself is exercised on the first PR.
- `pnpm test` runs `turbo run build && vitest run` rather than plain `vitest run`
  (tasks.md A-015): without the build, `vitest` resolves `@patches/*` workspace imports
  against packages that have never been compiled on a fresh clone, so the very first
  `pnpm test` after `git clone` used to fail. Turbo caches the build, so repeat runs
  stay cheap.
- `ci.yml`'s `concurrency.cancel-in-progress` is scoped to `github.event_name ==
'pull_request'` — a push to `main` always runs to completion rather than being
  cancelled by whatever pushes next, since `main` needs a completed status check on
  every commit.

## Local pre-push vs CI (B-178/B-127)

The lefthook `pre-push` hook (`lefthook.yml`) does **not** run plain `pnpm verify`/`pnpm
test` — it runs a `--affected`-scoped, concurrency-bounded, `--continue=dependencies-
successful` turbo invocation instead (documented in full in
`docs/operations/local-development.md`'s "Git hooks" section). Local pre-push exists to
catch problems before a push, not to replace CI as the actual gate.

**Update (#193, 2026-08-28):** `ci.yml` itself is now also affected-workspace-scoped on
pull requests — see "Affected-workspace scheduling" below — so this is no longer a
divergence unique to the local hook. `ci-ok` remains the single required status check for
`main`, and a push to `main` (or a PR carrying the `full-ci` label) still runs the full,
unscoped gate against every package, same as before.

## Affected-workspace scheduling (#193)

`ci.yml`'s `plan` job decides, once per run, whether `quality`'s typecheck step and
`build-test`'s build/test steps are scoped to `--filter='...[origin/main]'` (the
workspaces changed since `origin/main`, plus everything that transitively depends on
them — turbo's own dependency graph decides "dependents", not a hand-maintained list) or
run unscoped:

- **Full (unscoped) on:** a push to `main`, `workflow_dispatch`, a PR carrying the
  `full-ci` label, or whenever `origin/main`'s merge-base can't be resolved (a safe
  fallback for shallow/detached-checkout edge cases — uncertainty always widens the gate,
  never narrows it).
- **Scoped on:** every other pull request event.

`@patches/web` is always unioned into `build-test`'s build filter (`--filter='...[origin/
main]' --filter='@patches/web...'`) even when scoped, because the bundle-size and
dist-cleanliness checks in that same job unconditionally need its `dist/` to exist —
turbo unions multiple `--filter` flags (OR), so this costs one extra workspace build in
scoped mode rather than narrowing anything. `@patches/mobile...` is unioned in the same way, so the
iOS and Android Metro bundle check always has its built workspace dependencies. `proto`, `actionlint`, and `integration` stay
unscoped in every mode: proto/actionlint are cheap and repo-wide by nature, and
`integration`'s Postgres/migration checks are inherently cross-cutting (its own `pnpm
build` step already replays `build-test`'s turbo cache via `cache-scope`, so scoping it
would save little). `eslint`/`prettier` (`quality`'s `pnpm lint`/`pnpm format:check`
steps) stay full-repo — neither has native git-diff-aware filtering wired up here. One
exception (#710): a scoped run whose changed files are all `*.md` skips `pnpm lint`,
including the full `turbo run build` it starts with, and runs `pnpm site:build` instead
because the docs site renders `docs/*.md`. The build cannot be narrowed while
`eslint .` covers the whole repo, since type-aware rules read sibling packages' `dist/`.

**Labels (#731).** Only `full-ci` starts a new CI suite. Adding any other label still
creates a workflow run, but it skips every job, cancels nothing, and its aggregate job is
named `ci-ok (unrelated label, no-op)`, so the required `ci-ok` keeps the result of the
real run. Adding a label therefore does not retrigger a missing run; use
`workflow_dispatch` or close and reopen the PR.

`ci-ok` needs the `plan` job directly, and since `quality`/`build-test` both `needs: plan`
already, a `plan` failure cascades to a `skipped` result on those jobs — which `ci-ok`'s
existing failure/cancelled/skipped check already treats as a required-job failure. No
change to `ci-ok`'s own logic was needed: no GitHub Actions job is ever literally skipped
by the scoping itself (every job still runs; only the turbo task selection inside it
narrows), so "skipped affected jobs count as success" was moot in this design.

`build-test`'s `pnpm exec turbo run test` steps also pass `-- --reporter=github-actions`
(forwarded through to each matched workspace's underlying `vitest run` script), turning
test failures into inline GitHub Actions annotations at the failing assertion instead of
only a scrollback dump.

**Wall-clock/compute measurement:** not yet recorded from a real CI run at merge time —
GitHub Actions billing/run history wasn't reachable from this environment. Compare a
representative single-workspace PR's `build-test`/`quality` job durations before and
after this change lands to fill in a before/after number.

## `@patches/worker` test determinism under concurrent load (#144)

`@patches/worker`'s vitest suite has no arbitrary `setTimeout`/`sleep` waits — every
timing-derived assertion (`apps/worker/src/jobs/handlers/clean-expired-uploads.handler.test.ts`,
`apps/worker/src/jobs/handlers/rotate-e2ee-franking-key.handler.test.ts`) computes expected
values from `Date.now()` deltas at call time rather than racing a real clock, and
`apps/worker/src/jobs/outbox-circuit-breaker.test.ts` passes an explicit fixed `t0` into every
assertion instead of reading the wall clock at all. Reproduced clean: `pnpm --filter
@patches/worker test` passed 16/16 files, 64/64 tests, three consecutive standalone runs
(2026-08-28).

The flake #144 describes (verify failing under 8 concurrent agent worktrees, but 3/3 passing
standalone) was resource contention, not a worker logic bug, and both of its root causes were
already fixed by prior work, not by this change:

- `scripts/bounded.sh` (#302, see `docs/agents/HARNESS.md`) now throttles every heavy
  command — including `mise run check`/`verify`/`test` — through flock-based slots with a
  CPU/memory cgroup and a bounded `VITEST_MAX_WORKERS` (default 2), so concurrent
  worktrees no longer starve each other's vitest pools.
- `apps/worker/vitest.config.mts`'s `testTimeout: 20_000` (landed under B-178, see that
  file's own comment) already accounts for `main.test.ts`'s real dynamic-import work
  exceeding vitest's 5s default under CPU contention from sibling packages' build/test
  processes — a generous fixed timeout rather than a synchronization primitive, since
  nothing about that assertion is actually racing a clock.

No further worker test changes were needed for this issue; it's tracked here as the
confirmation record since #144 predates both fixes and was never explicitly closed against
them.

### Changed-file lint and cache-suspect scoped checks

Scoped Turbo checks are useful for fast feedback, but a successful cached task
is not proof that a newly added file was linted. Treat a scoped check as
cache-suspect when the change adds or moves source files, changes lint/config
inputs, or the task reports a cache hit while the changed-file set is not
obvious.

Use `pnpm lint:changed -- apps/server` (or the relevant workspace directory)
for a direct, uncached ESLint pass over tracked, staged, unstaged, and untracked
changed files. `mise run check server` includes this pass after its cached Turbo
tasks. CI also runs `pnpm lint:changed` after the regular full lint, so a fresh
MCP controller/service lint failure is caught without requiring `pnpm verify`.
