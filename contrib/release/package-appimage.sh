#!/usr/bin/env bash
# The Linux x86_64 desktop download (ENV-071), `omfp-<version>-linux-x86_64.AppImage` in the directory `$1`: an
# AppDir with the portable tree of lib.sh in usr/lib/omfp, Electron (the pinned version, upstream's build) in
# usr/lib/omfp/electron with its executable renamed `omfp` and the bootstrap app in resources/app, the AppRun of
# contrib/release/appimage (`omfp desktop` without arguments, else the `omfp` command), the desktop entry and the icon;
# packed as a squashfs (squashfs-tools of the dev shell, zstd) behind the AppImage type2 runtime pinned in
# assets.sha256 (a static executable: FUSE 3 or `--appimage-extract-and-run`, no libfuse2). Then it runs the
# AppImage's `omfp --version` unless OMFP_RELEASE_NO_SMOKE=1 (a host that cannot run upstream's Bun, e.g. NixOS: there
# `appimage-run` runs it). Inside the dev shell on x86_64 Linux (`just package-appimage`).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $(platform) == linux-x86_64 ]] || die "package-appimage.sh builds on x86_64 Linux"
out=$(out_dir "${1:?usage: package-appimage.sh <out-dir>}")
version=$(release_version)
name="omfp-$version-linux-x86_64"
stage=$(mktemp -d)
trap 'unstage_omfp; chmod -R u+w "$stage"; rm -rf "$stage"' EXIT
appdir="$stage/AppDir"
tree="$appdir/usr/lib/omfp"

stage_omfp "$tree" linux-x86_64
fetch_electron "$tree/electron" linux-x86_64 "$STAGE_UI"
mv "$tree/electron/electron" "$tree/electron/omfp"
rm -f "$tree/electron/resources/default_app.asar"
electron_app "$tree/electron/resources/app"

install -m 0755 "$root/contrib/release/appimage/AppRun" "$appdir/AppRun"
install -m 0644 "$root/contrib/release/appimage/omfp.desktop" "$appdir/omfp.desktop"
install -m 0644 "$root/ui/packages/desktop/icons/icon.png" "$appdir/omfp.png"
ln -s omfp.png "$appdir/.DirIcon"
mkdir -p "$appdir/usr/share/icons/hicolor/512x512/apps"
install -m 0644 "$root/ui/packages/desktop/icons/icon.png" "$appdir/usr/share/icons/hicolor/512x512/apps/omfp.png"

fetch_asset appimage-runtime-x86_64 "$stage/runtime"
mtime=$(git -C "$root" log -1 --format=%ct)
# Reproducible: every timestamp the commit's time.
SOURCE_DATE_EPOCH=$mtime mksquashfs "$appdir" "$stage/squashfs" -root-owned -noappend -no-progress -quiet -processors 2 \
    -comp zstd -Xcompression-level 19 > /dev/null
image="$out/$name.AppImage"
cat "$stage/runtime" "$stage/squashfs" > "$image"
chmod 0755 "$image"

if [[ ${OMFP_RELEASE_NO_SMOKE:-} != 1 ]]; then
    printed=$(env -i "HOME=$stage" "PATH=/usr/local/bin:/usr/bin:/bin" APPIMAGE_EXTRACT_AND_RUN=1 "TMPDIR=$stage" \
        "$image" --version)
    [[ $printed == "omfp $version" ]] || die "the AppImage's omfp --version printed \`$printed\`"
fi
echo "$image"
