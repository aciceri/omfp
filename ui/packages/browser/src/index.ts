/**
 * `@omfp/browser`: a cordis plugin giving a workspace's agents a Chromium driven over the DevTools protocol.
 *
 * ```ts
 * import browser from "@omfp/browser";
 * export default (ctx) => {
 *   ctx.plugin(browser, { headless: true });
 * };
 * ```
 *
 * In each workspace host it declares the agents' `browser` tool (`ctx.agents.tool`), the method `browser.tabs` (the
 * tabs with their URL, title, last action and latest screenshot) and the widget `browser` showing them. The browser
 * starts at the first tool call, one per workspace, its tabs shared by the workspace's agents, and goes with the
 * plugin (disposed, its init file reloaded, the host stopped). Options:
 *
 * - `executable`: the Chromium to start (a path or a name on `PATH`), else `chromium`, `chromium-browser` or
 *   `google-chrome` from `PATH`; without one the plugin declares nothing and logs a warning;
 * - `connect`: attach to a running Chromium or CEF instead, at its DevTools address (`http://127.0.0.1:9222`) or
 *   browser endpoint (`ws://…/devtools/browser/<id>`); the plugin then closes only the tabs it opened. `"desktop"`
 *   drives the web pages the desktop window shows in widgets, through the daemon's DevTools relay
 *   (`OMFP_DESKTOP_CDP`): every such page is a tab (taken anew at each call), `open` makes none;
 * - `headless` (default `true`) and `args` (more command-line flags) for a started Chromium;
 * - `readOnlyActions`: the actions that run without asking in every approval mode (default `READ_ONLY_ACTIONS`:
 *   `tabs`, `screenshot`, `wait`, `scroll`); the others ask outside `yolo`.
 */

import { fileURLToPath } from "node:url";
import type { Context } from "../../daemon/src/workspace/api.ts";
import { Browser } from "./browser.ts";
import { Cdp } from "./cdp.ts";
import { endpointOf, findChromium, launch } from "./launch.ts";
import { browserTool, READ_ONLY_ACTIONS } from "./tool.ts";

export { READ_ONLY_ACTIONS } from "./tool.ts";
export type { TabInfo } from "./widget/tab.ts";

/** The plugin's options. */
export interface BrowserOptions {
  /** Start this Chromium (a path, or a name on `PATH`). */
  executable?: string;
  /** Attach to the running browser at this DevTools address or endpoint, or `"desktop"`, instead of starting one. */
  connect?: string;
  /** Start Chromium without a window (default `true`). */
  headless?: boolean;
  /** More flags for a started Chromium. */
  args?: string[];
  /** The actions that run without asking in every approval mode (default {@link READ_ONLY_ACTIONS}). */
  readOnlyActions?: string[];
}

/** The warning logged when there is no Chromium to start. */
export const NO_CHROMIUM = "browser: no Chromium found; set { executable }";

/** A running browser and how it ends. */
interface Running {
  browser: Browser;
  cdp: Cdp;
  close(): Promise<void>;
}

/** The daemon's DevTools relay to the desktop window's widget pages. */
function desktopEndpoint(): string {
  const endpoint = process.env.OMFP_DESKTOP_CDP;
  if (endpoint === undefined || endpoint === "") throw new Error("browser: no desktop relay: this daemon gave none");
  return endpoint;
}

/** Connects to the browser `options` name, starting it unless it is attached to. */
async function start(options: BrowserOptions, executable: string | undefined): Promise<Running> {
  if (options.connect !== undefined) {
    const cdp = await Cdp.connect(
      options.connect === "desktop" ? desktopEndpoint() : await endpointOf(options.connect),
    );
    const browser = new Browser(cdp);
    return {
      browser,
      cdp,
      async close() {
        await browser.closeAll();
        cdp.close();
      },
    };
  }
  const launched = await launch(executable ?? "", { headless: options.headless ?? true, args: options.args ?? [] });
  let cdp: Cdp;
  try {
    cdp = await Cdp.connect(launched.endpoint);
  } catch (error) {
    await launched.close();
    throw error;
  }
  return {
    browser: new Browser(cdp),
    cdp,
    async close() {
      cdp.close();
      await launched.close();
    },
  };
}

function apply(ctx: Context, options: BrowserOptions = {}): void {
  const executable = options.connect === undefined ? findChromium(options.executable) : undefined;
  if (options.connect === undefined && executable === undefined) {
    console.warn(NO_CHROMIUM);
    return;
  }
  let starting: Promise<Running> | undefined;
  let running: Running | undefined;
  let disposed = false;
  const get = async (): Promise<Browser> => {
    // A browser that went away (closed, crashed) starts again.
    if (running?.cdp.closed) {
      const gone = running;
      running = undefined;
      starting = undefined;
      await gone.close();
    }
    starting ??= start(options, executable).then(
      async (started) => {
        if (disposed) {
          await started.close();
          throw new Error("the browser plugin was disposed");
        }
        running = started;
        return started;
      },
      (error: unknown) => {
        starting = undefined;
        throw error;
      },
    );
    const { browser } = await starting;
    // The desktop's widget pages come and go with the widgets: each call takes the new ones.
    if (options.connect === "desktop") await browser.adopt("shown in a widget");
    return browser;
  };
  ctx.effect(
    () => () => {
      disposed = true;
      const closing = running;
      running = undefined;
      starting = undefined;
      return closing?.close();
    },
    "browser",
  );
  ctx.agents.tool(
    browserTool(
      { get, peek: () => running?.browser, shared: options.connect === "desktop" },
      options.readOnlyActions ?? READ_ONLY_ACTIONS,
    ),
  );
  ctx.methods.define("browser.tabs", () => ({ tabs: running?.browser.tabs() ?? [] }));
  ctx.widgets.define("browser", fileURLToPath(new URL("./widget/index.tsx", import.meta.url)));
}

/** The plugin: `ctx.plugin(browser, options)`. It loads in workspace hosts only. */
export default { name: "browser", inject: ["omfp"], apply };
