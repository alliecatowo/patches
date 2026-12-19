import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(dirname(fileURLToPath(import.meta.url)), '../../../scripts/prepush-verify.sh');

// Git exports GIT_DIR & co. to hooks, and this test runs inside the pre-push hook: inheriting
// them would point the fixture's git commands at the real repository.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
);

describe('scripts/prepush-verify.sh (#386)', () => {
  let repo: string;
  let bin: string;
  let log: string;

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, env, stdio: 'pipe' },
    );

  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'prepush-repo-'));
    bin = mkdtempSync(join(tmpdir(), 'prepush-bin-'));
    log = join(bin, 'calls.log');
    // Stand-in `pnpm` that records its arguments, one invocation per line.
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "$@" >> "$CALL_LOG"\n');
    chmodSync(join(bin, 'pnpm'), 0o755);

    git('init', '-q');
    write('apps/tui/src/view.ts', 'export const a = 1;\n');
    write('README.md', 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    write('packages/harness/src/mine.ts', 'export const b = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'mine');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  const run = () => {
    execFileSync('bash', [script], {
      cwd: repo,
      env: { ...env, PATH: `${bin}:${env.PATH ?? ''}`, CALL_LOG: log },
      stdio: 'pipe',
    });
    return readFileSync(log, 'utf8').trim().split('\n');
  };

  it("checks only committed files, ignoring a co-tenant's dirty tree", () => {
    write('apps/tui/src/view.ts', 'export const a = 2;\n'); // unstaged
    write('README.md', 'edited\n');
    git('add', 'README.md'); // staged, uncommitted
    write('apps/web/src/untracked.ts', 'export {};\n');

    const calls = run();

    const prettier = calls.find((call) => call.startsWith('exec prettier'));
    expect(prettier).toContain('packages/harness/src/mine.ts');
    expect(prettier).not.toMatch(/apps\/|README/);
    const turbo = calls.find((call) => call.startsWith('exec turbo'));
    expect(turbo).toContain('--filter=...[origin/main...HEAD]');
    expect(turbo).not.toContain('--affected');
  });
});
