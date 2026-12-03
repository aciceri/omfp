# Shared by the release scripts (ENV-060); sourced, inside the dev shell.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cache="$root/target/release-cache"

die() {
    echo "error: $*" >&2
    exit 1
}

# The workspace version; with OMFP_RELEASE_TAG set (the release workflow on a tag), the tag must be `v<version>`
# (ENV-060), so the binary's `--version`, the Info.plist and the release agree.
release_version() {
    local version
    version=$(cargo metadata --no-deps --format-version 1 --manifest-path "$root/Cargo.toml" |
        jq -r '.packages[] | select(.name == "omfp") | .version')
    if [[ -n ${OMFP_RELEASE_TAG:-} && $OMFP_RELEASE_TAG != "v$version" ]]; then
        die "the tag $OMFP_RELEASE_TAG is not v$version, the workspace version (Cargo.toml)"
    fi
    echo "$version"
}

# The release build of the desktop shell (the `omfp` crate) into target/package (apart from the dev builds):
# optimized, stripped, std's source paths (the toolchain's store path) remapped; `$1` is the cargo command (`build`),
# extra cargo arguments follow.
build_omfp() {
    local command=$1 sysroot
    shift
    sysroot=$(rustc --print sysroot)
    RUSTFLAGS="--remap-path-prefix=$sysroot=/rustc" CARGO_PROFILE_RELEASE_STRIP=symbols \
        cargo "$command" --manifest-path "$root/Cargo.toml" --release --locked -p omfp \
        --target-dir "$root/target/package" "$@"
}

# Bun's official build `$1` (e.g. bun-linux-x64) of the dev shell's Bun version, from github.com/oven-sh/bun, checked
# against contrib/release/bun.sha256, installed as the executable `$2`: the runtime of the daemon outside Nix (the
# dev shell's Bun is linked against the Nix store). Downloads are kept in target/release-cache.
fetch_bun() {
    local asset=$1 dest=$2 tag line sha file
    tag="bun-v$(bun --version)"
    line=$(grep -E "^$tag $asset [0-9a-f]{64}\$" "$root/contrib/release/bun.sha256") ||
        die "contrib/release/bun.sha256 has no hash of $asset $tag: add it with the dev shell's Bun version"
    sha=${line##* }
    file="$cache/$tag/$asset.zip"
    if [[ ! -f $file ]] || ! echo "$sha  $file" | sha256sum --check --status; then
        mkdir -p "$cache/$tag"
        curl -fsSL --retry 3 -o "$file.part" "https://github.com/oven-sh/bun/releases/download/$tag/$asset.zip"
        echo "$sha  $file.part" | sha256sum --check --status || die "$asset $tag does not match its pinned sha256"
        mv "$file.part" "$file"
    fi
    rm -rf "$cache/$tag/$asset"
    unzip -q -o "$file" -d "$cache/$tag"
    install -m 0755 "$cache/$tag/$asset/bun" "$dest"
}

# The TypeScript daemon's sources with their dependencies (D-25) in the directory `$1`: ui/ without its build output,
# installed offline from the dev shell's Bun cache exactly as ui/bun.lock says, copies rather than links, so `$1`
# moves anywhere; the packages the daemon does not run are left out.
stage_daemon() {
    local dest=$1
    mkdir -p "$dest/ui"
    (cd "$root/ui" && tar --exclude=node_modules --exclude=dist -cf - .) | (cd "$dest/ui" && tar -xf -)
    (cd "$dest/ui" && BUN_INSTALL_CACHE_DIR="${OMFP_BUN_CACHE:?run inside the dev shell (nix develop)}" \
        bun install --frozen-lockfile --offline --backend=copyfile > /dev/null)
    rm -rf "$dest/ui/test" "$dest/ui/packages/site" "$dest/ui/packages/e2e" "$dest/ui/packages/devtools" \
        "$dest/ui/packages/"*/test
    chmod -R u+w "$dest/ui"
}

# The daemon's launcher `$1`: Bun at `$2`, the staged sources (stage_daemon) at `$3` and the web bundle at `$4`, each
# relative to the launcher's own directory; `omfp desktop` and `omfp daemon` run it as `omfp-daemon` beside `omfp`.
write_launcher() {
    local launcher=$1 bun=$2 sources=$3 web=$4
    cat > "$launcher" <<EOF
#!/bin/sh
# omfp's TypeScript daemon (D-25): Bun running its sources, serving the web bundle unless a later --web names another.
here=\$(cd "\$(dirname "\$0")" && pwd)
exec "\$here/$bun" "\$here/$sources/ui/packages/daemon/src/main.ts" --web "\$here/$web" "\$@"
EOF
    chmod 0755 "$launcher"
}

# The release web bundle (`just build-web`) into the absolute directory `$1`.
build_web() {
    just --justfile "$root/justfile" build-web "$1"
}

# `$1` as an absolute path, created as a directory.
out_dir() {
    mkdir -p "$1"
    (cd "$1" && pwd)
}
