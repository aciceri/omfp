---
title: Install
description: Installing omfp with Nix, from a release or from a checkout, and running its daemon as a service.
sidebar:
  order: 2
---

## With Nix

On Linux and on macOS with Apple silicon: `nix profile install github:aciceri/omfp`, or try it with
`nix run github:aciceri/omfp -- desktop`. It brings the pinned pi with it.

`nix build .#omfp` (or the flake's `packages.<system>.omfp` in your configuration) builds `bin/omfp` with the desktop
window, the daemon and the web UI, on `x86_64-linux`, `aarch64-linux` and `aarch64-darwin`; `.#omfp-headless` is the
daemon and the web UI alone, for servers. On macOS the package also holds `Applications/omfp.app`: in
`environment.systemPackages` of nix-darwin it shows up in `/Applications/Nix Apps`, in `home.packages` of home-manager
in `~/Applications/Home Manager Apps`, so Spotlight and Launchpad find it. The app is ad-hoc signed: macOS asks for the
microphone again after each update.

## Without Nix

Download from the [releases](https://github.com/aciceri/omfp/releases); each one comes with Bun and the daemon.

- **macOS (Apple silicon, macOS 14.5+)**: run
  `curl -fsSL https://github.com/aciceri/omfp/releases/latest/download/install.sh | sh`. It downloads the app, checks
  it against `SHA256SUMS` and puts it in `/Applications` (`OMFP_APPLICATIONS=~/Applications` for another folder); run
  it again to update. Or open `omfp-<version>-macos-arm64.dmg` and drag omfp to Applications: unless a release says it
  is notarized, macOS refuses to open it the first time; open it once, then allow it in System Settings → Privacy &
  Security → Open Anyway (or run `xattr -dr com.apple.quarantine /Applications/omfp.app`).
- **Linux desktop (x86_64, Flatpak)**: `flatpak install --user omfp-<version>-linux-x86_64.flatpak`, then start omfp
  from your app menu or with `flatpak run io.github.aciceri.omfp desktop`. The window lives in the sandbox, but the
  daemon, the agents' commands and the jobs' commands run on your machine on purpose (they need your tools and
  repositories), so the app has full access to your account. Keep workspaces and repositories in your home directory.
- **Linux server (x86_64, glibc)**: unpack `omfp-<version>-linux-x86_64.tar.gz`, run `./omfp-daemon` and open the URL
  it prints (the browser UI, no desktop window).

To check a download, compare `shasum -a 256 <file>` (macOS) or `sha256sum <file>` (Linux) with its line in the
release's `SHA256SUMS`.

## From a checkout

Inside the Nix dev shell:

```sh
nix develop
just serve-next    # build the web UI and run the daemon on its own places; open the printed URL
just desktop       # the desktop window on the local daemon (started in the background if none answers)
```

`just serve-next` passes its arguments to the daemon, e.g. `just serve-next --listen 127.0.0.1:7415`; `just --list`
shows the other recipes. [AGENTS.md](https://github.com/aciceri/omfp/blob/master/AGENTS.md) is the contributor guide.

## Where omfp keeps things

This version (omfp-next, on the TypeScript daemon) runs side by side with the earlier omfp on the Rust daemon: it keeps
its own places and never touches the earlier one's.

| What | Where | Option |
| --- | --- | --- |
| Data (threads, store, logins, token) | `~/.local/share/omfp-next` | `--data <dir>` |
| Workspaces root | `~/.omfp-next` | `--home <dir>` |
| Config folder (`init.ts`, `theme.css`) | `~/.config/omfp-next` | `--config <dir>` |
| Address | `127.0.0.1:7414` | `--listen <host:port>` |

## The daemon as a service

`omfp desktop` starts a daemon in the background when none answers, and it keeps running after the window closes; it
appends its log to `daemon.log` in the data directory. On Linux that daemon runs under `omfp daemon --tray`, which
shows it in the system tray with its threads and a menu to open windows and quit it. To start the daemon with your
session and restart it when it fails, run `omfp daemon` (every argument goes to the daemon; `--tray` first) as a
systemd user service:

- **home-manager**: import the flake's module and enable it; it restarts the daemon whenever the package changes.

  ```nix
  imports = [ omfp.homeManagerModules.default ];
  services.omfp = {
    enable = true;
    tray = true;            # in the system tray, with the graphical session (needs the `omfp` package)
    # package = omfp.packages.${pkgs.system}.omfp-headless;   # a server: no window, no tray
    # extraArgs = [ "--listen" "127.0.0.1:7421" ];
  };
  ```

- **NixOS without home-manager**: `systemd.packages = [ omfp.packages.${pkgs.system}.omfp ];` and
  `systemd.user.services.omfp.wantedBy = [ "default.target" ];`. A profile install:
  `systemctl --user link ~/.nix-profile/lib/systemd/user/omfp.service && systemctl --user enable --now omfp`.
- **Elsewhere**: copy
  [contrib/systemd/omfp.service](https://github.com/aciceri/omfp/blob/master/contrib/systemd/omfp.service) to
  `~/.config/systemd/user/`, put the path of your `omfp` in its `ExecStart` (in place of `@omfp@`), then
  `systemctl --user enable --now omfp`.

The service runs with the user manager's environment: tools the agents need must be on its `PATH`
(`systemctl --user show-environment`; `systemctl --user import-environment PATH` from your session, or `Environment=`
in the unit). Its log goes to the journal. After an upgrade, `systemctl --user restart omfp` switches to the new
package; a stop marks the turns it cuts, and their threads offer Resume.
