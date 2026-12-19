import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * #713 static guard for the Storybook CI wiring. The dependency build in storybook.yml used
 * to be `pnpm --filter @patches/web^... build`, which bypasses turbo entirely, so the turbo
 * cache the setup action restores was never used and every PR rebuilt the deps cold. This
 * pins the turbo form and the invariants around it (non-required, a path filter covering
 * the dependency closure, read-only permissions, both smoke steps still present, ci-ok's required set unchanged).
 *
 * Line/substring based on purpose (no YAML dependency); comments are stripped before
 * matching so prose explaining the old command can't satisfy or trip an assertion.
 * Known limit (same as packages/harness's static guidance guard): the workflow files are
 * outside this package's turbo inputs, so a workflow-only change can replay this guard
 * from cache; run it directly (outside turbo) to force it.
 */

const local = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

const read = (relative: string): string => readFileSync(local(relative), 'utf8');

/** File content with full-line `#` comments removed (trailing `# vN` pin comments kept). */
const code = (text: string): string[] =>
  text.split('\n').filter((line) => !line.trimStart().startsWith('#'));

const storybook = code(read('../../../../.github/workflows/storybook.yml'));
const ci = code(read('../../../../.github/workflows/ci.yml'));

const runLines = (lines: string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => line.startsWith('run:'));

const indexOfRun = (needle: string): number =>
  runLines(storybook).findIndex((line) => line.includes(needle));

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** Workspace directories of @patches/web and everything it depends on, transitively. */
const webClosure = (): string[] => {
  const workspaces = new Map<string, { dir: string; manifest: Manifest }>();
  for (const root of ['apps', 'packages']) {
    for (const entry of readdirSync(local(`../../../../${root}/`))) {
      const file = `../../../../${root}/${entry}/package.json`;
      if (!existsSync(local(file))) continue;
      const manifest = JSON.parse(read(file)) as Manifest;
      workspaces.set(manifest.name, { dir: `${root}/${entry}`, manifest });
    }
  }
  const dirs = new Set<string>();
  const visit = (name: string): void => {
    const workspace = workspaces.get(name);
    if (!workspace || dirs.has(workspace.dir)) return;
    dirs.add(workspace.dir);
    const { dependencies, devDependencies, peerDependencies } = workspace.manifest;
    Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies }).forEach(visit);
  };
  visit('@patches/web');
  return [...dirs];
};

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

  it('filters PRs to paths covering every workspace the web build depends on', () => {
    const text = storybook.join('\n');
    expect(text).toMatch(/^ {2}pull_request:\n {4}paths:\n/m);
    expect(text).toMatch(/^ {2}workflow_dispatch:/m);
    for (const dir of webClosure()) expect(text).toContain(`- '${dir}/**'`);
    for (const file of ['pnpm-lock.yaml', '.github/workflows/storybook.yml']) {
      expect(text).toContain(`- '${file}'`);
    }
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

  it('quality runs these tests directly, so a workflow-only PR cannot skip them', () => {
    expect(ci.map((line) => line.trim())).toContain(
      'run: pnpm --filter @patches/web exec vitest run src/ci',
    );
  });

  it('build-test still builds and tests through turbo (storybook dep build mirrors it)', () => {
    const runs = ci.map((line) => line.trim());
    expect(runs).toContain(
      "pnpm exec turbo run build --filter='...[origin/main]' --filter='@patches/web...' --filter='@patches/mobile...' --output-logs=errors-only",
    );
    expect(runs).toContain('pnpm exec turbo run build --output-logs=errors-only');
  });
});

describe('ci.yml unrelated labels (#731)', () => {
  const text = ci.join('\n');
  const ignored = "github.event.action == 'labeled' && github.event.label.name != 'full-ci'";
  const runs = "github.event.action != 'labeled' || github.event.label.name == 'full-ci'";

  it('never skips ci-ok, and renames it on the runs where it does not check results', () => {
    const job = text.slice(text.indexOf('\n  ci-ok:\n'));
    expect(job).toContain(
      `name: \${{ (${ignored}) && 'ci-ok (unrelated label, no-op)' || 'ci-ok' }}`,
    );
    expect(job).toMatch(/^ {4}if: always\(\)$/m);
    expect(job).toContain(`if: ${runs}\n`);
  });

  it('keeps unrelated-label runs out of the cancelling concurrency group', () => {
    expect(text).toContain(`(${ignored}) && format('-label-{0}', github.run_id) || ''`);
  });
});

describe('ci.yml Markdown-only PRs (#710)', () => {
  it('skips the lint build but still builds the docs site', () => {
    const text = ci.join('\n');
    expect(text).toContain("- run: pnpm lint\n        if: needs.plan.outputs.docs-only != 'true'");
    expect(text).toContain(
      "if: needs.plan.outputs.docs-only == 'true'\n        run: pnpm site:build",
    );
  });
});
