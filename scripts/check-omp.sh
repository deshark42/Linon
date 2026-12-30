#!/usr/bin/env bash
# Pack the generated package, verify the exact tarball npm will publish, and prove a
# real, isolated omp session loads its six tools from that tarball.
set -euo pipefail
fail() { printf 'check-omp: %s\n' "$*" >&2; exit 1; }
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
artifact="$root/dist/omp-linon.tgz"
dist="$root/dist/omp"
cli="$root/node_modules/.bin/omp"
[ -d "$root/dist" ] && [ ! -L "$root/dist" ] || fail "missing distribution directory: $root/dist"
rm -f -- "$artifact" || fail "cannot remove stale artifact: $artifact"
[ ! -e "$artifact" ] && [ ! -L "$artifact" ] || fail "stale artifact is not a regular file: $artifact"
[ -x "$cli" ] || fail "missing omp CLI: $cli (run bun install first)"
[ -d "$dist" ] && [ ! -L "$dist" ] || fail "missing generated package: $dist (run bun run build:omp first)"
command -v bun >/dev/null || fail "bun is required"
command -v node >/dev/null || fail "node is required"
command -v npm >/dev/null || fail "npm is required"
[ -d "$dist/dist" ] && [ ! -L "$dist/dist" ] || fail "expected directory: $dist/dist"
for file in package.json README.md LICENSE dist/index.js; do
	[ -f "$dist/$file" ] && [ ! -L "$dist/$file" ] || fail "expected regular file: $dist/$file"
done
leftover="$(find "$dist" -mindepth 1 ! -path "$dist/package.json" ! -path "$dist/README.md" \
	! -path "$dist/LICENSE" ! -path "$dist/dist" ! -path "$dist/dist/index.js" -print -quit)"
[ -z "$leftover" ] || fail "unexpected artifact path: $leftover"
base="${RUNNER_TEMP:-$HOME/tmp/Linon/check-omp}"
mkdir -p -- "$base" || fail "cannot create $base"
base="$(cd -- "$base" && pwd -P)" || fail "cannot enter $base"
work="$(mktemp -d "$base/check-omp.XXXXXX")" || fail "cannot create a directory under $base"
cleanup() { [ -z "${work:-}" ] || rm -rf -- "$work"; }
trap cleanup EXIT
trap 'cleanup; exit 130' HUP INT TERM
case "$work/" in "$root"/*) fail "temporary directory is inside the repository" ;; esac
home="$work/home"; run="$home/run"; extract="$work/extract"; tmp="$work/tmp"
mkdir -p -- "$run" "$tmp" "$extract"
path="$(dirname -- "$(command -v bun)"):$(dirname -- "$(command -v node)"):$(dirname -- "$(command -v npm)"):$PATH"

(cd -- "$dist" && env -i HOME="$home" TMPDIR="$tmp" PATH="$path" npm pack --ignore-scripts --pack-destination "$work" >/dev/null) ||
	fail "npm pack failed"
shopt -s nullglob
tarballs=("$work"/*.tgz)
shopt -u nullglob
[ "${#tarballs[@]}" -eq 1 ] || fail "expected exactly one tarball, found ${#tarballs[@]}"
tarball="${tarballs[0]}"
[ -f "$tarball" ] && [ ! -L "$tarball" ] || fail "expected regular tarball: $tarball"

verbose="$(tar -tvf "$tarball")" # verbose entries end with the archived path in GNU and bsdtar output
[ -z "$(printf '%s\n' "$verbose" | awk '$1 !~ /^-/')" ] || fail "tarball contains entries other than regular files"
expected="$(printf '%s\n' package/LICENSE package/README.md package/package.json package/dist/index.js | LC_ALL=C sort)"
actual="$(printf '%s\n' "$verbose" | awk '{print $NF}' | LC_ALL=C sort)"
[ "$expected" = "$actual" ] || {
	printf 'check-omp: unexpected tarball contents:\n%s\n' "$actual" >&2
	exit 1
}

tar -xzf "$tarball" -C "$extract" || fail "cannot extract $tarball"
pkg="$extract/package"
[ -d "$pkg" ] || fail "tarball is missing package/"

env -i HOME="$home" TMPDIR="$tmp" PATH="$path" SRC="$root/packages/omp/package.json" PKG="$pkg/package.json" bun -e '
const { strict: assert } = await import("node:assert");
const pkg = await Bun.file(process.env.PKG).json();
const source = await Bun.file(process.env.SRC).json();
assert.equal(pkg.name, "omp-linon", "unexpected package name");
assert.equal(pkg.version, source.version, "unexpected package version");
assert.equal(pkg.type, "module");
assert.equal(pkg.main, "./dist/index.js");
assert.deepEqual(pkg.omp?.extensions, ["./dist/index.js"]);
assert.ok(typeof pkg.description === "string" && pkg.description.trim(), "missing description");
assert.ok(typeof pkg.license === "string" && pkg.license.trim(), "missing license");
for (const key of ["private", "dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "scripts", "workspaces"]) {
	assert.ok(!(key in pkg), `${key} must not be present`);
}
assert.equal(pkg.repository?.url, "git+https://github.com/deshark42/Linon.git", "unexpected repository URL");
'
cmp -s "$root/README.md" "$pkg/README.md" || fail "tarball README differs from $root/README.md"
cmp -s "$root/LICENSE" "$pkg/LICENSE" || fail "tarball LICENSE differs from $root/LICENSE"
[ -s "$pkg/dist/index.js" ] || fail "tarball entrypoint is empty: package/dist/index.js"

run_omp() {
	env -i HOME="$home" PI_CODING_AGENT_DIR="$home/agent" TMPDIR="$tmp" PATH="$path" NO_COLOR=1 "$cli" "$@"
}
(cd -- "$extract" && run_omp plugin install ./package)
tools=(ctx_note ctx_revise ctx_zoom ctx_search ctx_status ctx_rebuild)
args=(); for tool in "${tools[@]}"; do args+=(--tool "$tool"); done
(cd -- "$run" && run_omp render-system --tool-prompts "${args[@]}") >"$work/prompts.txt" ||
	fail "render-system could not load all six context tools"
for tool in "${tools[@]}"; do
	grep -Fqx -- "# Tool: $tool" "$work/prompts.txt" || fail "missing prompt for $tool"
done
mv -- "$tarball" "$artifact" || fail "cannot export $artifact"
printf 'check-omp: verified omp-linon tarball; six context tools rendered; exported %s\n' "$artifact"
