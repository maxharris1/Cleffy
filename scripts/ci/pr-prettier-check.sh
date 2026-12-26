#!/usr/bin/env bash
# Prettier-checks the files a PR changes at their merged paths. On GitHub's
# refs/pull/<N>/merge checkout HEAD^1 is the base tip, so HEAD^1..HEAD names
# files the base renamed at their merged paths; base...head would not.
# Symlinks are skipped: Prettier refuses one named on its command line.
#
#   bash scripts/ci/pr-prettier-check.sh <base-sha> <head-sha>
set -euo pipefail

if git rev-parse -q --verify 'HEAD^2' >/dev/null; then
    range=('HEAD^1' 'HEAD')
else
    range=("$1...$2")
fi

# A file, not a pipe, so a failing git diff stops the script under set -e.
list="$(mktemp)"
trap 'rm -f "$list"' EXIT
git diff -z --name-only --diff-filter=ACMR "${range[@]}" >"$list"

files=()
while IFS= read -r -d '' f; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then
        files+=("$f")
    fi
done <"$list"

if [ "${#files[@]}" -gt 0 ]; then
    printf '%s\0' "${files[@]}" | xargs -0 npx prettier --check --ignore-unknown
fi
