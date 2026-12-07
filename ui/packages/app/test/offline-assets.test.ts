/** Build-time selection of the scripts needed before a browser can render the app (UI-1601). */

import { expect, test } from "bun:test";
import { eagerScripts } from "../offline-assets.ts";

// spec: UI-1601
test("prewarms the static app and widget import map graphs without following dynamic feature edges", async () => {
  const files = new Map([
    ["/main-a.js", 'import "./core-b.js"; export { startup } from "/startup-c.js"; import("./lazy-d.js");'],
    ["/widget-runtime-a.js", 'import "/widget-runtime-helper-b.js"; import("./lazy-d.js");'],
    ["/widget-runtime-helper-b.js", "export {}"],
    ["/core-b.js", 'import "./main-a.js"; import "https://elsewhere.invalid/core-b.js";'],
    ["/startup-c.js", "export const startup = 42;"],
    ["/lazy-d.js", 'import "./nested-lazy-e.js";'],
    ["/nested-lazy-e.js", "export {}"],
  ]);
  const eager = await eagerScripts(["/main-a.js", "/widget-runtime-a.js"], new Set(files.keys()), async (path) => {
    const source = files.get(path);
    if (source === undefined) throw new Error(`unexpected source ${path}`);
    return source;
  });
  expect([...eager].sort()).toEqual([
    "/core-b.js",
    "/main-a.js",
    "/startup-c.js",
    "/widget-runtime-a.js",
    "/widget-runtime-helper-b.js",
  ]);
});
