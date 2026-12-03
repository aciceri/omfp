#!/bin/sh
# ENV-060, ENV-070: installs omfp @VERSION@ on macOS (Apple silicon), the release's `install.sh`:
#
#   curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh
#
# It downloads the release's `omfp-<version>-macos-arm64.zip` with curl, checks it against the release's SHA256SUMS
# and puts `omfp.app` in /Applications (`OMFP_APPLICATIONS` names another folder, e.g. ~/Applications). A browser marks
# what it downloads with `com.apple.quarantine`, and macOS then refuses the unnotarized app until the user allows it in
# System Settings; curl marks nothing, so the app opens at once. `package-macos.sh` writes it with the version.
set -eu

version=@VERSION@
base="https://github.com/aciceri/omfp/releases/download/v$version"
zip="omfp-$version-macos-arm64.zip"
dest=${OMFP_APPLICATIONS:-/Applications}

die() {
    echo "omfp install: $*" >&2
    exit 1
}

if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
    die "this installs the macOS app (Apple silicon); for Linux see https://github.com/aciceri/omfp/releases/tag/v$version"
fi
[ -d "$dest" ] && [ -w "$dest" ] || die "cannot write to $dest: run it again with OMFP_APPLICATIONS=~/Applications"
if pgrep -f "^$dest/omfp.app/Contents/MacOS/" > /dev/null 2>&1; then
    die "omfp is running: close its windows and stop its daemon (pkill -f '$dest/omfp.app/Contents/MacOS/'), then run this again"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# ASCII only: in a single-byte locale a shell takes the bytes of `…` after `$version` as part of the variable's name.
echo "Downloading omfp ${version}..."
curl -fSL --progress-bar -o "$tmp/$zip" "$base/$zip"
curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
expected=$(awk -v file="$zip" '$2 == file || $2 == "*" file { print $1 }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || die "$zip is not in the release's SHA256SUMS"
actual=$(shasum -a 256 "$tmp/$zip" | awk '{ print $1 }')
[ "$actual" = "$expected" ] || die "$zip does not match the release's SHA256SUMS"

/usr/bin/ditto -x -k "$tmp/$zip" "$tmp/unpacked"
[ -d "$tmp/unpacked/omfp.app" ] || die "no omfp.app in $zip"
rm -rf "$dest/omfp.app"
/usr/bin/ditto "$tmp/unpacked/omfp.app" "$dest/omfp.app"
echo "omfp $version is in $dest: open it from Launchpad or Spotlight."
