// The starter `init.ts` (`kernel/starter.ts`): written once where none is, never over the user's own, and loading the
// default flavor (its look, keys and slots reach the daemon's settings) and the browser plugin when the daemon runs it.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LAYOUT } from "@omfp/flavor";
import { STARTER_INIT, writeStarterInit } from "../../src/kernel/starter.ts";
import { agents } from "../agents/support.ts";

const root = mkdtempSync(join(tmpdir(), "omfp-starter-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the starter init file", () => {
  // spec: DMN-1218
  test("is written, with its folder, where no init file is; never over an existing one", () => {
    const file = join(root, "config", "omfp", "init.ts");
    expect(writeStarterInit(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(STARTER_INIT);
    writeFileSync(file, "export default () => {};\n");
    expect(writeStarterInit(file)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("export default () => {};\n");
  });

  // spec: DMN-1218, DMN-1219, UI-100
  test("loads the default flavor: its look, keys, slots and view are the daemon's settings", async () => {
    const a = await agents({}, { userInit: STARTER_INIT });
    try {
      const settings = await a.client.call("settings.get", {});
      expect([settings.error, settings.ui.skin, settings.ui.theme]).toEqual([null, "crush", "synth"]);
      expect(settings.shell).toEqual({
        left: "omfp:threads",
        modeLine: "omfp:views",
        phoneBar: "omfp:areas",
        transcriptRail: "omfp:rail",
      });
      // The flavor's view stands in, in windows, for a workspace's views not arrived yet.
      expect(settings.views).toEqual({ default: { id: "default", title: "Default", layout: DEFAULT_LAYOUT } });
      expect(settings.keymap).toContainEqual({ mode: "threads", keys: "j", command: "thread.next" });
    } finally {
      await a.cleanup();
    }
  }, 30_000);
});
