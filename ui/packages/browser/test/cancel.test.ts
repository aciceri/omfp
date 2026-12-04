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
