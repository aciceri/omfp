/** L1: what the iOS app and its page tell each other (UI-2110, UI-2112, UI-2114). */

import { expect, test } from "bun:test";
import { iosApp, serverPicker, tellConnection, tellPlace } from "../../src/sdk/ios-app.ts";
import type { Place } from "../../src/sdk/place.ts";

// spec: UI-2110, UI-2114
test("the app's word is read field by field; a browser has none, and what is missing is not so", () => {
  expect(iosApp({})).toBeUndefined();
  expect(iosApp({ omfpIos: null })).toBeUndefined();
  expect(iosApp({ omfpIos: {} })).toEqual({ keyboard: false, windows: false });
  expect(iosApp({ omfpIos: { keyboard: true, windows: "yes", later: 1 } })).toEqual({ keyboard: true, windows: false });
});

// spec: UI-2112
test("a place goes to the app's message handler, and nowhere without one", () => {
  const told: Place[] = [];
  const omfpPlace = { postMessage: (place: Place) => told.push(place) };
  tellPlace({ webkit: { messageHandlers: { omfpPlace } } }, { thread: "t1" });
  tellPlace({ webkit: { messageHandlers: {} } }, { thread: "t2" });
  tellPlace({}, { workspace: "w1" });
  expect(told).toEqual([{ thread: "t1" }]);
});

// spec: UI-2118
test("each app tab hears only its own connection state, and an older app needs no handler", () => {
  const mac: unknown[] = [];
  const dune: unknown[] = [];
  const page = (events: unknown[]) => ({
    webkit: { messageHandlers: { omfpConnection: { postMessage: (value: unknown) => events.push(value) } } },
  });
  tellConnection(page(mac), "connected");
  tellConnection(page(dune), "unauthenticated");
  tellConnection(page(dune), "reconnecting");
  tellConnection(page(mac), "connected");
  tellConnection({ webkit: { messageHandlers: {} } }, "connecting");
  tellConnection({}, "closed");
  expect(mac).toEqual(["connected", "connected"]);
  expect(dune).toEqual(["unauthenticated", "reconnecting"]);
});

// spec: UI-2120, UI-2119
test("a signed-out page cannot request browser sign-in through the SDK or read a retry choice", () => {
  const calls: unknown[] = [];
  const omfpConnection = { postMessage: (value: unknown) => calls.push(value) };
  const omfpServers = { postMessage: (value: unknown) => calls.push(value) };
  const page = {
    omfpIos: { keyboard: false, windows: false, retrySite: "login.example", usingBrowser: true },
    webkit: { messageHandlers: { omfpConnection, omfpServers } },
  };
  expect(iosApp(page)).toEqual({ keyboard: false, windows: false });
  tellConnection(page, "unauthenticated");
  expect(calls).toEqual(["unauthenticated"]);
  serverPicker(page)?.();
  expect(calls).toEqual(["unauthenticated", "show"]);
});
