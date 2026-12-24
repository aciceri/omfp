/** L4: logging in to a provider from the window (UI-380..UI-387), over a fake client. */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { AuthProvider, IndexEvent, WindowRequest } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { completions } from "../../src/frame/cmdline.ts";
import { Frame } from "../../src/frame/frame.tsx";
import { AUTH_REVISION, ERRORS, reportError, type WidgetComponent } from "../../src/sdk/index.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, type TestHost, testHost } from "../support/host.tsx";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  () => <p>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>(
  ["header", "chat", "workspace", "changes", "background"].map((name) => [`omfp:${name}`, stub(name)]),
);

const PROVIDERS: AuthProvider[] = [
  { id: "anthropic", name: "Anthropic (Claude Pro/Max)", available: true, authenticated: true },
  { id: "openai-codex", name: "ChatGPT Plus/Pro (Codex)", available: true, authenticated: false },
  { id: "github-copilot", name: "GitHub Copilot", available: false, authenticated: false },
];

const NO_DEFAULT =
  "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.";

const ANTHROPIC = { providerId: "anthropic", name: "Anthropic (Claude Pro/Max)" };

function setup(methods?: readonly string[]) {
  const base = testHost(undefined, {
    importer: () => new Promise<unknown>(() => {}),
    reportTimers: new ManualTimers(),
    noticeTimers: new ManualTimers(),
  });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("windows.answer", () => ({}));
  base.client.answers.set("auth.login_cancel", () => ({ providerId: "anthropic" }));
  const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
  test.client.connected(methods);
  test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "checkout", "w1")] });
  test.flush();
  return { ...test, user: userEvent.setup() };
}

function run(test: TestHost, line: string): void {
  const [name = "", ...args] = line.split(" ");
  act(() => {
    test.host.commands.run(name, args);
  });
}

function request(test: TestHost, id: string, asked: WindowRequest): void {
  act(() => test.client.windowRequest({ type: "window_request", id, request: asked }));
}

/** The answers the window sent with `windows.answer`. */
function answers(test: TestHost): unknown[] {
  return test.client.callsTo("windows.answer").map((call) => call.params);
}

