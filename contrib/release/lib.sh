# shellcheck shell=bash
# Shared by the package scripts of contrib/release (ENV-071); sourced, inside the dev shell. Every package holds the
# same portable tree of omfp (`stage_omfp`), the one the Nix package `omfp-headless` installs, without a Nix store:
#
#   bin/omfp, bin/omfp-daemon   POSIX sh launchers (contrib/release/bin): the `omfp` command and the daemon
#   bun                         Bun, the dev shell's version (the flake's nixpkgs `bun.src`, upstream's build)
#   ui/                         ui/package.json, the daemon's packages and ui/node_modules (bun install, offline)
#   web/                        the release web bundle (`just build-web`)
#   tools/                      fd, rg and ast-grep (contrib/release/assets.sha256), first on the daemon's PATH
#   LICENSE
#
# and the packages with the desktop shell add Electron (`fetch_electron`) with the bootstrap app of
# contrib/release/electron-app.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cache="$root/target/release-cache"

die() {
    echo "error: $*" >&2
    exit 1
}

# The workspace version (ui/package.json); with OMFP_RELEASE_TAG set (the release workflow on a tag), the tag must be
# `v<version>` (ENV-071), so `omfp --version`, the packages' names and the release agree.
release_version() {
    local version
    version=$(jq -r .version "$root/ui/package.json")
    if [[ -n ${OMFP_RELEASE_TAG:-} && $OMFP_RELEASE_TAG != "v$version" ]]; then
        die "the tag $OMFP_RELEASE_TAG is not v$version, the workspace version (ui/package.json)"
    fi
    echo "$version"
}

# `$1` as an absolute path, created as a directory.
out_dir() {
    mkdir -p "$1"
    (cd "$1" && pwd)
}

sha256() {
    if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'
}

# Downloads `$1` (an http(s) URL) to the file `$3` unless the cache (target/release-cache) has it, checked against the
# SHA-256 `$2`.
fetch() {
    local url=$1 sum=$2 dest=$3 file
    file="$cache/$sum/$(basename "$url")"
    if [[ ! -f $file || $(sha256 "$file") != "$sum" ]]; then
        mkdir -p "$(dirname "$file")"
        curl -fsSL --retry 3 -o "$file.part" "$url"
        [[ $(sha256 "$file.part") == "$sum" ]] || die "$url does not match its pinned SHA-256 $sum"
        mv "$file.part" "$file"
    fi
    cp "$file" "$dest"
}

# The asset `$1` of contrib/release/assets.sha256 into the file `$2`.
fetch_asset() {
    local line url sum
    line=$(grep -E "^$1 " "$root/contrib/release/assets.sha256") || die "contrib/release/assets.sha256 has no $1"
    read -r _ url sum <<< "$line"
    fetch "$url" "$sum" "$2"
}

# `linux-x86_64` or `macos-arm64`, the platform this runs on; anything else fails.
platform() {
    case "$(uname -s)/$(uname -m)" in
        Linux/x86_64) echo linux-x86_64 ;;
        Darwin/arm64) echo macos-arm64 ;;
        *) die "the release packages build on x86_64 Linux or an arm64 Mac, not $(uname -s) $(uname -m)" ;;
    esac
}

# Unpacks the zip `$1` into the directory `$2` (on macOS with ditto, which keeps the frameworks' links and modes).
unzip_to() {
    mkdir -p "$2"
    if [[ $(uname -s) == Darwin ]]; then /usr/bin/ditto -x -k "$1" "$2"; else unzip -q "$1" -d "$2"; fi
}

# The release web bundle (`just build-web`) into the absolute directory `$1`.
build_web() {
    just --justfile "$root/justfile" build-web "$1"
}

# fd, rg and ast-grep of `$2` (a platform) into the directory `$1`.
fetch_tools() {
    local dir=$1 platform=$2 tmp
    tmp=$(mktemp -d)
    mkdir -p "$dir"
    fetch_asset "fd-$platform" "$tmp/fd.tar.gz"
    fetch_asset "rg-$platform" "$tmp/rg.tar.gz"
    fetch_asset "ast-grep-$platform" "$tmp/ast-grep.zip"
    tar -xzf "$tmp/fd.tar.gz" -C "$tmp"
    tar -xzf "$tmp/rg.tar.gz" -C "$tmp"
    unzip_to "$tmp/ast-grep.zip" "$tmp/ast-grep"
    install -m 0755 "$tmp"/fd-*/fd "$dir/fd"
    install -m 0755 "$tmp"/ripgrep-*/rg "$dir/rg"
    install -m 0755 "$tmp/ast-grep/ast-grep" "$dir/ast-grep"
    rm -rf "$tmp"
}

