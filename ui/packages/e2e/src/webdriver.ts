/**
 * A tiny W3C WebDriver client over `fetch`, enough for the journeys: `chromedriver` started on a port it picks itself
 * (`--port=0`, read from its ready line), one headless Chromium session per journey, and the commands the journeys
 * use (navigate, find, click, type, run a script, screenshot), including command navigation (UI-1977).
 */

import type { Subprocess } from "bun";

/** The key W3C WebDriver gives element references in JSON. */
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

/** WebDriver's code points of special keys (`sendKeys`). */
export const Keys = { enter: "\uE007", escape: "\uE00C", arrowUp: "\uE013" } as const;

/** An element reference of a session. */
export interface ElementRef {
  readonly id: string;
}

/** A failed WebDriver command: its W3C `error` code and message. */
export class WebDriverError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "WebDriverError";
  }
}

/** The process groups of chromedrivers not stopped yet: killed when the run exits, however it ends. */
const liveGroups = new Set<number>();

process.on("exit", () => {
  for (const group of liveGroups) killGroup(group);
});
// A run stopped from outside (Ctrl-C, a timeout's SIGTERM) still takes its browsers down.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    for (const group of liveGroups) killGroup(group);
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
  });
}

/** Kills process group `group` (chromedriver, its browser and every helper of the browser). */
function killGroup(group: number): void {
  // Bun's `process.kill` takes no negative pid (a group): kill(1) does.
  Bun.spawnSync(["kill", "-KILL", "--", `-${group}`], { stdout: "ignore", stderr: "ignore" });
  liveGroups.delete(group);
}

/**
 * `chromedriver` in its own process group (`setsid`), with the browsers it starts: `stop` kills the whole group, so
 * no Chromium outlives its journey, even one whose session never closed.
 */
export class ChromeDriver {
  private constructor(
    private readonly child: Subprocess<"ignore", "pipe", "pipe">,
    readonly url: string,
  ) {}

  /**
   * Starts chromedriver on a port it picks itself, never with the user's session bus (Chromium would move into a
   * systemd scope of the user's session) and with the dev shell's fonts (`OMFP_E2E_FONTCONFIG_FILE`) when set.
   */
  static async start(): Promise<ChromeDriver> {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/nonexistent/omfp-e2e-no-session-bus";
    const fonts = process.env.OMFP_E2E_FONTCONFIG_FILE;
    if (fonts !== undefined) env.FONTCONFIG_FILE = fonts;
    // `setsid` execs chromedriver as the leader of a new group (the spawned child leads none): group id = its pid.
    const child = Bun.spawn(["setsid", "chromedriver", "--port=0"], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    liveGroups.add(child.pid);
    const decoder = new TextDecoder();
    let seen = "";
    for await (const chunk of child.stdout) {
      seen += decoder.decode(chunk, { stream: true });
      const port = /started successfully on port (\d+)/.exec(seen)?.[1];
      if (port !== undefined) {
        // Keep draining its output so a full pipe never blocks it; a pipe that breaks has a process gone.
        void child.stdout.pipeTo(new WritableStream()).catch(() => {});
        void child.stderr.pipeTo(new WritableStream()).catch(() => {});
        return new ChromeDriver(child, `http://127.0.0.1:${port}`);
      }
    }
    const errors = await new Response(child.stderr).text();
    killGroup(child.pid);
    throw new Error(`chromedriver exited before it was ready (run inside \`nix develop\`): ${seen}${errors}`);
  }

  /** Kills chromedriver and every browser process of its group. */
  async stop(): Promise<void> {
    killGroup(this.child.pid);
    await this.child.exited;
  }
}

/** The Chromium arguments of every journey: headless, isolated, a mouse rather than a touch screen. */
function chromeArguments(profile: string): string[] {
  return [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--window-size=1400,1000",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    // Nothing leaves the machine: the daemon is on loopback, which Chromium never proxies.
    "--proxy-server=http://127.0.0.1:9",
    // A mouse, not a touch screen: headless Chromium reports `hover: none`, which would give the touch layout.
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    `--user-data-dir=${profile}`,
  ];
}

/** One browser session. */
export class Session {
  private constructor(
    private readonly base: string,
    readonly id: string,
  ) {}

