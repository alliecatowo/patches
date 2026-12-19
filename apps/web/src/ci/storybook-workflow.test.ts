import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * #713 static guard for the Storybook CI wiring. The dependency build in storybook.yml used
 * to be `pnpm --filter @patches/web^... build`, which bypasses turbo entirely, so the turbo
 * cache the setup action restores was never used and every PR rebuilt the deps cold. This
 * pins the turbo form and the invariants around it (non-required, unfiltered triggers,
 * read-only permissions, both smoke steps still present, ci-ok's required set unchanged).
 *
 * Line/substring based on purpose (no YAML dependency); comments are stripped before
 * matching so prose explaining the old command can't satisfy or trip an assertion.
 * Known limit (same as packages/harness's static guidance guard): the workflow files are
 * outside this package's turbo inputs, so a workflow-only change can replay this guard
 * from cache; run it directly (outside turbo) to force it.
 */

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** File content with full-line `#` comments removed (trailing `# vN` pin comments kept). */
const code = (text: string): string[] =>
  text.split('\n').filter((line) => !line.trimStart().startsWith('#'));

const storybook = code(read('../../../../.github/workflows/storybook.yml'));
const ci = code(read('../../../../.github/workflows/ci.yml'));

const runLines = (lines: string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => line.startsWith('run:'));

const indexOfRun = (needle: string): number =>
  runLines(storybook).findIndex((line) => line.includes(needle));

describe('storybook.yml (#713)', () => {
  it('builds @patches/web deps through turbo so the restored cache is actually used', () => {
    expect(runLines(storybook)).toContain(
      "run: pnpm exec turbo run build --filter='@patches/web^...' --output-logs=errors-only",
    );
  });

  it('never falls back to an uncached direct pnpm workspace build', () => {
    const direct = runLines(storybook).filter((line) =>
      /pnpm\s+(?:-r\s+)?(?:--filter|-F)[=\s]+\S+\s+(?:run\s+)?build\b/.test(line),
    );
    expect(direct).toEqual([]);
  });

  it("keeps its own turbo cache scope (does not write into build-test's key)", () => {
    expect(storybook.join('\n')).not.toMatch(/cache-scope:/);
  });

  it('still builds deps before the Storybook bundle, then runs the full story smoke', () => {
    const deps = indexOfRun('turbo run build');
    const bundle = indexOfRun('run storybook:build');
    const smoke = indexOfRun('run test-storybook');
    expect(deps).toBeGreaterThanOrEqual(0);
    expect(bundle).toBeGreaterThan(deps);
    expect(smoke).toBeGreaterThan(bundle);
  });

  it('runs on every PR and manual dispatch with no path filtering', () => {
    const text = storybook.join('\n');
    expect(text).toMatch(/^ {2}pull_request:/m);
    expect(text).toMatch(/^ {2}workflow_dispatch:/m);
    expect(text).not.toMatch(/paths(?:-ignore)?:/);
  });

  it('keeps read-only permissions', () => {
    const text = storybook.join('\n');
    expect(text).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(text).not.toMatch(/: write\b/);
  });
});

describe('ci.yml required aggregate (#713 invariants)', () => {
  it('ci-ok requires the same jobs and never the non-required storybook smoke', () => {
    const needs = ci.map((line) => line.trim()).filter((line) => line.startsWith('needs: ['));
    expect(needs).toContain(
      'needs: [plan, quality, proto, build-test, integration, docker-build, actionlint]',
    );
    expect(ci.join('\n')).not.toMatch(/storybook/i);
  });

  it('build-test still builds and tests through turbo (storybook dep build mirrors it)', () => {
    const runs = ci.map((line) => line.trim());
    expect(runs).toContain(
      "pnpm exec turbo run build --filter='...[origin/main]' --filter='@patches/web...' --output-logs=errors-only",
    );
    expect(runs).toContain('pnpm exec turbo run build --output-logs=errors-only');
  });
});
