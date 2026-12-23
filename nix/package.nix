# ENV-069, ENV-041: the installable `omfp`: the `omfp` command of the daemon package (ui/packages/desktop/src/cli.ts on
# Bun) with the flake's Electron for `omfp desktop` and `omfp daemon --tray` (the desktop shell, D-25), and the
# TypeScript daemon `omfp-daemon` with its web bundle beside it, which `omfp desktop` starts in the background and
# `omfp daemon` runs. On Linux the desktop entry, the icon and the systemd user unit; on macOS `Applications/omfp.app`
# (not verified on a Mac since the move to Electron).
{
  lib,
  stdenvNoCC,
  makeWrapper,
  makeBinaryWrapper,
  copyDesktopItems,
  makeDesktopItem,
  libicns,
  electron,
  daemon,
  version,
}:
let
  linux = stdenvNoCC.hostPlatform.isLinux;
  darwin = stdenvNoCC.hostPlatform.isDarwin;
in
stdenvNoCC.mkDerivation {
  pname = "omfp";
  inherit version;

  # The systemd user unit (ENV-067) and the icons.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../contrib/systemd
      ../ui/packages/desktop/icons
    ];
  };

  nativeBuildInputs = [
    makeWrapper
  ]
  ++ lib.optionals linux [ copyDesktopItems ]
  # The app bundle's executable must be a Mach-O, not a script (ENV-041).
  ++ lib.optionals darwin [
    makeBinaryWrapper
    libicns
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
    makeWrapper ${daemon}/bin/omfp "$out/bin/omfp" --set OMFP_ELECTRON ${lib.getExe electron}
    ln -s ${daemon}/bin/omfp-daemon "$out/bin/omfp-daemon"
  ''
  + lib.optionalString linux ''
    mkdir -p "$out/lib/systemd/user"
    substitute contrib/systemd/omfp.service "$out/lib/systemd/user/omfp.service" --replace-fail @omfp@ "$out/bin/omfp"
    install -Dm644 ui/packages/desktop/icons/icon.png "$out/share/icons/hicolor/512x512/apps/omfp.png"
  ''
  # ENV-041: `omfp.app` opens a window (`omfp desktop`).
  + lib.optionalString darwin ''
    app="$out/Applications/omfp.app/Contents"
    mkdir -p "$app/MacOS" "$app/Resources"
    cat > "$app/Info.plist" <<EOF
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>dev.omfp.desktop</string>
      <key>CFBundleName</key><string>omfp</string>
      <key>CFBundleExecutable</key><string>omfp</string>
      <key>CFBundleIconFile</key><string>omfp</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
      <key>NSMicrophoneUsageDescription</key><string>omfp uses the microphone for live voice and for websites you allow.</string>
      <key>NSCameraUsageDescription</key><string>omfp uses the camera for websites you allow.</string>
    </dict></plist>
    EOF
    png2icns "$app/Resources/omfp.icns" ui/packages/desktop/icons/icon.png
    makeBinaryWrapper "$out/bin/omfp" "$app/MacOS/omfp" --add-flags desktop
  ''
  + ''
    runHook postInstall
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
