/**
 * One end-to-end journey: a daemon started in process (`startDaemon`, real thread and workspace hosts, a scripted faux
 * model) in a temporary directory, serving the web bundle, and a headless Chromium driven through chromedriver that
 * opens the app with the token. Waits resolve on the DOM (a `MutationObserver` in the page), never on sleeps, and fail
 * after a timeout with a screenshot and the page's text.
 *
 * The bundle is `OMFP_WEB_BUNDLE` when set, else built once per run into a temporary folder (`OMFP_WEB_OUT`), so no
 * journey depends on (or rewrites) `packages/app/dist`. Screenshots go to `OMFP_SCREENSHOT_DIR`, else to the
 * journey's temporary folder.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROTOCOL_VERSION, type WorkspaceList } from "@omfp/protocol";
import { type Daemon, startDaemon } from "../../daemon/src/index.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { ChromeDriver, type ElementRef, Keys, Session } from "./webdriver.ts";

/** How long a wait may take before the journey fails. */
export const WAIT_MS = 20_000;

const APP_DIR = new URL("../../app/", import.meta.url).pathname;
const FAUX = new URL("./faux.ts", import.meta.url).pathname;

let bundle: Promise<string> | undefined;

/** The web bundle: `OMFP_WEB_BUNDLE`, else one built for this run. */
export function webBundle(): Promise<string> {
  bundle ??= (async () => {
    const given = process.env.OMFP_WEB_BUNDLE;
    if (given !== undefined && given !== "") return given;
    const out = mkdtempSync(join(tmpdir(), "omfp-e2e-web-"));
    const build = Bun.spawn(["bun", "run", "build"], {
      cwd: APP_DIR,
      env: { ...process.env, OMFP_WEB_OUT: out },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, errors, code] = await Promise.all([
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
      build.exited,
    ]);
    if (code !== 0) throw new Error(`building the web bundle failed (${code}): ${output}${errors}`);
    process.on("exit", () => rmSync(out, { recursive: true, force: true }));
    return out;
  })();
  return bundle;
}

/** What a journey starts with. */
export interface JourneyOptions {
  /** Folders to make in the workspaces root (`--home`): each is a workspace; files by path relative to the root. */
  home?: Record<string, string>;
  /** Names of empty workspace folders in the root. */
  folders?: string[];
  /** Default to faux Pi. Use false for first-run login, a workspace name for two scripted native accounts without
   * Pi, or the fake host that fails startup when the journey writes .release-init in its workspace. */
  model?: false | { readonly native: string } | "fail-init-released";
  /** The window's size; default 1400 × 1000. */
  size?: { width: number; height: number };
  /**
   * `false`: no user init file, so the window is omfp's core alone. Default: a user init file loading the default
   * flavor (`@omfp/flavor`), as the starter one does. Supply `init` to configure the flavor before any host starts.
   */
  flavor?: false | { readonly init: string };
}

/** The user init file of a journey with the default flavor. */
const FLAVOR_INIT = `import flavor from "@omfp/flavor";\nexport default (ctx) => {\n  ctx.plugin(flavor);\n};\n`;

/**
 * Waits in the page until a rendered element (one with a box) matches `css` and, when given, contains `text`; calls
 * back with that element, or `null` after the timeout.
 */
const WAIT_SCRIPT = `
const [css, text, timeoutMs, done] = arguments;
const found = () => [...document.querySelectorAll(css)].find((element) =>
  element.getClientRects().length > 0 && (text === null || (element.textContent ?? "").includes(text))) ?? null;
const now = found();
if (now !== null) return done(now);
const observer = new MutationObserver(() => {
  const element = found();
  if (element !== null) { observer.disconnect(); clearTimeout(timer); done(element); }
});
observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
const timer = setTimeout(() => { observer.disconnect(); done(found()); }, timeoutMs);
`;

/** Waits in the page until no element matches `css`. */
const GONE_SCRIPT = `
const [css, timeoutMs, done] = arguments;
if (document.querySelector(css) === null) return done(true);
const observer = new MutationObserver(() => {
  if (document.querySelector(css) === null) { observer.disconnect(); clearTimeout(timer); done(true); }
});
observer.observe(document, { subtree: true, childList: true, attributes: true });
const timer = setTimeout(() => { observer.disconnect(); done(document.querySelector(css) === null); }, timeoutMs);
`;

export class Journey {
  private constructor(
    readonly name: string,
    readonly dir: string,
    readonly home: string,
    readonly daemon: Daemon,
    private readonly driver: ChromeDriver,
    readonly session: Session,
    readonly screenshots: string,
  ) {}

  /** Starts a daemon on a new workspaces root and a browser showing the app with the token. */
  static async start(name: string, options: JourneyOptions = {}): Promise<Journey> {
    const web = await webBundle();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-e2e-")));
    const home = join(dir, "home");
    mkdirSync(home);
    for (const folder of options.folders ?? []) mkdirSync(join(home, folder), { recursive: true });
    for (const [path, content] of Object.entries(options.home ?? {})) {
      mkdirSync(join(home, path, ".."), { recursive: true });
      writeFileSync(join(home, path), content);
    }
    const configDir = join(dir, "config");
    mkdirSync(configDir);
    const userInit = options.flavor === false ? undefined : join(configDir, "init.ts");
    if (userInit) writeFileSync(userInit, options.flavor ? options.flavor.init : FLAVOR_INIT);
    const nativeWorkspace = typeof options.model === "object" ? options.model.native : undefined;
    if (nativeWorkspace !== undefined) installProfiles(configDir, join(home, nativeWorkspace));
    const daemon = await startDaemon({
      dataDir: join(dir, "data"),
      home,
      webDir: web,
      ...(userInit === undefined ? {} : { userInit }),
      configDir,
      ...(nativeWorkspace !== undefined && { pi: false }),
      ...(options.model === "fail-init-released" && {
        threadHost: new URL("../../daemon/test/fixtures/fake-thread-host.ts", import.meta.url),
        model: { provider: "fake", id: options.model },
      }),
      ...(options.model === undefined && { model: { faux: FAUX } }),
      log: (line) => console.error(`[${name}] ${line}`),
    });
    let driver: ChromeDriver | undefined;
    try {
      driver = await ChromeDriver.start();
      const session = await Session.open(driver, join(dir, "profile"));
      if (options.size !== undefined) await session.resize(options.size.width, options.size.height);
      const screenshots = process.env.OMFP_SCREENSHOT_DIR ?? join(dir, "screenshots");
      mkdirSync(screenshots, { recursive: true });
      const journey = new Journey(name, dir, home, daemon, driver, session, screenshots);
      await session.navigate(`${journey.origin}/#token=${daemon.token}`);
      return journey;
    } catch (error) {
      await driver?.stop();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** `http://127.0.0.1:<port>`. */
  get origin(): string {
    return `http://127.0.0.1:${this.daemon.port}`;
  }

  /**
   * Quits the browser session (for at most 5 s: a hung browser is killed anyway), kills chromedriver's process group
   * with the browser, stops the daemon and removes the journey's folder (screenshots elsewhere kept).
   */
  async stop(): Promise<void> {
    try {
      // A session that cannot close goes with chromedriver's process group below.
      await Promise.race([this.session.close(), Bun.sleep(5_000)]).catch(() => {});
    } finally {
      await this.driver.stop();
      await this.daemon.stop();
      rmSync(this.dir, { recursive: true, force: true });
    }
  }

  /** Saves a screenshot `<journey>-<label>.png`; returns its path. */
  async screenshot(label: string): Promise<string> {
    const path = join(this.screenshots, `${this.name}-${label}.png`);
    writeFileSync(path, await this.session.screenshot());
    return path;
  }

  /** A failure naming `what`, with a screenshot and the page's text. */
  private async failure(what: string): Promise<Error> {
    const shot = await this.screenshot("failure").catch((error: unknown) => `no screenshot: ${String(error)}`);
    const text = await this.session.execute("return document.body?.innerText ?? '';").catch(() => "");
    return new Error(
      `timed out waiting for ${what} (screenshot ${shot}); the page shows:\n${String(text).slice(0, 2000)}`,
    );
  }

  /** Waits until a rendered element matches `css` (containing `text` when given); returns it. */
  async element(css: string, text?: string): Promise<ElementRef> {
    const found = await this.session.executeAsync(WAIT_SCRIPT, [css, text ?? null, WAIT_MS]);
    const element = this.session.elementOf(found);
    if (element === undefined) {
      throw await this.failure(text === undefined ? css : `${css} containing ${JSON.stringify(text)}`);
    }
    return element;
  }

  /** Waits until no element matches `css`. */
  async gone(css: string): Promise<void> {
    if ((await this.session.executeAsync(GONE_SCRIPT, [css, WAIT_MS])) !== true)
      throw await this.failure(`${css} to go`);
  }

  /** Clicks the element matching `css` (containing `text`), scrolled to the middle of its scroller first. */
  async click(css: string, text?: string): Promise<void> {
    const element = await this.element(css, text);
    await this.session.execute("arguments[0].scrollIntoView({ block: 'center', inline: 'center' });", [
      this.session.reference(element),
    ]);
    await this.session.click(element);
  }

  /** Types `text` into the element matching `css`, then Enter when `enter`. */
  async type(css: string, text: string, { enter = false } = {}): Promise<void> {
    await this.session.sendKeys(await this.element(css), enter ? `${text}${Keys.enter}` : text);
  }

  /** The text of every element matching `css`, now. */
  async texts(css: string): Promise<string[]> {
    return (await this.session.execute(
      "return [...document.querySelectorAll(arguments[0])].map((e) => e.textContent ?? '');",
      [css],
    )) as string[];
  }

  /** Types `text` (special keys from `Keys`) wherever the focus is. */
  async keys(text: string): Promise<void> {
    await this.session.keys(text);
  }

  /**
   * Waits until the page expression `expression` (JavaScript, `args` as `args`) is truthy, re-checked on every DOM
   * change; returns its value.
   */
  async until(what: string, expression: string, args: unknown[] = []): Promise<unknown> {
    const script = `
const done = arguments[arguments.length - 1];
const args = [...arguments].slice(0, -2);
const timeoutMs = arguments[arguments.length - 2];
const check = () => { try { return (${expression}) || null; } catch { return null; } };
const now = check();
if (now !== null) return done(now);
const observer = new MutationObserver(() => {
  const value = check();
  if (value !== null) { observer.disconnect(); clearTimeout(timer); done(value); }
});
observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
const timer = setTimeout(() => { observer.disconnect(); done(check()); }, timeoutMs);
`;
    const value = await this.session.executeAsync(script, [...args, WAIT_MS]);
    if (value === null) throw await this.failure(what);
    return value;
  }

  /** Waits until the file `path` holds `text` (watching its folder; no polling). */
  async untilFile(path: string, text: string): Promise<void> {
    const holds = () => existsSync(path) && readFileSync(path, "utf8") === text;
    if (holds()) return;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const watcher = watch(dirname(path), () => {
      if (holds()) resolve(true);
    });
    const timer = setTimeout(() => resolve(holds()), WAIT_MS);
    const held = await promise;
    watcher.close();
    clearTimeout(timer);
    if (!held) throw await this.failure(`${path} to hold ${JSON.stringify(text)}`);
  }

  /** The id of the workspace named `name`. */
  async workspaceId(name: string): Promise<string> {
    const { workspaces } = await this.call<WorkspaceList>("workspaces.list", {});
    const found = workspaces.find((workspace) => workspace.name === name);
    if (found === undefined) throw new Error(`no workspace ${name}`);
    return found.id;
  }

  /** Creates a thread in workspace `workspace` with `prompt` through the protocol and opens it; returns its id. */
  async openThread(workspace: string, prompt: string): Promise<string> {
    const thread = await this.call<{ id: string }>("threads.create", {
      workspace: { id: await this.workspaceId(workspace) },
      prompt,
    });
    await this.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
    await this.element(`[data-testid=thread-row][data-thread-id="${thread.id}"][aria-current=true]`);
    return thread.id;
  }

  /** Opens the tool card of the chat's first call from its square (UI-2131). */
  async openCall(): Promise<void> {
    await this.click("[data-testid=thread] [data-testid=steps] [data-opens][data-call]");
    await this.element("[data-testid=thread] [data-testid=tool-card]");
  }

  /** Runs a window command from normal mode: `:`, `text`, Enter; waits until the command line closes. */
  async command(text: string): Promise<void> {
    await this.session.execute("document.activeElement?.blur();");
    await this.session.keys(":");
    await this.element("[data-testid=command-line-input]");
    await this.session.keys(`${text}${Keys.enter}`);
    await this.gone("[data-testid=command-line]");
  }

  /**
   * Waits until the app is connected (no connection banner) and shows its main area, a view or, while no model is
   * usable, the first run's welcome, which takes the view's place (UI-500); and the left column has the index.
   */
  async connected(): Promise<void> {
    await this.element("[data-testid=view], [data-testid=welcome]");
    await this.gone("[data-testid=connection-banner]");
    // The column may be folded away (narrow, phone): its index state counts, not its box.
    await this.until(
      "the index in the left column",
      "document.querySelector('[data-testid=sidebar][aria-busy=false]')",
    );
  }

  /** Calls a protocol method over its own WebSocket, as a window does; its result, or a thrown error. */
  async call<T = unknown>(method: string, params: unknown): Promise<T> {
    const socket = new WebSocket(this.daemon.url);
    const answers = new Map<string, (frame: { ok: boolean; result?: unknown; error?: { message: string } }) => void>();
    socket.onmessage = (event: MessageEvent<unknown>) => {
      const frame = JSON.parse(String(event.data)) as { type: string; id: string; ok: boolean };
      if (frame.type === "response") answers.get(frame.id)?.(frame);
    };
    const opened = Promise.withResolvers<void>();
    socket.onopen = () => opened.resolve();
    socket.onclose = () => opened.reject(new Error("the daemon closed the socket"));
    await opened.promise;
    const request = (id: string, name: string, body: unknown) => {
      const { promise, resolve } = Promise.withResolvers<{
        ok: boolean;
        result?: unknown;
        error?: { message: string };
      }>();
      answers.set(id, resolve);
      socket.send(JSON.stringify({ type: "request", id, method: name, params: body }));
      return promise;
    };
    try {
      const hello = await request("hello", "system.hello", {
        token: this.daemon.token,
        protocol: PROTOCOL_VERSION,
        client: "e2e",
      });
      if (!hello.ok) throw new Error(`system.hello failed: ${hello.error?.message}`);
      const answer = await request("call", method, params);
      if (!answer.ok) throw new Error(`${method} failed: ${answer.error?.message}`);
      return answer.result as T;
    } finally {
      socket.close();
    }
  }
}
