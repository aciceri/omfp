#!/usr/bin/env bash
# The cutover (D-25, M27): removes from git what only the Rust daemon used, once the TypeScript daemon replaces it. The
# justfile, the CI workflows, the flake and Cargo.toml already work without these paths: Rust is only the desktop
# shell (crates/omfp). Run from anywhere in the repository; it stages the removals (`git rm`), commits nothing, and
# fails if a build file still names a removed crate.
set -euo pipefail

root=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
cd "$root"

paths=(
    # The Rust daemon, its domain model and protocol types, its test kit and the fake LLM (replaced by
    # ui/packages/daemon, @omfp/core, @omfp/protocol and ui/packages/daemon/test/fake-llm).
    crates/omfp-core
    crates/omfp-protocol
    crates/omfp-daemon
    crates/omfp-testkit
    crates/fake-llm
    # The Rust journeys and benchmarks (replaced by ui/packages/e2e).
    e2e
    # spec-trace, check-versions and gen-ts (replaced by ui/packages/devtools; no omp pin, no generated types).
    xtask
    .cargo/config.toml
    # Recorded omp frames, thread events and golden reducer states (fixtures/views stays: the app's view tests read it).
    fixtures/omp
    fixtures/states
    fixtures/threads
)

for path in "${paths[@]}"; do
    if [[ -e $path ]]; then
        git rm -r -q -- "$path"
        echo "removed $path"
    else
        echo "already gone: $path"
    fi
done

# Nothing that builds or runs may still name a removed crate or tool.
pattern='crates/(omfp-core|omfp-protocol|omfp-daemon|omfp-testkit|fake-llm)|omfp_(core|protocol|daemon|testkit)\b|fake_llm|cargo xtask|"xtask"'
if git grep -n -E "$pattern" -- Cargo.toml Cargo.lock crates justfile flake.nix nix .github contrib ui/package.json \
    ':(exclude)contrib/cutover-remove-rust.sh'; then
    echo "error: the files above still name a removed crate or tool" >&2
    exit 1
fi
echo "done: review \`git status\`, then commit"
