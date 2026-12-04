/** The shell's D-Bus client on a private bus: calls, errors, signals, served objects, the portal's colour scheme. */

import { afterEach, expect, test } from "bun:test";
import { DBusError, splitSignature, Variant } from "../../src/dbus.ts";
import { readScheme, schemeOf } from "../../src/portal.ts";
import { LINUX, PrivateBus, temporary } from "./harness.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bus(): Promise<PrivateBus> {
  const dir = temporary();
  cleanups.push(() => dir.dispose());
  const started = await PrivateBus.start(dir.path);
  cleanups.push(() => started.stop());
  return started;
}

test("signatures split into complete types", () => {
  expect(splitSignature("sa{sv}(ia{sv}av)u")).toEqual(["s", "a{sv}", "(ia{sv}av)", "u"]);
  expect(() => splitSignature("(s")).toThrow();
});

// A private `dbus-daemon`: Linux only (the dev shell has none on macOS).
const onBus = test.skipIf(!LINUX);

onBus("a served method answers values of every shape, and errors", async () => {
  const shared = await bus();
  const server = await shared.connect();
  const client = await shared.connect();
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  server.serve("/test", "org.omfp.Test", (member, body) => {
    if (member === "Fail") throw new DBusError("org.omfp.Error.Failed", "as asked");
    return {
      signature: "sa{sv}(ia{sv}av)xb",
      body: [
        `echo ${String(body[0])}`,
        new Map([["n", new Variant("u", 7)]]),
        [1, new Map([["label", new Variant("s", "a")]]), [new Variant("(ia{sv}av)", [2, new Map(), []])]],
        -5n,
        true,
      ],
    };
  });
  await server.requestName("org.omfp.Test");
  const reply = await client.call({
    destination: "org.omfp.Test",
    path: "/test",
    interface: "org.omfp.Test",
    member: "Echo",
    signature: "s",
    body: ["héllo"],
  });
  expect(reply[0]).toBe("echo héllo");
  expect((reply[1] as Map<string, Variant>).get("n")?.value).toBe(7);
  const layout = reply[2] as [number, Map<string, Variant>, Variant[]];
  expect(layout[1].get("label")?.value).toBe("a");
  const child = layout[2][0]?.value;
  expect(Array.isArray(child) ? child[0] : undefined).toBe(2);
  expect(reply[3]).toBe(-5n);
  expect(reply[4]).toBe(true);
  const failed = client.call({
    destination: "org.omfp.Test",
    path: "/test",
    interface: "org.omfp.Test",
    member: "Fail",
  });
  await expect(failed).rejects.toThrow("org.omfp.Error.Failed");
  expect(await client.hasOwner("org.omfp.Test")).toBe(true);
  expect(await client.hasOwner("org.omfp.Nobody")).toBe(false);
});

onBus("a matched signal reaches its listener", async () => {
  const shared = await bus();
  const server = await shared.connect();
  const client = await shared.connect();
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  const heard = Promise.withResolvers<unknown[]>();
  client.onSignal((message) => {
    if (message.member === "Changed") heard.resolve(message.body);
  });
  await client.addMatch("type='signal',interface='org.omfp.Test'");
  server.emit("/test", "org.omfp.Test", "Changed", "ssv", ["a", "b", new Variant("u", 2)]);
  const body = await heard.promise;
  expect(body.slice(0, 2)).toEqual(["a", "b"]);
  expect(schemeOf(body[2])).toBe("light");
});

onBus("the portal's colour scheme reads however the value is wrapped", async () => {
  expect(schemeOf(new Variant("u", 1))).toBe("dark");
  expect(schemeOf(new Variant("v", new Variant("u", 2)))).toBe("light");
  expect(schemeOf(new Variant("u", 0))).toBe("system");
  const shared = await bus();
  const client = await shared.connect();
  cleanups.push(() => client.close());
  // No portal on the bus: nothing to apply.
  expect(await readScheme(client)).toBeUndefined();
});
