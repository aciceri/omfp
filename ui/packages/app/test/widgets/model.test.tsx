/** L4: the model switcher of the message box (UI-2052..UI-2054) in `omfp:composer` over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import type { CallMethod } from "@omfp/client";
import type { ThreadSummary } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AUTH_REVISION,
  DRAFT_THREAD,
  draftPin,
  ERRORS,
  FRAME_LAYOUT,
  LAST_MODELS,
  LOGIN,
  type OmfpHost,
  SELECTED_THREAD,
  threadActions,
} from "../../src/sdk/index.ts";
import { ComposerWidget } from "../../src/widgets/chat/index.ts";
import { HeaderWidget } from "../../src/widgets/header/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { type FakeClient, renderWithHost, testHost } from "../support/host.tsx";
import { closeSwitcher, openSwitcher, pick, switcher } from "../support/switcher.ts";

afterEach(cleanup);

const opus = { id: "opus", name: "Opus", provider: "anthropic" };
const haiku = { id: "haiku", name: "Haiku", provider: "anthropic" };

const LEVELS = ["low", "medium", "high", "xhigh"];
/** A native account's catalogue: efforts that differ by model, one model with none, one set aside as older. */
const CATALOG = [
  {
    id: "big-5",
    name: "Big 5",
    provider: "claude",
    isDefault: true,
    thinkingLevels: LEVELS,
    defaultThinkingLevel: "medium",
  },
  {
    id: "mid-5",
    name: "Mid 5",
    provider: "claude",
    thinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "high",
  },
  { id: "small-4", name: "Small 4", provider: "claude", thinkingLevels: [] },
  {
    id: "big-4",
    name: "Big 4",
    provider: "claude",
    older: true,
    thinkingLevels: ["low", "high"],
    defaultThinkingLevel: "high",
  },
];

const identity = {
  id: "Home",
  kind: "claude",
  node: "desk",
  account: "work",
  access: "full",
  tools: "omfp",
  checksLogin: false,
} as const;
const home = { offer: "a".repeat(64), identity };
const codex = { offer: "b".repeat(64), identity: { ...identity, id: "Codex", kind: "codex" } } as const;

const NATIVE_METHODS = ["thread.models", "thread.set_model", "thread.thinking_levels", "thread.set_thinking"];

function answerAll(client: FakeClient, answers: Partial<Record<CallMethod, unknown>>): void {
  for (const [method, result] of Object.entries(answers)) {
    client.answers.set(method as CallMethod, () => result);
  }
}

function params(client: FakeClient, method: CallMethod): unknown[] {
  return client.callsTo(method).map((call) => call.params);
}

function keys(list: string): (string | undefined)[] {
  return within(screen.getByTestId(list))
    .getAllByRole("option")
    .map((option) => option.dataset.key);
}

/** The message box of `summary`, a Pi thread unless it says otherwise, beside its header as in the app. */
function openThread(
  summary: ThreadSummary = thread("t1", "checkout", "w1"),
  answers: Partial<Record<CallMethod, unknown>> = {},
  prepare?: (host: OmfpHost) => void,
) {
  const base = testHost();
  answerAll(base.client, {
    "thread.state": { sessionId: "s", model: opus, thinkingLevel: "high" },
    "thread.models": { models: [opus, haiku] },
    "thread.thinking_levels": { levels: ["off", "high"] },
    "thread.set_model": {},
    "thread.set_thinking": {},
    ...answers,
  });
  base.host.window.set(SELECTED_THREAD, summary.id);
  prepare?.(base.host);
  const test = renderWithHost(
    <>
      <HeaderWidget />
      <ComposerWidget />
    </>,
    base,
  );
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [summary] });
  test.client.thread(summary.id, []);
  test.flush();
  return { ...test, user: userEvent.setup() };
}

function nativeThread(answers: Partial<Record<CallMethod, unknown>> = {}, state: "running" | "stopped" = "stopped") {
  return openThread(
    thread("t1", "checkout", "w1", { harness: identity, agentMethods: NATIVE_METHODS, process: { state } }),
    {
      "thread.state": { model: CATALOG[0], thinkingLevel: "xhigh" },
      "thread.models": { models: CATALOG },
      "thread.thinking_levels": { levels: LEVELS },
      ...answers,
    },
  );
}

