/** L1 and L4 tests of a sign-in that ran out before the daemon. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserDoor } from "../../src/frame/door.ts";
import { Frame } from "../../src/frame/frame.tsx";
import { ConnectionBanner } from "../../src/frame/status.tsx";
import { workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

function door(answer: () => Promise<Response>, href = "https://omfp.example/app/w/v?full=1#thread=t1") {
  const asked: string[] = [];
  const opened: string[] = [];
  return {
    asked,
    opened,
    door: browserDoor({
      location: { href, assign: (url) => void opened.push(String(url)) },
      fetch: (url) => {
        asked.push(url);
        return answer();
      },
    }),
  };
}

describe("the way to the daemon", () => {
  // spec: UI-1851
  test("only a refusal or a redirect asks for a sign-in, not an answer or a dead network", async () => {
    const redirect = Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" });
    expect(await door(async () => new Response(null, { status: 401 })).door.signInNeeded()).toBe(true);
    expect(await door(async () => redirect).door.signInNeeded()).toBe(true);
    expect(await door(async () => new Response("{}")).door.signInNeeded()).toBe(false);
    expect(await door(async () => new Response(null, { status: 502 })).door.signInNeeded()).toBe(false);
    expect(await door(() => Promise.reject(new TypeError("offline"))).door.signInNeeded()).toBe(false);
  });

  // spec: UI-1851
  test("signing in opens the same place, past the service worker's cached shell", () => {
    const { door: way, opened } = door(async () => new Response(null));
    way.signIn();
    expect(opened).toEqual(["https://omfp.example/app/w/v?full=1&sign-in=1#thread=t1"]);
  });

  // spec: UI-1851
  test("while reconnecting the banner offers the sign-in, and forgets it once connected", async () => {
    let status = 401;
    const { door: way, asked, opened } = door(async () => new Response(null, { status }));
    const { client, flush } = renderWithHost(<ConnectionBanner door={way} />, testHost());
    const settle = async (change: () => void) => {
      act(change);
      flush();
      await act(async () => {});
    };
    const lose = (attempt: number) => () => {
      client.model.setConnection({ kind: "reconnecting", attempt, retryInMs: 500, error: "closed" });
      client.notify();
    };
    await settle(() => client.connected());
    expect(asked).toEqual([]);

    await settle(lose(1));
    expect(screen.getByTestId("connection-banner").textContent).toContain("Your sign-in has expired.");
    await userEvent.setup().click(screen.getByTestId("connection-sign-in"));
    expect(opened.length).toBe(1);

    // Signed in again in another tab: the next attempt says so.
    status = 200;
    await settle(lose(2));
    expect(screen.queryByTestId("connection-sign-in")).toBeNull();
    status = 401;
    await settle(lose(3));
    expect(screen.queryByTestId("connection-sign-in")).not.toBeNull();
    await settle(() => client.connected());
    expect(screen.queryByTestId("connection-banner")).toBeNull();
  });

  // spec: UI-1982
  test("an expired sign-in during module imports shows only the sign-in banner, never widget or init errors, and retries once signed in", async () => {
    let status = 401;
    const { door: way } = door(async () => new Response(null, { status }));
    const imported: string[] = [];
    let failImports = true;
    const base = testHost(undefined, {
      importer: async (url) => {
        imported.push(url);
        if (failImports) throw new TypeError("Importing a module script failed.");
        if (url.includes("/init/")) return { default: () => {} };
        return { default: () => <span data-testid="loaded-views">views</span> };
      },
    });
    const { client, flush } = renderWithHost(<Frame door={way} />, base);
    client.connected();
    client.index({
      workspaces: [workspace("w1")],
      init: "u1",
      widgets: [{ name: "views", source: "user", entry: "index.tsx", version: "v1" }],
      settings: {
        keymap: [],
        ui: {},
        error: null,
        shell: { modeLine: "omfp:views" },
      },
    });
    flush();

    await waitFor(() =>
      expect(screen.getByTestId("connection-banner").textContent).toContain("Your sign-in has expired."),
    );
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);

    // Once signed in again and the window returns to the front, the banner clears and widgets/init retry cleanly.
    status = 200;
    failImports = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByTestId("loaded-views");
    expect(screen.queryByTestId("connection-banner")).toBeNull();
    expect(screen.queryAllByTestId("widget-error")).toHaveLength(0);
    expect(screen.queryAllByTestId("init-error")).toHaveLength(0);
    expect(imported.some((url) => url.includes("?retry=1"))).toBe(true);
  });
});
