#!/usr/bin/env bash
# The macOS arm64 download (ENV-071), `omfp-<version>-macos-arm64.dmg` and `.zip` in the directory `$1`: `omfp.app`,
# Electron's app bundle (the pinned version, upstream's build) renamed, without a Nix store path:
#
#   Contents/MacOS/omfp            Electron's executable; opened from Finder it runs `omfp desktop`
#   Contents/Frameworks/           Electron's framework and its `Electron Helper` apps, unchanged
#   Contents/Resources/app/        the bootstrap app (contrib/release/electron-app)
#   Contents/Resources/omfp/       the portable tree of lib.sh: `bin/omfp` is the `omfp` command
#   Contents/Resources/omfp.icns   the icon
#   Contents/Info.plist            Electron's, with omfp's name, bundle id, version, icon and media usage
#
# signed ad-hoc (every Mach-O of the tree, then the bundle with its frameworks), not notarized: Gatekeeper refuses a
# browser's download of it until the user allows it (install.sh's curl download opens at once). The disk image holds
# the app and a link to /Applications. Inside the dev shell on an arm64 Mac (`just package-macos`).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $(platform) == macos-arm64 ]] || die "package-macos.sh builds on an arm64 Mac"
out=$(out_dir "${1:?usage: package-macos.sh <out-dir>}")
version=$(release_version)
name="omfp-$version-macos-arm64"
stage=$(mktemp -d)
trap 'unstage_omfp; chmod -R u+w "$stage"; rm -rf "$stage"' EXIT

electron="$stage/electron"
fetch_electron "$electron" macos-arm64
[[ -d $electron/Electron.app ]] || die "no Electron.app in Electron's zip"
app="$stage/omfp.app"
mv "$electron/Electron.app" "$app"
contents="$app/Contents"
stage_omfp "$contents/Resources/omfp" macos-arm64
# Apple's tools from here on, not the SDK of the dev shell's compiler.
unset DEVELOPER_DIR SDKROOT

mv "$contents/MacOS/Electron" "$contents/MacOS/omfp"
rm -f "$contents/Resources/default_app.asar" "$contents/Resources/electron.icns"
electron_app "$contents/Resources/app"
plist="$contents/Info.plist"
set_plist() {
    /usr/bin/plutil -replace "$1" -string "$2" "$plist"
}
set_plist CFBundleExecutable omfp
set_plist CFBundleName omfp
set_plist CFBundleDisplayName omfp
set_plist CFBundleIdentifier dev.omfp.desktop
set_plist CFBundleIconFile omfp.icns
set_plist CFBundleShortVersionString "$version"
set_plist CFBundleVersion "$version"
set_plist NSMicrophoneUsageDescription "omfp uses the microphone for live voice and for websites you allow."
set_plist NSCameraUsageDescription "omfp uses the camera for websites you allow."
/usr/bin/plutil -lint "$plist" > /dev/null

iconset="$stage/omfp.iconset"
mkdir "$iconset"
icon="$root/ui/packages/desktop/icons/icon.png"
for size in 16 32 128 256 512; do
    /usr/bin/sips -z "$size" "$size" "$icon" --out "$iconset/icon_${size}x${size}.png" > /dev/null
    if ((size < 512)); then
        double=$((size * 2))
        /usr/bin/sips -z "$double" "$double" "$icon" --out "$iconset/icon_${size}x${size}@2x.png" > /dev/null
    fi
done
/usr/bin/iconutil -c icns "$iconset" -o "$contents/Resources/omfp.icns"

# Every Mach-O of the tree (Bun, the tools, native modules of node_modules) runs on its own: none may name the Nix
# store, and each is signed ad-hoc in place (arm64 runs only signed code); the bundle's signature then seals them as
# resources, with Electron's framework and helpers signed by --deep.
while IFS= read -r -d '' file; do
    if /usr/bin/file -b "$file" | grep -q '^Mach-O'; then
        if /usr/bin/otool -L "$file" | grep -q /nix/store; then die "$file links a library of the Nix store"; fi
        /usr/bin/codesign --force --sign - "$file"
    fi
done < <(find "$contents/Resources/omfp" -type f \( -perm -u+x -o -name '*.node' -o -name '*.dylib' \) -print0)
/usr/bin/codesign --force --deep --sign - "$app"
/usr/bin/codesign --verify --deep --strict "$app"
printed=$("$contents/Resources/omfp/bin/omfp" --version)
[[ $printed == "omfp $version" ]] || die "omfp.app's omfp --version printed \`$printed\`"
unwritable=$(find "$app" ! -perm -u+w -print -quit)
[[ -z $unwritable ]] || die "$unwritable is read-only: \`xattr -dr com.apple.quarantine\` would fail on it"

rm -f "$out/$name.zip" "$out/$name.dmg"
/usr/bin/ditto -c -k --keepParent "$app" "$out/$name.zip"
volume="$stage/volume"
mkdir "$volume"
/usr/bin/ditto "$app" "$volume/omfp.app"
ln -s /Applications "$volume/Applications"
/usr/bin/hdiutil create -quiet -volname "omfp $version" -srcfolder "$volume" -fs HFS+ -format UDZO "$out/$name.dmg"
echo "$out/$name.dmg"
echo "$out/$name.zip"
