// The browser tool's cancellation, without a Chromium: a call aborted while the browser starts or while one of its
// commands is in flight sends nothing more to the browser.

import { expect, test } from "bun:test";
import type { ToolRunCall } from "../../daemon/src/workspace/api.ts";
import { Browser } from "../src/browser.ts";
import type { Cdp } from "../src/cdp.ts";
import { browserTool } from "../src/tool.ts";

/** A CDP connection whose commands answer only when the test says, recording each one sent. */
function heldCdp() {
  const sent: string[] = [];
  const held: (() => void)[] = [];
  const cdp = {
    on: () => () => {},
    send: (method: string) => {
      sent.push(method);
      const { promise, resolve } = Promise.withResolvers<unknown>();
      held.push(() => resolve(method === "Target.createTarget" ? { targetId: "x" } : { sessionId: "s" }));
      return promise;
    },
  };
  return { sent, held, browser: new Browser(cdp as unknown as Cdp) };
}

function call(signal: AbortSignal): ToolRunCall {
  return { threadId: "t-1", toolCallId: "c-1", signal, update() {} };
}

// spec: AGT-419
test("stopping during tab creation or attachment releases just the new target once", async () => {
  for (const stage of ["create", "attach"] as const) {
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const closed: unknown[] = [];
    const cdp = {
      on: () => () => {},
      async send(method: string, params: object) {
        if (method === (stage === "create" ? "Target.createTarget" : "Target.attachToTarget")) {
          reached.resolve();
          await resume.promise;
        }
        if (method === "Target.createTarget") return { targetId: "new" };
        if (method === "Target.attachToTarget") return { sessionId: "attached" };
        if (method === "Target.closeTarget") {
          closed.push(params);
          return {};
        }
        throw new Error(`unexpected command after stop: ${method}`);
      },
    };
    const browser = new Browser(cdp as unknown as Cdp);
    const opening = browser.open("about:blank", "test");
    await reached.promise;
    const ending = browser.closeAll();
    resume.resolve();
    await expect(opening).rejects.toThrow("stopped");
    await ending;
    await browser.closeAll();
    expect(browser.tabs()).toEqual([]);
    expect(closed).toEqual([{ targetId: "new" }]);
  }
});

// spec: AGT-419
test("an invalid creation reply cannot authorize attachment or cleanup of another tab", async () => {
  for (const reply of [null, {}, { targetId: "" }, { targetId: 7 }]) {
    const sent: string[] = [];
    const cdp = {
      on: () => () => {},
      async send(method: string) {
        sent.push(method);
        return reply;
      },
    };
    const browser = new Browser(cdp as unknown as Cdp);
    await expect(browser.open("about:blank", "test")).rejects.toThrow("target ID");
    await browser.closeAll();
    expect(sent).toEqual(["Target.createTarget"]);
  }
});

// spec: AGT-419
test("attachment failure releases the new target before the next action", async () => {
  const closed: unknown[] = [];
  const fault = new Error("no session");
  const cleanup = new Error("cannot close");
  const cdp = {
    on: () => () => {},
    async send(method: string, params: object) {
      if (method === "Target.createTarget") return { targetId: "new" };
      if (method === "Target.attachToTarget") throw fault;
      if (method === "Target.closeTarget") {
        closed.push(params);
        if (closed.length > 1) throw cleanup;
      }
      return {};
    },
  };
  const browser = new Browser(cdp as unknown as Cdp);
  await expect(browser.open("about:blank", "test")).rejects.toBe(fault);
  expect(closed).toEqual([{ targetId: "new" }]);
  const failure = await browser.open("about:blank", "test").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  expect(failure.errors[0]).toBe(fault);
  expect(failure.errors[1]).toBe(cleanup);
  await browser.closeAll();
  expect(closed).toHaveLength(2);
});

test("a call cancelled while the browser starts runs none of its action", async () => {
  const { sent, browser } = heldCdp();
  const start = Promise.withResolvers<Browser>();
  const tool = browserTool({ get: () => start.promise, peek: () => undefined });
  const controller = new AbortController();
  const result = tool.run({ action: "open", url: "about:blank" } as never, call(controller.signal));
  controller.abort();
  await expect(result).rejects.toThrow("cancelled");
  start.resolve(browser);
  await Bun.sleep(10);
  expect(sent).toEqual([]);
});

test("a call cancelled while a command is in flight sends no further command", async () => {
  const { sent, held, browser } = heldCdp();
  const tool = browserTool({ get: async () => browser, peek: () => browser });
  const controller = new AbortController();
  const result = tool.run({ action: "open", url: "about:blank" } as never, call(controller.signal));
  await Bun.sleep(10);
  expect(sent).toEqual(["Target.createTarget"]);
  controller.abort();
  await expect(result).rejects.toThrow("cancelled");
  for (const release of held.splice(0)) release();
  await Bun.sleep(10);
  expect(sent).toEqual(["Target.createTarget"]);
});
