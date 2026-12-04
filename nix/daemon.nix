# ENV-068: the TypeScript daemon (ui/packages/daemon, D-25) as `bin/omfp-daemon`: Bun running the daemon's sources,
# installed with their dependencies from the same Bun install cache as the dev shell (`bunDeps`, built from
# ui/bun.nix), and serving the release web bundle (`--web`, which a later `--web` replaces). pi's `find` and `grep`
# tools run fd and ripgrep from PATH (never downloading them, PI_OFFLINE), omfp's `ast_grep`/`ast_edit` run ast-grep,
# and its tools and the daemon run git: fd, ripgrep and ast-grep first on PATH, git and gh (`@omfp/flavor`'s `pr://`
# and `issue://`) last, so the user's own win.
# `bin/omfp` runs the same daemon as `omfp daemon` does
# in the desktop package, so the systemd unit and the home-manager module work with either package (ENV-066, ENV-067).
#
# Not a `bun build --compile` executable: the daemon loads workspace and user init files at run time, rewriting their
# `@omfp/…` imports to the daemon's own source files, which a compiled executable does not have on disk.
{
  lib,
  stdenvNoCC,
  bun2nix,
  bun,
  bunDeps,
  makeWrapper,
  fd,
  ripgrep,
  ast-grep,
  gitMinimal,
  gh,
  web,
  version,
}:
stdenvNoCC.mkDerivation {
  pname = "omfp-daemon";
  inherit version bunDeps;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../ui/package.json
      ../ui/bun.lock
      ../ui/tsconfig.json
      ../ui/packages
    ];
  };

  nativeBuildInputs = [
    bun2nix.hook
    makeWrapper
  ];

  bunRoot = "ui";
  # As `just ui-install`: the lockfile as committed, nothing from the network. With the root's development tools:
  # `workspaces.check` type-checks a workspace's files with TypeScript and `@types/bun`.
  bunInstallFlags = [
    "--frozen-lockfile"
    "--offline"
  ];
  dontRunLifecycleScripts = true;

  buildPhase = ''
    runHook preBuild
    runHook postBuild
  '';

  # What the daemon runs: its package and the packages it imports (the default flavor the starter init.ts loads among
  # them), with their links into ui/node_modules, and the sources `workspaces.check` resolves a workspace's `@omfp/…`
  # imports to (kit, app).
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/lib/omfp/ui/packages" "$out/bin"
    cp -a ui/package.json ui/node_modules "$out/lib/omfp/ui/"
    for package in daemon browser flavor otel core protocol client kit app; do
      cp -a "ui/packages/$package" "$out/lib/omfp/ui/packages/"
    done
    rm -rf "$out/lib/omfp/ui/packages/"*/test "$out/lib/omfp/ui/packages/app/dist"
    makeWrapper ${lib.getExe bun} "$out/bin/omfp-daemon" \
      --add-flags "$out/lib/omfp/ui/packages/daemon/src/main.ts --web ${web}" \
      --prefix PATH : ${
        lib.makeBinPath [
          fd
          ripgrep
          ast-grep
        ]
      } \
      --suffix PATH : ${
        lib.makeBinPath [
          gitMinimal
          gh
        ]
      }
    cat > "$out/bin/omfp" <<EOF
    #!${stdenvNoCC.shell}
    # \`omfp daemon <args>\`, as the desktop package's omfp runs it.
    [ "\''${1-}" = daemon ] && shift
    exec "$out/bin/omfp-daemon" "\$@"
    EOF
    chmod +x "$out/bin/omfp"
    runHook postInstall
  '';

  # node_modules holds no program the store needs patched; the wrapper names its interpreters itself.
  dontFixup = true;

  meta = {
    description = "The omfp daemon: agent threads on the pi SDK, workspaces in code, the web UI";
    homepage = "https://omfp.dev";
    license = lib.licenses.gpl3Plus;
    mainProgram = "omfp";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
