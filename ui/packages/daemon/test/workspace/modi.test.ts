// `ctx.modi.define` (D-42): the user's init file declares the ways of working windows switch between; mistakes and
// declarations of a workspace fail the file that makes them.

import { expect, test } from "bun:test";
import { checkModus } from "../../src/workspace/modi.ts";
import { useWorkspaces } from "./harness.ts";

const workspace = useWorkspaces();

// spec: DMN-1860
test("a modus is its title, its views in order and its keys, in normal mode by default", () => {
  expect(
    checkModus("finops", {
      title: "FinOps",
      description: "Costs",
      views: { zero: { title: "Zero", layout: "omfp:chat" }, bills: { layout: ["col", {}, "omfp:jobs"] } },
      keys: [
        { keys: "g b", command: "view.switch", args: ["finops:bills"] },
        { keys: "Ctrl-b", command: "", mode: "insert" },
      ],
    }),
  ).toEqual({
    id: "finops",
    title: "FinOps",
    description: "Costs",
    views: [
      { id: "zero", title: "Zero", layout: "omfp:chat" },
      { id: "bills", title: "bills", layout: ["col", {}, "omfp:jobs"] },
    ],
    keymap: [
      { mode: "normal", keys: "g b", command: "view.switch", args: ["finops:bills"] },
      { mode: "insert", keys: "Ctrl-b", command: "" },
    ],
  });
  expect(checkModus("plain", { title: "Plain" })).toEqual({ id: "plain", title: "Plain", views: [], keymap: [] });
});

// spec: DMN-1861
test("a wrong modus is refused with what is wrong", () => {
  const refused = (id: string, spec: unknown) => () => checkModus(id, spec);
  expect(refused("Fin Ops", { title: "x" })).toThrow("lowercase letters");
  expect(refused("general", { title: "x" })).toThrow("the window without a modus");
  expect(refused("a", { title: " " })).toThrow("`title`");
  expect(refused("a", { title: "A", view: {} })).toThrow("unknown field `view`");
  expect(refused("a", { title: "A", views: { x: { title: "X", layout: ["row", {}] } } })).toThrow(
    "views.x.layout: row has no children",
  );
  expect(refused("a", { title: "A", keys: [{ keys: "g", command: "c", mode: "visual" }] })).toThrow("known mode");
});

// spec: DMN-1861
test("a workspace's init file may not declare a modus, the user's may", async () => {
  const ws = workspace();
  const declare = `export default (ctx) => { ctx.modi.define("finops", { title: "FinOps" }); };`;
  ws.write(ws.userInit, declare);
  ws.write(ws.initFile, declare);
  const started = await ws.start({ userInit: true });
  expect(started.loaded).toEqual([ws.userInit]);
  expect(started.errors).toMatchObject([{ file: ws.initFile }]);
  expect(started.errors[0]?.message).toContain("declare it in the user's init.ts");
});
