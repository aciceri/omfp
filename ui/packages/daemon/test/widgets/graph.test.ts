// DMN-1716. The files of a window module's graph (features/widgets/graph.ts) when a declared path cannot be looked at.

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModuleFiles } from "../../src/features/widgets/graph.ts";

// spec: DMN-1716
test("a declared file that cannot be looked at is no file of the graph, as a missing one", () => {
  const files = new ModuleFiles(() => undefined);
  // A name too long to exist: the file system refuses to look at it, which is no "missing file" answer.
  const unreadable = join(tmpdir(), `${"n".repeat(5000)}.tsx`);
  expect(files.graph(unreadable)).toEqual([]);
  expect(files.graph(join(tmpdir(), "omfp-no-such-widget.tsx"))).toEqual([]);
  expect(files.version([unreadable])).toBe(files.version([unreadable]));
});
