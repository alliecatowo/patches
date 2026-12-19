import { toDate } from '../api/wire/time.js';
import type { Credential } from '../api/wire/types.js';

import { present } from '../api/present.js';
import { sshAuthSock } from '../auth/ssh-agent.js';
import { SessionManager } from '../auth/session.js';
import {
  discoverEnrollmentCandidates,
  enrollSshCredential,
  type EnrollmentCandidate,
} from '../auth/ssh-enroll.js';
import { selectIdentity } from '../auth/ssh-login.js';
import {
  createApi,
  openCredentialStore,
  reportAuthError,
  stripSharedAuthFlags,
} from './auth-shared.js';
import type { CliIo } from './io.js';

const USAGE = `Usage: patches keys <add|list|remove|password> [options]

Manages the SSH-key credentials on the signed-in account (spec §165–166).

  patches keys add [--ssh-key <path|fingerprint>] [--label <text>] [--yes]
    Enrolls a key already loaded in your SSH agent. Never reads a private
    key — the agent signs a local proof-of-possession blob, never the key
    itself. Requires an explicit "y" confirmation, or --yes non-interactively.

  patches keys list
    Lists every credential on the account (never a secret).

  patches keys remove <fingerprint|id>
    Revokes the credential with that fingerprint. A PASSWORD credential has
    no fingerprint (\`identifier\` is empty), so it can also be matched by
    its credential id, as shown by \`patches keys list\`. The server refuses
    to revoke an account's last remaining credential.

  patches keys password
    Changes the signed-in account password. Prompts for the current password and replacement.

Options:
  --node, --server <host:port>  node to act against
  -h, --help                     show this message
`;

export interface KeysDeps {
  io: CliIo;
  env: NodeJS.ProcessEnv;
  target: string;
  insecure: boolean;
}

export async function runKeys(rest: readonly string[], deps: KeysDeps): Promise<number> {
  const [sub, ...rem] = stripSharedAuthFlags(rest);
  if (sub === '-h' || sub === '--help') {
    deps.io.stdout(USAGE);
    return 0;
  }
  if (sub === undefined) {
    deps.io.stderr(`A subcommand is required.\n\n${USAGE}`);
    return 1;
  }
  if (sub === 'add') return runKeysAdd(rem, deps, rest);
  if (sub === 'list') return runKeysList(rem, deps, rest);
  if (sub === 'remove') return runKeysRemove(rem, deps, rest);
  if (sub === 'password') return runKeysPassword(rem, deps, rest);
  deps.io.stderr(`Unknown keys subcommand: ${sub}\n\n${USAGE}`);
  return 1;
}

async function runKeysPassword(
  rest: readonly string[],
  deps: KeysDeps,
  rawRest: readonly string[],
): Promise<number> {
  const { io } = deps;
  if (rest.length > 0) {
    io.stderr('keys password does not accept options.\n');
    return 1;
  }
  if (!io.isTTY) {
    io.stderr('Changing a password requires an interactive terminal.\n');
    return 1;
  }
  const session = await currentAccessToken(deps, rawRest);
  if (session === undefined) return 1;
  try {
    const currentPassword = await io.promptPassword('current password: ');
    const newPassword = await io.promptPassword('new password: ');
    const confirmation = await io.promptPassword('confirm new password: ');
    if (newPassword !== confirmation) {
      io.stderr('New passwords do not match.\n');
      return 1;
    }
    await session.api.changePassword({ currentPassword, newPassword }, session.accessToken);
    io.stdout('Password changed. Other sessions have been signed out.\n');
    return 0;
  } catch (error) {
    reportAuthError(io, error, deps.target, 'credentials');
    return 1;
  } finally {
    session.close();
  }
}

/** Opens the session manager and resolves an access token, reporting why if it cannot. */
async function currentAccessToken(
  deps: KeysDeps,
  rawRest: readonly string[],
): Promise<
  { api: ReturnType<typeof createApi>; accessToken: string; close: () => void } | undefined
> {
  const api = createApi(deps.target, deps.insecure);
  try {
    const store = await openCredentialStore(deps.io, deps.env, rawRest);
    const manager = new SessionManager({ api, store, nodeOrigin: deps.target });
    const outcome = await manager.restoreDetailed();
    if (outcome.status === 'signed_out') {
      api.close();
      deps.io.stderr(`Not signed in on ${deps.target}. Run \`patches login\`.\n`);
      return undefined;
    }
    if (outcome.status === 'storage_error' || outcome.status === 'service_error') {
      api.close();
      reportAuthError(deps.io, outcome.error, deps.target);
      return undefined;
    }
    const accessToken = await manager.ensureAccessToken();
    return { api, accessToken, close: () => api.close() };
  } catch (error) {
    api.close();
    reportAuthError(deps.io, error, deps.target);
    return undefined;
  }
}

function describeCandidate(candidate: EnrollmentCandidate): string {
  const where = candidate.knownAt.length === 0 ? '' : ` (${candidate.knownAt.join(', ')})`;
  return `${candidate.fingerprint}  ${candidate.algorithm}  ${candidate.comment}${where}`;
}

interface AddFlags {
  sshKey?: string;
  label: string;
  yes: boolean;
  help: boolean;
}

