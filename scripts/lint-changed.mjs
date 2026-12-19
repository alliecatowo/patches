import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = realpathSync(process.cwd());
// pnpm forwards a literal `--` to the script (`pnpm lint:changed -- apps/server`). Read as
// the workspace, it matched no file and the gate passed without linting anything (#420). Any
// argument that would narrow the selection to nothing, or be ignored, fails for that reason.
const args = process.argv.slice(2);
if (args[0] === '--') args.shift();
if (args.length > 1) fail(`Expected at most one workspace directory, got: ${args.join(' ')}`);
const workspace = args.length > 0 ? workspaceDirectory(args[0]) : '';
const lintable = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** The repo-relative form of a directory inside the repository; '' for the root itself. */
function workspaceDirectory(arg) {
  const absolute = path.resolve(root, arg);
  if (arg === '' || !statSync(absolute, { throwIfNoEntry: false })?.isDirectory()) {
    fail(`No such directory: ${arg}`);
  }
  const relative = path.relative(root, realpathSync(absolute)).replaceAll(path.sep, '/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    fail(`Directory is outside the repository: ${arg}`);
  }
  return relative;
}

function gitFiles(args, optional = false) {
  try {
    return execFileSync('git', [...args, '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    if (optional) return [];
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`Unable to determine changed files: ${detail}`);
    process.exit(1);
  }
}

const files = new Set([
  // A local clone may not have origin/main yet; worktree and staged/untracked
  // discovery below remains sufficient for the local changed-file gate.
  ...gitFiles(['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD'], true),
  ...gitFiles(['diff', '--name-only', '--diff-filter=ACMR']),
  ...gitFiles(['diff', '--cached', '--name-only', '--diff-filter=ACMR']),
  ...gitFiles(['ls-files', '--others', '--exclude-standard']),
]);

const selected = [...files]
  .filter((file) => lintable.test(file))
  .filter((file) => !workspace || file === workspace || file.startsWith(`${workspace}/`))
  .sort();

if (selected.length === 0) {
  console.log(
    workspace ? `No changed lintable files under ${workspace}` : 'No changed lintable files',
  );
  process.exit(0);
}

console.log(`Linting ${selected.length} changed file${selected.length === 1 ? '' : 's'} uncached`);
execFileSync('pnpm', ['exec', 'eslint', '--no-cache', ...selected], {
  cwd: root,
  stdio: 'inherit',
});
