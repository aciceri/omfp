#!/bin/sh
# ENV-073: installs omfp @VERSION@, the release's `install.sh`:
#
#   curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh
#
# It downloads the release's package for this machine with curl, checks it against the release's SHA256SUMS and
# installs it; run again (this version's or a later one's), it replaces the installed omfp.
#
# - Linux x86_64: `omfp-<version>-linux-x86_64.tar.gz` (the daemon and the web UI, no desktop window) into
#   ~/.local/lib/omfp, with the commands `omfp` and `omfp-daemon` linked into ~/.local/bin (`OMFP_PREFIX` names
#   another prefix than ~/.local).
# - macOS on Apple silicon: `omfp-<version>-macos-arm64.zip`, whose `omfp.app` goes to /Applications when it is
#   writable, else ~/Applications (`OMFP_APPLICATIONS` names another folder), its quarantine attribute cleared (the app
#   is not notarized), and its `omfp` command linked into ~/.local/bin.
#
# It refuses while that omfp runs, and when it cannot tell. `OMFP_RELEASE_URL` replaces the release's download URL and
# `OMFP_PROC` the process folder /proc (tests). `package-linux.sh`
# writes it with the version. POSIX sh, ASCII only: in a single-byte locale a shell would take the bytes of a
# non-ASCII character after `$version` as part of the variable's name.
set -eu

version=@VERSION@
base=${OMFP_RELEASE_URL:-https://github.com/aciceri/omfp/releases/download/v$version}
prefix=${OMFP_PREFIX:-$HOME/.local}
proc=${OMFP_PROC:-/proc}

die() {
    echo "omfp install: $*" >&2
    exit 1
}

# Whether a process runs with `$1` in its command line (Linux). A few greps read every process's command line (a tr
# and a grep per process took seconds on a busy machine): printf, built in, hands the list to xargs, which splits it
# to fit the arguments' limit. This shell lists the processes before any grep starts, so a grep's own command line,
# which holds `$1`, is not in the list. A grep finding nothing in a batch makes xargs answer 123; any other failure
# (xargs failing to run grep, no xargs at all) or no readable process folder leaves the question open, and the
# install stops.
running_from() {
    pattern=$1
    set -- "$proc"/[0-9]*/cmdline
    # No process at all (the pattern stays as written): no readable process folder.
    [ -r "$1" ] || die "cannot tell whether omfp runs (no processes in $proc): stop it if it does, then run this again"
    status=0
    found=$(printf '%s\n' "$@" | xargs grep -lsF -- "$pattern") || status=$?
    case $status in
        0 | 123) ;;
        *) die "cannot tell whether omfp runs (xargs grep: $status): stop it if it does, then run this again" ;;
    esac
    printf '%s\n' "$found" | grep -v "^$proc/$$/cmdline\$" | grep -q .
}

sha256() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum "$1" | awk '{ print $1 }'
    else
        shasum -a 256 "$1" | awk '{ print $1 }'
    fi
}

# Downloads the release's file `$1` into the temporary directory and checks it against SHA256SUMS.
download() {
    echo "Downloading $1..."
    curl -fSL --progress-bar -o "$tmp/$1" "$base/$1" || die "cannot download $base/$1"
    curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || die "cannot download $base/SHA256SUMS"
    expected=$(awk -v file="$1" '$2 == file || $2 == "*" file { print $1 }' "$tmp/SHA256SUMS")
    [ -n "$expected" ] || die "$1 is not in the release's SHA256SUMS"
    [ "$(sha256 "$tmp/$1")" = "$expected" ] || die "$1 does not match the release's SHA256SUMS"
}

# Links the command `$1` into the prefix's bin.
link_command() {
    mkdir -p "$prefix/bin"
    ln -sfn "$2" "$prefix/bin/$1"
}

path_note() {
    case ":$PATH:" in
        *":$prefix/bin:"*) ;;
        *) echo "Add $prefix/bin to your PATH to run omfp." ;;
    esac
}

command -v curl > /dev/null 2>&1 || die "curl is needed"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        name="omfp-$version-linux-x86_64"
        lib="$prefix/lib/omfp"
        # Its launchers name their folder as `pwd -P` does: a prefix with a trailing slash or a link names it otherwise.
        if [ -d "$lib" ] && running_from "$(cd "$lib" && pwd -P)/"; then
            die "omfp from $lib is running: stop it (its tray's Quit, or the omfp daemon service), then run this again"
        fi
        download "$name.tar.gz"
        mkdir "$tmp/unpacked"
        tar -xzf "$tmp/$name.tar.gz" -C "$tmp/unpacked"
        [ -x "$tmp/unpacked/$name/bin/omfp" ] || die "no $name/bin/omfp in $name.tar.gz"
        mkdir -p "$prefix/lib"
        rm -rf "$lib.new"
        mv "$tmp/unpacked/$name" "$lib.new"
        rm -rf "$lib"
        mv "$lib.new" "$lib"
        link_command omfp "$lib/bin/omfp"
        link_command omfp-daemon "$lib/bin/omfp-daemon"
        echo "omfp $version is in $lib: run \`omfp daemon\` and open the URL it prints."
        path_note
        ;;
    Darwin/arm64)
        name="omfp-$version-macos-arm64"
        if [ -n "${OMFP_APPLICATIONS:-}" ]; then
            dest=$OMFP_APPLICATIONS
        elif [ -w /Applications ]; then
            dest=/Applications
        else
            dest=$HOME/Applications
        fi
        mkdir -p "$dest" || die "cannot create $dest"
        [ -w "$dest" ] || die "cannot write to $dest: run it again with OMFP_APPLICATIONS=~/Applications"
        if pgrep -f "$dest/omfp.app/Contents/" > /dev/null 2>&1; then
            die "omfp is running: quit it (its windows and its daemon), then run this again"
        fi
        download "$name.zip"
        ditto -x -k "$tmp/$name.zip" "$tmp/unpacked"
        [ -d "$tmp/unpacked/omfp.app" ] || die "no omfp.app in $name.zip"
        rm -rf "$dest/omfp.app"
        ditto "$tmp/unpacked/omfp.app" "$dest/omfp.app"
        # A browser's download is quarantined and macOS refuses the unnotarized app; curl's is not, but a copy may be.
        xattr -dr com.apple.quarantine "$dest/omfp.app" 2> /dev/null || true
        link_command omfp "$dest/omfp.app/Contents/Resources/omfp/bin/omfp"
        echo "omfp $version is in $dest: open it from Launchpad or Spotlight, or run \`omfp desktop\`."
        path_note
        ;;
    *)
        die "no omfp package for $(uname -s) $(uname -m): see https://github.com/aciceri/omfp/releases/tag/v$version or install it with Nix"
        ;;
esac