function parseAddFlags(rest: readonly string[]): AddFlags | { error: string } {
  const flags: AddFlags = { label: '', yes: false, help: false };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    switch (argument) {
      case '-h':
      case '--help':
        flags.help = true;
        break;
      case '--yes':
      case '-y':
        flags.yes = true;
        break;
      case '--ssh-key':
      case '--label': {
        const value = rest[index + 1];
        if (value === undefined) return { error: `${argument} needs a value.` };
        index += 1;
        if (argument === '--ssh-key') flags.sshKey = value;
        else flags.label = value;
        break;
      }
      default:
        return { error: `Unknown option for keys add: ${argument}` };
    }
  }
  return flags;
}

async function runKeysAdd(
  rest: readonly string[],
  deps: KeysDeps,
  rawRest: readonly string[],
): Promise<number> {
  const { io, env } = deps;
  const parsed = parseAddFlags(rest);
  if ('error' in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    io.stdout(USAGE);
    return 0;
  }

  const socketPath = sshAuthSock(env);
  if (socketPath === undefined) {
    io.stderr('No SSH agent is running (SSH_AUTH_SOCK is not set).\n');
    return 1;
  }

  const session = await currentAccessToken(deps, rawRest);
  if (session === undefined) return 1;

  try {
    let candidates: EnrollmentCandidate[];
    try {
      candidates = await discoverEnrollmentCandidates(socketPath);
    } catch (error) {
      io.stderr(`Could not reach the SSH agent: ${(error as Error).message}\n`);
      return 1;
    }
    if (candidates.length === 0) {
      io.stderr('The SSH agent has no identities loaded (try `ssh-add`).\n');
      return 1;
    }

    const candidate = selectIdentity(candidates, parsed.sshKey);
    if (candidate === undefined) {
      const list = candidates.map((entry) => `  ${describeCandidate(entry)}`).join('\n');
      io.stderr(
        parsed.sshKey === undefined
          ? `Multiple SSH identities are loaded — pick one with --ssh-key:\n${list}\n`
          : `No loaded identity matches "${parsed.sshKey}". Loaded identities:\n${list}\n`,
      );
      return 1;
    }

    io.stdout(`About to enroll:\n  ${describeCandidate(candidate)}\n`);
    if (!parsed.yes) {
      if (!io.isTTY) {
        io.stderr('Confirmation required — pass --yes (no terminal to prompt with).\n');
        return 1;
      }
      const answer = (await io.prompt('Enroll this key? [y/N] ')).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        io.stdout('Cancelled.\n');
        return 1;
      }
    }

    const { credential } = await enrollSshCredential({
      api: {
        beginSshEnrollment: (request, accessToken) =>
          session.api.beginSshEnrollment(request, accessToken),
        addCredential: (request, accessToken) => session.api.addCredential(request, accessToken),
      },
      accessToken: session.accessToken,
      nodeDomain: deps.target,
      socketPath,
      identity: candidate,
      label: parsed.label,
    });
    io.stdout(
      `Enrolled ${present(credential) ? credential.identifier : candidate.fingerprint} on ${deps.target}.\n`,
    );
    return 0;
  } catch (error) {
    reportAuthError(io, error, deps.target);
    return 1;
  } finally {
    session.close();
  }
}

async function runKeysList(
  _rest: readonly string[],
  deps: KeysDeps,
  rawRest: readonly string[],
): Promise<number> {
  const { io } = deps;
  const session = await currentAccessToken(deps, rawRest);
  if (session === undefined) return 1;
  try {
    const { credentials } = await session.api.listCredentials(session.accessToken);
    if (credentials.length === 0) {
      io.stdout('No credentials on this account.\n');
      return 0;
    }
    for (const credential of credentials) io.stdout(`${describeCredentialRow(credential)}\n`);
    return 0;
  } catch (error) {
    reportAuthError(io, error, deps.target);
    return 1;
  } finally {
    session.close();
  }
}

function describeCredentialRow(credential: Credential): string {
  const createdAt = toDate(credential.createdAt);
  const label = credential.label === '' ? '(no label)' : credential.label;
  const identifier = credential.identifier === '' ? '' : `  ${credential.identifier}`;
  return `${credential.type}  ${label}${identifier}  since ${createdAt?.toISOString() ?? 'unknown'}  id:${credential.id}`;
}

async function runKeysRemove(
  rest: readonly string[],
  deps: KeysDeps,
  rawRest: readonly string[],
): Promise<number> {
  const { io } = deps;
  const [target] = rest;
  if (target === undefined || target.startsWith('-')) {
    io.stderr(`A fingerprint or credential id is required: patches keys remove <fingerprint|id>\n`);
    return 1;
  }

  const session = await currentAccessToken(deps, rawRest);
  if (session === undefined) return 1;
  try {
    const { credentials } = await session.api.listCredentials(session.accessToken);
    // `identifier` is empty for a PASSWORD credential (spec §165 — a password has no
    // fingerprint), so it can never be matched by identifier; fall back to matching the
    // credential id itself, which `keys list` now prints for exactly this reason.
    const credential = credentials.find(
      (candidate) =>
        (candidate.identifier !== '' &&
          (candidate.identifier === target || candidate.identifier.endsWith(target))) ||
        candidate.id === target,
    );
    if (credential === undefined) {
      io.stderr(`No credential matches "${target}".\n`);
      return 1;
    }
    await session.api.revokeCredential({ id: credential.id }, session.accessToken);
    io.stdout(`Removed ${describeCredentialRow(credential)}.\n`);
    return 0;
  } catch (error) {
    reportAuthError(io, error, deps.target);
    return 1;
  } finally {
    session.close();
  }
}
