/**
 * The tabs of one browser and what an agent does in them, over a `Cdp` connection, however the browser was obtained.
 * Tabs are the ones this plugin opened (`Target.createTarget`, attached with a flat session); the current tab is the
 * last one opened or acted on. After each action the result describes the page: its URL, title, and a short snapshot
 * of what it shows (the accessibility tree's headings, links, controls and text, with their accessible names).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Cdp } from "./cdp.ts";
import type { TabInfo } from "./widget/tab.ts";

/** The signal of the tool call whose action runs: once it aborts, the action sends no further command. */
export const actionSignal = new AsyncLocalStorage<AbortSignal>();

/** One tab this plugin opened. */
export interface Tab {
  id: string;
  targetId: string;
  /**
   * The CDP id of its main frame: its target's for a page this browser opened; an adopted page's from its frame tree
   * (the desktop's relay names its targets after the shell's own ids).
   */
  frameId: string;
  sessionId: string;
  url: string;
  title: string;
  lastAction: string;
  screenshot: string | null;
  /** The main frame started loading and has not fired its load event yet. */
  loading: boolean;
  loaded: Set<() => void>;
  /** A page the browser already showed (`adopt`): never closed, only let go of. */
  adopted: boolean;
}

/** How long a navigation's load is awaited before the result says the page is still loading. */
const LOAD_MS = 30_000;
/** How long an action that may navigate (a click, a key) waits for a load it started. */
const SETTLE_MS = 10_000;
/** How long `wait` waits for a selector. */
const WAIT_SELECTOR_MS = 15_000;
/** The longest `wait` for a time. */
const MAX_WAIT_MS = 30_000;
/** The snapshot's limits. */
const SNAPSHOT_LINES = 80;
const SNAPSHOT_CHARS = 4_000;

/** The roles the snapshot lists, with their names. */
const LISTED_ROLES: Record<string, true> = {
  heading: true,
  link: true,
  button: true,
  textbox: true,
  searchbox: true,
  checkbox: true,
  radio: true,
  combobox: true,
  listbox: true,
  option: true,
  menuitem: true,
  tab: true,
  switch: true,
  slider: true,
  spinbutton: true,
  image: true,
  img: true,
  StaticText: true,
};

/** Named keys `press` knows: CDP's `code` and Windows key code, and the text they type. */
const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

/** CDP's modifier bits. */
const SHIFT = 8;
const MODIFIERS: Record<string, number> = { Alt: 1, Ctrl: 2, Control: 2, Meta: 4, Cmd: 4, Shift: SHIFT };

/**
 * The page function finding an element: by CSS selector, else the visible element whose text or accessible name is
 * `text` (exactly, then as a part, case-insensitive), clickable elements first. It scrolls it into view and answers
 * its center, or `null`.
 */
const FIND = `function find(selector, text) {
  const visible = (el) => el.getClientRects().length > 0;
  let el = null;
  if (selector) el = document.querySelector(selector);
  else {
    const wanted = text.trim().toLowerCase();
    const label = (el) => (el.getAttribute("aria-label") || el.innerText || el.value || el.title || el.alt || "").trim().toLowerCase();
    const clickable = [...document.querySelectorAll("a, button, input, select, textarea, label, summary, option, [role], [onclick], [tabindex]")].filter(visible);
    const all = [...document.body.querySelectorAll("*")].filter(visible);
    el = clickable.find((c) => label(c) === wanted) || clickable.find((c) => label(c).includes(wanted))
      || all.findLast((c) => label(c) === wanted) || all.findLast((c) => label(c).includes(wanted)) || null;
  }
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const box = el.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}`;

interface AxNode {
  nodeId: string;
  ignored: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  parentId?: string;
}

export class Browser {
  readonly #cdp: Cdp;
  readonly #tabs = new Map<string, Tab>();
  /** A target we own from creation until its attachment becomes a tab, even across cancellation. */
  readonly #opening = new Set<Promise<string>>();
  #stopped = false;
  #current: Tab | undefined;
  #nextTab = 1;
  readonly #stop: () => void;
  /** The adoption running, which the next one waits for: two at once would attach to a page twice. */
  #adopting: Promise<void> = Promise.resolve();

