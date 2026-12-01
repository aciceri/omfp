/** L1: the Workspace widget's view-model (port of the Dioxus `vm/workspaces.rs` tests). */

import { describe, expect, test } from "bun:test";
import { currentWorkspaceId, workspaceRow } from "../../src/vm/workspaces.ts";
import { folder, thread, workspace } from "../support/fixtures.ts";

describe("workspaces", () => {
  // spec: UI-025, UI-011, DMN-027
  test("a row lists the top-level folders with a link's target, and flags shared workspaces", () => {
    const first = workspace("w1", [folder("w1", "fe"), folder("w1", "be", "/src/be")]);
    const second = workspace("w2");
    const threads = [thread("t1", "one", "w1"), thread("t2", "", "w1"), thread("t3", "old", "w2", { archivedAt: 3 })];
    const row = workspaceRow(first, threads);
    expect([row.id, row.name, row.path, row.threadCount, row.shared]).toEqual(["w1", "w1", "/work/w1", 2, true]);
    expect(row.folders).toEqual([
      { name: "fe", target: undefined },
      { name: "be", target: "/src/be" },
    ]);
    const empty = workspaceRow(second, threads);
    expect([empty.threadCount, empty.shared, empty.folders]).toEqual([0, false, []]);
  });

  // spec: UI-025, UI-100
  test("the window's workspace is the selected thread's, else the draft's; none while the thread is unknown", () => {
    const t1 = thread("t1", "one", "w1");
    expect(currentWorkspaceId("t1", t1, { workspaceId: "w2" })).toBe("w1");
    expect(currentWorkspaceId(undefined, undefined, { workspaceId: "w2" })).toBe("w2");
    expect(currentWorkspaceId(undefined, undefined, undefined)).toBeUndefined();
    // A selected thread not in the index yet (just created): no workspace, not a flash of the draft's.
    expect(currentWorkspaceId("t2", undefined, { workspaceId: "w2" })).toBeUndefined();
  });
});
