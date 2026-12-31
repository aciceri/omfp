/** Two administrative accounts enroll the same project in one direction (DMN-1751). */
import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { acceptSeat, accepts, authorise, importId, importSeats, Seat } from "../../src/peer/enrollment.ts";
import { fixture, token } from "./fixture.ts";

// spec: DMN-1751
test("each direction needs its own enrollment and a matching full native account in that project", () => {
  using f = fixture();
  expect(importSeats(f.root, f.project)).toEqual([]);
  f.write([], [f.incoming]);
  const incoming = authorise(f.root, `Bearer ${token}`);
  if (!incoming) throw new Error("Missing enrolled sender");
  const seat = acceptSeat(f.root, incoming);
  expect(seat.identity).toMatchObject({ node: "home", kind: "claude", account: "personal", id: "Home" });
  expect(JSON.stringify(seat)).not.toContain(f.root);
  expect(JSON.stringify(seat)).not.toContain(token);
  expect(JSON.stringify(seat)).not.toContain("person@");
  expect(authorise(f.root, `Bearer ${"b".repeat(64)}`)).toBeUndefined();
  expect(authorise(f.root, null)).toBeUndefined();
  expect(importSeats(f.root, f.project)).toEqual([]);
  for (const changed of [
    { tools: "omfp" },
    { account: "office" },
    { access: "supervised" },
    { login: undefined },
    { workspaces: [f.home] },
  ]) {
    f.profile(changed);
    expect(() => acceptSeat(f.root, incoming)).toThrow();
  }
  f.profile({ login: "changed@example.invalid" });
  expect(acceptSeat(f.root, incoming).revision).not.toBe(seat.revision);
  f.write([f.outgoing], []);
  expect(authorise(f.root, `Bearer ${token}`)).toBeUndefined();
  expect(importSeats(f.root, f.home)).toEqual([]);
  const [send] = importSeats(f.root, f.project);
  if (!send) throw new Error("Missing enrolled recipient");
  expect(accepts(send, seat)).toBe(true);
  expect(accepts({ ...send, node: "other" }, seat)).toBe(false);
  expect(importId("work", send)).not.toBe(importId("other", send));
  expect(importId("work", send)).not.toBe(importId("work", { ...send, token: "d".repeat(64) }));
  expect(() => Seat({ ...seat, identity: { ...seat.identity, tools: "omfp" } })).toThrow();
});
// spec: DMN-1751
test("duplicate keys, ambiguous origins and readable enrollment files are refused before contacting a peer", () => {
  using f = fixture();
  for (const origin of [
    "http://somewhere.invalid",
    "https://user:pass@example.invalid",
    "https://example.invalid/path",
    "file:///tmp/x",
    "http://127.0.0.1:88?key=x",
    "https://example.invalid/#x",
  ]) {
    f.write([{ ...f.outgoing, origin }], []);
    expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
  }
  f.write([f.outgoing], [f.incoming]);
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
  f.write([{ ...f.outgoing, origin: "https://example.invalid" }], []);
  expect(importSeats(f.root, f.project)).toHaveLength(1);
  chmodSync(f.file, 0o644);
  expect(() => importSeats(f.root, f.project)).toThrow("peers.json");
});
