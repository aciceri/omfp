# ENV-066, ENV-080, ENV-081, ENV-084, ENV-087: the home-manager module evaluated with stand-ins for the home-manager options it reads and
# sets (`home`, `systemd.user`, `assertions`), so `just package` catches a broken module without home-manager as a flake
# input. Every system checks the Linux and the macOS unit, and runs the macOS activation step on a stand-in for the app.
# The result is the units the module asks for, as JSON.
{
  lib,
  lsof,
  runCommand,
  stdenv,
  writers,
  module,
  package,
}:
let
  evaluateOn =
    system: settings: extra:
    (lib.evalModules {
      modules = [
        module
        {
          options = {
            assertions = lib.mkOption { type = lib.types.listOf lib.types.anything; };
            home = {
              packages = lib.mkOption { type = lib.types.listOf lib.types.package; };
              homeDirectory = lib.mkOption { default = "/home/me"; };
              profileDirectory = lib.mkOption { default = "/home/me/.nix-profile"; };
              activation = lib.mkOption {
                type = lib.types.attrsOf lib.types.anything;
                default = { };
              };
            };
            xdg = lib.mkOption {
              type = lib.types.attrsOf lib.types.anything;
              default = { };
            };
            targets.darwin.copyApps.enable = lib.mkOption { default = false; };
            systemd.user = {
              enable = lib.mkOption { default = lib.hasSuffix "-linux" system; };
              services = lib.mkOption { type = lib.types.attrsOf lib.types.anything; };
            };
          };
          config = {
            # All the module reads of it when `package` is given.
            _module.args.pkgs = {
              inherit writers;
              stdenv.hostPlatform = lib.systems.elaborate system;
            };
            services.omfp = {
              enable = true;
              inherit package;
            }
            // settings;
          }
          // extra;
        }
      ];
    }).config;
  evaluate = evaluateOn "x86_64-linux";
  failures =
    config: map (failed: failed.message) (lib.filter (check: !check.assertion) config.assertions);
  macos = evaluateOn "aarch64-darwin" { } { systemd.user.enable = true; };
  spaced = evaluateOn "aarch64-darwin" { } {
    systemd.user.enable = true;
    home.profileDirectory = "/home/my me/.nix-profile";
    xdg = {
      enable = true;
      dataHome = "/home/me/Library/Application Support";
      configHome = "/home/me/.config";
    };
  };
  macosWithoutSystemL = evaluateOn "aarch64-darwin" { } { };
  macosTray = evaluateOn "aarch64-darwin" { tray = true; } { systemd.user.enable = true; };
  headless = (evaluate { } { }).systemd.user.services.omfp;
  xdg =
    (evaluate { } {
      xdg = {
        enable = true;
        dataHome = "/xdg/data";
        configHome = "/xdg/config";
      };
    }).systemd.user.services.omfp;
  listening =
    (evaluate {
      extraArgs = [
        "--listen"
        "127.0.0.1:7421"
      ];
    } { }).systemd.user.services.omfp;
  tray =
    (evaluate {
      tray = true;
      extraArgs = [
        "--listen"
        "127.0.0.1:7421"
      ];
    } { }).systemd.user.services.omfp;
  omfp = lib.getExe package;
  copyingApps = evaluateOn "aarch64-darwin" { } {
    systemd.user.enable = true;
    targets.darwin.copyApps.enable = true;
  };
  macApp = import ./mac-app.nix { inherit writers; };
  checkApp = writers.writeRust "omfp-mac-check" { rustcArgs = [ "--edition=2021" ]; } (
    builtins.readFile ./mac-app-check.rs
  );
in
assert headless.Service.ExecStart == "${omfp} daemon";
assert headless.Service.Restart == "on-failure";
assert headless.Service.KillMode == "mixed";
assert headless.Service.OOMPolicy == "continue";
assert headless.Install.WantedBy == [ "default.target" ];
assert headless.Service.Environment == [ "OMFP_SYSTEMD_SERVICE=1" ];
assert
  xdg.Service.Environment == [
    "OMFP_SYSTEMD_SERVICE=1"
    "XDG_DATA_HOME=/xdg/data"
    "XDG_CONFIG_HOME=/xdg/config"
  ];
assert listening.Service.ExecStart == "${omfp} daemon --listen 127.0.0.1:7421";
assert tray.Service.ExecStart == "${omfp} daemon --tray --listen 127.0.0.1:7421";
assert tray.Service.OOMPolicy == "continue";
assert tray.Service.Environment == [ "OMFP_SYSTEMD_SERVICE=1" ];
assert tray.Unit.PartOf == [ "graphical-session.target" ];
assert tray.Install.WantedBy == [ "graphical-session.target" ];
assert failures (evaluate { tray = true; } { }) == [ ];
assert failures macos == [ ];
assert
  macos.systemd.user.services.omfp.Service.Environment == [
    "OMFP_SYSTEMD_SERVICE=1"
    "PATH=/home/me/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/home/me/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  ];
assert
  spaced.systemd.user.services.omfp.Service.Environment == [
    "OMFP_SYSTEMD_SERVICE=1"
    "\"PATH=/home/my me/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin:/home/me/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\""
    "\"XDG_DATA_HOME=/home/me/Library/Application Support\""
    "XDG_CONFIG_HOME=/home/me/.config"
  ];
assert lib.length (failures macosWithoutSystemL) == 1;
assert lib.hasInfix "SystemL" (lib.head (failures macosWithoutSystemL));
assert lib.length (failures macosTray) == 1;
assert (evaluate { } { }).home.activation == { };
assert copyingApps.home.activation == { };
assert
  macos.home.activation.omfpApp.data == "run ${macApp} install ${package} /home/me/Applications";
assert lib.hasInfix "services.omfp.tray" (lib.head (failures macosTray));
runCommand "omfp-home-manager-unit.json"
  {
    units = builtins.toJSON {
      inherit
        headless
        listening
        tray
        xdg
        ;
      macos = macos.systemd.user.services.omfp;
    };
    passAsFile = [ "units" ];
    # On macOS the activation step uses the system's lsof.
    nativeBuildInputs = lib.optional stdenv.hostPlatform.isLinux lsof;
  }
  ''
    ${checkApp} ${macApp}
    cp "$unitsPath" "$out"
  ''
