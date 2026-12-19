/**
 * `patches e2ee link` / `patches e2ee approve-link` / `patches e2ee rotate-root` (ADR 0037
 * §1–§2, issues #265/#266) — the headless terminal surface for device linking and root
 * rotation, required by §3's "TUI always has a non-Kitty, non-interactive fallback": no
 * QR, digits only, works over plain stdout.
 *
 * Every command here is a thin CLI wrapper (session/vault/transport wiring, prompts,
 * output) around the pure orchestration functions below, which take an already-open
 * vault and an `EnrollmentTransport` — exactly the shape `apps/tui/src/e2ee/test-support.ts`'s
 * `fakeTransport`/`memoryVault` provide, so the flows are unit-tested without a real node.
 */
import { Code } from '@connectrpc/connect';
import { isTransientError } from '@patches/client';

import { describeGrpcError, grpcStatusCode } from '../api/errors.js';
import { DeviceLinkError, type PendingLinkOfferSummary } from '../e2ee/device-link.js';
import {
  approveLinkOffer,
  beginDeviceLinkOffer,
  listLinkOffers,
  pollLinkedEnrollment,
  rotateMessagingRoot,
} from '../e2ee/device-link.js';
import { NEEDS_AUTHORITY_COPY, type EnrollmentTransport } from '../e2ee/enrollment.js';
import { createRatchetSessionVault, type RatchetSessionVault } from '../e2ee/ratchet-vault.js';
import type { VaultAccount } from '../e2ee/vault-key-providers.js';
import { createEnrollmentTransport } from '../app/e2ee-transports.js';
import { SessionManager } from '../auth/session.js';
import {
  createApi,
  isAllowInsecureCredentialFile,
  openCredentialStore,
  reportAuthError,
} from './auth-shared.js';
import type { CliIo } from './io.js';

/** ADR 0037 §1 step 2: shown verbatim when the SAS the two devices display disagrees. */
export const LINK_MISMATCH_COPY =
  'The node showed this device different keys. Nothing was approved.';

/** Refusal copy when `approve-link` is run without an interactive terminal — no pending
 * link offers are listed or cancelled. */
export const NON_TTY_APPROVE_LINK_COPY =
  'Comparing and approving a device-link code requires an interactive terminal. ' +
  'No pending link requests were changed.';

const DEFAULT_MAX_CONSECUTIVE_POLL_ERRORS = 3;

const LINK_USAGE = `Usage: patches e2ee link [--allow-insecure-credential-file]

Starts a device-link offer for THIS machine and prints a five-group short
authentication string (SAS). Compare it against the same code on a device that
already holds this account's messaging identity, then approve it there. Polls
until the other device approves, the offer expires (10 minutes), or Ctrl-C.

Options:
  --allow-insecure-credential-file  fall back to guarded files when no OS keyring is available
  -h, --help                        show this message
`;

const APPROVE_LINK_USAGE = `Usage: patches e2ee approve-link [<link-id> | --link-id <id>] [--allow-insecure-credential-file]

Lists this account's pending device-link requests (or just one, if a link id is
given), shows each one's SAS, and asks whether it matches the code shown on the
requesting device before approving it. Only this account's authority device
(the one holding the messaging-root key) can run this.

Options:
  --link-id <id>                    approve or review only the specified pending link offer
  --allow-insecure-credential-file  fall back to guarded files when no OS keyring is available
  -h, --help                        show this message
`;

const ROTATE_ROOT_USAGE = `Usage: patches e2ee rotate-root [--allow-insecure-credential-file]

Starts a brand-new messaging identity generation for this account. Every
contact you message will see a hard identity-change warning, and message
history on any device that is not this one is not recoverable — this is the
recovery path for "no device holds the account's messaging identity anymore",
not something to run casually.

Options:
  --allow-insecure-credential-file  fall back to guarded files when no OS keyring is available
  -h, --help                        show this message
`;

export interface E2eeLinkDeps {
  readonly io: CliIo;
  readonly env: NodeJS.ProcessEnv;
  readonly target: string;
  readonly insecure: boolean;
}

// ---------------------------------------------------------------------------
// Flag parsing — strict validation for all headless e2ee link/rotate commands
// ---------------------------------------------------------------------------

