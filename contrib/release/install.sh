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
# It refuses while that omfp runs. `OMFP_RELEASE_URL` replaces the release's download URL (tests). `package-linux.sh`
# writes it with the version. POSIX sh, ASCII only: in a single-byte locale a shell would take the bytes of a
# non-ASCII character after `$version` as part of the variable's name.
set -eu

version=@VERSION@
base=${OMFP_RELEASE_URL:-https://github.com/aciceri/omfp/releases/download/v$version}
prefix=${OMFP_PREFIX:-$HOME/.local}

die() {
    echo "omfp install: $*" >&2
    exit 1
}

# Whether a process runs with `$1` in its command line (Linux). One grep per process reads its NUL-separated command
# line as it is (a tr in front of each grep took twice as long on a busy machine). A grep error on a process that ended
# meanwhile is no answer about it; any other error, no /proc, or no grep to run leaves the question open, and the
# install stops.
running_from() {
    # The list holds this shell too: else /proc is missing or hides processes (or the shell does not expand globs).
    seen_self=
    for cmdline in /proc/[0-9]*/cmdline; do
        if [ "$cmdline" = "/proc/$$/cmdline" ]; then
            seen_self=1
            continue
        fi
        status=0
        grep -qsF -- "$1" "$cmdline" || status=$?
        case $status in
            0) return 0 ;;
            1) ;;
            2) [ ! -e "${cmdline%/cmdline}" ] || die "cannot tell whether omfp runs (cannot read $cmdline): stop it if it does, then run this again" ;;
            *) die "cannot tell whether omfp runs (grep: $status): stop it if it does, then run this again" ;;
        esac
    done
    [ -n "$seen_self" ] || die "cannot tell whether omfp runs (cannot list the processes in /proc): stop it if it does, then run this again"
    return 1
}

# The physical path of the folder `$1`, as its launchers name it (`pwd -P`): a prefix with a trailing slash, a link or
# `..` after a link names it otherwise.
physical() {
    (CDPATH='' cd -P -- "$1" && pwd -P) || die "cannot resolve $1"
}

# Stops when an omfp of the install folder `$1` runs. With /proc hiding other users' processes (`hidepid`), an install
# this user does not own may have a daemon of another user that no scan sees: the install stops.
refuse_running() {
    [ -d "$1" ] || return 0
    if [ ! -O "$1" ] && grep -qE '^[^ ]+ /proc proc [^ ]*hidepid=([12]|invisible|noaccess)' /proc/mounts 2> /dev/null; then
        die "cannot tell whether omfp runs ($1 belongs to another user, whose processes /proc hides): stop it if it does, then run this again"
    fi
    folder=$(physical "$1") || exit 1
    if running_from "$folder/"; then
        die "omfp from $1 is running: stop it (its tray's Quit, or the omfp daemon service), then run this again"
    fi
}

# Stops when an omfp of the app `$1` runs (macOS). Its physical folder, as a pattern of pgrep (an extended regular
# expression, its special characters escaped), in any case (`-i`: macOS's volumes ignore case by default, so another
# spelling names the same app); `-a` counts this shell's ancestors too (an omfp terminal running the install). pgrep
# answers 1 for none, anything else leaves it open.
refuse_running_app() {
    [ -d "$1" ] || return 0
    folder=$(physical "$1") || exit 1
    pattern=$(printf '%s/Contents/\n' "$folder" | sed 's/[][\.*^$+?(){}|]/\\&/g')
    status=0
    pgrep -aif "$pattern" > /dev/null 2>&1 || status=$?
    case $status in
        0) die "omfp is running: quit it (its windows and its daemon), then run this again" ;;
        1) ;;
        *) die "cannot tell whether omfp runs (pgrep: $status): quit it if it does, then run this again" ;;
    esac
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
# `staged`: the new install, unpacked beside the old one, until it takes its place.
staged=
trap 'rm -rf "$tmp"; [ -z "$staged" ] || rm -rf "$staged"' EXIT

case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        name="omfp-$version-linux-x86_64"
        lib="$prefix/lib/omfp"
        refuse_running "$lib"
        download "$name.tar.gz"
        mkdir "$tmp/unpacked"
        tar -xzf "$tmp/$name.tar.gz" -C "$tmp/unpacked"
        [ -x "$tmp/unpacked/$name/bin/omfp" ] || die "no $name/bin/omfp in $name.tar.gz"
        mkdir -p "$prefix/lib"
        rm -rf "$lib.new"
        staged=$lib.new
        mv "$tmp/unpacked/$name" "$lib.new"
        # Again right before the old one goes: an omfp started while the package downloaded.
        refuse_running "$lib"
        rm -rf "$lib"
        mv "$lib.new" "$lib"
        staged=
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
        refuse_running_app "$dest/omfp.app"
        download "$name.zip"
        ditto -x -k "$tmp/$name.zip" "$tmp/unpacked"
        [ -d "$tmp/unpacked/omfp.app" ] || die "no omfp.app in $name.zip"
        # Again right before the old one goes: an omfp started while the package downloaded.
        refuse_running_app "$dest/omfp.app"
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
