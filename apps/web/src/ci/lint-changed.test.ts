// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * #420 guard for scripts/lint-changed.mjs: its file selection, run against a throwaway git
 * repo with a stub `pnpm` on PATH that prints the ESLint arguments instead of linting.
 */

const script = fileURLToPath(new URL('../../../../scripts/lint-changed.mjs', import.meta.url));

describe('scripts/lint-changed.mjs (#420)', () => {
  let repo: string;
  let bin: string;

  // Under a git hook, GIT_DIR and friends would point git at the real repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, PATH: `${bin}${delimiter}${env['PATH'] ?? ''}` },
    });

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'lint-changed-repo-')));
    bin = mkdtempSync(join(tmpdir(), 'lint-changed-bin-'));
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "pnpm $*"\n');
    chmodSync(join(bin, 'pnpm'), 0o755);
    execFileSync('git', ['init', '--quiet'], { cwd: repo, env });
    mkdirSync(join(repo, 'apps/server'), { recursive: true });
    mkdirSync(join(repo, 'apps/worker'), { recursive: true });
    writeFileSync(join(repo, 'apps/server/new.service.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'apps/worker/other.ts'), 'export const b = 1;\n');
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  const lintsServerOnly = 'pnpm exec eslint --no-cache apps/server/new.service.ts\n';

  it('lints an untracked file when called the documented way, with `--`', () => {
    const result = run('--', 'apps/server');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(lintsServerOnly);
    expect(result.stdout).not.toContain('apps/worker');
  });

  it('accepts an absolute workspace path, as `mise run check` passes', () => {
    expect(run('--', join(repo, 'apps/server')).stdout).toContain(lintsServerOnly);
  });

  it('lints every changed file when no workspace is given', () => {
    expect(run().stdout).toContain(
      'pnpm exec eslint --no-cache apps/server/new.service.ts apps/worker/other.ts\n',
    );
  });

  it('fails on a directory that does not exist instead of passing with nothing linted', () => {
    const result = run('apps/serevr');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('No such directory: apps/serevr');
  });

  it.each([
    [['..'], 'Directory is outside the repository: ..'],
    [[tmpdir()], 'Directory is outside the repository:'],
    [['apps/server/new.service.ts'], 'No such directory: apps/server/new.service.ts'],
    [['apps/server', 'apps/worker'], 'Expected at most one workspace directory'],
    [[''], 'No such directory:'],
    [['apps/server', '--', 'apps/worker'], 'Expected at most one workspace directory'],
  ])('fails on %j instead of linting less than was asked', (args, message) => {
    const result = run('--', ...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe('');
  });
});
