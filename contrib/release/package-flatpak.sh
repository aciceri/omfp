#!/usr/bin/env bash
# The Linux x86_64 desktop Flatpak (ENV-071), `omfp-<version>-linux-x86_64.flatpak` (a single-file bundle) in the
# directory `$1`: contrib/flatpak/io.github.aciceri.omfp.yml on org.freedesktop.Platform with Flathub's Electron base
# app, holding the portable tree of lib.sh with Electron (the pinned version, upstream's build) in `electron/`.
# flatpak-builder (with appstreamcli, both of the flake's nixpkgs) and the runtimes use a Flatpak installation of their
# own, target/flatpak/user (or FLATPAK_USER_DIR when set), never the user's; the runtimes come from Flathub. Then it
# installs the bundle there and runs its `omfp --version` in the sandbox, unless OMFP_RELEASE_NO_SMOKE=1. Inside the
# dev shell on x86_64 Linux (`just package-flatpak`).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $(platform) == linux-x86_64 ]] || die "package-flatpak.sh builds on x86_64 Linux"
app=io.github.aciceri.omfp
flathub=https://dl.flathub.org/repo/flathub.flatpakrepo

out=$(out_dir "${1:?usage: package-flatpak.sh <out-dir>}")
version=$(release_version)
work="$root/target/flatpak"
export FLATPAK_USER_DIR="${FLATPAK_USER_DIR:-$work/user}"
stage="$work/src"
trap 'unstage_omfp' EXIT
chmod -R u+w "$stage" "$work/build" 2> /dev/null || true
rm -rf "$stage" "$work/build" "$work/repo"
mkdir -p "$stage/files"
cp -R "$root/contrib/flatpak/." "$stage/"

tree="$stage/files/omfp"
stage_omfp "$tree" linux-x86_64
fetch_electron "$tree/electron" linux-x86_64 "$STAGE_UI"
mv "$tree/electron/electron" "$tree/electron/omfp"
# zypak replaces Chromium's SUID sandbox helper.
rm -f "$tree/electron/resources/default_app.asar" "$tree/electron/chrome-sandbox"
electron_app "$tree/electron/resources/app"
cp "$root/ui/packages/desktop/icons/icon.png" "$stage/files/icon.png"

flatpak remote-add --user --if-not-exists flathub "$flathub"
flatpak-builder --user --install-deps-from=flathub --disable-rofiles-fuse --force-clean \
    --state-dir="$work/state" --repo="$work/repo" "$work/build" "$stage/$app.yml"
bundle="$out/omfp-$version-linux-x86_64.flatpak"
flatpak build-bundle --runtime-repo="$flathub" "$work/repo" "$bundle" "$app"

if [[ ${OMFP_RELEASE_NO_SMOKE:-} != 1 ]]; then
    flatpak install --user --noninteractive --reinstall --bundle "$bundle"
    printed=$(flatpak run --user "$app" --version)
    [[ $printed == "omfp $version" ]] || die "the Flatpak's omfp --version printed \`$printed\`"
fi
echo "$bundle"