export function parseLinkFlags(
  rest: readonly string[],
): { readonly help: boolean } | { readonly error: string } {
  if (rest.includes('-h') || rest.includes('--help')) return { help: true };
  for (const argument of rest) {
    if (argument === '--allow-insecure-credential-file') continue;
    if (argument.startsWith('-')) {
      return { error: `Unknown option for link: ${argument}` };
    }
    return { error: `Unexpected argument for link: ${argument}` };
  }
  return { help: false };
}

export function parseApproveLinkFlags(
  rest: readonly string[],
): { readonly linkId?: string; readonly help: boolean } | { readonly error: string } {
  if (rest.includes('-h') || rest.includes('--help')) return { help: true };
  let linkId: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === undefined) continue;
    if (argument === '--allow-insecure-credential-file') continue;
    if (argument === '--link-id') {
      const value = rest[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('-')) {
        return { error: '--link-id needs a link id.' };
      }
      if (linkId !== undefined) {
        return { error: 'Only one link id may be specified.' };
      }
      linkId = value;
      index += 1;
      continue;
    }
    if (argument.startsWith('--link-id=')) {
      const value = argument.slice('--link-id='.length);
      if (value.length === 0) {
        return { error: '--link-id needs a link id.' };
      }
      if (linkId !== undefined) {
        return { error: 'Only one link id may be specified.' };
      }
      linkId = value;
      continue;
    }
    if (argument.startsWith('-')) {
      return { error: `Unknown option for approve-link: ${argument}` };
    }
    if (linkId !== undefined) {
      return { error: 'Only one link id may be specified.' };
    }
    linkId = argument;
  }
  return { help: false, ...(linkId === undefined ? {} : { linkId }) };
}

export function parseRotateRootFlags(
  rest: readonly string[],
): { readonly help: boolean } | { readonly error: string } {
  if (rest.includes('-h') || rest.includes('--help')) return { help: true };
  for (const argument of rest) {
    if (argument === '--allow-insecure-credential-file') continue;
    if (argument.startsWith('-')) {
      return { error: `Unknown option for rotate-root: ${argument}` };
    }
    return { error: `Unexpected argument for rotate-root: ${argument}` };
  }
  return { help: false };
}

// ---------------------------------------------------------------------------
// Pure flows — testable against `fakeTransport`/`memoryVault` (test-support.ts)
// ---------------------------------------------------------------------------

