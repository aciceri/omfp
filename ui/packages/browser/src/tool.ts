/**
 * The agents' `browser` tool: one call, one action on the workspace's shared browser. Its result describes the page
 * after the action (`Browser.describe`), so the model can act on what it reads; `screenshot` adds the image.
 */

import type { AgentToolDefinition, ToolResult } from "../../daemon/src/workspace/api.ts";
import { actionSignal, type Browser, type Tab } from "./browser.ts";

/** The tool's actions. */
export const ACTIONS = [
  "open",
  "navigate",
  "tabs",
  "close",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "screenshot",
  "wait",
] as const;

/**
 * The actions that change nothing a user cares about, run without asking in every approval mode: listing the tabs,
 * a screenshot, waiting, scrolling. Opening or navigating (a GET can act, and can carry data out), clicking, typing,
 * pressing keys, closing a tab and `evaluate` (any script) ask outside `yolo`.
 */
export const READ_ONLY_ACTIONS: readonly BrowserAction[] = ["tabs", "screenshot", "wait", "scroll"];

/** One of the tool's actions. */
export type BrowserAction = (typeof ACTIONS)[number];

/** A call's arguments. */
export interface BrowserArgs {
  action: BrowserAction;
  tab?: string;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  js?: string;
  dy?: number;
  ms?: number;
}

const PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...ACTIONS] },
    tab: { type: "string", description: "Tab id; default: the current tab" },
    url: { type: "string", description: "open, navigate" },
    selector: { type: "string", description: "CSS selector: click, type, scroll, wait" },
    text: { type: "string", description: "click: the element's visible text or accessible name; type: text to type" },
    key: { type: "string", description: "press: Enter, Tab, Escape, ArrowDown, a, Ctrl+a…" },
    js: { type: "string", description: "evaluate: a JavaScript expression (awaited); its value comes back as JSON" },
    dy: { type: "number", description: "scroll: pixels down (negative: up); default a screen" },
    ms: { type: "number", description: "wait: milliseconds, or the longest wait for selector" },
  },
  required: ["action"],
} as const;

const DESCRIPTION =
  "Drives the workspace's Chromium, shared by its agents. Actions: open {url} (new tab), navigate {url}, tabs, " +
  "close, click {selector|text}, type {selector, text}, press {key}, scroll {dy|selector}, evaluate {js}, " +
  "screenshot (an image), wait {selector|ms}. Every result gives the tab's URL, title and the page's headings, " +
  "links, controls and text with their accessible names.";

/** The browser of the calls: `get` starts it, `peek` answers it only when it runs. */
export interface BrowserSession {
  get(): Promise<Browser>;
  peek(): Browser | undefined;
  /** The browser shows pages the plugin did not open (the desktop's): `tabs` looks for them. */
  shared?: boolean;
}

/** What the action did, as `lastAction` and the result say it. */
function described(args: BrowserArgs): string {
  const quoted = (text: string | undefined) => JSON.stringify((text ?? "").slice(0, 80));
  switch (args.action) {
    case "open":
    case "navigate":
      return `${args.action} ${args.url ?? ""}`;
    case "click":
      return `click ${args.selector ?? quoted(args.text)}`;
    case "type":
      return `type ${quoted(args.text)} into ${args.selector ?? ""}`;
    case "press":
      return `press ${args.key ?? ""}`;
    case "scroll":
      return `scroll ${args.selector ?? `${args.dy ?? "a screen"}`}`;
    case "evaluate":
      return `evaluate ${quoted(args.js)}`;
    case "wait":
      return `wait ${args.selector ?? `${args.ms ?? 1000} ms`}`;
    default:
      return args.action;
  }
}

function required<K extends keyof BrowserArgs>(args: BrowserArgs, key: K): NonNullable<BrowserArgs[K]> {
  const value = args[key];
  if (value === undefined || value === null || value === "") throw new Error(`${args.action} needs ${key}`);
  return value as NonNullable<BrowserArgs[K]>;
}

async function act(session: BrowserSession, args: BrowserArgs): Promise<ToolResult> {
  if (args.action === "tabs") {
    const tabs = (session.shared ? await session.get() : session.peek())?.tabs() ?? [];
    const text = tabs.map((tab) => `${tab.current ? "*" : " "} ${tab.id} ${tab.url} — ${tab.title}`).join("\n");
    return {
      content: [{ type: "text", text: text === "" ? "No tab is open." : text }],
      details: { tabs: tabs.length },
    };
  }
  const browser = await session.get();
  // Cancelled while the browser started: nothing of the action runs.
  actionSignal.getStore()?.throwIfAborted();
  const action = described(args);
  if (args.action === "open") {
    const tab = await browser.open(required(args, "url"), action);
    return page(browser, tab, "");
  }
  const tab = browser.tab(args.tab);
  switch (args.action) {
    case "navigate":
      return page(browser, tab, await browser.navigate(tab, required(args, "url"), action));
    case "close":
      await browser.close(tab);
      return { content: [{ type: "text", text: `Closed tab ${tab.id}.` }], details: { tab: tab.id } };
    case "click":
      await browser.click(
        tab,
        { ...(args.selector && { selector: args.selector }), ...(args.text && { text: args.text }) },
        action,
      );
      return page(browser, tab, "");
    case "type":
      await browser.type(tab, required(args, "selector"), required(args, "text"), action);
      return page(browser, tab, "");
    case "press":
      await browser.press(tab, required(args, "key"), action);
      return page(browser, tab, "");
    case "scroll":
      await browser.scroll(
        tab,
        { ...(args.selector && { selector: args.selector }), ...(args.dy !== undefined && { dy: args.dy }) },
        action,
      );
      return page(browser, tab, "");
    case "evaluate":
      return page(browser, tab, `Result: ${await browser.evaluate(tab, required(args, "js"), action)}`);
    case "screenshot": {
      const data = await browser.screenshot(tab, action);
      const result = await page(browser, tab, "");
      return { ...result, content: [...result.content, { type: "image", data, mimeType: "image/png" }] };
    }
    case "wait":
      await browser.wait(
        tab,
        { ...(args.selector && { selector: args.selector }), ...(args.ms !== undefined && { ms: args.ms }) },
        action,
      );
      return page(browser, tab, "");
    default:
      throw new Error(`unknown action ${String(args.action)}: one of ${ACTIONS.join(", ")}`);
  }
}

/** The tab's state after an action, after `note` (the action's own answer). */
async function page(browser: Browser, tab: Tab, note: string): Promise<ToolResult> {
  const description = await browser.describe(tab);
  return {
    content: [{ type: "text", text: note === "" ? description : `${note}\n\n${description}` }],
    details: { tab: tab.id, url: tab.url, title: tab.title },
  };
}

/** The `browser` tool over `session`; a call whose action is one of `readOnlyActions` runs without asking. */
export function browserTool(
  session: BrowserSession,
  readOnlyActions: readonly string[] = READ_ONLY_ACTIONS,
): AgentToolDefinition {
  return {
    name: "browser",
    label: "Browser",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    readOnly: (args) => readOnlyActions.includes((args as unknown as BrowserArgs).action),
    async run(args, { signal }) {
      const { promise: aborted, reject } = Promise.withResolvers<never>();
      const abort = () => reject(new Error("the browser action was cancelled"));
      if (signal.aborted) abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        // The action's own commands stop at the signal too (`actionSignal`), not only its answer.
        const acting = actionSignal.run(signal, () => act(session, args as unknown as BrowserArgs));
        return await Promise.race([acting, aborted]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
