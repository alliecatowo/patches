# Local development

Describes the local dev environment per `INITIAL_VISION.md` §§96–97. The goal, per spec, is
that first-run setup is boring: `mise install && pnpm install && docker compose up -d &&
pnpm db:migrate && pnpm dev` should just work.

## Prerequisites

- **mise** (https://mise.jdx.dev/) for toolchain version management. This repo's
  `mise.toml` pins:
  - `node` 24.19.0
  - `pnpm` 11.22.0
  - `buf` 1.72.0
  - `docker-compose` 5.4.0
  - `actionlint` 1.7.12
  - `lefthook` 2.1.10 (git hooks — see "Git hooks" below)
- **podman** or **docker**, with compose support, for local Postgres/Mailpit/MinIO.

## Quickstart

```bash
mise install
pnpm install
docker compose up -d      # or: podman compose up -d
pnpm db:migrate
pnpm dev
```

## Compose services

**Status: implemented** in `infra/compose/docker-compose.yml`:

- **postgres** — primary database, matching the production PostgreSQL major version.
- **mailpit** — local SMTP catcher, so registration/verification/password-reset emails can
  be sent and inspected in a browser UI during development without touching Resend or a
  real inbox.
- **minio** (optional) — S3-compatible local object store, standing in for Cloudflare R2.
  Using MinIO is optional; it should also be easy to point local development directly at an
  R2 dev bucket instead, since R2 is already S3-compatible. Don't force MinIO on
  contributors who'd rather use a real R2 dev bucket.

podman is used as the primary local container runtime per this environment's tooling
(`docker-compose` pinned via mise); either `podman compose` or `docker compose` should work
against the same compose file since both speak the Compose spec.

## Environment variables

Configuration is validated at startup via `@nestjs/config` — the application must refuse to
boot if required production configuration is malformed. Never commit real secrets; use
`.env.local` (gitignored) for local values and `fly secrets` in production (see
`docs/operations/deployment.md`).

```text
NODE_ENV

DATABASE_URL

GRPC_HOST
GRPC_PORT

PUBLIC_ORIGIN

JWT_PRIVATE_KEY
JWT_PUBLIC_KEY
AUTH_CODE_DELIVERY_ACTIVE_KEY_ID
AUTH_CODE_DELIVERY_KEYS

R2_ACCOUNT_ID
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
R2_BUCKET
R2_ENDPOINT

RESEND_API_KEY
EMAIL_FROM

INVITE_ONLY
```

Notes:

- `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` back the asymmetric access-token signing described in
  `docs/decisions/0010-argon2id-jose-jwt.md`. For local dev, generate a throwaway keypair —
  never reuse a production keypair locally.
- `pnpm keys:generate` emits those JWT values and one independent development-only
  `AUTH_CODE_DELIVERY_*` keyring for ADR 0026's encrypted verification/reset-email outbox.
  Paste the complete output into the local environment so the server and worker receive the
  same delivery key; never reuse its production key locally.
- E2EE is an always-on feature (ADR 0036 Amendments, 2026-08-26 owner override) — no dev-mode
  flag and no approval env var exist. The v1 franking profile is the shipped construction, so
  `GetE2eeCapability` reports `ENABLED` on any node with a franking signing key for its current
  era.
- `R2_*` variables can point at either a real R2 dev bucket or a local MinIO instance
  (matching MinIO's S3-compatible endpoint/credentials shape).
- In local development, email sending should point at Mailpit's SMTP endpoint rather than
  Resend, so verification/reset flows don't require a real email provider account to
  develop against.
- `INVITE_ONLY` gates registration behind an invite code, per the alpha registration flow
  (`INITIAL_VISION.md` §38).

## Running the apps

- `pnpm dev` — runs the server and worker (watch mode) via Turborepo's task graph,
  filtered to just those two packages (`--filter=@patches/server --filter=@patches/worker`
  on the root `dev` script).
- `pnpm dev:tui` — runs the TUI (`apps/tui`) separately, **outside** Turbo (B-009).
  Turbo interleaves every task's stdout with a `packageName:` prefix and buffers/reorders
  output across parallel tasks; Ink's full-screen, raw-mode rendering can't survive that,
  so `apps/tui`'s `dev` script is deliberately excluded from the root `turbo run dev` task
  and run directly (`pnpm --filter @patches/tui dev`) in its own terminal instead.

## Git hooks

`mise run setup` installs a [lefthook](https://github.com/evilmartians/lefthook)
pre-commit hook (`lefthook.yml`, B-008) that runs Prettier and ESLint against **staged
files only**, plus (#302) a `tsc --noEmit` typecheck scoped to just the workspace(s) a
staged `.ts`/`.tsx`/`.mts`/`.cts` file belongs to (`scripts/precommit-typecheck.sh`) — it
is still deliberately narrower than `pnpm verify` (no build/test), so it stays fast enough
that nobody reaches for `git commit --no-verify` out of impatience.

Since #368, formatting and lint in the pre-commit hook are **nit auto-fix, not deny**:
Prettier runs `--write` and ESLint runs `--fix`, both with `stage_fixed: true`, so a commit
on a sloppy file auto-corrects and re-stages instead of blocking on `prettier --check` /
lint exit-2. Anything remaining (unfixable lint) is reported as a nit; the `typecheck`
command above stays a hard deny. Real lint/type/build errors are still gated at **pre-push**
(`turbo run lint --affected` below) and **CI** (`mise run verify`, `docs/operations/ci.md`),
so the earlier auto-fix just keeps cheap commits frictionless — it never weakens the gate.

The **pre-push** hook is the test gate, and (B-178/B-127, 2026-08-26) it deliberately runs
a _scoped_ equivalent of `pnpm verify`, not `pnpm verify` itself:

```yaml
scripts/bounded.sh pnpm format:check &&
scripts/bounded.sh pnpm lint &&
scripts/bounded.sh pnpm exec turbo run typecheck --affected --concurrency=4 &&
scripts/bounded.sh pnpm exec turbo run test --affected --concurrency=4 --continue=dependencies-successful
```

Every command in both hooks (and `mise run check`/`verify`/`test`) routes through
`scripts/bounded.sh` (#302) — a global flock-based slot throttle plus nice/ionice and an
optional systemd-run cgroup scope, so several agent worktrees committing/pushing/checking
at once can't overload the box. See `docs/agents/HARNESS.md` "Resource-bounded
verification".

Three differences from plain `pnpm verify` (`turbo run test`/`typecheck` with turbo's
defaults), each earned by a reproduced failure, not a guess:

- **Affected-only selection** limits typecheck/test/lint to packages changed by the commits in
  `origin/main...HEAD` (plus their dependents) instead of all 30+ workspaces. This is the actual
  speed lever. `scripts/prepush-verify.sh` uses a `--filter='...[origin/main...HEAD]'` range, not
  `--affected`, because `--affected` also counts uncommitted and untracked files, which in a
  shared worktree belong to someone else (#386). The selected tasks still run against the
  working tree, so dirty files _inside_ an affected package can still fail a push.
- **`--concurrency=4`** bounds how many packages' typecheck/test tasks turbo runs at once, so
  their vitest worker pools don't pile on top of each other (each vitest project also caps
  itself at `maxWorkers: '50%'` — see the individual `vitest.config.ts`/`.mts` files). This
  machine routinely runs several agent worktrees' full verifies concurrently (see
  `docs/agents/LEARNINGS.md`); unbounded parallelism here compounds that contention on top
  of whatever else is running.
- **`--continue=dependencies-successful`** replaces turbo's default `--continue=never`
  (cancel every other in-flight task the instant one fails). The default is what actually
  produced B-178's "worker test flake blames five packages" symptom: cancelling
  `@patches/server#test`/`@patches/tui#test` mid-run prints the same
  `[ELIFECYCLE] Test failed` line a _real_ failure would, with no way to tell a killed task
  from a broken one from the log alone (reproduced locally via
  `turbo run test --force` with one injected failure in `@patches/worker`). Letting every
  affected task run to completion means the final `Failed:` summary — and every task's own
  printed test failures — names only what's actually broken.

CI (`.github/workflows/ci.yml`) is unaffected by any of this — it still runs the full,
unscoped `pnpm build && pnpm test` (and `pnpm typecheck`, `pnpm lint`) on every PR and stays
the actual required gate for `main` (see `docs/operations/ci.md`). This hook only has to
catch problems before a slower, occasionally shared-box-contended CI run does; it does not
replace it.

Already ran `mise run setup` and skipped installing the hook, or cloned before B-008
landed? Install it separately:

```bash
mise run hooks:install
```

To remove it again (e.g. this is a shared/scripted checkout where an unexpected
pre-commit hook would be surprising): `lefthook uninstall`.

## Troubleshooting

- **`pnpm install` fails on native deps (e.g. `@napi-rs/keyring`, `sharp`).** These are
  native/prebuilt-binary packages; confirm the pinned Node version matches what the
  prebuilt binaries target (`mise install` should already guarantee this) and that your
  platform is supported. `@napi-rs/keyring` in particular may not function in every
  headless/Termux-like environment — this is expected and handled defensively by the
  `CredentialStore` abstraction, not a broken install.
- **Server fails to boot citing missing/invalid configuration.** This is `@nestjs/config`
  validation doing its job — check `.env.local` against the variable list above; the
  server intentionally refuses to start with malformed production-shaped configuration
  rather than booting into an undefined state.
- **gRPC client can't reach the server.** Confirm `GRPC_HOST`/`GRPC_PORT` match between the
  server's bind config and the TUI/client's target, and confirm the server actually started
  (check logs) before assuming a network issue. `GRPC_HOST` (`127.0.0.1` locally, `0.0.0.0` in
  container/Fly deployments) governs both the gRPC listener and the HTTP `/healthz` + Connect
  edge listener (`HTTP_PORT`); if `HTTP_PORT` or `METRICS_PORT` is already in use, the server
  tears down partially bound listeners and exits non-zero with a port-collision hint instead of
  staying hung.
- **Emails never arrive during local testing.** Confirm the app is configured to send via
  Mailpit locally, not Resend, and check the Mailpit web UI (default `http://localhost:8025`
  once the compose service is configured) rather than a real inbox.
- **Postgres connection refused.** Confirm `docker compose ps` (or `podman compose ps`)
  shows postgres healthy, and that `DATABASE_URL` matches the compose service's exposed
  port/credentials.
- **Migrations fail against a stale local schema.** Since `synchronize: false` is enforced
  everywhere (see `docs/operations/database.md`), a schema drift usually means a migration
  wasn't run — run `pnpm db:migrate` again, and if the local DB is unrecoverably out of
  sync, it's disposable: drop it (`docker compose down -v`) and re-run the quickstart.

## Related documents

- `docs/operations/database.md` — migration policy.
- `docs/operations/deployment.md` — how this environment's configuration maps to
  production.
- `docs/decisions/0008-pnpm-turborepo-monorepo.md` — why pnpm/Turborepo/mise.
