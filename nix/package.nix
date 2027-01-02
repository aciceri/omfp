# ENV-069, ENV-041: the installable `omfp`: the `omfp` command of the daemon package (ui/packages/desktop/src/cli.ts on
# Bun) with the flake's Electron for `omfp desktop` and `omfp daemon --tray` (the desktop shell, D-25), and the
# TypeScript daemon `omfp-daemon` with its web bundle beside it, which `omfp desktop` starts in the background and
# `omfp daemon` runs. On Linux the desktop entry, the icon and the systemd user unit; on macOS `Applications/omfp.app`.
{
  lib,
  stdenvNoCC,
  makeWrapper,
  copyDesktopItems,
  makeDesktopItem,
  libicns,
  xcbuild,
  writers,
  rcodesign,
  electron,
  daemon,
  version,
}:
let
  linux = stdenvNoCC.hostPlatform.isLinux;
  darwin = stdenvNoCC.hostPlatform.isDarwin;
  macApp = import ./mac-app.nix { inherit writers; };
in
stdenvNoCC.mkDerivation {
  pname = "omfp";
  inherit version;

  # The systemd user unit (ENV-067), the icons and the packaged shell's bootstrap app.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../contrib/systemd
      ../contrib/release/electron-app
      ../ui/packages/desktop/icons
    ];
  };

  nativeBuildInputs = [
    makeWrapper
  ]
  ++ lib.optionals linux [ copyDesktopItems ]
  ++ lib.optionals darwin [
    libicns
    xcbuild
    rcodesign
  ];

  dontConfigure = true;
  dontBuild = true;

  desktopItems = lib.optionals linux [
    (makeDesktopItem {
      name = "omfp";
      desktopName = "omfp";
      genericName = "Coding agent";
      comment = "Web and desktop GUI for coding agents";
      exec = "omfp desktop";
      icon = "omfp";
      # The windows' WM_CLASS (Electron's `setDesktopName("omfp.desktop")`).
      startupWMClass = "omfp";
      categories = [ "Development" ];
      keywords = [
        "AI"
        "agent"
        "coding"
        "LLM"
        "pi"
      ];
    })
  ];

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin"
    ln -s ${daemon}/bin/omfp-daemon "$out/bin/omfp-daemon"
  ''
  + lib.optionalString linux ''
    makeWrapper ${daemon}/bin/omfp "$out/bin/omfp" --set OMFP_ELECTRON ${lib.getExe electron}
    mkdir -p "$out/lib/systemd/user"
    substitute contrib/systemd/omfp.service "$out/lib/systemd/user/omfp.service" --replace-fail @omfp@ "$out/bin/omfp"
    install -Dm644 ui/packages/desktop/icons/icon.png "$out/share/icons/hicolor/512x512/apps/omfp.png"
  ''
  # ENV-082: macOS names a process (Dock, menu bar, permission dialogs) after the bundle its executable is in, so
  # `omfp.app` is Electron's bundle renamed, as in the release package (contrib/release/package-macos.sh), and `omfp
  # desktop` runs that one too. Opened from Finder, its bootstrap app finds omfp in `Resources/omfp`.
  + lib.optionalString darwin ''
    mkdir "$out/Applications"
    cp -R ${electron}/Applications/Electron.app "$out/Applications/omfp.app"
    chmod -R u+w "$out/Applications/omfp.app"
    app="$out/Applications/omfp.app/Contents"
    mv "$app/MacOS/Electron" "$app/MacOS/omfp"
    rm "$app/Resources/default_app.asar" "$app/Resources/electron.icns"
    png2icns "$app/Resources/omfp.icns" ui/packages/desktop/icons/icon.png
    set_plist() {
      PlistBuddy -c "Set :$1 $2" "$app/Info.plist"
    }
    set_plist CFBundleExecutable omfp
    set_plist CFBundleName omfp
    set_plist CFBundleDisplayName omfp
    set_plist CFBundleIdentifier dev.omfp.desktop
    set_plist CFBundleIconFile omfp.icns
    set_plist CFBundleShortVersionString ${version}
    set_plist CFBundleVersion ${version}
    set_plist NSMicrophoneUsageDescription "omfp uses the microphone for live voice and for websites you allow."
    set_plist NSCameraUsageDescription "omfp uses the camera for websites you allow."
    PlistBuddy -c "Delete :ElectronAsarIntegrity" "$app/Info.plist"
    mkdir "$app/Resources/app" "$app/Resources/omfp"
    cp contrib/release/electron-app/main.mjs "$app/Resources/app/"
    substitute contrib/release/electron-app/package.json "$app/Resources/app/package.json" \
      --replace-fail @VERSION@ ${version}
    makeWrapper ${daemon}/bin/omfp "$out/bin/omfp" \
      --set OMFP_ELECTRON "$app/MacOS/omfp" --set OMFP_ELECTRON_PACKAGED 1
  ''
  + ''
    runHook postInstall
  '';

  # The last fixup seals the final executable, metadata, frameworks and the two launchers (ENV-086).
  postFixup = lib.optionalString darwin ''
    ${macApp} seal "$out" ${daemon}
  '';

  doInstallCheck = darwin;
  installCheckPhase = ''
    runHook preInstallCheck
    for key in CFBundleExecutable CFBundleName CFBundleDisplayName; do
      [ "$(PlistBuddy -c "Print :$key" "$app/Info.plist")" = omfp ]
    done
    [ -x "$app/MacOS/omfp" ]
    [ -e "$app/Resources/omfp/ui/packages/desktop/src/shell/main.ts" ]
    [ "$("$app/Resources/omfp/bin/omfp" --version)" = "omfp ${version}" ]
    # ENV-083: a copy elsewhere finds omfp too.
    cp -R "$out/Applications/omfp.app" "$TMPDIR/copy.app"
    [ "$("$TMPDIR/copy.app/Contents/Resources/omfp/bin/omfp" --version)" = "omfp ${version}" ]
    runHook postInstallCheck
  '';

  meta = {
    description = "Web and desktop GUI for coding agents (pi)";
    homepage = "https://omfp.dev";
    downloadPage = "https://github.com/aciceri/omfp/releases";
    changelog = "https://github.com/aciceri/omfp/blob/master/CHANGELOG.md";
    license = lib.licenses.gpl3Plus;
    mainProgram = "omfp";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
