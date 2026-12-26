/** L1 and L4 tests of a sign-in that ran out before the daemon. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserDoor } from "../../src/frame/door.ts";
import { ConnectionBanner } from "../../src/frame/status.tsx";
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
});