# Bun into the file `$1`: upstream's release build the flake's nixpkgs packages (`bun.src`, its hash pinned there), at
# the dev shell's version.
fetch_bun() {
    local zip tmp nixpkgs_version
    nixpkgs_version=$(nix eval --raw --inputs-from "$root" nixpkgs#bun.version)
    [[ $nixpkgs_version == "$(bun --version)" ]] ||
        die "the flake's nixpkgs has Bun $nixpkgs_version, the dev shell runs $(bun --version)"
    zip=$(nix build --no-link --print-out-paths --inputs-from "$root" nixpkgs#bun.src)
    tmp=$(mktemp -d)
    unzip_to "$zip" "$tmp"
    install -m 0755 "$tmp"/bun-*/bun "$1"
    rm -rf "$tmp"
}

# Electron, the version ui/packages/desktop/package.json pins, as upstream's release zip for `$2` (a platform) checked
# against the checksums.json of the npm package `electron` that ui/bun.lock locks, unpacked into the directory `$1`.
# `$3` (optional): the directory of ui/ whose node_modules holds that npm package (default: the repository's).
fetch_electron() {
    local dir=$1 platform=$2 ui=${3:-$root/ui} npm version pinned asset sum tmp
    npm="$ui/packages/desktop/node_modules/electron"
    [[ -f $npm/checksums.json ]] || die "no $npm: run \`just ui-install\`"
    version=$(jq -r .version "$npm/package.json")
    pinned=$(jq -r .devDependencies.electron "$root/ui/packages/desktop/package.json")
    [[ $version == "$pinned" ]] || die "node_modules has Electron $version, ui/packages/desktop/package.json pins $pinned"
    case $platform in
        linux-x86_64) asset="electron-v$version-linux-x64.zip" ;;
        macos-arm64) asset="electron-v$version-darwin-arm64.zip" ;;
        *) die "no Electron for $platform" ;;
    esac
    sum=$(jq -r --arg asset "$asset" '.[$asset] // empty' "$npm/checksums.json")
    [[ -n $sum ]] || die "the npm package electron $version has no checksum of $asset"
    tmp=$(mktemp -d)
    fetch "https://github.com/electron/electron/releases/download/v$version/$asset" "$sum" "$tmp/$asset"
    unzip_to "$tmp/$asset" "$dir"
    rm -rf "$tmp"
}

# The bootstrap app (contrib/release/electron-app) into the Electron `resources/app` directory `$1`, with the version.
electron_app() {
    local version
    version=$(release_version)
    mkdir -p "$1"
    sed "s/@VERSION@/$version/g" "$root/contrib/release/electron-app/package.json" > "$1/package.json"
    cp "$root/contrib/release/electron-app/main.mjs" "$1/main.mjs"
}

# The packages the daemon and the `omfp` command run (as nix/daemon.nix installs them).
OMFP_PACKAGES=(daemon browser flavor otel core protocol client kit app desktop)

# The portable tree of omfp (see the top of this file) into the new directory `$1`, for `$2` (a platform, the one
# this runs on). The ui/ sources are the repository's tracked files (as they are in the working tree), installed
# afresh from the dev shell's offline Bun cache (`OMFP_BUN_CACHE`, as `just ui-install` does).
stage_omfp() {
    local dir=$1 platform=$2 src package
    [[ $platform == "$(platform)" ]] || die "the tree for $platform builds on $platform only (node_modules)"
    src=$(mktemp -d)
    git -C "$root" ls-files -z ui | (cd "$root" && tar --null -T - -cf -) | tar -xf - -C "$src"
    (cd "$src/ui" && BUN_INSTALL_CACHE_DIR="${OMFP_BUN_CACHE:?run inside the dev shell (nix develop)}" \
        bun install --frozen-lockfile --offline > /dev/null)
    mkdir -p "$dir/ui/packages" "$dir/bin"
    cp -a "$src/ui/package.json" "$src/ui/node_modules" "$dir/ui/"
    for package in "${OMFP_PACKAGES[@]}"; do
        cp -a "$src/ui/packages/$package" "$dir/ui/packages/"
    done
    # Tests and the dev bundle are not run; the desktop package's own node_modules holds Electron's type declarations.
    rm -rf "$dir/ui/packages/"*/test "$dir/ui/packages/app/dist" "$dir/ui/packages/desktop/node_modules"
    install -m 0755 "$root/contrib/release/bin/omfp" "$root/contrib/release/bin/omfp-daemon" "$dir/bin/"
    fetch_bun "$dir/bun"
    fetch_tools "$dir/tools" "$platform"
    build_web "$dir/web"
    cp "$root/LICENSE" "$dir/LICENSE"
    # The Bun cache's files are read-only, and so are the copies the web bundle takes of some (KaTeX's licence and
    # fonts): an update (`rm -rf`) and `xattr -dr` on macOS need the whole tree writable.
    chmod -R u+w "$dir"
    # What the desktop packages need: the Electron checksums of this install's npm package `electron`.
    STAGE_UI="$src/ui"
}

# Removes the sources stage_omfp installed from.
unstage_omfp() {
    if [[ -n ${STAGE_UI:-} ]]; then
        chmod -R u+w "$(dirname "$STAGE_UI")"
        rm -rf "$(dirname "$STAGE_UI")"
    fi
}
