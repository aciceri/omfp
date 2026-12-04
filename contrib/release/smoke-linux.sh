#!/usr/bin/env bash
# Checks the Linux tarball `$1` (package-linux.sh, ENV-071) the way a user runs it, outside the dev shell: unpacked
# into a temporary directory, with a clean environment (HOME there, the system's PATH, no Nix store) its
# `bin/omfp --version` prints the workspace version, and `bin/omfp daemon` on port 0 with temporary places prints its
# address, serves the web UI and answers `omfp call threads.list`; SIGTERM stops it with status 0. Needs a glibc
# system that runs upstream's Bun (`/lib64/ld-linux-x86-64.so.2`) and curl.
set -euo pipefail

tarball=$(cd "$(dirname "${1:?usage: smoke-linux.sh <tarball>}")" && pwd)/$(basename "$1")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
version=$(jq -r .version "$root/ui/package.json")
tmp=$(mktemp -d)
daemon=
cleanup() {
    if [[ -n $daemon ]]; then kill "$daemon" 2> /dev/null || true; fi
    rm -rf "$tmp"
}
trap cleanup EXIT
fail() {
    echo "smoke-linux: $*" >&2
    for log in "$tmp/daemon.out" "$tmp/daemon.err"; do [[ -f $log ]] && sed 's/^/  | /' "$log" >&2; done
    exit 1
}

tar -xzf "$tarball" -C "$tmp"
omfp=$(echo "$tmp"/omfp-*/bin/omfp)
[[ -x $omfp ]] || fail "no bin/omfp in $tarball"
mkdir -p "$tmp/home"
clean=(env -i "HOME=$tmp/home" "PATH=/usr/local/bin:/usr/bin:/bin" "TMPDIR=$tmp")

printed=$("${clean[@]}" "$omfp" --version) || fail "omfp --version failed"
[[ $printed == "omfp $version" ]] || fail "omfp --version printed \`$printed\`, not \`omfp $version\`"

"${clean[@]}" "$omfp" daemon --data "$tmp/data" --home "$tmp/workspaces" --config "$tmp/config" \
    --listen 127.0.0.1:0 > "$tmp/daemon.out" 2> "$tmp/daemon.err" &
daemon=$!
line=
for _ in $(seq 600); do
    line=$(head -n 1 "$tmp/daemon.out")
    [[ -n $line ]] && break
    kill -0 "$daemon" 2> /dev/null || fail "the daemon exited before it listened"
    sleep 0.1
done
[[ $line =~ ^ws://(127\.0\.0\.1:[0-9]+)/api/ws\ ([^ ]+)$ ]] || fail "the daemon printed \`$line\`"
address=${BASH_REMATCH[1]}
token=${BASH_REMATCH[2]}

curl -fsS "http://$address/" | grep -qi '<html' || fail "http://$address/ serves no web UI"
"${clean[@]}" "$omfp" call threads.list --connect "http://$address" --token "$token" | jq -e . > /dev/null ||
    fail "omfp call threads.list failed"

kill -TERM "$daemon"
status=0
wait "$daemon" || status=$?
daemon=
[[ $status == 0 ]] || fail "the daemon stopped with status $status"
echo "smoke-linux: $(basename "$tarball") runs omfp $version and its daemon"
