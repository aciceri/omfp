/**
 * L0: the agents' docs (`omfp://docs/<topic>`, `ui/packages/daemon/docs/<topic>.md`) list only names `omfp/sdk` and
 * `omfp/kit` export, name every built-in widget, and say what agents writing widgets, views, init files and jobs need.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as kit from "omfp/kit";
import type { InitApi, ViewsApi } from "omfp/sdk";
import * as sdk from "omfp/sdk";
import { BUILTIN_WIDGETS } from "../../src/view/registry.ts";

const DIR = join(import.meta.dir, "../../../daemon/docs");
const doc = (topic: string) => readFileSync(join(DIR, `${topic}.md`), "utf8");

/** `fact` itself when `text` holds it, else a message naming it (so a failure lists what is missing). */
function holds(text: string, facts: readonly string[]): string[] {
  return facts.filter((fact) => !text.includes(fact)).map((fact) => `missing: ${fact}`);
}

/** Every identifier in backticks at the start of the first cell of `text`'s table rows (`useJob(command)` →
 * `useJob`; `` `Badge`, `Chip` `` → both). */
function documented(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((line) =>
      [...(line.split(" | ")[0] ?? "").matchAll(/`([A-Za-z_$][\w$]*)/g)].map((match) => match[1] ?? ""),
    );
}

describe("references", () => {
  // spec: AGT-016, AGT-025
  test("every name the omfp/sdk tables list is exported by omfp/sdk", () => {
    const names = documented(doc("sdk"));
    expect(names.length).toBeGreaterThan(40);
    expect(names.filter((name) => !(name in sdk))).toEqual([]);
  });

  // spec: AGT-017, AGT-025
  test("every name the omfp/kit components table lists is exported by omfp/kit", () => {
    const text = doc("kit");
    const names = documented(text.slice(text.indexOf("\n## Components\n")));
    expect(names.length).toBeGreaterThan(30);
    expect(names.filter((name) => !(name in kit))).toEqual([]);
  });

  // spec: UI-679, AGT-025
  test("the built-ins page names every built-in, omfp:web with the mount that places it", () => {
    const text = doc("builtins");
    expect([...BUILTIN_WIDGETS.keys()].filter((name) => !text.includes(`\`${name}\``))).toEqual([]);
    expect(
      holds(text, [
        "`omfp:web` (`{ url, title? }`",
        'views.mount { id: "preview", widget: "omfp:web", props: { url: "http://localhost:5173/" } }',
        "views.mount_update",
        "except omfp's own\naddress",
        "The page cannot navigate the window",
        "`X-Frame-Options`, CSP\n`frame-ancestors`",
      ]),
    ).toEqual([]);
    expect(holds(doc("kit"), ["| `WebView` |", "| `WebFrame` |", "A browser of your own"])).toEqual([]);
  });
});

describe("checking and the window", () => {
  // spec: AGT-083
  test("the docs walk agents through checking their work in the window", () => {
    expect(
      holds(doc("checking"), [
        "an\nagent calls with `omfp_call`",
        "`windows.check_widget { widget }`",
        "out of sight",
        "`windows.list`, then `windows.state { windowId }`",
        '`windows.run { command: "view.switch", args: ["<view>"] }`',
        "It never runs code",
      ]),
    ).toEqual([]);
    expect(
      holds(doc("window"), ["## Agents and the window", "`windows.state`", "`windows.run`", "never code"]),
    ).toEqual([]);
  });

  // spec: AGT-078
  test("the window page describes the left column, the mode line and the `:` line, and points at every key", () => {
    expect(holds(doc("window"), ["## Left column", "## Mode line", "## The `:` line", "omfp://keymap"])).toEqual([]);
  });

  // spec: UI-364
  test("the window page says how Up and Down walk the sent prompts and in which order", () => {
    expect(
      holds(doc("window"), [
        "`Up` with the caret on the\ncomposer's first line recalls the prompts you sent",
        "this thread's first, then its workspace's, then every other",
        "`Down` on the last line goes back and, past the newest, restores what you had typed",
      ]),
    ).toEqual([]);
  });

  // spec: UI-373
  test("the docs say a reveal opens a tab of the main slot, and when it floats", () => {
    expect(
      holds(doc("views"), [
        "a closable tab of the `main` slot after the open files",
        "only a view without a `main` slot floats it in a panel",
      ]),
    ).toEqual([]);
    expect(holds(doc("sdk"), ["| `REVEAL_WIDGET` |"])).toEqual([]);
    expect(
      holds(doc("window"), ["## File and widget tabs", "when something reveals it", "floats\nit in a panel"]),
    ).toEqual([]);
  });
});

