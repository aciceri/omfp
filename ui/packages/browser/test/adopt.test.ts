// `Browser.adopt` on a stand-in CDP endpoint shaped like the desktop's relay (`connect: "desktop"`): its targets are
// named after the shell's ids, not after their main frames, and a person may move their pages between two calls.
import { expect, test } from "bun:test";
import { Browser } from "../src/browser.ts";
import type { Cdp, CdpListener } from "../src/cdp.ts";

/** One widget page of the relay: its target, its session once attached, and its main frame's CDP id. */
interface Page {
  targetId: string;
  sessionId: string;
  frameId: string;
  url: string;
  title: string;
}

/**
 * A stand-in relay: answers what `Browser` asks; `listeners` gets what it listens with, to send it events, and
 * `attached` each target it attaches to.
 */
function relay(pages: Page[], listeners = new Set<CdpListener>(), attached: unknown[] = []) {
  const fake = {
    send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
      const page = pages.find((candidate) => candidate.sessionId === sessionId);
      if (method === "Target.getTargets") {
        return Promise.resolve({
          targetInfos: pages.map(({ targetId, url, title }) => ({ targetId, type: "page", url, title })),
        });
      }
      if (method === "Target.attachToTarget") {
        attached.push(params.targetId);
        const target = pages.find((candidate) => candidate.targetId === params.targetId);
        return Promise.resolve({ sessionId: target?.sessionId });
      }
      if (method === "Page.getFrameTree") return Promise.resolve({ frameTree: { frame: { id: page?.frameId } } });
      return Promise.resolve({});
    },
    on(listener: CdpListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  // `Browser` uses only `send` and `on` of its connection.
  return fake as unknown as Cdp;
}

const page = (): Page => ({ targetId: "7", sessionId: "s7", frameId: "F7", url: "https://a.test/", title: "A" });

test("an adopted page's navigation is known by its main frame's own id, not its target's", async () => {
  const shown = page();
  const emitted = new Set<CdpListener>();
  const browser = new Browser(relay([shown], emitted));
  await browser.adopt("test");
  for (const emit of emitted) emit("Page.frameStartedLoading", { frameId: shown.frameId }, shown.sessionId);
  // What a click or a key waits on before it reports the page.
  expect(browser.tab().loading).toBe(true);
  for (const emit of emitted) emit("Page.loadEventFired", {}, shown.sessionId);
  expect(browser.tab().loading).toBe(false);
});

test("two adoptions at once take a page once", async () => {
  const attached: unknown[] = [];
  const shown = page();
  const browser = new Browser(relay([shown], new Set(), attached));
  await Promise.all([browser.adopt("one"), browser.adopt("two")]);
  expect(browser.tabs()).toHaveLength(1);
  expect(attached).toEqual(["7"]);
});

test("adopting again shows where the pages it already has are now", async () => {
  const shown = page();
  const browser = new Browser(relay([shown]));
  await browser.adopt("first");
  shown.url = "https://b.test/";
  shown.title = "B";
  await browser.adopt("again");
  expect(browser.tabs()).toMatchObject([{ id: "1", url: "https://b.test/", title: "B" }]);
});
