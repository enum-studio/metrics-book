#!/usr/bin/env bash
# Write the files this pull request or push changed, among the pathspecs given,
# NUL-separated to $RUNNER_TEMP/changed.z, and any=true or any=false to
# $GITHUB_OUTPUT. The jobs of ci.yml that check only changed files call it. A
# deleted file sets any=true, because it can break the types of another, but it
# is not in the list: there is nothing left to read.
#
# On a pull request the checkout is the merge commit, whose first parent is the
# base branch's tip, so HEAD^1..HEAD is the change against the merge base. A
# push to main may carry several commits, so it diffs from the commit before the
# push; when that commit cannot be fetched (a new branch, a force push), every
# matching file counts. A checkout of depth 2 is enough for both.
set -euo pipefail

changed=true
if [ "$EVENT" != push ]; then
  range=(HEAD^1 HEAD)
elif [[ "$BEFORE" =~ ^[0-9a-f]{40}$ ]] && [[ "$BEFORE" != 0000000000000000000000000000000000000000 ]] &&
  git -c protocol.version=2 fetch --quiet --no-tags --depth=1 origin "$BEFORE"; then
  range=("$BEFORE" HEAD)
else
  range=()
fi
if [ "${#range[@]}" -eq 0 ]; then
  git ls-files -z -- "$@" > "$RUNNER_TEMP/changed.z"
else
  git diff -z --name-only --diff-filter=d "${range[@]}" -- "$@" > "$RUNNER_TEMP/changed.z"
  if git diff --quiet "${range[@]}" -- "$@"; then changed=false; fi
fi
echo "any=$changed" >> "$GITHUB_OUTPUT"