  constructor(cdp: Cdp) {
    this.#cdp = cdp;
    this.#stop = cdp.on((method, params, sessionId) => this.#event(method, params, sessionId));
  }

  #active(): void {
    if (this.#stopped) throw new Error("The browser session stopped. Retry the action in the active workspace.");
    actionSignal.getStore()?.throwIfAborted();
  }

  /** Sends a command for the running action, none once its call was cancelled, nor goes on after one that was. */
  async #send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    this.#active();
    const result = await this.#cdp.send<T>(method, params, sessionId);
    this.#active();
    return result;
  }

  /** The tabs, oldest first. */
  tabs(): TabInfo[] {
    return [...this.#tabs.values()].map((tab) => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      lastAction: tab.lastAction,
      screenshot: tab.screenshot,
      current: tab === this.#current,
    }));
  }

  /** The tab `id`, else the current one. */
  tab(id?: string): Tab {
    const tab = id === undefined ? this.#current : this.#tabs.get(id);
    if (tab !== undefined) return tab;
    if (id !== undefined) throw new Error(`no tab ${id}; open tabs: ${[...this.#tabs.keys()].join(", ") || "none"}`);
    throw new Error('no tab is open: open one with { action: "open", url }');
  }

  /** Keep the reply even after cancellation. Only this reply can name the target we are allowed to close. */
  async #create(): Promise<string> {
    const result = await this.#cdp.send<unknown>("Target.createTarget", { url: "about:blank" });
    if (result !== null && typeof result === "object" && "targetId" in result) {
      const id = result.targetId;
      if (typeof id === "string" && id !== "") return id;
    }
    throw new Error("The browser returned no target ID. Check for a blank tab before retrying.");
  }

  /** Opens `url` in a new tab, which becomes the current one. */
  async open(url: string, action: string): Promise<Tab> {
    this.#active();
    const creating = this.#create();
    this.#opening.add(creating);
    const targetId = await creating.catch((error: unknown) => {
      this.#opening.delete(creating);
      throw error;
    });
    const { sessionId } = await this.#send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    }).catch(async (cause: unknown) => {
      // A cancelled action sends nothing more. Shutdown owns this target in that case.
      if (!actionSignal.getStore()?.aborted && this.#opening.delete(creating)) {
        try {
          await this.#cdp.send("Target.closeTarget", { targetId });
        } catch (cleanup) {
          throw new AggregateError(
            [cause, cleanup],
            "The new browser tab could not be attached or closed. Check for a blank tab before retrying.",
            { cause },
          );
        }
      }
      throw cause;
    });
    this.#active();
    this.#opening.delete(creating);
    const tab: Tab = {
      id: String(this.#nextTab++),
      targetId,
      frameId: targetId,
      sessionId,
      url: "about:blank",
      title: "",
      lastAction: action,
      screenshot: null,
      loading: false,
      loaded: new Set(),
      adopted: false,
    };
    this.#tabs.set(tab.id, tab);
    this.#current = tab;
    await this.#send("Page.enable", {}, sessionId);
    await this.navigate(tab, url, action);
    return tab;
  }

  /** Loads `url` in `tab`; answers a note when the page has not finished loading. */
  async navigate(tab: Tab, url: string, action: string): Promise<string> {
    this.#use(tab, action);
    tab.loading = true;
    const { errorText } = await this.#send<{ errorText?: string }>("Page.navigate", { url }, tab.sessionId);
    if (errorText) {
      tab.loading = false;
      throw new Error(`${url}: ${errorText}`);
    }
    return (await this.#loaded(tab, LOAD_MS)) ? "" : "The page is still loading.";
  }

  /** Clicks the element of `selector`, else the one showing `text`. */
  async click(tab: Tab, target: { selector?: string; text?: string }, action: string): Promise<void> {
    this.#use(tab, action);
    const { x, y } = await this.#find(tab, target);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.#send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, tab.sessionId);
    }
    await this.#settle(tab);
  }

  /** Focuses the element of `selector` and types `text` into it. */
  async type(tab: Tab, selector: string, text: string, action: string): Promise<void> {
    this.#use(tab, action);
    await this.#find(tab, { selector });
    await this.#evaluate(tab, `document.querySelector(${JSON.stringify(selector)}).focus()`);
    await this.#send("Input.insertText", { text }, tab.sessionId);
  }

  /** Presses `key` (`Enter`, `a`, `Ctrl+a`, …) in the focused element. */
  async press(tab: Tab, key: string, action: string): Promise<void> {
    this.#use(tab, action);
    const parts = key.split("+");
    const name = parts.pop() ?? "";
    let modifiers = 0;
    for (const modifier of parts) {
      const bit = MODIFIERS[modifier];
      if (bit === undefined) throw new Error(`unknown modifier ${modifier} in ${key} (Alt, Ctrl, Meta, Shift)`);
      modifiers |= bit;
    }
    const named = KEYS[name];
    if (named === undefined && [...name].length !== 1) {
      throw new Error(`unknown key ${name}: a character or one of ${Object.keys(KEYS).join(", ")}`);
    }
    const keyName = named === undefined ? name : name === "Space" ? " " : name;
    const code =
      named?.code ?? (/^[a-z]$/i.test(name) ? `Key${name.toUpperCase()}` : /^\d$/.test(name) ? `Digit${name}` : "");
    const keyCode = named?.keyCode ?? name.toUpperCase().charCodeAt(0);
    // A key with Ctrl, Alt or Meta types nothing.
    const text = modifiers & ~SHIFT ? undefined : (named?.text ?? (named === undefined ? name : undefined));
    const event = { key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers };
    await this.#send(
      "Input.dispatchKeyEvent",
      text === undefined ? { type: "rawKeyDown", ...event } : { type: "keyDown", text, ...event },
      tab.sessionId,
    );
    await this.#send("Input.dispatchKeyEvent", { type: "keyUp", ...event }, tab.sessionId);
    await this.#settle(tab);
  }

  /** Scrolls the element of `selector` into view, else the page by `dy` pixels (a screen by default). */
  async scroll(tab: Tab, { selector, dy }: { selector?: string; dy?: number }, action: string): Promise<void> {
    this.#use(tab, action);
    if (selector !== undefined) await this.#find(tab, { selector });
    else await this.#evaluate(tab, `window.scrollBy(0, ${dy ?? "window.innerHeight * 0.8"})`);
  }

  /** The value of the JavaScript expression `js` (awaited), as JSON. */
  async evaluate(tab: Tab, js: string, action: string): Promise<string> {
    this.#use(tab, action);
    const value = await this.#evaluate(tab, js);
    return value === undefined ? "undefined" : JSON.stringify(value, null, 2);
  }

  /** A PNG screenshot of the tab's viewport, base64; also the tab's latest screenshot. */
  async screenshot(tab: Tab, action: string): Promise<string> {
    this.#use(tab, action);
    const { data } = await this.#send<{ data: string }>("Page.captureScreenshot", { format: "png" }, tab.sessionId);
    tab.screenshot = `data:image/png;base64,${data}`;
    return data;
  }

  /** Waits for the element of `selector`, or for `ms` milliseconds. */
  async wait(tab: Tab, { selector, ms }: { selector?: string; ms?: number }, action: string): Promise<void> {
    this.#use(tab, action);
    if (selector === undefined) {
      await Bun.sleep(Math.min(Math.max(ms ?? 1_000, 0), MAX_WAIT_MS));
      return;
    }
    const deadline = Date.now() + (ms ?? WAIT_SELECTOR_MS);
    const present = `document.querySelector(${JSON.stringify(selector)}) !== null`;
    while (!(await this.#evaluate(tab, present))) {
      if (Date.now() > deadline) throw new Error(`no element matches ${selector} after ${ms ?? WAIT_SELECTOR_MS} ms`);
      await Bun.sleep(100);
    }
  }

  /**
   * Takes the pages the browser shows that are no tab yet as tabs (the desktop window's widget pages, which the
   * plugin reaches with `connect: "desktop"`); the newest becomes current, and the tabs it has already show where
   * their pages are now (a person may have moved them). Closing such a tab only lets go of it.
   */
  adopt(action: string): Promise<void> {
    const adopting = this.#adopting.then(() => this.#adopt(action));
    // The queue only keeps the order: the caller gets `adopting` and its failure.
    this.#adopting = adopting.catch(() => {});
    return adopting;
  }

  async #adopt(action: string): Promise<void> {
    const { targetInfos } = await this.#send<{
      targetInfos: { targetId: string; type: string; url: string; title: string }[];
    }>("Target.getTargets");
    for (const info of targetInfos) {
      if (info.type !== "page" && info.type !== "webview") continue;
      const known = [...this.#tabs.values()].find((tab) => tab.targetId === info.targetId);
      if (known !== undefined) {
        known.url = info.url;
        known.title = info.title;
        continue;
      }
      const { sessionId } = await this.#send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: info.targetId,
        flatten: true,
      });
      await this.#send("Page.enable", {}, sessionId);
      const { frameTree } = await this.#send<{ frameTree: { frame: { id: string } } }>(
        "Page.getFrameTree",
        {},
        sessionId,
      );
      this.#active();
      const tab: Tab = {
        id: String(this.#nextTab++),
        targetId: info.targetId,
        frameId: frameTree.frame.id,
        sessionId,
        url: info.url,
        title: info.title,
        lastAction: action,
        screenshot: null,
        loading: false,
        loaded: new Set(),
        adopted: true,
      };
      this.#tabs.set(tab.id, tab);
      this.#current = tab;
    }
  }

  /** Closes `tab` (lets go of an adopted one); the most recent other tab becomes current. */
  async close(tab: Tab): Promise<void> {
    this.#forget(tab);
    actionSignal.getStore()?.throwIfAborted();
    await this.#release(tab);
  }

  /** Closes every tab this browser opened, lets go of the adopted ones, and stops listening. */
  async closeAll(): Promise<void> {
    this.#stopped = true;
    const opening = [...this.#opening];
    this.#opening.clear();
    const tabs = [...this.#tabs.values()];
    for (const tab of tabs) this.#forget(tab);
    this.#stop();
    await Promise.allSettled([
      ...tabs.map((tab) => this.#release(tab)),
      ...opening.map(async (id) => this.#cdp.send("Target.closeTarget", { targetId: await id })),
    ]);
  }

  #release(tab: Tab): Promise<unknown> {
    return tab.adopted
      ? this.#cdp.send("Target.detachFromTarget", { sessionId: tab.sessionId })
      : this.#cdp.send("Target.closeTarget", { targetId: tab.targetId });
  }

  /** The tab's URL, title and snapshot, for the model. */
  async describe(tab: Tab): Promise<string> {
    const page = (await this.#evaluate(tab, "({ url: location.href, title: document.title })")) as {
      url: string;
      title: string;
    };
    tab.url = page.url;
    tab.title = page.title;
    return `[tab ${tab.id}] ${page.url}${page.title === "" ? "" : ` — ${page.title}`}\n\n${await this.#snapshot(tab)}`;
  }

  #use(tab: Tab, action: string): void {
    tab.lastAction = action;
    this.#current = tab;
  }

  #forget(tab: Tab): void {
    this.#tabs.delete(tab.id);
    for (const resolve of tab.loaded) resolve();
    if (this.#current === tab) this.#current = [...this.#tabs.values()].at(-1);
  }

  /** Waits for the tab's load (`ms` at most); answers whether it loaded. */
  async #loaded(tab: Tab, ms: number): Promise<boolean> {
    if (!tab.loading) return true;
    const { promise, resolve } = Promise.withResolvers<void>();
    tab.loaded.add(resolve);
    const timer = setTimeout(resolve, ms);
    await promise;
    clearTimeout(timer);
    tab.loaded.delete(resolve);
    return !tab.loading;
  }

  /** After an action that may navigate: waits for the load it started, if any. */
  async #settle(tab: Tab): Promise<void> {
    await Bun.sleep(100);
    await this.#loaded(tab, SETTLE_MS);
  }

  async #find(tab: Tab, { selector, text }: { selector?: string; text?: string }): Promise<{ x: number; y: number }> {
    if (selector === undefined && (text === undefined || text.trim() === "")) {
      throw new Error("give a selector or a text");
    }
    const point = (await this.#evaluate(
      tab,
      `(${FIND})(${JSON.stringify(selector ?? null)}, ${JSON.stringify(text ?? "")})`,
    )) as {
      x: number;
      y: number;
    } | null;
    if (point === null)
      throw new Error(selector === undefined ? `no element shows "${text}"` : `no element matches ${selector}`);
    return point;
  }

  async #evaluate(tab: Tab, expression: string): Promise<unknown> {
    const { result, exceptionDetails } = await this.#send<{
      result: { value?: unknown; description?: string };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, tab.sessionId);
    if (exceptionDetails !== undefined) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  /** The page's headings, links, controls and text with their accessible names, one per line, cut to a few KB. */
  async #snapshot(tab: Tab): Promise<string> {
    const { nodes } = await this.#send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", {}, tab.sessionId);
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const lines: string[] = [];
    let chars = 0;
    let more = 0;
    for (const node of nodes) {
      const role = node.role?.value ?? "";
      const name = String(node.name?.value ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (node.ignored || !Object.hasOwn(LISTED_ROLES, role) || name === "") continue;
      // A text inside a link, a button, a heading or a text box repeats its name or value.
      if (role === "StaticText" && inListed(byId, node.parentId)) continue;
      const value = node.value?.value;
      const checked = node.properties?.find((property) => property.name === "checked")?.value.value;
      const line = `- ${role === "StaticText" ? "text" : role} ${JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name)}${
        value === undefined || value === "" ? "" : ` = ${JSON.stringify(value)}`
      }${checked === undefined || checked === "false" || checked === false ? "" : " (checked)"}`;
      if (lines.length >= SNAPSHOT_LINES || chars + line.length > SNAPSHOT_CHARS) {
        more++;
        continue;
      }
      lines.push(line);
      chars += line.length + 1;
    }
    if (more > 0) lines.push(`… ${more} more (evaluate or screenshot to see them)`);
    return lines.length === 0 ? "(nothing named on the page)" : lines.join("\n");
  }

  #event(method: string, params: Record<string, unknown>, sessionId: string | undefined): void {
    if (method === "Target.detachedFromTarget") {
      const tab = [...this.#tabs.values()].find((found) => found.sessionId === params.sessionId);
      if (tab !== undefined) this.#forget(tab);
      return;
    }
    const tab =
      sessionId === undefined ? undefined : [...this.#tabs.values()].find((found) => found.sessionId === sessionId);
    if (tab === undefined) return;
    if (method === "Page.frameStartedLoading" && params.frameId === tab.frameId) tab.loading = true;
    if (method === "Page.loadEventFired") {
      tab.loading = false;
      for (const resolve of tab.loaded) resolve();
    }
  }
}

/** Whether a text node is inside a listed element (a link, a heading, a text box…), which already shows it. */
function inListed(byId: Map<string, AxNode>, parentId: string | undefined): boolean {
  let id = parentId;
  for (let depth = 0; id !== undefined && depth < 4; depth++) {
    const parent = byId.get(id);
    if (parent === undefined) return false;
    const role = parent.role?.value ?? "";
    if (role !== "StaticText" && Object.hasOwn(LISTED_ROLES, role)) return true;
    id = parent.parentId;
  }
  return false;
}
