/** Match a selected target to the operator's current grant (DMN-1747, PRT-643). */
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SwarmTarget } from "@omfp/protocol";
import { Targets } from "../../src/swarm/targets.ts";
import { repository } from "./repository.ts";

function enrolled() {
  const r = repository();
  const file = join(r.root, "integrations.json");
  const policy = { ...r.target, name: "team", suite: "fast", workspace: r.cwd };
  const write = (changes: Readonly<Record<string, unknown>> = {}) =>
    writeFileSync(file, JSON.stringify({ version: 1, targets: [{ ...policy, ...changes }] }));
  const targets = new Targets(r.root);
  return { ...r, targets, write, file, [Symbol.dispose]: () => r[Symbol.dispose]() };
}
// spec: DMN-1747, PRT-643
test("offers pin the approved check, destination, workspace and base without disclosing command lines", async () => {
  using r = enrolled();
  expect(await r.targets.list(r.cwd)).toEqual([]);
  r.write();
  const [item] = await r.targets.list(r.cwd);
  if (!item) throw new Error("Missing registered target");
  expect(await r.targets.list(r.root)).toEqual([]);
  expect(Object.keys(item).sort()).toEqual(["base", "branch", "name", "offer", "suite"]);
  expect(item.base).toBe(r.base);
  expect(JSON.stringify(item)).not.toContain(r.root);
  expect(() => SwarmTarget({ ...item, check: ["wrong"] })).toThrow();
  expect(() => r.targets.admit(r.cwd, { ...item, branch: "other" })).toThrow();
  const saved = r.targets.admit(r.cwd, item);
  const next = new Targets(r.root);
  expect(() => next.admit(r.cwd, item)).toThrow();
  expect(next.resolve(r.cwd, item, saved).destination).toBe(r.target.destination);
  for (const change of [{ check: ["git", "version"] }, { destination: r.cwd }, { workspace: r.root }]) {
    r.write(change);
    expect(() => next.resolve(r.cwd, item, saved)).toThrow();
    expect(() => r.targets.admit(r.cwd, item)).toThrow();
  }
}, 20000);
// spec: DMN-1747
test("invalid settings never launch Git or broaden a destination", async () => {
  using r = enrolled();
  for (const change of [
    { branch: "../elsewhere" },
    { branch: "refs/../heads/main" },
    { destination: "-v" },
    { destination: "https://person:secret@example.invalid/repo" },
    { check: [] },
    { extra: true },
    { branch: "demo.lock" },
    { branch: "-topic" },
    { check: ["git", "a\0b"] },
  ]) {
    r.write(change);
    await expect(r.targets.list(r.cwd)).rejects.toThrow("integrations.json");
  }
  r.write();
  chmodSync(r.file, 0o622);
  await expect(r.targets.list(r.cwd)).rejects.toThrow("integrations.json");
});