  /** A new headless Chromium session of `driver` with its profile in `profile`. */
  static async open(driver: ChromeDriver, profile: string): Promise<Session> {
    const options: Record<string, unknown> = { args: chromeArguments(profile) };
    if (process.env.CHROME_BIN !== undefined) options.binary = process.env.CHROME_BIN;
    const created = (await command(driver.url, "POST", "/session", {
      capabilities: { alwaysMatch: { browserName: "chrome", "goog:chromeOptions": options } },
    })) as { sessionId: string };
    const session = new Session(driver.url, created.sessionId);
    await session.send("POST", "/timeouts", { script: 30_000, implicit: 0 });
    return session;
  }

  private send(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    return command(this.base, method, `/session/${this.id}${path}`, body);
  }

  /** Chromium identifies a tab's CDP target with its window handle, including when several tabs share an origin. */
  async activeTarget() {
    const handle = await this.send("GET", "/window");
    if (typeof handle !== "string" || !handle) throw new Error("Chromium did not identify its active tab");
    return handle.replace(/^CDwindow-/, "");
  }

  /** Follow one separate-origin link. A second popup or failure to open is a test failure. */
  async followNewTab(tap: () => Promise<void>) {
    const handles = async () => {
      const values = await this.send("GET", "/window/handles");
      if (!Array.isArray(values) || !values.every((v) => typeof v === "string"))
        throw new Error("Expected browser window ids");
      return values;
    };
    const before = new Set(await handles());
    await tap();
    const until = performance.now() + 8000;
    do {
      const fresh = (await handles()).filter((h) => !before.has(h));
      if (fresh.length > 1) throw new Error("One link opened several windows");
      if (fresh.length === 1) {
        await this.send("POST", "/window", { handle: fresh[0] });
        return;
      }
    } while (performance.now() < until);
    throw new Error("The handoff did not open a new tab");
  }

  async navigate(url: string): Promise<void> {
    await this.send("POST", "/url", { url });
  }

  /** `element` as a script argument. */
  reference(element: ElementRef): Record<string, string> {
    return { [ELEMENT]: element.id };
  }

  /** The element reference in a script's result (an element it returned); `undefined` for anything else. */
  elementOf(value: unknown): ElementRef | undefined {
    const id = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[ELEMENT] : undefined;
    return typeof id === "string" ? { id } : undefined;
  }

  /** Types `text` (special keys from {@link Keys}) wherever the focus is, as a keyboard does. */
  async keys(text: string): Promise<void> {
    const actions = [...text].flatMap((value) => [
      { type: "keyDown", value },
      { type: "keyUp", value },
    ]);
    await this.send("POST", "/actions", { actions: [{ type: "key", id: "keyboard", actions }] });
  }

  /** Sets the window's outer size. */
  async resize(width: number, height: number): Promise<void> {
    await this.send("POST", "/window/rect", { width, height });
  }

  async click(element: ElementRef): Promise<void> {
    await this.send("POST", `/element/${element.id}/click`, {});
  }

  /** A secondary click relative to an onscreen element's centre, including the browser's focus changes. */
  async rightClick(element: ElementRef, x = 0, y = 0): Promise<void> {
    const actions = [
      { type: "pointerMove", origin: this.reference(element), x, y },
      { type: "pointerDown", button: 2 },
      { type: "pointerUp", button: 2 },
    ];
    await this.send("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions }] });
  }

  /** Types `text` into `element` (special keys from {@link Keys}). */
  async sendKeys(element: ElementRef, text: string): Promise<void> {
    await this.send("POST", `/element/${element.id}/value`, { text });
  }

  /** Runs `script` (a function body) with `args`; its return value. */
  execute(script: string, args: unknown[] = []): Promise<unknown> {
    return this.send("POST", "/execute/sync", { script, args });
  }

  /** Runs `script` (a function body whose last argument is the callback) with `args`; what it calls back with. */
  executeAsync(script: string, args: unknown[] = []): Promise<unknown> {
    return this.send("POST", "/execute/async", { script, args });
  }

  /** A PNG of the viewport. */
  async screenshot(): Promise<Uint8Array> {
    const base64 = (await this.send("GET", "/screenshot")) as string;
    return Buffer.from(base64, "base64");
  }

  async close(): Promise<void> {
    await this.send("DELETE", "");
  }
}

async function command(base: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const answer = (await response.json()) as { value: unknown };
  const value = answer.value as { error?: string; message?: string } | null;
  if (!response.ok || (value !== null && typeof value === "object" && typeof value.error === "string")) {
    throw new WebDriverError(value?.error ?? String(response.status), value?.message ?? "");
  }
  return answer.value;
}
