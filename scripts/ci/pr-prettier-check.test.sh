#!/usr/bin/env bash
# pr-prettier-check.sh against throwaway repos: a failing git diff fails the
# check, a file dev renamed is checked at its merged path, symlinks are never
# handed to Prettier, and a badly formatted file still fails. A stub `npx`
# logs Prettier's arguments and runs the repo's real Prettier.
#
#   bash scripts/ci/pr-prettier-check.test.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
check="$root/scripts/ci/pr-prettier-check.sh"
prettier="$root/node_modules/.bin/prettier"

scratch="$(mktemp -d "${TMPDIR:-/tmp}/pr-prettier-check.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

mkdir "$scratch/bin"
cat >"$scratch/bin/npx" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\${@:2}" >>"$scratch/prettier.log"
exec "$prettier" "\${@:2}"
EOF
chmod +x "$scratch/bin/npx"
export PATH="$scratch/bin:$PATH"

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

failures=0
fail() {
    echo "FAIL: $1"
    failures=$((failures + 1))
}
pass() { echo "ok: $1"; }

new_repo() {
    repo="$scratch/$1"
    git init -q -b dev "$repo"
    cd "$repo"
    echo 'export const a = 1;' >a.ts
    git add . && git commit -qm base
    base="$(git rev-parse HEAD)"
    git checkout -qb pr
    : >"$scratch/prettier.log"
}

run_check() {
    set +e
    bash "$check" "$@" >"$scratch/out.log" 2>&1
    rc=$?
    set -e
}

new_repo pipefail
echo 'export const a = 2;' >a.ts
git commit -qam edit
run_check deadbeef "$(git rev-parse HEAD)"
if [ "$rc" -ne 0 ] && [ ! -s "$scratch/prettier.log" ]; then
    pass "a failing git diff fails the check (rc=$rc) before Prettier runs"
else
    fail "a failing git diff gave rc=$rc; Prettier log: $(cat "$scratch/prettier.log")"
fi

new_repo rename
echo 'export const a = 2;' >a.ts
git commit -qam 'PR edits a.ts'
head="$(git rev-parse HEAD)"
git checkout -q dev
git mv a.ts c.ts
git commit -qm 'dev renames a.ts to c.ts'
git checkout -q --detach dev
git merge -q --no-edit "$head"
run_check "$base" "$head"
if [ "$rc" -eq 0 ] && grep -qx c.ts "$scratch/prettier.log" && ! grep -qx a.ts "$scratch/prettier.log"; then
    pass "on a merge checkout the renamed file is checked at c.ts"
else
    fail "rename merge gave rc=$rc; Prettier log: $(cat "$scratch/prettier.log"); output: $(cat "$scratch/out.log")"
fi

new_repo symlink
ln -s a.ts link.ts
git add link.ts && git commit -qm 'PR adds a symlink'
head="$(git rev-parse HEAD)"
set +e
"$prettier" --check --ignore-unknown link.ts >/dev/null 2>&1
control=$?
set -e
[ "$control" -ne 0 ] || fail "control: Prettier passed on a symlink"
run_check "$base" "$head"
if [ "$rc" -eq 0 ] && ! grep -qx link.ts "$scratch/prettier.log"; then
    pass "the symlink is not handed to Prettier"
else
    fail "symlink gave rc=$rc; Prettier log: $(cat "$scratch/prettier.log"); output: $(cat "$scratch/out.log")"
fi

new_repo unformatted
echo 'export const a   =   2' >a.ts
git commit -qam 'PR breaks formatting'
run_check "$base" "$(git rev-parse HEAD)"
if [ "$rc" -ne 0 ] && grep -qx a.ts "$scratch/prettier.log"; then
    pass "a badly formatted file fails the check"
else
    fail "unformatted file gave rc=$rc; output: $(cat "$scratch/out.log")"
fi

[ "$failures" -eq 0 ] || exit 1
