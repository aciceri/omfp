# The desktop shell's Electron (D-25, ENV-069), at least the version ui/packages/desktop/package.json pins: nixpkgs'
# `electron` once it is that new, until then upstream's build of the pinned version through nixpkgs' own recipe for
# such builds. nixpkgs' channels can trail Electron's security releases by weeks. Raising the pin past nixpkgs needs
# the new hashes here (the build fails on the old ones): the zips' from the release's SHASUMS256.txt, `headers` from
# nixpkgs' pkgs/development/tools/electron/binary/info.json or the mismatch Nix reports.
{
  lib,
  path,
  callPackage,
  electron,
}:
let
  version = (lib.importJSON ../ui/packages/desktop/package.json).devDependencies.electron;
  hashes = {
    aarch64-darwin = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
    aarch64-linux = "95495383472fad0dd0ad369db46ec53b59ec74b47ce44efc3f67011b8b31eecc";
    x86_64-linux = "fac4e412c83c71d4fe78c098aba46486db84e76e7511bce28dfe914ee2c737a3";
    headers = "1yvwnbizi1qp7chmqcy9kgbz8b31mxm64wikdq0lwjf01s2d0smq";
  };
in
if lib.versionAtLeast electron.version version then
  electron
else
  callPackage (path + "/pkgs/development/tools/electron/binary/generic.nix") { } version hashes
