# ENV-066: the home-manager module (`homeManagerModules.default`): `omfp daemon` as the systemd user service
# `omfp.service`, with the settings of the unit the packages ship (ENV-067, contrib/systemd/omfp.service).
# ENV-088: a switch installs a new package and leaves the running daemon alone (`X-SwitchMethod=keep-old`), since a
# restart cuts every running chat. The unit names the profile's `omfp` as `OMFP_INSTALLED`, and the daemon moves to it
# by itself once nothing runs: it ends with status 76 and `Restart=on-failure` starts the unit as the switch left it.
# ENV-081: on macOS the same unit runs under SystemL, a systemd-compatible user service manager whose home-manager
# module makes `systemd.user.services` work there; without it home-manager drops the unit silently, so this refuses.
# ENV-084: there it also copies `omfp.app` to `~/Applications`: Spotlight does not follow home-manager's links into the
# store.
{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.omfp;
  # DMN-1410: with home-manager's XDG directories, the daemon keeps its places where the session's omfp looks for them
  # (`omfp desktop`, `omfp call`): the unit's environment would otherwise lack the variables the session sets.
  xdg = config.xdg or { };
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
  macApp = import ./mac-app.nix { inherit (pkgs) writers; };
  applications = "${config.home.homeDirectory}/Applications";
  # SystemL has macOS's bare PATH, not the session's, and the agents' commands inherit the daemon's.
  darwinPath = lib.concatStringsSep ":" [
    "${config.home.profileDirectory}/bin"
    "/nix/var/nix/profiles/default/bin"
    "${config.home.homeDirectory}/.local/bin"
    "/opt/homebrew/bin"
    "/usr/local/bin"
    "/usr/bin"
    "/bin"
    "/usr/sbin"
    "/sbin"
  ];
in
{
  options.services.omfp = {
    enable = lib.mkEnableOption "the omfp daemon as a systemd user service (on macOS under SystemL)";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.omfp;
      defaultText = lib.literalExpression "omfp.packages.\${system}.omfp";
      description = "The omfp package; `omfp-headless` is the daemon without the desktop window and the tray.";
    };
    tray = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        Show the daemon in the system tray (`omfp daemon --tray`, Linux, the `omfp` package): the service then starts
        and stops with the graphical session.
      '';
    };
    extraArgs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [
        "--listen"
        "127.0.0.1:7421"
      ];
      description = "More arguments of `omfp daemon` (the TypeScript daemon's, e.g. `--listen`, `--home`).";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = isDarwin -> config.systemd.user.enable;
        message = ''
          services.omfp runs the daemon as a systemd user service, and macOS has no systemd: import SystemL's
          home-manager module (github:cognivore/systeml, homeManagerModules.default), which runs such services there,
          or install the package alone with home.packages and start the daemon with `omfp desktop`.
        '';
      }
      {
        assertion = isDarwin -> !cfg.tray;
        message = "services.omfp.tray is for Linux: macOS has no graphical-session.target to start it. Leave it off.";
      }
    ];
    home.packages = [ cfg.package ];
    # With `targets.darwin.copyApps` home-manager copies every app itself. The entry is what `lib.hm.dag.entryAfter`
    # makes. A receipt beside the sealed copy identifies the exact app Home Manager installed.
    home.activation.omfpApp = lib.mkIf (isDarwin && !(config.targets.darwin.copyApps.enable or false)) {
      before = [ ];
      after = [
        "installPackages"
        "linkGeneration"
      ];
      data = "run ${
        lib.escapeShellArgs [
          macApp
          "install"
          cfg.package
          applications
        ]
      }";
    };
    systemd.user.services.omfp = {
      Unit = {
        Description = "omfp daemon";
        Documentation = "https://github.com/aciceri/omfp";
        # home-manager's sd-switch (and SystemL's) leaves a changed unit's service running.
        X-SwitchMethod = "keep-old";
      }
      // lib.optionalAttrs cfg.tray {
        PartOf = [ "graphical-session.target" ];
        After = [ "graphical-session.target" ];
      };
      Service = {
        ExecStart = lib.escapeShellArgs (
          [
            (lib.getExe cfg.package)
            "daemon"
          ]
          ++ lib.optional cfg.tray "--tray"
          ++ cfg.extraArgs
        );
        Restart = "on-failure";
        RestartSec = 2;
        # Keep the tray's daemon in this service rather than moving it to a transient scope.
        Environment = [
          "OMFP_SYSTEMD_SERVICE=1"
          # The command this unit starts after the next switch, whatever package it then is.
          "OMFP_INSTALLED=${config.home.profileDirectory}/bin/omfp"
        ]
        ++ lib.optional isDarwin "PATH=${darwinPath}"
        ++ lib.optionals (xdg.enable or false) [
          "XDG_DATA_HOME=${xdg.dataHome}"
          "XDG_CONFIG_HOME=${xdg.configHome}"
        ];
        # A command killed by the OOM killer must not stop the daemon or other commands.
        OOMPolicy = "continue";
        # SIGTERM to the daemon alone (with the tray, to omfp, which passes it on): it stops its workers and jobs
        # itself.
        KillMode = "mixed";
      };
      Install.WantedBy = [ (if cfg.tray then "graphical-session.target" else "default.target") ];
    };
  };
}