export interface LinkFlowOptions {
  /** Injectable for tests; defaults to 3000ms (ADR 0037 §1). */
  readonly pollIntervalMs?: number;
  /** Injectable for tests; defaults to a real `setTimeout`-based sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Bounds the poll loop so tests terminate; defaults to unbounded (Ctrl-C exits the
   * real process, which needs no code here — Node's default SIGINT handling applies). */
  readonly maxPolls?: number;
  /** Maximum consecutive transient/retryable poll failures tolerated before returning 1
   * (defaults to 3). */
  readonly maxConsecutivePollErrors?: number;
  /** Server address shown in actionable poll failure copy (defaults to `'the server'`). */
  readonly target?: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

const RETRYABLE_GRPC_CODES: ReadonlySet<number> = new Set([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
  Code.Internal,
  Code.Unknown,
]);

function isRetryablePollError(error: unknown): boolean {
  if (error instanceof DeviceLinkError) return false;
  if (isTransientError(error)) return true;
  const status = grpcStatusCode(error);
  if (status !== undefined) {
    return RETRYABLE_GRPC_CODES.has(status);
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const nodeCode = (error as { code?: unknown }).code;
    if (
      typeof nodeCode === 'string' &&
      (nodeCode === 'ECONNRESET' ||
        nodeCode === 'ECONNREFUSED' ||
        nodeCode === 'ETIMEDOUT' ||
        nodeCode === 'EPIPE' ||
        nodeCode === 'EAI_AGAIN' ||
        nodeCode === 'ENOTFOUND' ||
        nodeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
        nodeCode === 'UND_ERR_SOCKET')
    ) {
      return true;
    }
  }
  return false;
}

/** ADR 0037 §1 steps 1 + 4: posts this device's link offer, prints its SAS, and polls
 * until the authority approves it, the offer expires, or the poll budget runs out.
 * Tolerates up to 3 consecutive transient/retryable errors before failing cleanly. */
export async function runLinkOfferFlow(
  io: CliIo,
  transport: EnrollmentTransport,
  vault: RatchetSessionVault,
  actorId: string,
  nowMs: () => number,
  options: LinkFlowOptions = {},
): Promise<number> {
  const offer = await beginDeviceLinkOffer({ actorId, transport, vault, nowMs });
  io.stdout(
    `Compare this code on a device that already has your messaging identity:\n\n  ${offer.sas}\n\n` +
      'Approve it there. Waiting for approval...\n',
  );
  const sleep = options.sleep ?? defaultSleep;
  const pollIntervalMs = options.pollIntervalMs ?? 3_000;
  const maxPolls = options.maxPolls ?? Number.POSITIVE_INFINITY;
  const maxConsecutivePollErrors =
    options.maxConsecutivePollErrors ?? DEFAULT_MAX_CONSECUTIVE_POLL_ERRORS;
  const target = options.target ?? 'the server';
  let consecutiveErrors = 0;

  for (let poll = 0; poll < maxPolls; poll += 1) {
    await sleep(pollIntervalMs);
    let result: 'pending' | 'enrolled' | 'expired';
    try {
      result = await pollLinkedEnrollment({ actorId, transport, vault, nowMs });
      consecutiveErrors = 0;
    } catch (error) {
      const retryable = isRetryablePollError(error);
      if (retryable && consecutiveErrors < maxConsecutivePollErrors) {
        consecutiveErrors += 1;
        continue;
      }
      const friendly = describeGrpcError(error, target);
      if (retryable) {
        io.stderr(
          `Lost contact while waiting for approval: ${friendly.title}\n` +
            (friendly.hint.length > 0 ? `${friendly.hint}\n` : '') +
            'Run `patches e2ee link` again once the server is reachable.\n',
        );
      } else {
        io.stderr(
          `Stopped waiting for approval: ${friendly.title}\n` +
            (friendly.hint.length > 0 ? `${friendly.hint}\n` : ''),
        );
      }
      return 1;
    }
    if (result === 'enrolled') {
      io.stdout('This device is now linked and enrolled for encrypted messages.\n');
      return 0;
    }
    if (result === 'expired') {
      io.stderr('That link request expired before it was approved.\n');
      return 1;
    }
  }
  io.stderr('Timed out waiting for approval.\n');
  return 1;
}

/** ADR 0037 §1 steps 2–3: lists (optionally one) pending link offers, asks the operator
 * to confirm each SAS, and approves a match or discards a mismatch — never retries a
 * mismatch silently. Refuses upfront when `io.isTTY` is false so zero pending offers
 * are cancelled non-interactively. */
export async function runApproveLinkFlow(
  io: CliIo,
  transport: EnrollmentTransport,
  vault: RatchetSessionVault,
  actorId: string,
  nowMs: () => number,
  linkId: string | undefined,
  confirmMatch: (offer: PendingLinkOfferSummary) => Promise<boolean>,
): Promise<number> {
  if (!io.isTTY) {
    io.stderr(`${NON_TTY_APPROVE_LINK_COPY}\n`);
    return 1;
  }

  let offers: readonly PendingLinkOfferSummary[];
  try {
    offers = await listLinkOffers({ actorId, transport, vault, nowMs: nowMs });
  } catch (error) {
    io.stderr(
      `${error instanceof DeviceLinkError ? error.message : 'Could not list device links.'}\n`,
    );
    return 1;
  }
  const targets = linkId === undefined ? offers : offers.filter((offer) => offer.linkId === linkId);
  if (targets.length === 0) {
    if (linkId === undefined) {
      io.stdout('No pending link requests.\n');
      return 0;
    }
    io.stderr('That device-link request is no longer available.\n');
    return 1;
  }

  let failed = false;
  for (const offer of targets) {
    io.stdout(`\nDevice ${offer.deviceId}\nCode: ${offer.sas}\n`);
    const matches = await confirmMatch(offer);
    if (!matches) {
      await transport.cancelDeviceLink(offer.linkId);
      io.stdout(`${LINK_MISMATCH_COPY}\n`);
      continue;
    }
    try {
      await approveLinkOffer({ actorId, linkId: offer.linkId, transport, vault, nowMs });
      io.stdout(`Linked device ${offer.deviceId}.\n`);
    } catch (error) {
      failed = true;
      io.stderr(`${error instanceof Error ? error.message : 'Could not approve that link.'}\n`);
    }
  }
  return failed ? 1 : 0;
}

/** ADR 0037 §2: mints and publishes the next root generation after an explicit confirm —
 * `confirm` owns showing `NEEDS_AUTHORITY_COPY.rotate` and reading the answer. */
export async function runRotateRootFlow(
  io: CliIo,
  transport: EnrollmentTransport,
  vault: RatchetSessionVault,
  actorId: string,
  nowMs: () => number,
  confirmed: boolean,
): Promise<number> {
  if (!confirmed) {
    io.stdout('Cancelled. No identity was changed.\n');
    return 0;
  }
  try {
    const result = await rotateMessagingRoot({ actorId, transport, vault, nowMs });
    io.stdout(`Started messaging identity generation ${String(result.generation)}.\n`);
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : 'Could not start a new identity.'}\n`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function withVaultAndTransport<T>(
  deps: E2eeLinkDeps,
  rest: readonly string[],
  run: (args: {
    transport: EnrollmentTransport;
    vault: RatchetSessionVault;
    actorId: string;
  }) => Promise<T>,
): Promise<T | 1> {
  const { io, env, target, insecure } = deps;
  const api = createApi(target, insecure);
  try {
    const store = await openCredentialStore(io, env, rest);
    const manager = new SessionManager({ api, store, nodeOrigin: target });
    const session = await manager.restore();
    if (session === undefined) {
      io.stderr(`Not signed in on ${target}. Run \`patches login\`.\n`);
      return 1;
    }
    const actorId = session.actor?.id ?? session.userId;
    const account: VaultAccount = { nodeOrigin: target, userId: session.userId };
    const vault = await createRatchetSessionVault({
      account,
      allowInsecureKeyFile: isAllowInsecureCredentialFile(rest, env),
    });
    try {
      await vault.open();
      const transport = createEnrollmentTransport({
        api,
        accessToken: () => manager.ensureAccessToken(),
      });
      return await run({ transport, vault, actorId });
    } finally {
      vault.close();
    }
  } catch (error) {
    reportAuthError(io, error, target);
    return 1;
  } finally {
    api.close();
  }
}