/** A new chat with two native accounts beside Pi. */
function openDraft(answers: Partial<Record<CallMethod, unknown>> = {}, prepare?: (host: OmfpHost) => void) {
  const base = testHost();
  answerAll(base.client, {
    "harnesses.list": { profiles: [home, codex], defaultOffer: home.offer },
    "harnesses.models": { models: CATALOG },
    "auth.models": { models: [opus, haiku] },
    ...answers,
  });
  prepare?.(base.host);
  const test = renderWithHost(<ComposerWidget />, base);
  test.client.connected();
  test.client.index({ workspaces: [workspace("w1")], threads: [] });
  test.flush();
  act(() => threadActions(test.host).openDraft("w1"));
  return { ...test, user: userEvent.setup() };
}

const shown = (textContent: string) => waitFor(() => expect(switcher().textContent).toBe(textContent));

describe("a new chat's switcher", () => {
  const automatic = {
    profiles: [home, codex],
    defaultOffer: home.offer,
    frontier: { kind: "auto", model: "big-5", remaining: 93.5 },
  };

  // spec: UI-2140, PRT-748
  test("the automatic frontier wins over history. Changing effort alone keeps its first-send check", async () => {
    const { client, user } = openDraft({ "harnesses.list": automatic }, (host) =>
      host.window.set(LAST_MODELS, { Home: { model: "claude/small-4" } }),
    );
    await shown("Big 5medium");
    await openSwitcher(user);
    expect(screen.getByTestId("new-chat-default").textContent).toContain("93.5% left");
    await pick(user, "low");
    await closeSwitcher(user);
    await user.keyboard("start{Enter}");
    expect(params(client, "harnesses.create")).toEqual([
      {
        workspaceId: "w1",
        offer: home.offer,
        access: "full",
        model: "big-5",
        thinkingLevel: "low",
        selection: "auto",
        prompt: "start",
      },
    ]);
  });

  // spec: UI-2140, UI-2141
  test("a hand-picked model stays for this message, can be pinned across reloads, and can return to automatic", async () => {
    const first = openDraft({ "harnesses.list": automatic });
    await shown("Big 5medium");
    await pick(first.user, "Mid 5");
    expect(first.host.window.get(DRAFT_THREAD)).not.toHaveProperty("selection");
    await first.user.click(screen.getByRole("button", { name: "Use for new chats" }));
    const key = draftPin("w1");
    const kept = first.host.window.get(key);
    expect(kept).toEqual({ identity, model: "mid-5" });
    expect(key.persist?.(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
    expect(key.persist?.({ ...kept, model: "bad id" })).toBeUndefined();
    expect(first.host.window.get(draftPin("w2"))).toBeNull();
    cleanup();
    const { user, host } = openDraft(
      {
        "harnesses.list": {
          ...automatic,
          profiles: [{ ...home, offer: "d".repeat(64) }, codex],
          defaultOffer: "d".repeat(64),
        },
      },
      (next) => next.window.set(key, kept),
    );
    await shown("Mid 5high");
    expect(host.window.get(DRAFT_THREAD)?.harness?.offer).toBe("d".repeat(64));
    await openSwitcher(user);
    await user.click(screen.getByRole("button", { name: "Use automatic" }));
    expect(host.window.get(key)).toBeNull();
    await shown("Big 5medium");
  });

  // spec: UI-2141
  test("a pin cannot follow a reused profile name onto a different account", async () => {
    const { host, user } = openDraft({ "harnesses.list": automatic }, (next) =>
      next.window.set(draftPin("w1"), { identity: { ...identity, account: "former" }, model: "mid-5" }),
    );
    await openSwitcher(user);
    await waitFor(() => expect(screen.getByTestId("new-chat-default").textContent).toContain("unavailable"));
    expect(host.window.get(DRAFT_THREAD)?.harness).toBeUndefined();
    await pick(user, /^Pi/);
    expect(host.window.get(DRAFT_THREAD)?.pi).toBe(true);
  });

  // spec: UI-2140
  test("a changed recommendation is reviewed in the picker before it can replace the displayed model", async () => {
    const { client, user, host } = openDraft({ "harnesses.list": automatic });
    await shown("Big 5medium");
    answerAll(client, {
      "harnesses.list": { ...automatic, frontier: { kind: "auto", model: "mid-5", remaining: 82 } },
    });
    await openSwitcher(user);
    await waitFor(() => expect(screen.getByTestId("new-chat-default").textContent).toContain("82% left"));
    expect(host.window.get(DRAFT_THREAD)?.model).toBe("claude/big-5");
    await user.click(screen.getByRole("button", { name: "Use automatic" }));
    await shown("Mid 5high");
    expect(host.window.get(DRAFT_THREAD)?.selection).toBe("auto");
  });

  // spec: UI-2140
  test("a missing automatic model is not silently replaced by the CLI default", async () => {
    const { host, user } = openDraft({
      "harnesses.list": { ...automatic, frontier: { ...automatic.frontier, model: "gone" } },
    });
    await openSwitcher(user);
    await waitFor(() => expect(screen.getByTestId("new-chat-default").textContent).toContain("unavailable"));
    expect(host.window.get(DRAFT_THREAD)?.model).toBe("claude/gone");
    await pick(user, "Mid 5");
    expect(host.window.get(DRAFT_THREAD)?.model).toBe("claude/mid-5");
    expect(host.window.get(DRAFT_THREAD)).not.toHaveProperty("selection");
  });
  // spec: UI-2052, UI-2053
  test("the button names the account's default model and effort; one visit picks account, model and effort", async () => {
    const { client, host, user } = openDraft();
    await shown("Big 5medium");
    expect(switcher().getAttribute("aria-label")).toBe("Model and effort: Big 5, medium");
    await openSwitcher(user);
    expect(keys("model-accounts")).toEqual(["pi", home.offer, codex.offer]);
    await user.click(screen.getByRole("option", { name: /Codex/ }));
    await pick(user, "Mid 5");
    await pick(user, "low");
    // Everything was chosen without the switcher closing or the message box taking the focus.
    expect(screen.queryAllByTestId("model-switcher-dialog")).toHaveLength(1);
    await closeSwitcher(user);
    await shown("Mid 5low");
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
    await user.keyboard("hello{Enter}");
    expect(params(client, "harnesses.create")).toEqual([
      { workspaceId: "w1", offer: codex.offer, access: "full", model: "mid-5", thinkingLevel: "low", prompt: "hello" },
    ]);
    expect(host.window.get(ERRORS)).toHaveLength(0);
  });

  // spec: UI-2053
  test("the efforts are the chosen model's: an effort it lacks falls back to its default, a model without any says so", async () => {
    const { host, user } = openDraft();
    await shown("Big 5medium");
    await pick(user, "xhigh");
    expect(keys("model-efforts")).toEqual(LEVELS);
    await pick(user, "Mid 5");
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", harness: home, model: "claude/mid-5" });
    expect(keys("model-efforts")).toEqual(["low", "medium", "high"]);
    await shown("Mid 5high");
    // The keyboard goes on to the efforts.
    await waitFor(() => expect((document.activeElement as HTMLElement | null)?.dataset.key).toBe("high"));
    await pick(user, "Small 4");
    expect(screen.getByTestId("no-efforts").textContent).toContain("no effort setting");
    await shown("Small 4");
  });

  // spec: UI-2053
  test("older models wait behind one entry, and a search finds them at once", async () => {
    const { user } = openDraft();
    await shown("Big 5medium");
    await openSwitcher(user);
    expect(keys("model-list")).toEqual(["claude/big-5", "claude/mid-5", "claude/small-4", "omfp:older"]);
    await user.type(screen.getByTestId("model-search"), "big");
    expect(keys("model-list")).toEqual(["claude/big-5", "claude/big-4"]);
    await user.clear(screen.getByTestId("model-search"));
    await user.click(screen.getByRole("option", { name: "Show 1 more" }));
    expect(keys("model-list")).toEqual(CATALOG.map((model) => `claude/${model.id}`));
  });

  // spec: UI-2054
  test("the next chat on an account starts with what was last used on it; other accounts keep their own", async () => {
    const first = openDraft();
    await shown("Big 5medium");
    await pick(first.user, "Mid 5");
    await pick(first.user, "low");
    const kept = first.host.window.get(LAST_MODELS);
    expect(kept).toEqual({ Home: { model: "claude/mid-5", thinkingLevel: "low" } });
    cleanup();

    const { client, host, user } = openDraft({}, (next) => next.window.set(LAST_MODELS, kept));
    await shown("Mid 5low");
    await openSwitcher(user);
    await user.click(screen.getByRole("option", { name: /Codex/ }));
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", harness: codex });
    await user.click(screen.getByRole("option", { name: /Home/ }));
    await closeSwitcher(user);
    await user.keyboard("hello{Enter}");
    expect(params(client, "harnesses.create")).toEqual([
      { workspaceId: "w1", offer: home.offer, access: "full", model: "mid-5", thinkingLevel: "low", prompt: "hello" },
    ]);
  });

  // spec: UI-2054
  test("a remembered model the account no longer offers gives way to its default", async () => {
    const { host } = openDraft({}, (next) =>
      next.window.set(LAST_MODELS, { Home: { model: "claude/gone", thinkingLevel: "low" } }),
    );
    await shown("Big 5medium");
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", harness: home });
  });

  // spec: UI-1766, UI-2052
  test("the phone keeps the same account button from discovery through an empty Pi list", async () => {
    const pending = Promise.withResolvers<unknown>();
    const { user, host } = openDraft({ "harnesses.list": pending.promise, "auth.models": { models: [] } }, (next) =>
      next.window.set(FRAME_LAYOUT, "mobile"),
    );
    await shown("Loading…");
    const button = switcher();
    expect(button.getAttribute("aria-label")).toContain("Loading accounts…");
    expect(screen.queryByTestId("models-login")).toBeNull();

    await act(async () => {
      pending.resolve({ profiles: [] });
    });
    await shown("No models");
    expect(switcher() === button).toBe(true);
    expect(screen.getByTestId("models-login")).toBeDefined();
    await user.click(button);
    expect(await screen.findByTestId("model-accounts")).toBeDefined();
    expect(host.window.get(LOGIN)).toBeUndefined();
  });

  // spec: UI-2052, UI-388
  test("Pi without a usable model offers its login beside the button, and the accounts stay reachable", async () => {
    const { host, user } = openDraft({ "harnesses.list": { profiles: [home] }, "auth.models": { models: [] } });
    await user.click(await screen.findByTestId("models-login"));
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    await pick(user, /Home/);
    await shown("Big 5medium");
    expect(screen.queryAllByTestId("models-login")).toHaveLength(0);
  });

  // spec: UI-2050, UI-2140
  test("never displays Pi's default model while native accounts are loading or after harnesses.list fails", async () => {
    const pending = Promise.withResolvers<unknown>();
    const glm = { id: "glm-5.4", name: "GLM 5.4", provider: "zai", isDefault: true };
    openDraft({
      "harnesses.list": pending.promise,
      "auth.models": { models: [glm] },
    });
    // While harnesses.list is still pending (e.g. cold allowance probe), never flash GLM 5.4 / Pi.
    await shown("Loading accounts…");
    expect(switcher().textContent).not.toContain("GLM 5.4");

    // Once harnesses.list resolves with a frontier automatic choice, it goes straight to that model.
    await act(async () => {
      pending.resolve(automatic);
    });
    await shown("Big 5medium");
    cleanup();

    // If harnesses.list fails, show Select account instead of falling back to Pi's GLM 5.4; explicit Pi pick still works.
    const failed = openDraft({
      "harnesses.list": Promise.reject(new Error("offline")),
      "auth.models": { models: [glm] },
    });
    await shown("Select account");
    expect(switcher().textContent).not.toContain("GLM 5.4");
    await pick(failed.user, /^Pi/);
    await shown("GLM 5.4");
    expect(failed.host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", pi: true });
  });
});

describe("an existing chat's switcher", () => {
  // spec: UI-2052, UI-2053, UI-030
  test("a native chat, stopped too, changes model and effort in place and keeps its account", async () => {
    const { client, host, user } = nativeThread();
    await shown("Big 5xhigh");
    expect(client.callsTo("auth.models")).toHaveLength(0);
    await openSwitcher(user);
    expect(screen.queryAllByTestId("model-accounts")).toHaveLength(0);
    expect(screen.getByTestId("model-account").textContent).toContain("This chat stays on Home · Claude Code");
    answerAll(client, {
      "thread.state": { model: CATALOG[1], thinkingLevel: "high" },
      "thread.thinking_levels": { levels: ["low", "medium", "high"] },
    });
    await pick(user, "Mid 5");
    expect(params(client, "thread.set_model")).toEqual([{ threadId: "t1", provider: "claude", modelId: "mid-5" }]);
    // The effort its harness settled on is read back.
    await shown("Mid 5high");
    await pick(user, "low");
    expect(params(client, "thread.set_thinking")).toEqual([{ threadId: "t1", level: "low" }]);
    await waitFor(() => expect(host.window.get(LAST_MODELS).Home?.thinkingLevel).toBe("low"));
  });

  // spec: UI-2052
  test("another account is a linked chat", async () => {
    const { host, user } = nativeThread();
    const ran: string[] = [];
    act(() => {
      host.commands.register({ id: "thread.access", title: "Access", run: () => void ran.push("access") });
    });
    await openSwitcher(user);
    await user.click(screen.getByTestId("model-other-account"));
    expect(ran).toEqual(["access"]);
    expect(screen.queryAllByTestId("model-switcher-dialog")).toHaveLength(0);
  });

  // spec: UI-2052, UI-1605
  test("Pi's list names each provider, ends with a login and searches its labels, rank breaking equal matches", async () => {
    const { client, host, user } = openThread(undefined, {
      "thread.models": {
        models: [
          opus,
          { id: "org/copy", name: "Small", provider: "local", label: "hf cache", rank: 2 },
          { id: "org/preset", name: "Small", provider: "local", label: "preset", rank: 0 },
          { id: "default-rank", name: "Small", provider: "local" },
          { id: "plain", name: "Small Other", provider: "local" },
          { id: "unranked", name: "Small Lite", provider: "local" },
          { id: "alternate", name: "Not So Small", provider: "local", rank: -1 },
        ],
      },
    });
    await shown("Opushigh");
    await openSwitcher(user);
    const search = await screen.findByRole("searchbox", { name: "Search models" });
    expect(document.activeElement === search).toBe(true);
    expect(screen.getByRole("option", { name: "Opus (anthropic)" }).getAttribute("aria-selected")).toBe("true");
    const all = [
      "anthropic/opus",
      "local/org/copy",
      "local/org/preset",
      "local/default-rank",
      "local/plain",
      "local/unranked",
      "local/alternate",
      "omfp:login",
    ];
    expect(keys("model-list")).toEqual(all);
    await user.type(search, "small");
    expect(keys("model-list")).toEqual([
      "local/org/preset",
      "local/default-rank",
      "local/org/copy",
      "local/plain",
      "local/unranked",
      "local/alternate",
      "omfp:login",
    ]);
    await user.clear(search);
    await user.type(search, "HF CACHE");
    expect(keys("model-list")).toEqual(["local/org/copy", "omfp:login"]);
    await user.clear(search);
    answerAll(client, {
      "thread.state": { model: { id: "org/copy", name: "Small", provider: "local" }, thinkingLevel: "high" },
    });
    await user.type(search, "local/org/copy{Enter}");
    expect(params(client, "thread.set_model")).toEqual([{ threadId: "t1", provider: "local", modelId: "org/copy" }]);
    await shown("Smallhigh");
    await closeSwitcher(user);
    await openSwitcher(user);
    expect((await screen.findByRole<HTMLInputElement>("searchbox", { name: "Search models" })).value).toBe("");
    await user.click(screen.getByRole("option", { name: "Log in to a Pi provider…" }));
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    expect(params(client, "thread.set_model")).toHaveLength(1);
  });

  // spec: UI-030, UI-2052
  test("the header and the switcher read the session together, and again after each change", async () => {
    const { client, user } = openThread();
    await shown("Opushigh");
    expect(["thread.state", "thread.models"].map((method) => client.callsTo(method as CallMethod).length)).toEqual([
      1, 1,
    ]);
    await openSwitcher(user);
    const before = client.callsTo("thread.state").length;
    await pick(user, "off");
    expect(params(client, "thread.set_thinking")).toEqual([{ threadId: "t1", level: "off" }]);
    await waitFor(() => expect(client.callsTo("thread.state")).toHaveLength(before + 1));
  });

  // spec: UI-030, UI-1967, UI-1968, UI-1972
  test("sending waits for the chosen model to be applied without losing the message", async () => {
    const { client, host, user } = openThread();
    client.answers.delete("thread.set_model");
    const input = screen.getByTestId<HTMLTextAreaElement>("composer-input");
    const send = screen.getByTestId<HTMLButtonElement>("send");
    await user.type(input, "first message");
    expect(send.disabled).toBe(false);
    for (const outcome of ["refused", "applied"] as const) {
      await pick(user, "Haiku (anthropic)");
      expect(screen.getByTestId("send-status").textContent).toBe("Switching model…");
      expect(send.disabled).toBe(true);
      await closeSwitcher(user);
      expect(document.activeElement === input).toBe(true);
      await user.keyboard("{Enter}");
      expect(client.callsTo("thread.prompt")).toHaveLength(0);
      await act(async () => {
        const change = client.callsTo("thread.set_model").at(-1);
        if (outcome === "refused") change?.reject(new Error("Model unavailable"));
        else change?.resolve({});
      });
      await waitFor(() => expect(send.disabled).toBe(false));
      expect(screen.getByTestId("send-status").textContent).toBe("");
      expect(input.value).toBe("first message");
      expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["Model unavailable"]);
      // Only an applied choice is remembered for the next chat.
      expect(Object.keys(host.window.get(LAST_MODELS))).toHaveLength(outcome === "applied" ? 1 : 0);
    }
    await user.click(send);
    expect(params(client, "thread.prompt")).toEqual([{ threadId: "t1", text: "first message" }]);
  });

  // spec: UI-385, UI-388, UI-980
  test("with no model it offers the Pi login, `:model` logs in, and a login reads the models again", async () => {
    const { client, host, user } = openThread(undefined, {
      "thread.models": { models: [] },
      "thread.state": { sessionId: "s" },
    });
    const login = await screen.findByTestId("models-login");
    expect(screen.getByTestId("no-models").textContent).toBe("No modelsPi login");
    await user.click(login);
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    act(() => host.window.set(LOGIN, undefined));
    act(() => {
      host.commands.run("model");
    });
    expect(host.window.get(LOGIN)).toEqual({ providerId: undefined });
    expect(client.callsTo("thread.models")).toHaveLength(1);
    client.answers.set("thread.models", () => ({ models: [opus] }));
    act(() => host.window.set(AUTH_REVISION, (revision) => revision + 1));
    await waitFor(() => expect(switcher()).toBeDefined());
    expect(client.callsTo("thread.models")).toHaveLength(2);
    expect(screen.queryAllByTestId("models-login")).toHaveLength(0);
  });

  // spec: UI-998, UI-030
  test("stopped Pi threads shown one after the other read the usable models once, again after a login", async () => {
    const stopped = { process: { state: "stopped" } } as const;
    const { client, host, flush } = openThread(thread("t1", "one", "w1", stopped), {
      "auth.models": { models: [opus] },
    });
    act(() => {
      client.index({
        workspaces: [workspace("w1")],
        threads: [thread("t1", "one", "w1", stopped), thread("t2", "two", "w1", stopped)],
      });
      client.thread("t2", []);
    });
    flush();
    await waitFor(() => expect(switcher()).toBeDefined());
    act(() => host.window.set(SELECTED_THREAD, "t2"));
    await waitFor(() => expect(screen.getByTestId("thread-header").dataset.threadId).toBe("t2"));
    // Each `auth.models` starts a short-lived omp; nothing asked would start a thread's.
    expect(client.calls.map((call) => call.method)).toEqual(["auth.models"]);
    act(() => host.window.set(AUTH_REVISION, (revision) => revision + 1));
    await waitFor(() => expect(client.callsTo("auth.models")).toHaveLength(2));
  });

  // spec: UI-980
  test("`:model` and `/model` open it", async () => {
    const { client, host, user } = openThread();
    await shown("Opushigh");
    expect(host.commands.resolve("model")?.id).toBe("thread.pickModel");
    act(() => {
      host.commands.run("thread.pickModel");
    });
    await user.click(await screen.findByRole("option", { name: "Haiku (anthropic)" }));
    expect(params(client, "thread.set_model")).toEqual([{ threadId: "t1", provider: "anthropic", modelId: "haiku" }]);
    await closeSwitcher(user);
    await user.type(screen.getByTestId("composer-input"), "/model{Tab}{Enter}");
    expect(await screen.findByTestId("model-switcher-dialog")).toBeDefined();
  });

  // spec: UI-2052, UI-419
  test("on a phone it is the same button, its lists stacked", async () => {
    const { user } = openThread(undefined, {}, (host) => host.window.set(FRAME_LAYOUT, "mobile"));
    await shown("Opushigh");
    expect((await openSwitcher(user)).dataset.phone).toBe("true");
    expect(screen.getAllByTestId("model-efforts")).toHaveLength(1);
  });
});
