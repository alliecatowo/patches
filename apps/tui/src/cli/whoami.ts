import type { PatchesApi } from '../api/client.js';
import {
  createApi,
  openCredentialStore,
  reportAuthError,
  stripSharedAuthFlags,
} from './auth-shared.js';
import { SessionManager } from '../auth/session.js';
import type { CliIo } from './io.js';

const USAGE = `Usage: patches whoami [options]

Shows who you are signed in as on the target node.

Options:
  --node, --server <host:port>        node to check
  --allow-insecure-credential-file    use the plaintext credential file
  -h, --help                          show this message
`;

export interface WhoamiDeps {
  io: CliIo;
  env: NodeJS.ProcessEnv;
  target: string;
  insecure: boolean;
  /** Test seam for injecting a fake API client while keeping real credential-store behavior. */
  createApi?: ((target: string, insecure: boolean) => PatchesApi) | undefined;
}

/** `patches whoami` — who the client is signed in as on `target` (spec §7 of docs/architecture/auth.md). */
export async function runWhoami(rest: readonly string[], deps: WhoamiDeps): Promise<number> {
  const { io, env, target, insecure } = deps;
  const args = stripSharedAuthFlags(rest);
  if (args.includes('-h') || args.includes('--help')) {
    io.stdout(USAGE);
    return 0;
  }
  if (args.length > 0) {
    io.stderr(`Unknown option for whoami: ${args[0]}\n`);
    return 1;
  }

  const api = (deps.createApi ?? createApi)(target, insecure);
  try {
    const store = await openCredentialStore(io, env, rest);
    const manager = new SessionManager({ api, store, nodeOrigin: target });
    const outcome = await manager.restoreDetailed();
    if (outcome.status === 'signed_out') {
      io.stderr(`Not signed in on ${target}. Run \`patches login\`.\n`);
      return 1;
    }
    if (outcome.status === 'storage_error' || outcome.status === 'service_error') {
      reportAuthError(io, outcome.error, target);
      return 1;
    }
    const { session } = outcome;
    io.stdout(
      `@${session.actor?.handle ?? '?'} on ${target} (email ${session.emailVerified ? 'verified' : 'unverified'})\n`,
    );
    return 0;
  } catch (error) {
    reportAuthError(io, error, target);
    return 1;
  } finally {
    api.close();
  }
}
