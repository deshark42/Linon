#!/usr/bin/env bash
# Publish dist/omp as the generated omp branch. Requires OMP_REMOTE and
# OMP_SOURCE_SHA; OMP_AUTH_TOKEN is optional. The source must still be
# master's tip, and an unchanged tree is a no-op.

set -euo pipefail
export GIT_TERMINAL_PROMPT=0
cd "$(dirname "$0")/.."

BRANCH=omp
SOURCE_REF=refs/heads/master
DIST_DIR=dist/omp

fail() {
	printf 'publish-omp: %s\n' "$*" >&2
	exit 1
}

: "${OMP_REMOTE:?OMP_REMOTE is required}"
: "${OMP_SOURCE_SHA:?OMP_SOURCE_SHA is required}"
for path in package.json LICENSE dist/index.js; do
	if [ ! -f "$DIST_DIR/$path" ] || [ ! -s "$DIST_DIR/$path" ]; then
		fail "missing or empty $DIST_DIR/$path; run bun run build:omp first"
	fi
done

if [ -n "${OMP_AUTH_TOKEN:-}" ]; then
	header="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$OMP_AUTH_TOKEN" | base64 | tr -d '\n')"
	count="${GIT_CONFIG_COUNT:-0}"
	export "GIT_CONFIG_KEY_${count}=http.extraheader"
	export "GIT_CONFIG_VALUE_${count}=$header"
	export GIT_CONFIG_COUNT=$((count + 1))
	unset header OMP_AUTH_TOKEN
fi

scratch_root="${RUNNER_TEMP:-$HOME/tmp/memory/publish-omp}"
mkdir -p "$scratch_root"
workdir="$(mktemp -d "$scratch_root/publish-omp.XXXXXX")"
trap 'rm -rf "$workdir"' EXIT
repo="$workdir/repo.git"
export GIT_INDEX_FILE="$workdir/index"
git init --quiet --bare "$repo"
git --git-dir="$repo" config --local commit.gpgsign false

refs="$(git --git-dir="$repo" ls-remote "$OMP_REMOTE" "$SOURCE_REF" "refs/heads/$BRANCH")"
source_tip="$(printf '%s\n' "$refs" | awk -v ref="$SOURCE_REF" '$2 == ref { print $1 }')"
previous_tip="$(printf '%s\n' "$refs" | awk -v ref="refs/heads/$BRANCH" '$2 == ref { print $1 }')"
[ -n "$source_tip" ] || fail "master not found on the remote"
if [ "$source_tip" != "$OMP_SOURCE_SHA" ]; then
	printf 'publish-omp: master is at %s, not %s; skipping stale publication.\n' "$source_tip" "$OMP_SOURCE_SHA"
	exit 0
fi

parent=""
if [ -n "$previous_tip" ]; then
	git --git-dir="$repo" fetch --quiet --no-tags --depth=1 "$OMP_REMOTE" \
		"refs/heads/$BRANCH:refs/omp/previous"
	parent="$(git --git-dir="$repo" rev-parse refs/omp/previous)"
	[ "$parent" = "$previous_tip" ] || fail "omp advanced while reading the remote"
fi

git -C "$DIST_DIR" --git-dir="$repo" --work-tree=. update-index --add -- \
	package.json LICENSE dist/index.js
tree="$(git --git-dir="$repo" write-tree)"
expected_tree=$'LICENSE\ndist/index.js\npackage.json'
actual_tree="$(git --git-dir="$repo" ls-tree -r --name-only "$tree")"
[ "$actual_tree" = "$expected_tree" ] ||
	fail "generated tree is not exactly package.json, LICENSE, dist/index.js"

if [ -n "$parent" ] && [ "$(git --git-dir="$repo" rev-parse "$parent^{tree}")" = "$tree" ]; then
	printf 'publish-omp: omp already contains these files; nothing to publish.\n'
	exit 0
fi

message="build(omp): publish $OMP_SOURCE_SHA"
export GIT_AUTHOR_NAME='github-actions[bot]'
export GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
if [ -n "$parent" ]; then
	commit="$(git --git-dir="$repo" commit-tree "$tree" -p "$parent" -m "$message")"
else
	commit="$(git --git-dir="$repo" commit-tree "$tree" -m "$message")"
fi

# Re-read immediately before the only write. A concurrent move of master skips.
latest_tip="$(git --git-dir="$repo" ls-remote "$OMP_REMOTE" "$SOURCE_REF" | awk 'NR == 1 { print $1 }')"
[ -n "$latest_tip" ] || fail "master disappeared while publishing"
if [ "$latest_tip" != "$OMP_SOURCE_SHA" ]; then
	printf 'publish-omp: master moved to %s while publishing; skipping stale publication.\n' "$latest_tip"
	exit 0
fi

git --git-dir="$repo" push --quiet "$OMP_REMOTE" "$commit:refs/heads/$BRANCH"
printf 'publish-omp: published %s as %s (%s)\n' "$OMP_SOURCE_SHA" "$BRANCH" "$commit"
