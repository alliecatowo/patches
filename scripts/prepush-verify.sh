#!/usr/bin/env bash
# scripts/prepush-verify.sh — the pre-push gate (see lefthook.yml's `pre-push` comment).
#
# #386: what gets checked is selected from the *committed* delta, `origin/main...HEAD`, never from
# the working tree. In a shared worktree, another agent's uncommitted or untracked files must not
# pull their package into this push. `turbo run --affected` can't express that (it always counts
# uncommitted and untracked files), but a `[from...to]` range filter does; the leading `...` adds
# dependents, as `--affected` did.
#
# Limit: this narrows the *selection* only. The selected tasks and Prettier still read files from
# the working tree, so uncommitted edits inside an affected package can still fail a push.
set -u
cd "$(git rev-parse --show-toplevel)" || exit 1

range='origin/main...HEAD'

changed=()
while IFS= read -r -d '' file; do
  case "$file" in
    *.ts | *.tsx | *.mts | *.cts | *.js | *.mjs | *.cjs | *.json | *.md | *.yml | *.yaml | *.css)
      [ -f "$file" ] && changed+=("$file")
      ;;
  esac
done < <(git diff -z --name-only --diff-filter=ACMRTUXB "$range")

prettier_pid=''
if [ "${#changed[@]}" -gt 0 ]; then
  # The pipeline's status is `head`'s, as it was when this lived inline in lefthook.yml.
  pnpm exec prettier --check --cache --cache-location node_modules/.cache/prettier/.prettiercache \
    "${changed[@]}" 2>&1 | head -n 20 &
  prettier_pid=$!
fi

pnpm exec turbo run typecheck test lint --filter="...[$range]" \
  --continue=dependencies-successful --output-logs=errors-only
turbo_rc=$?

prettier_rc=0
if [ -n "$prettier_pid" ]; then
  wait "$prettier_pid"
  prettier_rc=$?
fi
[ "$turbo_rc" -eq 0 ] && [ "$prettier_rc" -eq 0 ]
