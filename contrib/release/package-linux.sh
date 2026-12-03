#!/usr/bin/env bash
# ENV-060: the Linux x86_64 download, `omfp-<version>-linux-x86_64.tar.gz` in the directory `$1`: the TypeScript daemon
# without the desktop window, as `omfp-daemon` (a launcher), Bun's official build (`bun`, glibc), the daemon's sources
# with their dependencies (`lib/`) and the web bundle (`web/`). Inside the dev shell on x86_64 Linux (`just
# package-linux`).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || die "package-linux.sh builds on x86_64 Linux"

out=$(out_dir "${1:?usage: package-linux.sh <out-dir>}")
version=$(release_version)
name="omfp-$version-linux-x86_64"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
dir="$stage/$name"
mkdir -p "$dir"

fetch_bun bun-linux-x64 "$dir/bun"
stage_daemon "$dir/lib"
build_web "$dir/web"
write_launcher "$dir/omfp-daemon" bun lib web
cp "$root/LICENSE" "$dir/LICENSE"
cat > "$dir/README.txt" <<EOF
omfp $version for x86_64 Linux (glibc), without the desktop window.

  ./omfp-daemon          the daemon and the web UI on 127.0.0.1:7414; it prints the URL with its token
  ./omfp-daemon --help   its options (--data, --home, --listen, ...)

Keep bun, lib/ and web/ next to omfp-daemon. git, fd and ripgrep (rg) must be on PATH: the agents' tools run them.
https://github.com/aciceri/omfp
EOF

# The package starts: the daemon answers on a random port, then stops. Through its launcher and Bun, except where Bun's
# generic build cannot run (NixOS): there the dev shell's Bun runs the packaged sources.
data=$(mktemp -d)
start=("$dir/omfp-daemon")
if ! "$dir/bun" --version > /dev/null 2>&1; then
    echo "warning: Bun's official build does not run here: checking the packaged sources with the dev shell's Bun" >&2
    start=(bun "$dir/lib/ui/packages/daemon/src/main.ts" --web "$dir/web")
fi
"${start[@]}" --data "$data" --home "$data/home" --config "$data/config" --listen 127.0.0.1:0 > "$data/out" 2> "$data/log" &
daemon=$!
for _ in $(seq 1 100); do
    [[ -s $data/out ]] && break
    sleep 0.1
done
kill "$daemon" 2> /dev/null || true
wait "$daemon" 2> /dev/null || true
grep -q '^ws://127\.0\.0\.1:[0-9]*/api/ws ' "$data/out" || die "the packaged daemon did not start: $(cat "$data/log")"
rm -rf "$data"

# Reproducible archive: sorted entries, no owner, the commit's time.
mtime=$(git -C "$root" log -1 --format=%ct)
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$mtime" -C "$stage" -czf "$out/$name.tar.gz" "$name"
echo "$out/$name.tar.gz"
