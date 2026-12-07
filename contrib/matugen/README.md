# omfp theme from matugen

[matugen](https://github.com/InioX/matugen) generates a Material 3 color scheme (from a wallpaper or a color);
`omfp.css` here is a matugen template that turns it into an omfp theme: CSS overriding the `--omfp-*` color tokens
for light and dark (UI-091). The theme is global to omfp and kept by the daemon, so every window (browser or desktop,
local or remote) picks it up live while the `matugen` theme is selected.

## Setup

1. Copy `omfp.css` to `~/.config/matugen/templates/omfp.css`.
2. Merge `config.toml` into `~/.config/matugen/config.toml` (the `[config.custom_colors]` entries are required: the
   template uses `success` and `warning`).
3. Run matugen, e.g. `matugen image ~/wallpaper.png` or `matugen color hex "#6750a4"`.
4. Select the `matugen` theme: `:theme matugen` in a window (or `:set theme=matugen`) until an init reload or daemon restart, and
   `ctx.settings({ ui: { theme: "matugen" } })` in `~/.config/omfp/init.ts` to keep it. With any other theme the
   daemon keeps the generated theme but the windows do not show it; selecting `matugen` again shows the latest one.
   Without a generated theme, `matugen` is Synth.

Shells that run matugen for you and add your templates to theirs (DankMaterialShell and its forks, with "Run user
templates") use absolute paths in `input_path`/`output_path` and do not pass `[config.custom_colors]` to user templates:
there, delete the `--omfp-success`, `--omfp-on-success`, `--omfp-warning` and `--omfp-on-warning` lines from the
template (omfp keeps its built-in status colors) or the whole template fails to render.

Where the theme goes:

- **Daemon on this machine**: the template's `output_path` is `~/.config/omfp/theme.css`, the file the daemon
  follows on its host (`theme.css` in the folder `--config` names). Every change is pushed to all windows.
- **Remote daemon**: uncomment the `post_hook`, which runs `omfp theme set <file> --daemon <url> --token <token>`
  after each generation (the daemon stores it like `theme.set`; `--daemon`/`--token` default to the local daemon). A
  desktop window opened with `omfp desktop --connect <url> --token <token>` also pushes this machine's
  `~/.config/omfp/theme.css` to that daemon while it runs.

`omfp theme set` works with any CSS file, so a hand-written theme overriding a few tokens is fine too; it shows with
the `matugen` theme as well. An empty theme (an empty file, or `theme.set` with `css: null`) makes `matugen` show
Synth.

## How it overrides

With the `matugen` theme the windows put the theme over Synth's tokens, which live in `@layer omfp-tokens`
(`ui/packages/kit/src/tokens.css`); the template is unlayered, so its declarations always win. Like the built-in
themes it is one `:root` rule whose roles are `light-dark({{colors.<name>.light.hex}}, {{colors.<name>.dark.hex}})`,
so the color-scheme switch (`:theme light|dark|system`) keeps working: omfp sets `color-scheme` on the root (the
system's, or the forced one), which picks the side. A hand-written theme may also put its dark values under
`@media (prefers-color-scheme: dark) { :root:not([data-color-scheme="light"]) }` and
`:root[data-color-scheme="dark"]` instead.

Only the roles are needed: gradients, hover, selection, focus, diff and status colors are derived from them in the
built-in tokens (UI-135, UI-136), so they follow the theme. Fonts, sizes, spacing, radii and density are not part of the
template; add declarations for `--omfp-font-prose`, `--omfp-font-code`, … to the generated `:root` rule (or the
template) to change them. The overall text size is the `ui.fontSize` setting (`ctx.settings` in the user's init.ts;
root font size in px, default 17; every rem-based token scales with it).

## Token mapping

See [the template](omfp.css) for the full mapping. For example, `--omfp-on-primary` uses matugen's `on_primary`
role in both color schemes. The `success` and `warning` roles and their `on_*` variants come from the custom colors
in [config.toml](config.toml).
