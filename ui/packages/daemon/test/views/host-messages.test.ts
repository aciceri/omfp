// What a workspace's host declares or posts never ends the daemon (DMN-1715, DMN-1716): a real workspace host, the
// two init files that ended it before.

import { afterEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Feature } from "../../src/kernel/context.ts";
import { Signals } from "../workspace/harness.ts";
import { call, type ViewsTest, views, viewsTest } from "./support.ts";

const running: ViewsTest[] = [];

afterEach(async () => {
  for (const test of running.splice(0)) await test.stop();
});

// spec: DMN-1716
test("a workspace declaring a widget file that cannot be looked at leaves the daemon serving its other widgets", async () => {
  // A name too long to exist: the file system refuses to look at it.
  const unreadable = join(tmpdir(), `${"n".repeat(5000)}.tsx`);
  const t = await viewsTest({
    ".omfp/init.ts": `export default (ctx) => {
  ctx.widgets.define("notes", ${JSON.stringify(unreadable)});
  ctx.widgets.define("clock", "./clock.tsx");
};
`,
    ".omfp/clock.tsx": "export default () => <span>12:00</span>;\n",
  });
  running.push(t);
  const state = await views(t, "the declared widgets", (shown) => shown.widgets.some(({ name }) => name === "clock"));
  expect(state.widgets.map(({ name }) => name).sort()).toEqual(["clock", "notes"]);
});

// spec: DMN-1715
test("a workspace host posting a registry the kernel cannot take is failed alone, and the daemon goes on answering", async () => {
  const exited = new Signals<string>();
  const observe: Feature = {
    install(k) {
      k.workspaces.onHostExited((workspace) => exited.push(workspace.id));
    },
  };
  const t = await viewsTest(
    {
      ".omfp/init.ts":
        'export default () => {\n  postMessage({ rpc: "notice", name: "workspace.registry", payload: {} });\n};\n',
    },
    { features: [observe] },
  );
  running.push(t);
  expect(await exited.next()).toBe(t.id);
  expect(await call(t, "settings.get", {})).toBeDefined();
});
