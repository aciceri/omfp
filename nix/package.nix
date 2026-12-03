# ENV-069, ENV-041: the installable `omfp`, the desktop shell (D-25) beside the TypeScript daemon. On Linux Tauri 2 on
# WebKitGTK 4.1, wrapped by wrapGAppsHook3; on macOS Tauri 2 on the system's WKWebView, plus `Applications/omfp.app`.
# `bin/omfp-daemon` is the daemon package's (with its web bundle), beside `omfp`, which `omfp desktop` starts in the
# background and `omfp daemon` runs.
{
  lib,
  stdenv,
  rustPlatform,
  makeBinaryWrapper,
  pkg-config,
  wrapGAppsHook3,
  copyDesktopItems,
  makeDesktopItem,
  webkitgtk_4_1,
  libsoup_3,
  glib-networking,
  gsettings-desktop-schemas,
  gstPlugins,
  libicns,
  rcodesign,
  sqlite,
  daemon,
  version,
}:
let
  linux = stdenv.hostPlatform.isLinux;
  darwin = stdenv.hostPlatform.isDarwin;
  # The desktop shell's crate, and the systemd user unit (ENV-067).
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../Cargo.toml
      ../Cargo.lock
      ../crates/omfp
      ../contrib/systemd
    ];
  };
  gstArgs = [
    "--prefix"
    "GST_PLUGIN_SYSTEM_PATH_1_0"
    ":"
    (lib.makeSearchPath "lib/gstreamer-1.0" gstPlugins)
  ];
in
rustPlatform.buildRustPackage {
  pname = "omfp";
  inherit version src;

  cargoLock.lockFile = ../Cargo.lock;

  cargoBuildFlags = [
    "--package"
    "omfp"
  ];
  buildFeatures = [ "desktop" ];

  nativeBuildInputs = [
    pkg-config
  ]
  ++ lib.optionals linux [
    wrapGAppsHook3
    copyDesktopItems
  ]
  # The app bundle's executable must be a Mach-O, not a script; its icon from the 512 px PNG, and its ad-hoc
  # signature (ENV-041).
  ++ lib.optionals darwin [
    makeBinaryWrapper
    libicns
    rcodesign
  ];

  # nixpkgs' cargo setup hook sets LIBSQLITE3_SYS_USE_PKG_CONFIG=1: rusqlite (macOS, UI-250) links nixpkgs' sqlite
  # instead of its bundled copy. GTK3, GLib and cairo come through webkitgtk's .pc files; glib-networking is TLS for
  # `omfp desktop --connect https://…` (GIO_EXTRA_MODULES, set by the wrapper), gsettings-desktop-schemas the GTK
  # settings schemas. WebKitGTK delegates HTML media to GStreamer; the explicit plug-ins provide the demuxers and
  # codecs in Nix's isolated runtime.
  buildInputs = [
    sqlite
  ]
  ++ lib.optionals linux (
    [
      webkitgtk_4_1
      libsoup_3
      glib-networking
      gsettings-desktop-schemas
    ]
    ++ gstPlugins
  );

  # `just ci` runs the tests (the window tests need a display).
  doCheck = false;

  desktopItems = lib.optionals linux [
    (makeDesktopItem {
      name = "omfp";
      desktopName = "omfp";
      genericName = "Coding agent";
      comment = "Web and desktop GUI for coding agents";
      exec = "omfp desktop";
      icon = "omfp";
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

  # The daemon beside `omfp` (`omfp desktop` finds `omfp-daemon` in its own directory: on Linux the wrapper's real
  # binary `bin/.omfp-wrapped`'s); ENV-067: on Linux the systemd user unit, running this package's omfp.
  postInstall = ''
    ln -s ${daemon}/bin/omfp-daemon "$out/bin/omfp-daemon"
  ''
  + lib.optionalString linux ''
    mkdir -p "$out/lib/systemd/user"
    substitute contrib/systemd/omfp.service "$out/lib/systemd/user/omfp.service" --replace-fail @omfp@ "$out/bin/omfp"
    install -Dm644 crates/omfp/icons/icon.png "$out/share/icons/hicolor/512x512/apps/omfp.png"
  '';

  preFixup = lib.optionalString linux ''
    gappsWrapperArgs+=(${lib.escapeShellArgs gstArgs})
  '';

  # ENV-041: `omfp.app` opens a window (`omfp desktop`): its executable is a binary wrapper of `bin/omfp`, whose
  # directory holds `omfp-daemon`. The Info.plist is the one build.rs embeds in the binary (bundle id,
  # NSMicrophoneUsageDescription). The ad-hoc signature of the whole bundle comes last: macOS then knows the app as
  # `dev.omfp.desktop` (microphone permission, notifications).
  postFixup = lib.optionalString darwin ''
    app="$out/Applications/omfp.app/Contents"
    mkdir -p "$app/MacOS" "$app/Resources"
    substitute crates/omfp/Info.plist "$app/Info.plist" --replace-fail @VERSION@ "$version"
    png2icns "$app/Resources/omfp.icns" crates/omfp/icons/icon.png
    makeBinaryWrapper "$out/bin/omfp" "$app/MacOS/omfp" --add-flags desktop \
      --set OMFP_DAEMON_BIN "$out/bin/omfp-daemon"
    rcodesign sign "$out/Applications/omfp.app"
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