describe("views and init files for agents", () => {
  // spec: AGT-073
  test("the docs teach init files: daemon-side declarations, window modules, the API, errors and describe", () => {
    expect(
      holds(doc("init"), [
        "**Editing an init file does nothing by itself.**",
        "`:reload-init` in the window, `workspaces.reload_init`",
      ]),
    ).toEqual([]);
    expect(
      holds(doc("window-modules"), [
        '`ctx.window.load("./window.tsx")` has every window on the workspace import a module',
        "| `command(command)` |",
        "applied after the defaults, the user's daemon-wide bindings and the init files' `ctx.keys`",
        '`on(event, listener)` | `"attention"`',
        "the window names it in a banner",
        "removes any registrations that it made",
        "Other modules keep working.",
      ]),
    ).toEqual([]);
    expect(holds(doc("keys"), ["`:describe-key`", "`:describe-command <name>`"])).toEqual([]);
  });

  // spec: AGT-078
  test("the views page keeps the main slot and says what instance is for and how views switch", () => {
    expect(
      holds(doc("views"), [
        "**Keep the main slot**",
        "`instance`: names the node's state",
        "remembers the view per thread",
      ]),
    ).toEqual([]);
  });

  // spec: AGT-079
  test("omfp/sdk gives init files their types and the Layout class", () => {
    // Compiles only while the types are what the docs show: `omfp.views` is the `ViewsApi`.
    const viewsOf = (omfp: InitApi): ViewsApi => omfp.views;
    expect(typeof viewsOf).toBe("function");
    expect(typeof sdk.Layout).toBe("function");
    expect(
      holds(doc("window-modules"), [
        "export default function init(omfp: InitApi)",
        'import type { InitApi } from "omfp/sdk"',
      ]),
    ).toEqual([]);
  });
});

describe("jobs for agents", () => {
  // spec: AGT-087
  test("the jobs page says where and how a job runs, its limits, its retention and the job key", () => {
    expect(
      holds(doc("jobs"), [
        "`useJob(command, { key? })`",
        "stored as `jobkey:<key>`: `{ id, runs, command }`",
        "`sh -c <command>`, non-interactive and not a login shell",
        "**Working directory**: the workspace folder",
        "**Environment**: the daemon's, unchanged",
        "`systemctl --user show-environment`",
        "No dev shell applies",
        "`nix develop -c cargo test`",
        "stdin is `/dev/null`",
        "no timeout",
        "64 KiB",
        "1 MiB",
        "its 32 most recently finished jobs",
        "A daemon\nrestart forgets them all",
        "A job replaced under a `key` is\nforgotten at once",
      ]),
    ).toEqual([]);
  });
});

describe("form controls for agents", () => {
  // spec: AGT-088
  test("the docs send every control to the kit, with the Select pattern and its All entry", () => {
    expect(
      holds(doc("widgets"), [
        'never native `<select>`, `<input type="checkbox|radio|range|date|color">` or\n  `<datalist>`',
      ]),
    ).toEqual([]);
    expect(
      holds(doc("kit"), [
        "drawn by the platform",
        "`windows.check_widget` warns about each one it finds",
        "| `<select>` | `Select` |",
        '| `<input type="checkbox">` | `Checkbox` |',
        '| `<input type="radio">` | `RadioGroup` with `Radio` |',
        '| `<input type="range">` |',
        '| `<input type="date">` |',
        '| `<input type="color">` |',
        "| `<datalist>` |",
        'a sentinel id such as `"*"`',
        '{ id: "*", label: "All" }',
        "hideLabel",
        "selectedKey={status}",
      ]),
    ).toEqual([]);
  });
});
