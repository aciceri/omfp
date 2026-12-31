{
  description = "omfp: web and desktop GUI for coding agents (TypeScript daemon on the pi SDK, Electron desktop shell)";

  # ENV-085: the project's binary cache (CI pushes the dev shell and the packages); Nix asks before using it. The cache
  # has nix-community's as its upstream: a path that one holds is not stored again, omfp.cachix.org answers with
  # nix-community's entry and signature. So both keys are named, as `cachix use omfp` names them; with the first alone
  # Nix ignores every such path ("not signed by any of the keys in 'trusted-public-keys'") and builds it.
  nixConfig = {
    extra-substituters = [ "https://omfp.cachix.org" ];
    extra-trusted-public-keys = [
      "omfp.cachix.org-1:WcxTiZMXSYmi9k6fxowUuIMmszu9aWymk2djl9kXjHc="
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
    ];
  };

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-parts = {
      url = "github:hercules-ci/flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };

    # ENV-001: ui/bun.lock as Nix (ui/bun.nix) and the Bun install cache built from it.
    bun2nix = {
      url = "github:nix-community/bun2nix";
      inputs = {
        nixpkgs.follows = "nixpkgs";
        flake-parts.follows = "flake-parts";
      };
    };

    git-hooks = {
      url = "github:cachix/git-hooks.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    inputs@{ flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      imports = [
        inputs.git-hooks.flakeModule
        # The shells that build the Android app (android/), kept out of the regular one.
        ./nix/android.nix
      ];

      # ENV-066: `omfp daemon` as a systemd user service of home-manager.
      flake.homeManagerModules.default = import ./nix/home-manager.nix { inherit (inputs) self; };

      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      perSystem =
        {
          config,
          system,
          lib,
          ...
        }:
        let
          pkgs = import inputs.nixpkgs { inherit system; };
          # The desktop shell (D-25): Electron, which runs ui/packages/desktop as it is, at a version with the known
          # security fixes (nix/electron.nix).
          electron = pkgs.callPackage ./nix/electron.nix { };

          # bun2nix with nix-community/bun2nix#110 (open, commit 0456acb): 2.1.2 refuses the `lockfileVersion: 2` of
          # Bun 1.4 although the `packages` layout is unchanged. Drop the patch once the PR is released.
          bun2nix = inputs.bun2nix.packages.${system}.bun2nix.overrideAttrs (old: {
            patches = (old.patches or [ ]) ++ [
              (pkgs.fetchpatch {
                name = "bun2nix-pr-110-lockfile-v2-v3.patch";
                url = "https://github.com/nix-community/bun2nix/commit/0456acb1b7394fc14c414b056aa889df5124943a.patch";
                hash = "sha256-mGmIuMrizTJPKwcB9Jqiewjza9HJ4n9Evxynb00YVsg=";
              })
            ];
            # The patch is relative to the bun2nix repository; the package builds programs/bun2nix.
            patchFlags = [ "-p3" ];
          });

          # ENV-001: the JavaScript dependencies of ui/ as a Bun install cache, built from ui/bun.nix
          # (`just gen-bun-nix`); `just ui-install` installs from it offline. Workspace packages (`@omfp/*`) are
          # linked from ui/packages by `bun install`, not read from the cache: leaving them out keeps the cache,
          # and with it the shell, from changing with every source edit. `@napi-rs/canvas` (an optional dependency
          # of `pdfjs-dist`, its canvas under Node, with one native package per platform) is left out too: the
          # browser has its own canvas, and the install skips an optional package missing from the cache.
          uiBunNix = import ./ui/bun.nix;
          uiBunDeps = bun2nix.fetchBunDeps {
            bunNix = lib.setFunctionArgs (
              args:
              lib.filterAttrs (name: _: !(lib.hasPrefix "@omfp/" name || lib.hasPrefix "@napi-rs/canvas" name)) (
                uiBunNix args
              )
            ) (lib.functionArgs uiBunNix);
          };

          # The workspace version (ENV-071): ui/package.json's.
          inherit (lib.importJSON ./ui/package.json) version;

          # ENV-068: the release web bundle (nix/web.nix) and the TypeScript daemon serving it (nix/daemon.nix).
          omfpWeb = pkgs.callPackage ./nix/web.nix {
            inherit bun2nix version;
            bunDeps = uiBunDeps;
          };
          omfpDaemon = pkgs.callPackage ./nix/daemon.nix {
            inherit bun2nix version;
            bunDeps = uiBunDeps;
            web = omfpWeb;
          };

          # ENV-069: the desktop shell (nix/package.nix): the `omfp` command, the daemon and Electron.
          omfpDesktop = pkgs.callPackage ./nix/package.nix {
            inherit electron version;
            daemon = omfpDaemon;
          };
        in
        {
          packages = {
            omfp = omfpDesktop;
            omfp-headless = omfpDaemon;
            omfp-web = omfpWeb;
            default = config.packages.omfp;
          };

          # ENV-066, ENV-088: the home-manager module evaluates to the expected unit (built by `just package`).
          checks.home-manager-module = pkgs.callPackage ./nix/home-manager-check.nix {
            module = import ./nix/home-manager.nix { inherit (inputs) self; };
            package = config.packages.omfp-headless;
          };

          formatter = pkgs.nixfmt;

          # Hooks run on commit (installed by the dev shell) and as `checks.<system>.pre-commit`.
          pre-commit.settings = {
            # ENV-040: nixpkgs' pre-commit sets DOTNET_ROOT and checks against a source-built .NET SDK, which
            # cache.nixos.org does not have for aarch64-darwin (hours of building): skip its tests and that env there.
            package =
              if pkgs.stdenv.hostPlatform.isDarwin then
                (pkgs.pre-commit.overridePythonAttrs { env = { }; }).overrideAttrs {
                  doCheck = false;
                  doInstallCheck = false;
                  # nixpkgs' pytest hook runs as a pre-dist phase whatever doCheck says.
                  dontUsePytestCheck = true;
                }
              else
                pkgs.pre-commit;
            hooks = {
              # Nix
              nixfmt.enable = true;
              deadnix = {
                enable = true;
                # Generated by bun2nix (`just gen-bun-nix`), which declares every fetcher it may use.
                excludes = [ "^ui/bun\\.nix$" ];
              };
              statix.enable = true;
              # TOML, Markdown, spelling
              taplo.enable = true;
              markdownlint = {
                enable = true;
                settings.configuration = {
                  MD013 = false; # line length: tables and long requirement rows
                  MD024.siblings_only = true; # repeated headings across sections
                };
              };
              typos = {
                enable = true;
                # Recorded agent output (streamed deltas split words at arbitrary points) and the base64 test vectors
                # of RFC 8291 (Web Push encryption).
                excludes = [
                  "^ui/test/fixtures/"
                  "^ui/packages/daemon/test/push/webpush\\.test\\.ts$"
                ];
              };
              # Generic hygiene
              check-merge-conflicts.enable = true;
              check-toml.enable = true;
              check-yaml.enable = true;
              end-of-file-fixer.enable = true;
              trim-trailing-whitespace.enable = true;
              # Conventional Commits on the commit message
              # (commitizen instead of convco: nixpkgs' convco 0.7.2 fails to build against libgit2.)
              commitizen.enable = true;
            };
          };

          devShells.default = pkgs.mkShell {
            packages = [
              # TypeScript (D-10, D-25): Bun is runtime, package manager and test runner of the daemon, the UI and
              # the command line; Electron runs the desktop shell (ui/packages/desktop). The JS dependencies come
              # from Nix (ENV-001): bun2nix turns ui/bun.lock into ui/bun.nix, whose Bun cache `just ui-install`
              # installs from offline. Biome comes from nixpkgs: the npm build is a dynamically linked glibc binary
              # NixOS cannot run.
              pkgs.bun
              electron
              bun2nix
              pkgs.biome

              # pi's `find` and `grep` tools and omfp's `ast_grep`/`ast_edit` run these from PATH (the daemon sets
              # PI_OFFLINE: no download); its tools and the daemon run git.
              pkgs.fd
              pkgs.ripgrep
              pkgs.ast-grep
              pkgs.git

              # Utilities
              pkgs.just
              pkgs.jq
              pkgs.nixfmt
              # GitHub Actions workflow lint (`just check`, .github/workflows)
              pkgs.actionlint
              # The release packages (contrib/release): their downloads, the zips of Bun, Electron and ast-grep; dash
              # runs the release's install.sh in its tests, a POSIX shell that is not bash
              pkgs.curl
              pkgs.unzip
              pkgs.dash
            ]
            ++ config.pre-commit.settings.enabledPackages
            ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [
              # `just test-e2e` with the Mac's own Google Chrome (nixpkgs has no Chromium here), whose major version must
              # match; without this, a quarantined chromedriver on the user's PATH opens a Gatekeeper dialog. setsid is
              # util-linux's.
              pkgs.chromedriver
              pkgs.util-linux
            ]
            ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              # Web UI E2E over WebDriver (versions aligned in nixpkgs)
              pkgs.chromium
              pkgs.chromedriver
              # Desktop window tests under a virtual X server, on a private session bus (UI-195, TST-061)
              pkgs.xvfb
              pkgs.dbus
              # The AppImage's squashfs (`just package-appimage`)
              pkgs.squashfsTools
              # pgrep, which the release's install.sh asks on macOS, run for real by its tests on Linux
              pkgs.procps
            ];

            env = {
              OMFP_BUN_CACHE = "${uiBunDeps}/share/bun-cache";
              # The desktop shell's Electron (`omfp desktop`, `just desktop`, `just test-desktop`).
              OMFP_ELECTRON = lib.getExe electron;
            }
            // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
              CHROME_BIN = lib.getExe pkgs.chromium;
              # The only fonts of the e2e browsers (ui/packages/e2e), never the host's: CI's purged runner has none,
              # and Chromium's renderer crashes without any. fontconfig's own rules map the generic families (and a
              # "Mono" or "Serif" in a family name) onto DejaVu.
              OMFP_E2E_FONTCONFIG_FILE = pkgs.writeText "omfp-e2e-fonts.conf" ''
                <?xml version="1.0"?>
                <!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
                <fontconfig>
                  <dir>${pkgs.dejavu_fonts}</dir>
                  <cachedir prefix="xdg">fontconfig</cachedir>
                  ${lib.concatMapStrings
                    (rules: "<include>${pkgs.fontconfig.out}/etc/fonts/conf.d/${rules}</include>")
                    [
                      "45-latin.conf"
                      "48-guessfamily.conf"
                      "49-sansserif.conf"
                      "60-latin.conf"
                    ]
                  }
                </fontconfig>
              '';
            };

            shellHook = ''
              ${config.pre-commit.installationScript}
              echo "omfp dev shell — bun $(bun --version), electron ${electron.version}"
            '';
          };
        };
    };
}
