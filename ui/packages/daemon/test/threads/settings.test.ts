// Daemon-wide settings and the user theme from the user's config folder (a temporary one): `config.toml` read at start
// and published on the index, `settings.set` merged into it keeping its comments, a broken file reported while the
// previous settings stay, archive retention from `[daemon]`, and the theme through `theme.set` and `/theme.css`.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_TOPIC } from "@omfp/protocol";
import { CallError } from "../../../client/src/index.ts";
import { setKey } from "../../src/features/settings/toml.ts";
import { deleteArchivedAfterMs, parseConfig } from "../../src/features/settings.ts";
import { until } from "../kernel/support.ts";
import { cleanup, client, started, workspaceIds } from "./support.ts";

const folders: string[] = [];

afterEach(async () => {
  await cleanup();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function configDir(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  folders.push(dir);
  mkdirSync(dir, { recursive: true });
  if (config !== undefined) writeFileSync(join(dir, "config.toml"), config);
  return dir;
}

const CONFIG = `# my omfp
[daemon]
bind = "127.0.0.1:7420"  # the old daemon's: ignored
delete_archived_after = "2d"

[ui]
density = "compact"   # small
font_size = 15

[keymap]
"Space t" = "window.theme"
"g g" = ""

[keymap.threads]
"Ctrl-j" = "thread.next"
`;

// spec: DMN-1063
// spec: PRT-231
test("the config file's settings are served, merged back with their comments, and reloaded", async () => {
  const dir = configDir(CONFIG);
  const { test: daemon, kernel } = await started({ configDir: dir });
  const user = client(daemon);
  const settings = await user.call("settings.get", {});
  expect(settings).toEqual({
    daemon: { deleteArchivedAfter: "2d" },
    ui: { density: "compact", fontSize: 15 },
    keymap: [
      { mode: "normal", keys: "Space t", command: "window.theme" },
      { mode: "normal", keys: "g g", command: "" },
      { mode: "threads", keys: "Ctrl-j", command: "thread.next" },
    ],
    error: null,
  });
  expect(await deleteArchivedAfterMs(kernel)).toBe(2 * 86_400_000);
  user.subscribe(INDEX_TOPIC);
  await until(user, "the settings on the index", (model) => model.index.settings.ui.density === "compact");

  const updated = await user.call("settings.set", {
    ui: { density: "normal", theme: "nord", recentThreads: "all", fonts: { prose: "Literata, serif" } },
    keymap: [{ mode: "insert", keys: "Ctrl-s", command: "composer.send" }],
    daemon: { deleteArchivedAfter: "0" },
  });
  expect(updated.ui).toEqual({
    density: "normal",
    fontSize: 15,
    theme: "nord",
    recentThreads: "all",
    fonts: { prose: "Literata, serif" },
  });
  expect(updated.daemon).toEqual({ deleteArchivedAfter: "never" });
  expect(await deleteArchivedAfterMs(kernel)).toBeUndefined();
  const written = readFileSync(join(dir, "config.toml"), "utf8");
  expect(written).toContain('density = "normal"   # small');
  expect(written).toContain("# my omfp");
  expect(written).toContain('bind = "127.0.0.1:7420"  # the old daemon\'s: ignored');
  expect(written).toContain('[ui.fonts]\nprose = "Literata, serif"');
  expect(written).toContain('[keymap.insert]\nCtrl-s = "composer.send"');
  await until(user, "the set settings on the index", (model) => model.index.settings.ui.theme === "nord");

  // A wrong value is refused and nothing is written.
  const refused = await user.call("settings.set", { ui: { density: "huge" as "compact" } }).catch((error) => error);
  expect(refused instanceof CallError && refused.failure.kind === "daemon" && refused.failure.error.code).toBe(
    "bad_request",
  );
  expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(written);

  // An edit on disk is read again; a broken one keeps the previous settings and says why.
  writeFileSync(join(dir, "config.toml"), `${written}\n[ui]\nwhat = 1\n`);
  await until(user, "the broken file's error", (model) => model.index.settings.error !== null);
  expect(user.model.index.settings.ui.theme).toBe("nord");
  writeFileSync(join(dir, "config.toml"), '[ui]\nskin = "boring"\n');
  await until(user, "the fixed file", (model) => model.index.settings.ui.skin === "boring");
  expect(user.model.index.settings.error).toBeNull();
});

// spec: DMN-1077
test("a config file or a theme over 1 MiB is not read: the config's error says so, the theme is ignored", async () => {
  const dir = configDir('[ui]\ntheme = "matugen"\n');
  writeFileSync(join(dir, "theme.css"), "body {}");
  const { test: daemon } = await started({ configDir: dir });
  const user = client(daemon);
  user.subscribe(INDEX_TOPIC);
  expect(await user.call("theme.get", {})).toEqual({ css: "body {}" });
  writeFileSync(join(dir, "config.toml"), `# ${"x".repeat(1024 * 1024)}\n[ui]\nskin = "boring"\n`);
  await until(user, "the size error", (model) => (model.index.settings.error ?? "").includes("at most 1048576"));
  expect(user.model.index.settings.ui).toEqual({ theme: "matugen" });
  writeFileSync(join(dir, "theme.css"), `/* ${"y".repeat(1024 * 1024)} */`);
  writeFileSync(join(dir, "config.toml"), '[ui]\ntheme = "matugen"\nskin = "boring"\n');
  await until(user, "the next valid config", (model) => model.index.settings.ui.skin === "boring");
  expect(await user.call("theme.get", {})).toEqual({ css: "body {}" });
});

// spec: DMN-1061
test("the startup cleanup of archived threads follows the config file's retention, not the default", async () => {
  const dir = configDir('[daemon]\ndelete_archived_after = "never"\n');
  const first = await started({ configDir: dir });
  const user = client(first.test);
  const [workspaceId] = await workspaceIds(user);
  if (workspaceId === undefined) throw new Error("no workspace");
  const old = await user.call("threads.create", { workspace: { id: workspaceId }, title: "old" });
  await user.call("threads.archive", { threadId: old.id });
  // Archived long before the default seven days.
  first.kernel.threads.update(old.id, { archivedAt: 1 });
  user.close();
  await first.test.stop();

  const second = await started({ configDir: dir }, first.test);
  await client(second.test).call("settings.get", {});
  expect(second.kernel.threads.get(old.id)).toBeDefined();
});

// spec: DMN-1063
test("config values are checked like the Rust daemon's", () => {
  expect(() => parseConfig("[ui]\nfont_size = 40\n")).toThrow("font_size");
  expect(() => parseConfig('[ui]\nrecent_threads = "some"\n')).toThrow("recent_threads");
  expect(() => parseConfig('[keymap.nowhere]\n"x" = "y"\n')).toThrow("keymap");
  expect(() => parseConfig('[daemon]\ndelete_archived_after = "7 days"\n')).toThrow("no time");
  expect(parseConfig('[daemon]\ndelete_archived_after = "3h"\n').deleteArchivedAfterMs).toBe(3 * 3_600_000);
  expect(parseConfig("").deleteArchivedAfterMs).toBe(7 * 86_400_000);
  expect(setKey('[ui] # look\nskin = "crush" # mine\n', "ui", "skin", '"boring"')).toBe(
    '[ui] # look\nskin = "boring" # mine\n',
  );
  expect(setKey('a = "x # y"\n[ui]\n', "ui", "theme", '"nord"')).toBe('a = "x # y"\n[ui]\ntheme = "nord"\n');
});

// spec: DMN-1063
test("a table written inline or with dotted keys is edited where it is, so the file still parses", () => {
  const inline = '[ui]\nfonts = { prose = "Literata", code = "Commit Mono" } # mine\n';
  const edited = setKey(inline, "ui.fonts", "prose", '"Iosevka"');
  expect(edited).toBe('[ui]\nfonts = { prose = "Iosevka", code = "Commit Mono" } # mine\n');
  expect(parseConfig(edited).settings.ui.fonts).toEqual({ prose: "Iosevka", code: "Commit Mono" });
  expect(setKey(inline, "ui.fonts", "ui", '"Inter"')).toContain(
    'fonts = { prose = "Literata", code = "Commit Mono", ui = "Inter" }',
  );

  const dotted = '[ui]\nfonts.prose = "Literata"\nskin = "boring"\n';
  expect(setKey(dotted, "ui.fonts", "prose", '"Iosevka"')).toBe('[ui]\nfonts.prose = "Iosevka"\nskin = "boring"\n');
  const added = setKey(dotted, "ui.fonts", "code", '"Commit Mono"');
  expect(parseConfig(added).settings.ui).toEqual({ fonts: { prose: "Literata", code: "Commit Mono" }, skin: "boring" });

  const root = 'ui.fonts.prose = "Literata"\n';
  expect(parseConfig(setKey(root, "ui.fonts", "code", '"Mono"')).settings.ui.fonts).toEqual({
    prose: "Literata",
    code: "Mono",
  });
  const rootInline = 'ui = { skin = "boring" }\n';
  expect(parseConfig(setKey(rootInline, "ui", "theme", '"nord"')).settings.ui).toEqual({
    skin: "boring",
    theme: "nord",
  });
});

// spec: DMN-1073
test("the user theme is read from the config folder, set with theme.set and served at /theme.css", async () => {
  const dir = configDir('[ui]\ntheme = "matugen"\n');
  writeFileSync(join(dir, "theme.css"), ":root { --accent: red; }");
  const { test: daemon } = await started({ configDir: dir });
  const user = client(daemon);
  expect(await user.call("theme.get", {})).toEqual({ css: ":root { --accent: red; }" });
  const origin = daemon.daemon.url.replace(/^ws/, "http").replace(/\/api\/ws$/, "");
  const served = await fetch(`${origin}/theme.css`);
  expect(served.headers.get("content-type")).toContain("text/css");
  expect(await served.text()).toBe(":root { --accent: red; }");

  user.subscribe(INDEX_TOPIC);
  await user.call("theme.set", { css: "body { color: blue; }" });
  await until(user, "the new theme", (model) => model.index.theme.css === "body { color: blue; }");
  expect(readFileSync(join(dir, "theme.css"), "utf8")).toBe("body { color: blue; }");
  expect(await (await fetch(`${origin}/theme.css`)).text()).toBe("body { color: blue; }");
  const tooBig = await user.call("theme.set", { css: "x".repeat(1024 * 1024 + 1) }).catch((error) => error);
  expect(tooBig instanceof CallError).toBe(true);
  // Only the `matugen` theme applies the user's CSS.
  await user.call("settings.set", { ui: { theme: "nord" } });
  expect(await (await fetch(`${origin}/theme.css`)).text()).toBe("");
  await user.call("theme.set", { css: null });
  expect(await user.call("theme.get", {})).toEqual({ css: null });
});

// spec: DMN-1063
test("without a config folder the settings live in memory", async () => {
  const { test: daemon } = await started();
  const user = client(daemon);
  expect(await user.call("settings.get", {})).toEqual({ ui: {}, keymap: [], error: null });
  const set = await user.call("settings.set", { ui: { motion: "reduced" } });
  expect(set.ui).toEqual({ motion: "reduced" });
  expect(await user.call("theme.get", {})).toEqual({ css: null });
});
