#!/usr/bin/env bash
# Install the generated package outside the repo and prove a real, isolated omp session loads its six tools.
set -euo pipefail
fail() { printf 'check-omp: %s\n' "$*" >&2; exit 1; }
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
dist="$root/dist/omp"
cli="$root/node_modules/.bin/omp"
[ -x "$cli" ] || fail "missing omp CLI: $cli (run bun install first)"
[ -d "$dist" ] && [ ! -L "$dist" ] || fail "missing generated package: $dist (run bun run build:omp first)"
command -v bun >/dev/null || fail "bun is required"
for file in package.json LICENSE dist/index.js; do
	[ -f "$dist/$file" ] && [ ! -L "$dist/$file" ] || fail "expected regular file: $dist/$file"
done
leftover="$(find "$dist" -mindepth 1 ! -path "$dist/package.json" ! -path "$dist/LICENSE" \
	! -path "$dist/dist" ! -path "$dist/dist/index.js" -print -quit)"
[ -z "$leftover" ] || fail "unexpected artifact path: $leftover"
[ -z "$(find "$dist" -type l -print -quit)" ] || fail "artifact contains a symlink"
cmp -s "$root/LICENSE" "$dist/LICENSE" || fail "artifact LICENSE differs from $root/LICENSE"
base="${RUNNER_TEMP:-$HOME/tmp/memory}"
mkdir -p -- "$base" || fail "cannot create $base"
base="$(cd -- "$base" && pwd -P)" || fail "cannot enter $base"
work="$(mktemp -d "$base/check-omp.XXXXXX")" || fail "cannot create a directory under $base"
cleanup() { [ -z "${work:-}" ] || rm -rf -- "$work"; }
trap cleanup EXIT
trap 'cleanup; exit 130' HUP INT TERM
case "$work/" in "$root"/*) fail "temporary directory is inside the repository" ;; esac
home="$work/home"; run="$home/run"; pkg="$home/pkg"; tmp="$work/tmp"
mkdir -p -- "$run" "$tmp"
cp -a -- "$dist" "$pkg"
path="$(dirname -- "$(command -v bun)"):$PATH"
run_omp() {
	env -i HOME="$home" PI_CODING_AGENT_DIR="$home/agent" TMPDIR="$tmp" PATH="$path" NO_COLOR=1 "$cli" "$@"
}
env -i HOME="$home" TMPDIR="$tmp" PATH="$path" PKG="$pkg/package.json" bun -e '
const { strict: assert } = await import("node:assert");
const pkg = await Bun.file(process.env.PKG).json();
assert.equal(pkg.name, "omp-linon");
assert.equal(pkg.private, true);
assert.equal(pkg.type, "module");
assert.equal(pkg.main, "./dist/index.js");
assert.deepEqual(pkg.omp?.extensions, ["./dist/index.js"]);
for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "scripts", "workspaces"]) {
	assert.ok(!(key in pkg), `${key} must not be present`);
}
'

(cd -- "$home" && run_omp plugin install ./pkg)
tools=(ctx_note ctx_revise ctx_zoom ctx_search ctx_status ctx_rebuild)
args=(); for tool in "${tools[@]}"; do args+=(--tool "$tool"); done
(cd -- "$run" && run_omp render-system --tool-prompts "${args[@]}") >"$work/prompts.txt" ||
	fail "render-system could not load all six context tools"
for tool in "${tools[@]}"; do
	grep -Fqx -- "# Tool: $tool" "$work/prompts.txt" || fail "missing prompt for $tool"
done
printf 'check-omp: omp-linon loaded in isolation; six context tools rendered\n'
