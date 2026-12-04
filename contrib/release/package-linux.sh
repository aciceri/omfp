#!/usr/bin/env bash
# The Linux x86_64 download without the desktop shell (ENV-071), `omfp-<version>-linux-x86_64.tar.gz` in the directory
# `$1`: `omfp-<version>-linux-x86_64/`, the portable tree of lib.sh (Bun, the daemon with its node_modules, the web
# bundle, fd, rg, ast-grep, the `omfp` and `omfp-daemon` launchers) and a README.txt; no Electron. Also the release's
# `install.sh` (ENV-073) with the version. The archive is reproducible (sorted, no owners, the commit's time). Then
# smoke-linux.sh checks it, unless OMFP_RELEASE_NO_SMOKE=1 (a host that cannot run upstream's Bun, e.g. NixOS without
# nix-ld). Inside the dev shell on x86_64 Linux (`just package-linux`).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $(platform) == linux-x86_64 ]] || die "package-linux.sh builds on x86_64 Linux"
out=$(out_dir "${1:?usage: package-linux.sh <out-dir>}")
version=$(release_version)
name="omfp-$version-linux-x86_64"
stage=$(mktemp -d)
trap 'unstage_omfp; chmod -R u+w "$stage"; rm -rf "$stage"' EXIT
dir="$stage/$name"

stage_omfp "$dir" linux-x86_64
cat > "$dir/README.txt" << EOF
omfp $version for x86_64 Linux (glibc), without the desktop window: the daemon and its web UI.

  bin/omfp daemon      the daemon and the web UI on 127.0.0.1:7420; it prints the URL with its token
  bin/omfp --help      every command

Bun, the daemon, the web UI and pi's fd and ripgrep are inside; git must be on PATH. install.sh installs this under
~/.local (~/.local/bin/omfp): https://github.com/aciceri/omfp/releases
EOF

mtime=$(git -C "$root" log -1 --format=%ct)
rm -f "$out/$name.tar.gz"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$mtime" -C "$stage" -czf "$out/$name.tar.gz" "$name"
sed "s/@VERSION@/$version/g" "$root/contrib/release/install.sh" > "$out/install.sh"
chmod +x "$out/install.sh"
if [[ ${OMFP_RELEASE_NO_SMOKE:-} != 1 ]]; then
    "$root/contrib/release/smoke-linux.sh" "$out/$name.tar.gz"
fi
echo "$out/$name.tar.gz"
echo "$out/install.sh"
