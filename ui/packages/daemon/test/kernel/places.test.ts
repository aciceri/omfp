// omfp's default places (`src/places.ts`) and the desktop command's (`desktop/src/daemon.ts`): XDG base directories
// when set to absolute paths, else the home's defaults.

import { expect, test } from "bun:test";
import * as desktop from "../../../desktop/src/daemon.ts";
import { defaultConfigDir, defaultDataDir, defaultHome } from "../../src/places.ts";

// spec: DMN-1410
test("the data and config places follow XDG_DATA_HOME and XDG_CONFIG_HOME, else the home's defaults", () => {
  const home = "/home/user";
  for (const [data, config] of [
    [defaultDataDir, defaultConfigDir],
    [desktop.defaultDataDir, desktop.defaultConfigDir],
  ] as const) {
    expect(data({}, home)).toBe("/home/user/.local/share/omfp");
    expect(config({}, home)).toBe("/home/user/.config/omfp");
    const xdg = { XDG_DATA_HOME: "/data", XDG_CONFIG_HOME: "/conf" };
    expect(data(xdg, home)).toBe("/data/omfp");
    expect(config(xdg, home)).toBe("/conf/omfp");
    // Empty or relative values are ignored, as the XDG Base Directory specification says.
    const ignored = { XDG_DATA_HOME: "", XDG_CONFIG_HOME: "relative/conf" };
    expect(data(ignored, home)).toBe("/home/user/.local/share/omfp");
    expect(config(ignored, home)).toBe("/home/user/.config/omfp");
  }
  expect(defaultHome(home)).toBe("/home/user/.omfp");
});
