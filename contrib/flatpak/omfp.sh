#!/bin/sh
# The Flatpak's `omfp` command: the tree's launcher with the sandbox's Electron (electron.sh), `omfp desktop` without
# arguments (the desktop entry, `flatpak run io.github.aciceri.omfp`).
OMFP_ELECTRON=/app/lib/omfp/electron.sh
OMFP_ELECTRON_PACKAGED=1
export OMFP_ELECTRON OMFP_ELECTRON_PACKAGED
[ "$#" -gt 0 ] || set -- desktop
exec /app/lib/omfp/bin/omfp "$@"