/** Settles a pending call made by the code under test. */
async function settle(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

describe("logging in", () => {
  // spec: UI-1764, UI-382, UI-386
  test("the login command and picker identify Pi before the provider list arrives", async () => {
    const t = setup();
    expect(t.host.commands.resolve("login")?.title).toContain("Pi provider");
    expect(t.host.commands.resolve("logout")?.title).toContain("Pi provider");
    run(t, "login");
    const picker = await screen.findByTestId("login-picker");
    expect(within(picker).getByRole("heading").textContent).toBe("Log in to a Pi provider");
    expect(picker.getAttribute("aria-describedby")).toBe(within(picker).getByText(/separate CLI sign-ins/).id);
    expect(picker.textContent).toMatch(
      /Claude Agent SDK.*Codex app-server.*Antigravity.*agy acp.*separate CLI sign-ins/,
    );
    expect(picker.textContent).toContain("+ thread");
    expect(t.client.callsTo("auth.login")).toHaveLength(0);
    await t.user.click(within(picker).getByTestId("login-picker-cancel"));
    expect(t.client.callsTo("harnesses.create")).toHaveLength(0);
  });

  // spec: UI-1764
  test("a Pi-only window does not send people to a native profile selector it cannot display", async () => {
    const t = setup(["auth.login", "auth.providers", "threads.create"]);
    run(t, "login");
    const picker = await screen.findByTestId("login-picker");
    expect(picker.textContent).toContain("Pi provider");
    expect(picker.textContent).not.toContain("CLI sign-ins");
    expect(picker.hasAttribute("aria-describedby")).toBe(false);
  });

  // spec: UI-382, UI-383
  test(":login opens the provider picker, which lists omp's providers and starts the login of the picked one", async () => {
    const test = setup();
    run(test, "login");
    const picker = await screen.findByTestId("login-picker");
    expect(within(picker).queryAllByTestId("login-providers-loading").length).toBe(1);
    const [providers] = test.client.callsTo("auth.providers");
    await settle(() => providers?.resolve({ providers: PROVIDERS }));
    const rows = within(picker).getAllByTestId("login-provider");
    expect(rows.map((row) => [row.dataset.provider, row.textContent])).toEqual([
      ["anthropic", "Anthropic (Claude Pro/Max)anthropiclogged in"],
      ["openai-codex", "ChatGPT Plus/Pro (Codex)openai-codex"],
      ["github-copilot", "GitHub Copilotgithub-copilotnot available here"],
    ]);
    expect(rows.map((row) => row.getAttribute("aria-disabled") === "true")).toEqual([false, false, true]);

    await test.user.click(rows[1] as HTMLElement);
    expect(test.client.callsTo("auth.login").map((call) => call.params)).toEqual([{ providerId: "openai-codex" }]);
    expect(screen.queryAllByTestId("login-picker").length).toBe(0);
    const progress = screen.getByTestId("login-progress");
    expect(progress.textContent).toContain("Logging in to ChatGPT Plus/Pro (Codex)… finish in your browser");

    request(test, "p1", { kind: "login_progress", providerId: "openai-codex", name: "Codex", message: "Waiting…" });
    expect(screen.getByTestId("login-progress-message").textContent).toBe("Waiting…");

    // Cancel: `auth.login_cancel`, and the rejection that follows is no error.
    await test.user.click(within(progress).getByTestId("login-cancel"));
    expect(test.client.callsTo("auth.login_cancel").length).toBe(1);
    const [login] = test.client.callsTo("auth.login");
    await settle(() =>
      login?.reject(new CallError({ kind: "daemon", error: { code: "conflict", message: "Login cancelled" } })),
    );
    expect(screen.queryAllByTestId("login-progress").length).toBe(0);
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual([]);
  });

  // spec: UI-382, UI-386, UI-389, UI-1764
  test(":login <provider> starts at once; :login and :logout complete the provider ids", async () => {
    const test = setup();
    run(test, "login anthropic");
    expect(test.client.callsTo("auth.login").map((call) => call.params)).toEqual([{ providerId: "anthropic" }]);
    expect(screen.queryAllByTestId("login-picker").length).toBe(0);
    expect(screen.getByTestId("login-progress").textContent).toContain("Pi provider");

    // The first completion asks for the providers; once they are known the `:` line completes them.
    expect(completions("login ", test.host.commands.list())).toEqual([]);
    await act(async () => {
      await Promise.resolve();
    });
    const [providers] = test.client.callsTo("auth.providers");
    await settle(() => providers?.resolve({ providers: PROVIDERS }));
    expect(completions("login ", test.host.commands.list()).map((option) => option.value)).toEqual([
      "login anthropic",
      "login openai-codex",
    ]);
    expect(completions("logout ", test.host.commands.list()).map((option) => option.value)).toEqual([
      "logout anthropic",
    ]);
    expect(test.client.callsTo("auth.providers").length).toBe(1);
  });

  // spec: UI-382
  test("each provider row puts the long name on its own line over the id and status, and keyboard picking still works", async () => {
    const test = setup();
    run(test, "login");
    const picker = await screen.findByTestId("login-picker");
    const [providers] = test.client.callsTo("auth.providers");
    const long = "ChatGPT Plus/Pro (Codex Subscription) with a name long enough to wrap in a narrow dialog";
    await settle(() =>
      providers?.resolve({
        providers: [
          {
            id: "openai-codex-subscription-with-a-very-long-identifier",
            name: long,
            available: true,
            authenticated: true,
          },
          { id: "zai-coding-plan-unavailable", name: "Z.AI Coding Plan", available: false, authenticated: false },
          { id: "anthropic", name: "Anthropic (Claude Pro/Max)", available: true, authenticated: false },
        ],
      }),
    );
    const rows = within(picker).getAllByTestId("login-provider");
    // Two lines per row: the whole name first, then the id with the row's status, nothing truncated.
    const structure = rows.map((row) =>
      Array.from(row.children, (child) => [
        (child as HTMLElement).dataset.testid,
        Array.from(child.children.length === 0 ? [child] : child.children, (part) => [
          part.className,
          part.textContent,
        ]),
      ]),
    );
    expect(structure).toEqual([
      [
        ["login-provider-name", [["omfp-login__name", long]]],
        [
          "login-provider-meta",
          [
            ["omfp-login__id", "openai-codex-subscription-with-a-very-long-identifier"],
            ["omfp-login__mark", "logged in"],
          ],
        ],
      ],
      [
        ["login-provider-name", [["omfp-login__name", "Z.AI Coding Plan"]]],
        [
          "login-provider-meta",
          [
            ["omfp-login__id", "zai-coding-plan-unavailable"],
            ["omfp-login__note", "not available here"],
          ],
        ],
      ],
      [
        ["login-provider-name", [["omfp-login__name", "Anthropic (Claude Pro/Max)"]]],
        ["login-provider-meta", [["omfp-login__id", "anthropic"]]],
      ],
    ]);
    expect(rows.map((row) => row.getAttribute("aria-disabled") === "true")).toEqual([false, true, false]);

    // The keyboard moves over the rows, skipping the disabled one, and Enter picks the focused provider.
    act(() => (rows[0] as HTMLElement).focus());
    await test.user.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-provider")).toBe("anthropic");
    await test.user.keyboard("{Enter}");
    expect(test.client.callsTo("auth.login").map((call) => call.params)).toEqual([{ providerId: "anthropic" }]);
    expect(screen.queryAllByTestId("login-picker").length).toBe(0);
  });

  // spec: UI-380, UI-1764
  test("a login_url request opens the page and shows its toast with Open, Copy and the instructions until the login ends", async () => {
    const test = setup();
    const opened: unknown[][] = [];
    const copied: string[] = [];
    const open = window.open;
    window.open = (...args: unknown[]) => {
      opened.push(args);
      return null;
    };
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => Promise.resolve(void copied.push(text)) },
    });
    try {
      run(test, "login anthropic");
      const url = "https://claude.ai/oauth/authorize?code=true&state=s";
      request(test, "u1", {
        kind: "login_url",
        ...ANTHROPIC,
        url,
        launchUrl: "http://127.0.0.1:7420/login/1",
        instructions: "Paste the code the page shows",
      });
      expect(opened).toEqual([[url, "_blank", "noopener"]]);
      const toast = screen.getByTestId("opened-url-toast");
      expect([toast.dataset.url, toast.dataset.login]).toEqual([url, "true"]);
      expect(toast.textContent).toContain("Pi provider");
      expect(toast.textContent).toContain("Log in to Anthropic (Claude Pro/Max) at claude.ai");
      expect(within(toast).getByTestId("login-instructions").textContent).toBe("Paste the code the page shows");
      // Popup blockers can reject the asynchronous open. The focused paste dialog must offer the same URL:
      // the toast behind its modal overlay cannot be clicked.
      request(test, "i1", {
        kind: "login_input",
        ...ANTHROPIC,
        message: "Paste the authorization code",
        placeholder: null,
      });
      const dialog = screen.getByTestId("login-input-dialog");
      expect(within(dialog).getByTestId("login-page").textContent).toContain("claude.ai");
      await test.user.click(within(dialog).getByTestId("login-page-open"));
      await test.user.click(within(dialog).getByTestId("login-page-copy"));
      expect([opened.length, copied]).toEqual([2, [url]]);
      await test.user.click(within(toast).getByTestId("opened-url-open"));
      await test.user.click(within(toast).getByTestId("opened-url-copy"));
      expect([opened.length, copied]).toEqual([3, [url, url]]);
      // A login_url is a notice: never answered.
      expect(answers(test)).toEqual([]);

      const [login] = test.client.callsTo("auth.login");
      await settle(() => login?.resolve(ANTHROPIC));
      expect(screen.queryAllByTestId("opened-url-toast").length).toBe(0);
    } finally {
      window.open = open;
      if (clipboard === undefined) {
        Reflect.deleteProperty(navigator, "clipboard");
      } else {
        Object.defineProperty(navigator, "clipboard", clipboard);
      }
    }
  });

  // spec: UI-640
  test("a login this window did not start shows its progress and its page from the index, until it ends", async () => {
    const test = setup();
    const opened: unknown[][] = [];
    const copied: string[] = [];
    const open = window.open;
    window.open = (...args: unknown[]) => {
      opened.push(args);
      return null;
    };
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => Promise.resolve(void copied.push(text)) },
    });
    const url = "https://auth.kimi.com/device?code=ABCD";
    const changed = (event: IndexEvent) =>
      act(() => {
        test.client.indexEvents(event);
        test.flush();
      });
    const kimi = { providerId: "kimi-code", name: "Kimi Code", url: null, instructions: null, progress: null };
    try {
      // An agent's `auth.login`: nothing of it was started here.
      changed({ kind: "login_changed", login: kimi });
      const progress = screen.getByTestId("login-progress");
      expect([progress.dataset.provider, progress.dataset.own]).toEqual(["kimi-code", "false"]);
      expect(progress.textContent).toContain("Logging in to Kimi Code… finish in your browser");
      expect(screen.queryAllByTestId("opened-url-toast").length).toBe(0);

      // The focused window gets the flow's requests: it opens the page, whose one toast comes from the index.
      request(test, "u1", { kind: "login_url", ...kimi, url, launchUrl: null, instructions: "Enter ABCD" });
      changed({ kind: "login_changed", login: { ...kimi, url, instructions: "Enter ABCD" } });
      request(test, "p1", { kind: "login_progress", ...kimi, message: "Waiting…" });
      changed({ kind: "login_changed", login: { ...kimi, url, instructions: "Enter ABCD", progress: "Waiting…" } });
      expect(opened).toEqual([[url, "_blank", "noopener"]]);
      const toasts = screen.getAllByTestId("opened-url-toast");
      expect(toasts.map((toast) => [toast.dataset.url, toast.dataset.login])).toEqual([[url, "true"]]);
      const toast = toasts[0] as HTMLElement;
      expect(toast.textContent).toContain("Log in to Kimi Code at auth.kimi.com");
      expect(within(toast).getByTestId("login-instructions").textContent).toBe("Enter ABCD");
      expect(screen.getByTestId("login-progress-message").textContent).toBe("Waiting…");
      await test.user.click(within(toast).getByTestId("opened-url-open"));
      await test.user.click(within(toast).getByTestId("opened-url-copy"));
      expect([opened.length, copied]).toEqual([2, [url]]);

      // Its paste dialog goes when it ends; so do its toasts.
      request(test, "i1", { kind: "login_input", ...kimi, message: "Paste the code", placeholder: null });
      expect(screen.queryAllByTestId("login-input-dialog").length).toBe(1);
      changed({ kind: "login_changed", login: null });
      await waitFor(() => expect(screen.queryAllByTestId("login-input-dialog").length).toBe(0));
      expect(screen.queryAllByTestId("login-progress").length).toBe(0);
      expect(screen.queryAllByTestId("opened-url-toast").length).toBe(0);
      expect(answers(test)).toEqual([]);

      // Cancel works for it too, and a dismissed page stays dismissed.
      changed({ kind: "login_changed", login: { ...kimi, url } });
      await test.user.click(within(screen.getByTestId("login-progress")).getByTestId("login-cancel"));
      expect(test.client.callsTo("auth.login_cancel").length).toBe(1);
      await test.user.click(within(screen.getByTestId("opened-url-toast")).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryAllByTestId("opened-url-toast").length).toBe(0);

      // A login this window runs shows only its own toasts.
      changed({ kind: "login_changed", login: { ...ANTHROPIC, url, instructions: null, progress: null } });
      run(test, "login anthropic");
      expect(screen.getAllByTestId("login-progress").map((shown) => shown.dataset.own)).toEqual(["true"]);
    } finally {
      window.open = open;
      if (clipboard === undefined) {
        Reflect.deleteProperty(navigator, "clipboard");
      } else {
        Object.defineProperty(navigator, "clipboard", clipboard);
      }
    }
  });

  // spec: UI-1606, UI-1764
  test("a login_input request asks for the code: Enter answers it, Escape or Cancel answers null and cancels the login", async () => {
    const test = setup();
    run(test, "login anthropic");
    const asked = { kind: "login_input", ...ANTHROPIC, message: "Paste the authorization code" } as const;
    request(test, "i1", { ...asked, placeholder: "code#state" });
    const dialog = await screen.findByTestId("login-input-dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Log in to Anthropic (Claude Pro/Max)");
    expect(dialog.textContent).toContain("Pi provider");
    const field = within(dialog).getByTestId("login-input");
    expect([field.getAttribute("placeholder"), document.activeElement === field]).toEqual(["code#state", true]);
    await test.user.type(field, "abc#xyz{Enter}");
    expect(answers(test)).toEqual([{ requestId: "i1", answer: { kind: "login_input", value: "abc#xyz" } }]);
    expect(screen.queryAllByTestId("login-input-dialog").length).toBe(0);
    expect(test.client.callsTo("auth.login_cancel").length).toBe(0);

    request(test, "i2", asked);
    await screen.findByTestId("login-input-dialog");
    await test.user.keyboard("{Escape}");
    request(test, "i3", asked);
    await test.user.click(await screen.findByTestId("login-input-cancel"));
    expect(answers(test).slice(1)).toEqual([
      { requestId: "i2", answer: { kind: "login_input", value: null } },
      { requestId: "i3", answer: { kind: "login_input", value: null } },
    ]);
    // The null answer cancels only the login that asked; its rejection is no error.
    expect(test.client.callsTo("auth.login_cancel")).toHaveLength(0);
    const [login] = test.client.callsTo("auth.login");
    await settle(() =>
      login?.reject(new CallError({ kind: "daemon", error: { code: "conflict", message: "Login cancelled" } })),
    );
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual([]);
  });

  // spec: UI-1726
  test("an API key is typed masked, and the progress toast sends nobody to a browser", async () => {
    const test = setup();
    const google = { providerId: "google", name: "Google" };
    run(test, "login");
    const picker = await screen.findByTestId("login-picker");
    const [providers] = test.client.callsTo("auth.providers");
    await settle(() =>
      providers?.resolve({
        providers: [{ id: "google", name: "Google", keyName: "Gemini API key", available: true, authenticated: false }],
      }),
    );
    expect(within(picker).getByTestId("login-provider-meta").textContent).toBe("googleGemini API key");
    await test.user.click(within(picker).getByTestId("login-provider"));
    expect(test.client.callsTo("auth.login").map((call) => call.params)).toEqual([{ providerId: "google" }]);
    expect(screen.getByTestId("login-progress").textContent).toContain("finish in your browser");
    request(test, "k1", {
      kind: "login_input",
      ...google,
      message: "Enter Gemini API key",
      placeholder: null,
      secret: true,
    });
    const dialog = await screen.findByTestId("login-input-dialog");
    const field = within(dialog).getByLabelText("Enter Gemini API key");
    expect([field.getAttribute("type"), field.getAttribute("autocomplete")]).toEqual(["password", "off"]);
    expect(within(dialog).queryAllByTestId("login-page").length).toBe(0);
    expect(screen.getByTestId("login-progress").textContent).not.toContain("browser");
    await test.user.type(field, " typed-key {Enter}");
    expect(answers(test)).toEqual([{ requestId: "k1", answer: { kind: "login_input", value: "typed-key" } }]);

    // A code to paste stays readable.
    run(test, "login anthropic");
    request(test, "i1", { kind: "login_input", ...ANTHROPIC, message: "Paste the code", placeholder: null });
    expect((await screen.findByTestId("login-input")).getAttribute("type")).toBe("text");
  });

  // spec: UI-1607
  test("a sign-in notice stays visible through progress and in the paste dialog, with safe links only", async () => {
    const test = setup();
    const provider = { providerId: "google-ai-ultra", name: "Google AI Ultra" };
    const message = "<strong>Review these terms before signing in.</strong>";
    const url = "https://example.test/terms";
    const fallbackUrl = "http://example.test/info";
    const notice = {
      message,
      links: [
        { url, label: "Unpaid Services terms" },
        { url: fallbackUrl },
        { url: "javascript:alert(1)", label: "Invalid protocol" },
        { url: "//example.test/terms", label: "Not absolute" },
      ],
    };
    const changed = (event: IndexEvent) =>
      act(() => {
        test.client.indexEvents(event);
        test.flush();
      });

    run(test, `login ${provider.providerId}`);
    const urlParse = spyOn(URL, "parse").mockImplementation(() => {
      throw new Error("URL.parse is unavailable in this browser");
    });
    try {
      changed({ kind: "login_changed", login: { ...provider, notice } });
    } finally {
      urlParse.mockRestore();
    }
    request(test, "p1", { kind: "login_progress", ...provider, message: "Waiting…" });
    changed({ kind: "login_changed", login: { ...provider, notice, progress: "Waiting…" } });

    const progress = within(screen.getByTestId("login-progress"));
    expect(progress.getByText(message).textContent).toBe(message);
    expect(progress.getByTestId("login-progress-message").textContent).toBe("Waiting…");
    expect(progress.getByRole("link", { name: "Unpaid Services terms" }).getAttribute("href")).toBe(url);

    request(test, "i1", { kind: "login_input", ...provider, message: "Paste the code" });
    const dialog = within(await screen.findByTestId("login-input-dialog"));
    expect(dialog.getByText(message).textContent).toBe(message);
    expect(dialog.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Unpaid Services terms", url],
      [fallbackUrl, fallbackUrl],
    ]);
    await test.user.keyboard("{Escape}");
    expect(answers(test)).toEqual([{ requestId: "i1", answer: { kind: "login_input", value: null } }]);
    expect(test.client.callsTo("auth.login_cancel")).toHaveLength(0);
    changed({ kind: "login_changed", login: null });
    const [login] = test.client.callsTo("auth.login");
    await settle(() =>
      login?.reject(new CallError({ kind: "daemon", error: { code: "conflict", message: "Login cancelled" } })),
    );
    expect(screen.queryAllByText(message)).toHaveLength(0);
    expect(test.host.window.get(ERRORS)).toEqual([]);
  });

  // spec: PRT-627
  test("a closed login input dismisses only its own dialog without answering or cancelling the login", async () => {
    const test = setup();
    run(test, "login anthropic");
    request(test, "i2", { kind: "login_input", ...ANTHROPIC, message: "Paste the code" });
    await screen.findByTestId("login-input-dialog");

    request(test, "n1", { kind: "login_input_closed", requestId: "i1" });
    expect(screen.queryAllByTestId("login-input-dialog")).toHaveLength(1);
    request(test, "n2", { kind: "login_input_closed", requestId: "i2" });
    await waitFor(() => expect(screen.queryAllByTestId("login-input-dialog")).toHaveLength(0));
    expect(answers(test)).toEqual([]);
    expect(test.client.callsTo("auth.login_cancel")).toHaveLength(0);
    expect(screen.queryAllByTestId("login-progress")).toHaveLength(1);
  });

  // spec: PRT-627
  test("a late Escape does not cancel the login or show an error when the callback won", async () => {
    const test = setup();
    test.client.answers.delete("windows.answer");
    run(test, "login anthropic");
    request(test, "i1", { kind: "login_input", ...ANTHROPIC, message: "Paste the code" });
    await screen.findByTestId("login-input-dialog");
    await test.user.keyboard("{Escape}");
    const [answer] = test.client.callsTo("windows.answer");
    await settle(() =>
      answer?.reject(new CallError({ kind: "daemon", error: { code: "not_found", message: "No request" } })),
    );
    expect(screen.getByTestId("login-cancel").hasAttribute("data-pending")).toBe(false);
    expect(test.client.callsTo("auth.login_cancel")).toHaveLength(0);
    expect(test.host.window.get(ERRORS)).toEqual([]);
    const [login] = test.client.callsTo("auth.login");
    await settle(() => login?.resolve(ANTHROPIC));
    expect(screen.getByTestId("success").textContent).toBe("Logged in to Anthropic (Claude Pro/Max)");
  });

  // spec: UI-1606
  test("the paste dialog first offers the login page: Open stands out until pressed, then Continue does", async () => {
    const test = setup();
    const opened: string[] = [];
    const desktop = window as Window & { omfpOpenExternal?: (url: string) => void };
    desktop.omfpOpenExternal = (url) => opened.push(url);
    try {
      run(test, "login anthropic");
      const url = "https://claude.ai/oauth/authorize?code=true&state=s";
      request(test, "u1", { kind: "login_url", ...ANTHROPIC, url, launchUrl: null, instructions: null });
      // The desktop window's own opener, not `window.open`.
      expect(opened).toEqual([url]);
      request(test, "i1", { kind: "login_input", ...ANTHROPIC, message: "Paste the code", placeholder: null });
      const dialog = await screen.findByTestId("login-input-dialog");
      const page = within(dialog).getByTestId("login-page");
      expect(page.textContent).toContain(
        "Sign in to Anthropic (Claude Pro/Max) at claude.ai, then paste the code below.",
      );
      // The page comes before the field.
      const field = within(dialog).getByTestId("login-input");
      expect(page.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const variants = () => [
        within(dialog).getByTestId("login-page-open").dataset.variant,
        within(dialog).getByTestId("login-input-submit").dataset.variant,
      ];
      expect(within(dialog).getByTestId("login-page-open").textContent).toBe("Open the login page");
      expect(variants()).toEqual(["primary", "secondary"]);
      await test.user.click(within(dialog).getByTestId("login-page-open"));
      expect(opened).toEqual([url, url]);
      expect(variants()).toEqual(["secondary", "primary"]);
    } finally {
      delete desktop.omfpOpenExternal;
    }
  });

  // spec: UI-385
  test("a login that worked says so and bumps the auth revision; one that failed is an error toast", async () => {
    const test = setup();
    run(test, "login anthropic");
    const [first] = test.client.callsTo("auth.login");
    await settle(() => first?.resolve(ANTHROPIC));
    const success = screen.getByTestId("success");
    expect([success.textContent, success.dataset.tone]).toEqual(["Logged in to Anthropic (Claude Pro/Max)", "success"]);
    expect(test.host.window.get(AUTH_REVISION)).toBe(1);
    expect(screen.queryAllByTestId("login-progress").length).toBe(0);

    run(test, "login openai-codex");
    const [, second] = test.client.callsTo("auth.login");
    await settle(() =>
      second?.reject(
        new CallError({ kind: "daemon", error: { code: "omp_error", message: "Token exchange failed: 400" } }),
      ),
    );
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Token exchange failed: 400 (omp_error)"]);
    expect(test.host.window.get(AUTH_REVISION)).toBe(1);
  });

  // spec: UI-386, UI-389
  test(":logout removes the provider's credentials and says what still authenticates it", async () => {
    const test = setup();
    test.client.answers.set("auth.logout", () => ({
      providerId: "anthropic",
      removed: 1,
      remainingSource: "ANTHROPIC_API_KEY",
    }));
    run(test, "logout anthropic");
    await waitFor(() => expect(screen.queryAllByTestId("success").length).toBe(1));
    expect(test.client.callsTo("auth.logout").map((call) => call.params)).toEqual([{ providerId: "anthropic" }]);
    expect(screen.getByTestId("success").textContent).toBe(
      "Logged out of anthropic: removed 1 stored credential. anthropic still authenticates with ANTHROPIC_API_KEY.",
    );
    run(test, "logout");
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Usage: :logout <provider>"]);
  });

  // spec: UI-387, UI-1764
  test("a native-only daemon cannot fix a login failure through Pi", () => {
    const t = setup(["harnesses.create", "harnesses.list"]);
    act(() => reportError(t.host, new Error(NO_DEFAULT)));
    const toast = within(screen.getByTestId("error"));
    expect(toast.queryAllByTestId("error-login")).toHaveLength(0);
    expect(toast.getByText(/profile.*CLI/i).textContent).not.toContain("Pi");
    expect(toast.getByTestId("error-details").getAttribute("aria-expanded")).toBe("false");
    expect(t.client.callsTo("auth.providers")).toHaveLength(0);
    expect(t.client.callsTo("auth.login")).toHaveLength(0);
  });

  // spec: UI-381, UI-387, UI-451
  test("an error toast with omp's no-model stderr says so in short, keeps omp's words under Details and offers Log in", async () => {
    const test = setup();
    act(() =>
      reportError(
        test.host,
        new CallError({
          kind: "daemon",
          error: {
            code: "thread_failed",
            message: "omp failed to start: server closed",
            details: { stderrTail: NO_DEFAULT },
          },
        }),
      ),
    );
    act(() => reportError(test.host, new Error("git failed")));
    const [needing, other] = screen.getAllByTestId("error");
    const text = needing?.querySelector(".omfp-toast__text");
    expect(text?.firstChild?.textContent).toBe("No model available: log in to a provider.");
    const details = within(needing as HTMLElement).getByTestId("error-details");
    expect(details.getAttribute("aria-expanded")).toBe("false");
    await test.user.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(within(needing as HTMLElement).getByTestId("error-raw").textContent).toBe(
      `omp failed to start: server closed (thread_failed)\n${NO_DEFAULT}`,
    );
    expect(other?.querySelector(".omfp-toast__text")?.textContent).toBe("git failed");
    expect(other !== undefined && within(other).queryAllByTestId("error-login").length).toBe(0);
    const login = within(needing as HTMLElement).getByTestId("error-login");
    expect(login.textContent).toBe("Pi login");
    await test.user.click(login);
    await screen.findByTestId("login-picker");
    expect(test.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["git failed"]);
    expect(test.client.callsTo("auth.providers").length).toBe(1);
  });

  // spec: UI-380
  test("the agents' window requests leave the login's requests unanswered", () => {
    const test = setup();
    request(test, "x1", { kind: "login_progress", ...ANTHROPIC, message: "Waiting" });
    request(test, "x2", { kind: "login_input", ...ANTHROPIC, message: "Paste the code", placeholder: null });
    expect(answers(test)).toEqual([]);
  });
});