export async function runE2eeLink(rest: readonly string[], deps: E2eeLinkDeps): Promise<number> {
  const parsed = parseLinkFlags(rest);
  if ('error' in parsed) {
    deps.io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    deps.io.stdout(LINK_USAGE);
    return 0;
  }
  return withVaultAndTransport(deps, rest, ({ transport, vault, actorId }) =>
    runLinkOfferFlow(deps.io, transport, vault, actorId, Date.now, { target: deps.target }),
  );
}

export async function runE2eeApproveLink(
  rest: readonly string[],
  deps: E2eeLinkDeps,
): Promise<number> {
  const parsed = parseApproveLinkFlags(rest);
  if ('error' in parsed) {
    deps.io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    deps.io.stdout(APPROVE_LINK_USAGE);
    return 0;
  }
  if (!deps.io.isTTY) {
    deps.io.stderr(`${NON_TTY_APPROVE_LINK_COPY}\n`);
    return 1;
  }
  return withVaultAndTransport(deps, rest, ({ transport, vault, actorId }) =>
    runApproveLinkFlow(deps.io, transport, vault, actorId, Date.now, parsed.linkId, async () => {
      const answer = await deps.io.prompt('Does the code on the other device match? [y/N] ');
      return answer.trim().toLowerCase() === 'y';
    }),
  );
}

export async function runE2eeRotateRoot(
  rest: readonly string[],
  deps: E2eeLinkDeps,
): Promise<number> {
  const parsed = parseRotateRootFlags(rest);
  if ('error' in parsed) {
    deps.io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    deps.io.stdout(ROTATE_ROOT_USAGE);
    return 0;
  }
  if (!deps.io.isTTY) {
    deps.io.stderr('Rotating the messaging identity needs interactive confirmation.\n');
    return 1;
  }
  return withVaultAndTransport(deps, rest, async ({ transport, vault, actorId }) => {
    deps.io.stdout(`${NEEDS_AUTHORITY_COPY.rotate}\n`);
    const answer = await deps.io.prompt('Start a new messaging identity? [y/N] ');
    return runRotateRootFlow(
      deps.io,
      transport,
      vault,
      actorId,
      Date.now,
      answer.trim().toLowerCase() === 'y',
    );
  });
}
