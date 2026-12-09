#!/usr/bin/env bash
# Registers the "homepath" git filter used by .gitattributes.
# Run once per machine after cloning. Filter config lives in .git/config and is not committed.
#   clean  (stage/commit): $HOME/... -> @HOME@/...
#   smudge (checkout):     @HOME@/... -> $HOME/...
set -euo pipefail

repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)

git -C "$repo" config filter.homepath.clean 'sed -e "s|$HOME/|@HOME@/|g"'
git -C "$repo" config filter.homepath.smudge 'sed -e "s|@HOME@/|$HOME/|g"'
git -C "$repo" config filter.homepath.required true

# Re-checkout unmodified filtered files so the working tree has this machine's paths.
git -C "$repo" ls-files -z ':(attr:filter=homepath)' | while IFS= read -r -d '' f; do
  if git -C "$repo" diff --quiet -- "$f"; then
    rm -f "$repo/$f"
    git -C "$repo" checkout -- "$f"
  else
    echo "skipped $f (has local changes)" >&2
  fi
done

echo "homepath filter configured for $repo"
