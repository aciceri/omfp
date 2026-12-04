#!/bin/sh
# The Flatpak's Electron: through zypak (Flathub's Electron base app), which runs Chromium's sandbox with Flatpak's.
exec zypak-wrapper /app/lib/omfp/electron/omfp "$@"
