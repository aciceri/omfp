/** L4: the draft thread (UI-023) in `omfp:chat` and `omfp:header` and account discovery (UI-1976) over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createKeyHandler } from "../../src/keymap/handler.ts";
import {
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  draftKey,
  draftPin,
  ERRORS,
  SELECTED_THREAD,
  threadActions,
} from "../../src/sdk/index.ts";
import { FILE_QUERY_DELAY_MS } from "../../src/widgets/chat/completion.tsx";
import { ChatWidget } from "../../src/widgets/chat/index.ts";
import { ClockContext } from "../../src/widgets/chat/state.ts";
import { HeaderWidget } from "../../src/widgets/header/index.ts";
import { DEFAULT_BINDINGS, folder, thread, workspace } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";
import { PointerMedia } from "../support/pointer.ts";
import { closeSwitcher, openSwitcher, pick, switcher } from "../support/switcher.ts";
import { Uploads, zipFile } from "../support/uploads.ts";
import { ManualClock } from "./chat/harness.tsx";

afterEach(() => {
  Uploads.restore();
  cleanup();
});

/** A tiny PNG file, as pasted or dropped, and the attachment it becomes (UI-060). */
function pngFile(): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "a.png", { type: "image/png" });
}
const PNG = { type: "image" as const, data: "iVBORw==", mimeType: "image/png" };

/** A PNG file whose bytes are read only once `release` is called; `read` is that read. */
function slowPngFile(): { file: File; release: () => void; read: Promise<ArrayBuffer> } {
  const file = pngFile();
  const bytes = file.arrayBuffer();
  const gate = Promise.withResolvers<void>();
  const read = gate.promise.then(() => bytes);
  Object.defineProperty(file, "arrayBuffer", { value: () => read });
  return { file, release: () => gate.resolve(), read };
}

/** `accounts: false` leaves the account request to the test. Otherwise the daemon has none, so Pi takes the draft. */
function setup(methods?: readonly string[], { accounts = methods === undefined } = {}) {
  const clock = new ManualClock(0);
  const test = renderWithHost(
    <ClockContext value={clock}>
      <HeaderWidget />
      <ChatWidget />
    </ClockContext>,
  );
  if (accounts) test.client.answers.set("harnesses.list", () => ({ profiles: [] }));
  test.client.connected(methods);
  test.client.index({
    workspaces: [{ ...workspace("w1", [folder("w1", "fe")]), name: "checkout" }],
    threads: [thread("t1", "older", "w1")],
  });
  test.flush();
  act(() => threadActions(test.host).openDraft("w1"));
  return { ...test, clock, user: userEvent.setup() };
}

describe("the configured default account (UI-2050)", () => {
  const identity = {
    id: "Claude",
    kind: "claude",
    node: "desk",
    account: "work",
    access: "full",
    tools: "omfp",
    checksLogin: false,
  } as const;
  const claude = { offer: "a".repeat(64), identity };
  const models = [
    { id: "big", name: "Big", provider: "claude", isDefault: true, thinkingLevels: ["low", "xhigh"] },
    { id: "small", name: "Small", provider: "claude" },
  ];
  const codex = { offer: "b".repeat(64), identity: { ...identity, id: "Codex", kind: "codex" } } as const;
  const catalog = { profiles: [claude, codex], defaultOffer: claude.offer };

  // spec: UI-2140, PRT-748
  test("a send before account discovery carries the same exact automatic model as the switcher", async () => {
    const { client, user } = setup(undefined, { accounts: false });
    await user.type(screen.getByTestId("composer-input"), "quick{Enter}");
    await act(async () => {
      for (const call of client.callsTo("harnesses.list"))
        call.resolve({
          ...catalog,
          frontier: { kind: "auto", model: "big", remaining: 87 },
        });
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(client.callsTo("harnesses.create").map((c) => c.params)).toEqual([
      { workspaceId: "w1", offer: claude.offer, access: "full", model: "big", selection: "auto", prompt: "quick" },
    ]);
  });

  // spec: UI-2141, PRT-748
  test("a pin also wins before the catalog arrives and asks the daemon to verify the exact model", async () => {
    const { client, user, host } = setup(undefined, { accounts: false });
    act(() => host.window.set(draftPin("w1"), { identity, model: "small" }));
    await user.type(screen.getByTestId("composer-input"), "quick{Enter}");
    await act(async () => {
      for (const call of client.callsTo("harnesses.list"))
        call.resolve({
          ...catalog,
          defaultOffer: codex.offer,
          frontier: { kind: "auto", model: "another", remaining: 87 },
        });
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(client.callsTo("harnesses.create").map((c) => c.params)).toEqual([
      { workspaceId: "w1", offer: claude.offer, access: "full", model: "small", selection: "pinned", prompt: "quick" },
    ]);
  });

  // spec: UI-2140, PRT-748
  test.each([
    { ...catalog, frontier: { kind: "choose" } },
    { ...catalog, frontier: { kind: "auto", model: "big", remaining: 0 } },
    { ...catalog, defaultOffer: "c".repeat(64), frontier: { kind: "auto", model: "big", remaining: 50 } },
  ])("an unresolved automatic choice keeps the message until an account is chosen", async (answer) => {
    const { client, user, host } = setup(undefined, { accounts: false });
    await act(async () => client.callsTo("harnesses.list")[0]?.resolve(answer));
    await user.type(screen.getByTestId("composer-input"), "review{Enter}");
    await act(async () => {
      for (const call of client.callsTo("harnesses.list")) call.resolve(answer);
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(client.callsTo("harnesses.create")).toHaveLength(0);
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("review");
    expect(host.window.get(ERRORS).length).toBeGreaterThan(0);
  });

  // spec: UI-2050
  test("a new chat starts on it, a choice by hand stays, and another workspace starts on its own", async () => {
    const { client, user, host } = setup(undefined, { accounts: false });
    await act(async () => client.callsTo("harnesses.list")[0]?.resolve(catalog));
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", harness: claude });
    expect(screen.getByTestId("draft-account").textContent).toContain("Claude");
    await pick(user, /^Pi/);
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", pi: true });
    act(() => threadActions(host).openDraft("w1"));
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", pi: true });
    act(() => threadActions(host).openDraft("w2"));
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w2" });
  });

  // spec: UI-2050
  test("a message sent before the accounts load goes to the default, never to Pi", async () => {
    const { client, user } = setup(undefined, { accounts: false });
    await user.type(screen.getByTestId("composer-input"), "hello{Enter}");
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await act(async () => {
      for (const call of client.callsTo("harnesses.list")) call.resolve(catalog);
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(client.callsTo("harnesses.create").map((c) => c.params)).toEqual([
      { workspaceId: "w1", offer: claude.offer, access: "full", prompt: "hello" },
    ]);
  });

  // spec: UI-2050, UI-2051
  test("an effort chosen on the default account goes with the first message", async () => {
    const { client, user } = setup(undefined, { accounts: false });
    await act(async () => client.callsTo("harnesses.list")[0]?.resolve(catalog));
    await act(async () => client.callsTo("harnesses.models")[0]?.resolve({ models }));
    await pick(user, "xhigh");
    await closeSwitcher(user);
    await user.type(screen.getByTestId("composer-input"), "hello{Enter}");
    expect(client.callsTo("harnesses.create").map((c) => c.params)).toEqual([
      { workspaceId: "w1", offer: claude.offer, access: "full", thinkingLevel: "xhigh", prompt: "hello" },
    ]);
  });

  // spec: UI-2050
  test("a message stays in the box when the accounts cannot be read", async () => {
    const { client, user, host } = setup(undefined, { accounts: false });
    await user.type(screen.getByTestId("composer-input"), "hello{Enter}");
    await act(async () => {
      for (const call of client.callsTo("harnesses.list")) call.reject(new Error("offline"));
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("hello");
    expect(host.window.get(ERRORS)).not.toHaveLength(0);
  });
});

describe("draft thread", () => {
  // spec: UI-1763, UI-1731, UI-1745
  test("the account menu distinguishes Pi providers from each profile's CLI sign-in before selecting", async () => {
    const { client, user, host } = setup(undefined, { accounts: false });
    const local = { node: "desk", account: "work", access: "supervised", tools: "native", checksLogin: false } as const;
    const profiles = [
      { offer: "a".repeat(64), identity: { ...local, id: "One", kind: "claude", checksLogin: true } },
      { offer: "b".repeat(64), identity: { ...local, id: "Two", kind: "codex" } },
      { offer: "c".repeat(64), identity: { ...local, id: "Three", kind: "antigravity" } },
    ] as const;
    await act(async () => client.callsTo("harnesses.list")[0]?.resolve({ profiles }));
    await openSwitcher(user);
    const option = (name: RegExp) => screen.getByRole("option", { name });
    const info = (name: RegExp) => option(name).querySelector("[title]")?.getAttribute("title");
    expect(option(/^Pi/).textContent).toMatch(/Provider logins/);
    expect(info(/^Pi/)).toMatch(/:login.*provider/);
    expect(option(/One.*Claude Code/).textContent).toMatch(/work on desk.*Supervised/);
    expect(info(/One.*Claude Code/)).toMatch(/Claude Agent SDK.*Claude Code CLI sign-in/);
    expect(info(/Two.*Codex/)).toMatch(/Codex app-server.*Codex CLI sign-in/);
    expect(info(/Three.*Antigravity/)).toMatch(/agy acp.*Antigravity CLI sign-in.*Login unchecked/);
    await user.click(option(/Three.*Antigravity/));
    expect(screen.getByTestId("draft-account").textContent).toContain("agy acp");
    expect(client.callsTo("harnesses.models").map((call) => call.params)).toEqual([
      { workspaceId: "w1", offer: "c".repeat(64) },
    ]);
    // The switcher stays open for the account's model.
    await user.click(option(/^Pi/));
    expect(screen.queryByTestId("draft-account")).toBeNull();
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", pi: true });
    expect(client.callsTo("auth.login")).toHaveLength(0);
    expect(client.callsTo("harnesses.create")).toHaveLength(0);
  });

  // spec: UI-1763, UI-1737
  test("an empty catalog explains native profile setup without offering unavailable accounts or requiring Pi", async () => {
    for (const pi of [false, true]) {
      const { client, user } = setup([
        "harnesses.create",
        "harnesses.list",
        ...(pi ? ["threads.create", "auth.login", "auth.models"] : []),
      ]);
      await act(async () => client.callsTo("harnesses.list")[0]?.resolve({ profiles: [] }));
      const dialog = await openSwitcher(user);
      const help = screen.getByTestId("accounts-note");
      expect(help.textContent).toMatch(
        /No native profiles.*separate profile.*this machine.*Claude Code.*Codex.*Antigravity.*profile.s CLI.*harnesses\.json/,
      );
      expect(screen.queryAllByRole("option", { name: /^Pi/ })).toHaveLength(pi ? 1 : 0);
      if (!pi) expect(dialog.textContent).not.toContain(":login");
      expect(client.callsTo("auth.login")).toHaveLength(0);
      expect(client.callsTo("harnesses.create")).toHaveLength(0);
      cleanup();
    }
  });

  // spec: UI-1737, UI-1763, UI-1976
  test("the account picker opens during discovery and follows the original request through success, close or retry", async () => {
    for (const outcome of ["choose", "closed", "empty", "retry"] as const) {
      const { client, user, host } = setup(["harnesses.create", "harnesses.list"]);
      const input = screen.getByTestId("composer-input");
      await user.type(input, "still writing{Enter}");
      await openSwitcher(user);
      const note = () => screen.queryByTestId("accounts-note")?.textContent;
      expect(note()).toMatch(/Loading accounts/);
      const requests = () => client.callsTo("harnesses.list");
      expect(requests()).toHaveLength(1);
      if (outcome === "closed") await closeSwitcher(user);
      if (outcome === "retry") {
        await act(async () => requests()[0]?.reject(new Error("Catalog unavailable.")));
        expect(note()).toMatch(/Cannot read/);
        await closeSwitcher(user);
        await openSwitcher(user);
        expect(requests()).toHaveLength(2);
        expect(note()).toMatch(/Loading accounts/);
      }
      const identity = {
        id: "Work",
        kind: "claude",
        node: "desk",
        account: "office",
        access: "full",
        tools: "native",
        checksLogin: true,
      } as const;
      const offer = "c".repeat(64);
      const profiles = outcome === "empty" ? [] : [{ identity, offer }];
      await act(async () => requests().at(-1)?.resolve({ profiles }));
      expect(note() ?? "").not.toMatch(/Loading accounts/);
      expect(client.callsTo("harnesses.create")).toHaveLength(0);
      expect(host.window.get(DRAFT_THREAD)?.harness).toBeUndefined();
      expect(host.window.get(DRAFT_MESSAGE).text).toBe("still writing");
      const send = screen.getByTestId("send") as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      if (outcome === "closed") {
        expect(screen.queryAllByRole("listbox")).toHaveLength(0);
      } else if (outcome === "empty") {
        expect(note()).toMatch(/No native profiles/);
      } else {
        await pick(user, /Work.*office/);
        expect(send.disabled).toBe(false);
        expect(client.callsTo("harnesses.create")).toHaveLength(0);
        // Closing it leads back to the message.
        await closeSwitcher(user);
        await user.keyboard("{Enter}");
        expect(client.callsTo("harnesses.create").map((call) => call.params)).toEqual([
          { workspaceId: "w1", offer, access: "full", prompt: "still writing" },
        ]);
      }
      cleanup();
    }
  });

  // spec: UI-1737
  test("without Pi a draft waits for an explicit account and sends no implicit fallback", async () => {
    const { client, user, host } = setup(["harnesses.create", "harnesses.list", "swarms.start"]);
    const identity = {
      id: "Work",
      kind: "claude",
      node: "desk",
      account: "office",
      access: "full",
      tools: "native",
      checksLogin: true,
    } as const;
    const offer = "b".repeat(64);
    // The picker takes a click while the accounts load (UI-1976); nothing is sent until one is chosen.
    expect(switcher().disabled).toBe(false);
    await act(async () => client.callsTo("harnesses.list")[0]?.resolve({ profiles: [{ identity, offer }] }));
    const input = screen.getByTestId("composer-input");
    await user.type(input, "draft{Enter}");
    expect(client.callsTo("auth.models")).toHaveLength(0);
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(client.callsTo("harnesses.create")).toHaveLength(0);
    expect(await threadActions(host).sendDraft()).toBe(false);
    expect((screen.getByTestId("send") as HTMLButtonElement).disabled).toBe(true);
    expect(switcher().disabled).toBe(false);
    expect(switcher().textContent).toContain("Select account");
    expect(screen.queryByTestId("draft-account")).toBeNull();
    await openSwitcher(user);
    await screen.findByRole("option", { name: /Work.*office/ });
    expect(screen.queryByRole("option", { name: /^Pi/ })).toBeNull();
    await pick(user, /Work.*office/);
    await closeSwitcher(user);
    const destination = screen.getByTestId("draft-account");
    expect(destination.textContent).toContain("Work · Claude Code · office · desk · Full YOLO");
    expect(destination.textContent).toContain("Native tools only · Login check required");
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("harnesses.create")[0]?.params).toEqual({
      workspaceId: "w1",
      offer,
      access: "full",
      prompt: "draft",
    });
    expect(client.callsTo("threads.create")).toHaveLength(0);
  });
  // spec: UI-1731, PRT-639
  test("a native draft selects one account and sends no Pi model or fallback on a stale offer", async () => {
    const { client, host, user } = setup(undefined, { accounts: false });
    const identity = {
      id: "Work",
      kind: "claude",
      node: "laptop",
      account: "office",
      access: "full",
      tools: "native",
      checksLogin: true,
    } as const;
    const offer = "a".repeat(64);
    act(() => client.callsTo("harnesses.list")[0]?.resolve({ profiles: [{ identity, offer }] }));
    await pick(user, /Work.*office.*laptop.*Full YOLO/i);
    await closeSwitcher(user);
    expect(host.window.get(DRAFT_THREAD)?.harness?.identity).toEqual(identity);
    await user.type(screen.getByTestId("composer-input"), "work prompt{Enter}");
    expect(client.callsTo("harnesses.create").map((c) => c.params)).toEqual([
      { workspaceId: "w1", offer, access: "full", prompt: "work prompt" },
    ]);
    act(() => client.callsTo("harnesses.create")[0]?.reject(new Error("This offer expired.")));
    await waitFor(() => expect(host.window.get(ERRORS).length).toBeGreaterThan(0));
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("work prompt");
    expect(host.window.get(DRAFT_THREAD)?.harness?.offer).toBe(offer);
    expect(client.callsTo("threads.create")).toHaveLength(0);
  });

  function workDraft() {
    const test = setup();
    const { host } = test;
    const harness = {
      offer: "e".repeat(64),
      identity: {
        id: "Work",
        account: "office",
        kind: "claude",
        node: "desk",
        access: "full",
        tools: "native",
        checksLogin: true,
      },
    } as const;
    const draft = { workspaceId: "w1", harness };
    act(() => {
      host.window.set(DRAFT_THREAD, draft);
      host.window.set(DRAFT_MESSAGE, { text: "work", images: [], pastes: [] });
    });
    return { ...test, draft, harness };
  }

  // spec: UI-1749
  test("a native draft only transfers to a new thread on the selected account", async () => {
    const { client, host, draft, harness } = workDraft();
    const good = thread("created", "", "w1", { harness: harness.identity });
    for (const reply of [
      { ...good, id: "t1" },
      { ...good, workspaceId: "w2" },
      { ...good, harness: { ...harness.identity, account: "personal" } },
      { ...good, swarmId: "batch" },
      { ...good, readOnly: true },
      { ...good, provenance: { createdBy: { kind: "user", handoffFrom: "t1" } } },
    ]) {
      await act(async () => {
        const sent = threadActions(host).sendDraft();
        client.callsTo("harnesses.create").at(-1)?.resolve(reply);
        expect(await sent).toBe(false);
      });
      expect(host.window.get(ERRORS).at(-1)?.text).toContain("may have started");
      expect(host.window.get(DRAFT_THREAD)).toEqual(draft);
      expect(host.window.get(DRAFT_MESSAGE).text).toBe("work");
      expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    }
    await act(async () => {
      const sent = threadActions(host).sendDraft();
      const before = client.callsTo("harnesses.create").length;
      const duplicate = threadActions(host).createDraft();
      expect(client.callsTo("harnesses.create")).toHaveLength(before);
      client.callsTo("harnesses.create").at(-1)?.resolve(good);
      expect(await sent).toBe(true);
      expect(await duplicate).toBeUndefined();
    });
    expect(host.window.get(SELECTED_THREAD)).toBe(good.id);
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
  });

  // spec: UI-1749
  test("a failed native first prompt can move only to a matching survivor in the index", async () => {
    const { client, host, harness, flush } = workDraft();
    for (const account of ["personal", "office"]) {
      await act(async () => {
        const sent = threadActions(host).sendDraft();
        client.indexEvents({
          kind: "thread_upserted",
          thread: thread(account, "", "w1", { harness: { ...harness.identity, account } }),
        });
        flush();
        expect(client.model.index.threads.get(account)?.harness?.account).toBe(account);
        client
          .callsTo("harnesses.create")
          .at(-1)
          ?.reject(
            new CallError({
              kind: "daemon",
              error: { code: "omp_error", message: "prompt rejected", details: { threadId: account } },
            }),
          );
        expect(await sent).toBe(false);
      });
      if (account === "personal") {
        expect(host.window.get(DRAFT_MESSAGE).text).toBe("work");
        expect(host.window.get(draftKey(account)).text).toBe("");
        expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
      }
    }
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      expect.stringContaining("may have started"),
      expect.not.stringContaining("may have started"),
    ]);
    expect(host.window.get(draftKey("office")).text).toBe("work");
    expect(host.window.get(SELECTED_THREAD)).toBe("office");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
  });

  // spec: UI-1731
  test("a saved thread shows the node, account, agent and access without Pi controls", async () => {
    const { client, host, flush } = setup();
    const identity = {
      id: "Desk",
      kind: "codex" as const,
      node: "mac",
      account: "home",
      access: "supervised" as const,
      tools: "omfp" as const,
      checksLogin: false,
    };
    act(() => {
      client.index({
        workspaces: [workspace("w1", [])],
        threads: [{ ...thread("t1", "title", "w1"), harness: identity, agentMethods: [] }],
      });
      flush();
      host.window.set(SELECTED_THREAD, "t1");
    });
    const chip = await screen.findByTestId("harness-account");
    expect(chip.textContent).toMatch(/Desk.*Codex.*home.*mac.*Supervised/);
    expect(chip.title).toContain("unchecked");
    expect(screen.queryByTestId("model-switcher")).toBeNull();
    expect(client.callsTo("thread.models")).toHaveLength(0);
  });
  // spec: UI-023, UI-030
  test("it shows an empty conversation, a placeholder title, the model in the message box, and a focused composer", async () => {
    setup();
    expect(screen.getByTestId("draft-thread-view").dataset.workspaceId).toBe("w1");
    expect(screen.getByTestId("draft-empty").textContent).toContain("send the first message");
    const header = screen.getByTestId("thread-header");
    expect(header.dataset.draft).toBe("true");
    expect(within(header).getByTestId("thread-title").textContent).toBe("New thread");
    // Account, model and effort are in the message box; the header has no bar and no workspace chip.
    expect(within(header).queryAllByRole("button")).toHaveLength(0);
    expect(within(screen.getByTestId("composer")).getAllByTestId("model-switcher")).toHaveLength(1);
    expect([
      header.querySelectorAll(".omfp-chat-header__bar").length,
      within(header).queryAllByTestId("workspace-chip").length,
    ]).toEqual([0, 0]);
    await waitFor(() => expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true));
  });

  // spec: UI-1967, UI-1968, UI-023, UI-030, UI-1973
  test("typing before choosing a model arms Start thread, then Enter explains the wait without sending twice", async () => {
    const { client, user, host, flush } = setup();
    await act(async () =>
      client.callsTo("auth.models")[0]?.resolve({
        models: [{ id: "chosen", name: "Chosen model", provider: "fake" }],
      }),
    );
    const field = screen.getByTestId<HTMLTextAreaElement>("composer-input");
    const button = screen.getByTestId<HTMLButtonElement>("send");
    expect(button.disabled).toBe(true);
    await user.type(field, "  ");
    expect(button.disabled).toBe(true);
    await user.keyboard("hello");
    expect(button.disabled).toBe(false);
    await pick(user, "Chosen model (fake)");
    await closeSwitcher(user);
    expect(button.disabled).toBe(false);
    expect(document.activeElement === field).toBe(true);
    await user.keyboard("{Enter}{Enter}");
    expect(field.readOnly).toBe(true);
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("send-status").textContent).toBe("Starting thread…");
    expect(screen.getByTestId("draft-empty").textContent).toBe("");
    expect(client.callsTo("threads.create").map(({ params }) => params)).toEqual([
      { workspace: { id: "w1" }, prompt: "hello", model: "fake/chosen" },
    ]);
    await act(async () => client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1")));
    expect(host.window.get(SELECTED_THREAD)).toBe("t9");
    expect(screen.queryByText("Starting thread…")).toBeNull();
    expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
    client.indexEvents({ kind: "thread_upserted", thread: thread("t9", "", "w1") });
    client.thread("t9", []);
    flush();
    expect(screen.getByTestId("send-status").textContent).toBe("Sent");
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(true);
    await user.keyboard("follow up");
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "follow up");
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
  });

  // spec: UI-1968, UI-1971, UI-1973
  test.each(["stay", "leave", "leave on expiry"])(
    "a slow transcript respects the user's choice to %s when Sent expires",
    async (choice) => {
      const { client, host, user, clock, flush } = setup();
      await user.keyboard("start{Enter}");
      const created = thread("t9", "just listed", "w1");
      await act(async () => client.callsTo("threads.create")[0]?.resolve(created));
      expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
      act(() => {
        clock.advance(10_000);
        if (choice === "leave on expiry") threadActions(host).select("t1");
      });
      expect(screen.getByTestId("thread-loading").textContent).not.toContain("Sent");
      if (choice === "leave") act(() => threadActions(host).select("t1"));
      client.indexEvents({ kind: "thread_upserted", thread: created });
      client.thread("t9", []);
      flush();
      if (choice !== "stay") act(() => threadActions(host).select("t9"));
      expect(screen.getByTestId("send-status").textContent).toBe("");
      expect(document.activeElement === screen.getByTestId("composer-input")).toBe(choice === "stay");
      await user.keyboard("continue");
      expect(screen.getByTestId("composer-input")).toHaveProperty("value", choice === "stay" ? "continue" : "");
    },
  );

  // spec: UI-1968, UI-1971, UI-1973
  test.each(["creation", "transcript"])(
    "a user moving focus during %s keeps it when the first reply arrives",
    async (phase) => {
      const { client, user, flush } = setup();
      const elsewhere = document.createElement("input");
      document.body.append(elsewhere);
      try {
        await user.keyboard("start{Enter}");
        if (phase === "creation") await user.click(elsewhere);
        const created = thread("t9", "just listed", "w1");
        await act(async () => client.callsTo("threads.create")[0]?.resolve(created));
        expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
        if (phase === "transcript") await user.click(elsewhere);
        client.indexEvents({ kind: "thread_upserted", thread: created });
        client.thread("t9", []);
        flush();
        expect(screen.getByTestId("send-status").textContent).toBe("Sent");
        expect(document.activeElement === elsewhere).toBe(true);
        await user.keyboard("next");
        expect(elsewhere.value).toBe("next");
        expect(screen.getByTestId("composer-input")).toHaveProperty("value", "");
      } finally {
        elsewhere.remove();
      }
    },
  );

  // spec: UI-1968, UI-1971, UI-1973
  test("a late first receipt cannot confirm an outstanding follow-up in the newly listed chat", async () => {
    const { client, host, user, flush } = setup();
    await user.keyboard("start{Enter}");
    const created = thread("t9", "just listed", "w1");
    client.indexEvents({ kind: "thread_upserted", thread: created });
    client.thread("t9", []);
    flush();
    act(() => threadActions(host).select("t9"));
    await user.type(screen.getByTestId("composer-input"), "follow up{Enter}");
    expect(client.callsTo("thread.prompt")).toHaveLength(1);
    expect(screen.getByTestId("send-status").textContent).toBe("Sending…");
    await act(async () => client.callsTo("threads.create")[0]?.resolve(created));
    expect(screen.getByTestId("send-status").textContent).toBe("Sending…");
    await act(async () => client.callsTo("thread.prompt")[0]?.reject(new Error("not available")));
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "follow up");
    expect(screen.getByTestId("send-status").textContent).toBe("");
  });

  // spec: UI-1971, UI-1973
  test("a switch before the loading view mounts also cancels the request for typing focus", async () => {
    const { client, host, user, flush } = setup();
    await user.keyboard("start{Enter}");
    const created = thread("t9", "just listed", "w1");
    const leave = host.window.subscribe(SELECTED_THREAD, () => {
      if (host.window.get(SELECTED_THREAD) === "t9") threadActions(host).select("t1");
    });
    await act(async () => client.callsTo("threads.create")[0]?.resolve(created));
    leave();
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    client.indexEvents({ kind: "thread_upserted", thread: created });
    client.thread("t9", []);
    flush();
    act(() => threadActions(host).select("t9"));
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
  });

  // spec: UI-1968, UI-1971, UI-1973
  test("leaving the loading thread cancels its request for typing focus", async () => {
    const { client, host, user, flush } = setup();
    await user.keyboard("start{Enter}");
    const created = thread("t9", "just listed", "w1");
    await act(async () => client.callsTo("threads.create")[0]?.resolve(created));
    expect(screen.getByTestId("thread-loading").textContent).toContain("Sent");
    act(() => threadActions(host).select("t1"));
    expect(screen.getByTestId("thread-loading").textContent).not.toContain("Sent");
    client.indexEvents({ kind: "thread_upserted", thread: created });
    client.thread("t9", []);
    flush();
    act(() => threadActions(host).select("t9"));
    expect(document.activeElement === screen.getByTestId("composer-input")).toBe(false);
  });

  // spec: UI-023, UI-1971, UI-1973
  test.each(["send", "create"])(
    "a broken %s handler cannot leave an accepted first message available for a duplicate send",
    async (action) => {
      const { client, user, host } = setup();
      await user.keyboard("once");
      const result = await act(async () => {
        const actions = threadActions(host);
        const broken = () => {
          throw new Error("receipt unavailable");
        };
        const sent = action === "send" ? actions.sendDraft(broken) : actions.createDraft(broken);
        client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1"));
        return await sent;
      });
      expect(result).toBe(action === "send" ? true : undefined);
      expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
        expect.stringMatching(/thread was created.*check.*receipt unavailable/i),
      ]);
      expect(host.window.get(SELECTED_THREAD)).toBe("t9");
      expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
      expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
      expect(client.callsTo("threads.create")).toHaveLength(1);
    },
  );

  // spec: UI-1969, UI-023, UI-1975
  test("a lost first receipt warns that creation might have succeeded and never repeats it", async () => {
    const { client, host, user, clock } = setup();
    await user.type(screen.getByTestId("composer-input"), "is it there?");
    await user.click(screen.getByTestId("send"));
    await act(async () => client.callsTo("threads.create")[0]?.reject(new CallError({ kind: "connection_lost" })));
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      expect.stringMatching(/may have been sent.*check.*threads.*before.*again/i),
    ]);
    act(() => {
      host.window.reset(ERRORS);
      clock.advance(60_000);
    });
    expect(screen.getByTestId("send-status").textContent).toBe("This may have been sent. Check your threads.");
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "is it there?");
    expect(screen.getByTestId("draft-empty").textContent).toBe("");
    act(() => threadActions(host).select("t1"));
    act(() => threadActions(host).openDraft("w1"));
    expect(screen.getByTestId("send-status").textContent).toBe("This may have been sent. Check your threads.");
    await user.type(screen.getByTestId("composer-input"), " edited");
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(client.callsTo("threads.create")).toHaveLength(1);
  });

  // spec: UI-1969, UI-1975, UI-1970
  test("a late first failure cannot leave its reminder on a replacement draft", async () => {
    const { client, host, user } = setup();
    await user.keyboard("original{Enter}");
    act(() => {
      threadActions(host).discardDraft();
      threadActions(host).openDraft("w1");
    });
    await act(async () => client.callsTo("threads.create")[0]?.reject(new CallError({ kind: "connection_lost" })));
    expect(screen.getByTestId("send-status").textContent).toBe("");
    await user.type(screen.getByTestId("composer-input"), "new draft");
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "new draft");
    expect(screen.getByTestId("send-status").textContent).toBe("");
  });

  // spec: UI-023
  test("the first message creates the daemon thread with it, then the real thread is selected", async () => {
    const { client, host, user } = setup();
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await user.type(screen.getByTestId("composer-input"), "  fix the checkout {Enter}");
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, prompt: "fix the checkout" },
    ]);
    // Pressing again while it is created sends nothing more.
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create")).toHaveLength(1);
    act(() => client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1")));
    await waitFor(() => expect(host.window.get(SELECTED_THREAD)).toBe("t9"));
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
  });

  // spec: UI-023, UI-030
  test("a model selected before creation stays through a failed send and is used on retry", async () => {
    const { client, host, user } = setup();
    act(() =>
      client.callsTo("auth.models")[0]?.resolve({
        models: [{ id: "chosen", name: "Chosen model", provider: "fake" }],
      }),
    );
    await pick(user, "Chosen model (fake)");
    await closeSwitcher(user);
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await user.type(screen.getByTestId("composer-input"), "first prompt{Enter}");
    // The thread is created with the model chosen so far: no change while the creation is on its way.
    expect(switcher().disabled).toBe(true);
    act(() => client.callsTo("threads.create")[0]?.reject(new Error("try again")));
    await waitFor(() => expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false));
    expect(switcher().disabled).toBe(false);
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1", model: "fake/chosen" });
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, prompt: "first prompt", model: "fake/chosen" },
      { workspace: { id: "w1" }, prompt: "first prompt", model: "fake/chosen" },
    ]);
  });

  // spec: UI-023
  test("when the creation fails, the draft and its text stay and the error is reported", async () => {
    const { client, host, user } = setup();
    await user.type(screen.getByTestId("composer-input"), "fix it{Enter}");
    act(() => client.callsTo("threads.create")[0]?.reject(new Error("daemon down")));
    await waitFor(() => expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["daemon down"]));
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "fix it");
    await waitFor(() => expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false));
  });

  // spec: UI-732, UI-023, UI-1711
  test("`@` completes the draft workspace's files; Enter on the highlighted file inserts it instead of sending", async () => {
    const { client, user, clock } = setup();
    await user.type(screen.getByTestId("composer-input"), "explain @rea");
    expect(client.callsTo("workspaces.find_file")).toHaveLength(0);
    act(() => clock.advance(FILE_QUERY_DELAY_MS));
    expect(client.callsTo("workspaces.find_file")).toHaveLength(1);
    expect(client.callsTo("workspaces.find_file")[0]?.params).toEqual({ workspaceId: "w1", query: "rea", fuzzy: true });
    await act(async () =>
      client.callsTo("workspaces.find_file")[0]?.resolve({
        candidates: [
          { path: "README.md", match: "fuzzy" },
          { path: "fe/README.md", root: "fe", match: "fuzzy" },
        ],
      }),
    );
    const menu = await screen.findByTestId("file-suggestions");
    expect(
      within(menu)
        .getAllByTestId("file-suggestion")
        .map((item) => item.textContent),
    ).toEqual(["@README.md", "@fe/README.md"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "explain fe/README.md ");
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await user.keyboard("{Enter}");
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, prompt: "explain fe/README.md" },
    ]);
  });

  // spec: UI-023, UI-060
  test("pasted and dropped images become removable attachments sent with the first message", async () => {
    const { client, user } = setup();
    const input = screen.getByTestId("composer-input");
    fireEvent.paste(input, { clipboardData: { files: [pngFile()], getData: () => "" } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(1));
    expect(input).toHaveProperty("value", "");
    const text = new File(["hi"], "a.txt", { type: "text/plain" });
    fireEvent.drop(screen.getByTestId("composer"), { dataTransfer: { files: [pngFile(), text] } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(2));
    await user.click(screen.getAllByTestId("attachment-remove")[1] as HTMLElement);
    expect(screen.getAllByTestId("attachment").length).toBe(1);
    await user.type(input, "what is this?{Enter}");
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, prompt: "what is this?", images: [PNG] },
    ]);
  });

  // spec: UI-023, UI-060
  test("a first message of images only creates the thread", async () => {
    const { client, host, user } = setup();
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [pngFile()], getData: () => "" } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(1));
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, images: [PNG] },
    ]);
    act(() => client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1")));
    await waitFor(() => expect(host.window.get(SELECTED_THREAD)).toBe("t9"));
    expect(host.window.get(DRAFT_MESSAGE).images.length).toBe(0);
  });

  // spec: UI-2092
  test("the draft picker allows reselecting a removed image, then locks while the thread is being created", async () => {
    const { client, user } = setup();
    const picker = screen.getByTestId("composer").querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error("Missing file picker");
    const png = pngFile();
    await user.upload(picker, png);
    await user.click(await screen.findByRole("button", { name: "Remove image 1" }));
    expect(screen.queryByTestId("attachment")).toBeNull();
    await user.upload(picker, png);
    await screen.findByTestId("attachment");
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, images: [PNG] },
    ]);
    expect(screen.getByRole("button", { name: "Attach files" }).hasAttribute("disabled")).toBe(true);
    expect(picker.disabled).toBe(true);
  });

  // spec: UI-023, UI-060
  test("when the creation fails, the draft keeps its text and its images", async () => {
    const { client, host, user } = setup();
    const input = screen.getByTestId("composer-input");
    fireEvent.paste(input, { clipboardData: { files: [pngFile()], getData: () => "" } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(1));
    await user.type(input, "fix it{Enter}");
    act(() => client.callsTo("threads.create")[0]?.reject(new Error("daemon down")));
    await waitFor(() => expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["daemon down"]));
    expect(host.window.get(DRAFT_MESSAGE).images).toEqual([PNG]);
    expect(screen.getAllByTestId("attachment").length).toBe(1);
    expect(input).toHaveProperty("value", "fix it");
    await waitFor(() => expect(screen.getByTestId("send").hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create")[1]?.params).toEqual({
      workspace: { id: "w1" },
      prompt: "fix it",
      images: [PNG],
    });
  });

  // spec: UI-023, UI-060, UI-1967, UI-1970
  test("an image alone lights up Start thread while it is being read and Enter reserves the destination", async () => {
    const { client, user } = setup();
    await act(async () =>
      client.callsTo("auth.models")[0]?.resolve({
        models: [{ id: "chosen", name: "Chosen model", provider: "fake" }],
      }),
    );
    const slow = slowPngFile();
    const input = screen.getByTestId<HTMLTextAreaElement>("composer-input");
    const button = screen.getByTestId<HTMLButtonElement>("send");
    const status = () => screen.getByTestId("send-status").textContent;
    fireEvent.paste(input, { clipboardData: { files: [slow.file], getData: () => "" } });
    expect(button.disabled).toBe(false);
    expect(status()).toBe("Attaching files…");
    await user.keyboard("{Enter}{Enter}");
    expect(status()).toBe("Preparing message…");
    expect(button.disabled).toBe(true);
    expect(input.readOnly).toBe(true);
    expect(switcher().disabled).toBe(true);
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await act(async () => {
      slow.release();
      await slow.read;
    });
    expect(status()).toBe("Starting thread…");
    expect(client.callsTo("threads.create").map(({ params }) => params)).toEqual([
      { workspace: { id: "w1" }, images: [PNG] },
    ]);
  });

  // spec: UI-023, UI-064, UI-1970
  test("reopening a submitted draft still waits for the image and keeps the message read-only", async () => {
    const { host, user, client } = setup();
    const slow = slowPngFile();
    const field = () => screen.getByTestId<HTMLTextAreaElement>("composer-input");
    await user.type(field(), "look");
    fireEvent.paste(field(), { clipboardData: { files: [slow.file], getData: () => "" } });
    await user.keyboard("{Enter}");
    act(() => threadActions(host).select("t1"));
    act(() => threadActions(host).openDraft("w1"));
    expect(field().readOnly).toBe(true);
    expect(screen.getByTestId("send-status").textContent).toBe("Preparing message…");
    await user.type(field(), "not yet{Enter}");
    await act(async () => {
      slow.release();
      await slow.read;
    });
    expect(client.callsTo("threads.create").map(({ params }) => params)).toEqual([
      { workspace: { id: "w1" }, prompt: "look", images: [PNG] },
    ]);
  });

  // spec: UI-023, UI-1970
  test("an image read cannot redirect a submitted first message to another workspace", async () => {
    const { host, user, client } = setup();
    const slow = slowPngFile();
    const field = screen.getByTestId("composer-input");
    await user.type(field, "workspace one only");
    fireEvent.paste(field, { clipboardData: { files: [slow.file], getData: () => "" } });
    await user.keyboard("{Enter}");
    act(() => threadActions(host).openDraft("w2"));
    await act(async () => {
      slow.release();
      await slow.read;
    });
    expect(client.callsTo("threads.create").map(({ params }) => params)).toEqual([
      { workspace: { id: "w1" }, prompt: "workspace one only", images: [PNG] },
    ]);
    expect(host.window.get(DRAFT_THREAD)?.workspaceId).toBe("w1");
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([expect.stringMatching(/wait.*thread/i)]);
  });

  // spec: UI-023, UI-2092, UI-1970
  test("a failed attachment after Enter keeps the other images and text for review without sending a partial message", async () => {
    const { user, client, host } = setup();
    const bad = pngFile();
    const bytes = Promise.withResolvers<ArrayBuffer>();
    Object.defineProperty(bad, "arrayBuffer", { value: () => bytes.promise });
    const field = screen.getByTestId("composer-input");
    await user.type(field, "two photos");
    fireEvent.paste(field, { clipboardData: { files: [pngFile(), bad], getData: () => "" } });
    await user.keyboard("{Enter}");
    await act(async () => bytes.reject(new Error("unreadable")));
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(host.window.get(DRAFT_MESSAGE)).toEqual({ text: "two photos", images: [PNG], pastes: [] });
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "Could not read “a.png”.",
      expect.stringContaining("Review"),
    ]);
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create")[0]?.params).toEqual({
      workspace: { id: "w1" },
      prompt: "two photos",
      images: [PNG],
    });
  });

  // spec: UI-2092, UI-023, UI-1970
  test("a zip attached to a new chat reaches its first message, which waits for the upload", async () => {
    const uploads = new Uploads();
    const { user, client } = setup();
    await user.type(screen.getByTestId("composer-input"), "unpack it");
    fireEvent.drop(screen.getByTestId("composer"), { dataTransfer: { files: [zipFile("a.zip")] } });
    await user.keyboard("{Enter}");
    expect(uploads.urls).toEqual(["PUT /files/test/w1?name=a.zip"]);
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await act(async () => uploads.keep("/data/uploads/1/a.zip"));
    expect(client.callsTo("threads.create").map(({ params }) => params)).toEqual([
      { workspace: { id: "w1" }, prompt: "unpack it\n\nAttached file: /data/uploads/1/a.zip" },
    ]);
  });

  // spec: UI-2092
  test("a failed upload says why, and an empty chat with a file is not dropped when another is opened", async () => {
    const uploads = new Uploads();
    const { host } = setup();
    const drop = (name: string) =>
      fireEvent.drop(screen.getByTestId("composer"), { dataTransfer: { files: [zipFile(name)] } });
    drop("old.zip");
    await act(async () => uploads.answer(new Response(null, { status: 405 })));
    drop("odd.zip");
    await act(async () => uploads.answer(new Response("{}", { status: 201 })));
    expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual([
      "Could not attach “old.zip”: restart omfp to finish its update, then try again.",
      "Could not attach “odd.zip”: the daemon refused it (201).",
    ]);
    drop("a.zip");
    await act(async () => uploads.keep("/data/uploads/1/a.zip"));
    act(() => threadActions(host).select("t1"));
    expect(host.window.get(DRAFT_MESSAGE).files).toEqual([{ name: "a.zip", path: "/data/uploads/1/a.zip", size: 4 }]);
  });

  // spec: UI-023, UI-064, UI-1971, UI-1749
  test("a failed first prompt cannot overwrite a draft typed in the new thread before the reply", async () => {
    const { host, user, client, flush } = setup();
    await user.type(screen.getByTestId("composer-input"), "original{Enter}");
    const survivor = thread("t9", "just listed", "w1");
    client.indexEvents({ kind: "thread_upserted", thread: survivor });
    flush();
    act(() => {
      threadActions(host).select("t9");
      host.window.set(draftKey("t9"), { text: "next", images: [], pastes: [] });
      threadActions(host).select("t1");
    });
    await act(async () =>
      client.callsTo("threads.create")[0]?.reject(
        new CallError({
          kind: "daemon",
          error: { code: "omp_error", message: "refused", details: { threadId: "t9" } },
        }),
      ),
    );
    expect(host.window.get(draftKey("t9")).text).toBe("original\n\nnext");
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
  });

  // spec: UI-023, UI-064, UI-1971
  test("a late first receipt leaves the chat the user has switched to selected", async () => {
    const { host, user, client } = setup();
    await user.type(screen.getByTestId("composer-input"), "start in the background{Enter}");
    act(() => threadActions(host).select("t1"));
    await act(async () => client.callsTo("threads.create")[0]?.resolve(thread("t9", "", "w1")));
    expect(host.window.get(SELECTED_THREAD)).toBe("t1");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
  });

  // spec: UI-023, UI-060
  test("a send right after a paste waits for the image being read and sends it", async () => {
    const { client, user } = setup();
    const input = screen.getByTestId("composer-input");
    const slow = slowPngFile();
    await user.type(input, "what is this?");
    fireEvent.paste(input, { clipboardData: { files: [slow.file], getData: () => "" } });
    await user.keyboard("{Enter}");
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await act(async () => {
      slow.release();
      await slow.read;
    });
    await waitFor(() => expect(client.callsTo("threads.create")).toHaveLength(1));
    expect(client.callsTo("threads.create")[0]?.params).toEqual({
      workspace: { id: "w1" },
      prompt: "what is this?",
      images: [PNG],
    });
  });

  // spec: UI-023, UI-060
  test("an image still being read when its draft is discarded joins no other draft, even one opened meanwhile", async () => {
    const { host, user } = setup();
    const slow = slowPngFile();
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [slow.file], getData: () => "" } });
    await user.keyboard("{Escape}");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    // Another draft opens before the discarded draft's read ends.
    act(() => threadActions(host).openDraft("w1"));
    await act(async () => {
      slow.release();
      await slow.read;
    });
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [pngFile()], getData: () => "" } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(1));
    expect(host.window.get(DRAFT_MESSAGE).images.length).toBe(1);
  });

  // spec: UI-023, UI-060
  test("a send waiting for an image is dropped with its draft and never sends the draft opened after it", async () => {
    const { client, host, user } = setup();
    const slow = slowPngFile();
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [slow.file], getData: () => "" } });
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    act(() => threadActions(host).openDraft("w1"));
    await user.type(screen.getByTestId("composer-input"), "not submitted");
    await act(async () => {
      slow.release();
      await slow.read;
    });
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [pngFile()], getData: () => "" } });
    await waitFor(() => expect(screen.getAllByTestId("attachment").length).toBe(1));
    expect(client.callsTo("threads.create")).toHaveLength(0);
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("not submitted");
  });

  // spec: UI-023, UI-060, UI-064
  test("a draft reopened after a thread switch still waits for the image it was reading before sending", async () => {
    const { client, host, user } = setup();
    const slow = slowPngFile();
    await user.type(screen.getByTestId("composer-input"), "what is this?");
    fireEvent.paste(screen.getByTestId("composer-input"), { clipboardData: { files: [slow.file], getData: () => "" } });
    act(() => threadActions(host).select("t1"));
    expect(screen.queryByTestId("draft-thread-view")).toBeNull();
    act(() => threadActions(host).openDraft("w1"));
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("threads.create")).toHaveLength(0);
    await act(async () => {
      slow.release();
      await slow.read;
    });
    await waitFor(() => expect(client.callsTo("threads.create")).toHaveLength(1));
    expect(client.callsTo("threads.create")[0]?.params).toEqual({
      workspace: { id: "w1" },
      prompt: "what is this?",
      images: [PNG],
    });
  });
  // spec: UI-023, UI-1969, UI-1971, UI-1975
  test("the reminder follows a verified surviving thread when its first prompt has an unknown outcome", async () => {
    const { client, host, user, flush } = setup();
    await user.keyboard("review{Enter}");
    client.indexEvents({ kind: "thread_upserted", thread: thread("survivor", "", "w1") });
    client.thread("survivor", []);
    flush();
    await act(async () =>
      client.callsTo("threads.create")[0]?.reject(
        new CallError({
          kind: "daemon",
          error: {
            code: "thread_failed",
            message: "lost reply",
            details: { effect: "unknown", threadId: "survivor" },
          },
        }),
      ),
    );
    expect(host.window.get(SELECTED_THREAD)).toBe("survivor");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "review");
    expect(screen.getByTestId("send-status").textContent).toBe("This may have been sent. Check this thread.");
    act(() => threadActions(host).openDraft("w1"));
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(client.callsTo("threads.create")).toHaveLength(1);
    expect(client.callsTo("thread.prompt")).toHaveLength(0);
  });

  // spec: UI-023, UI-1969, UI-1971, UI-1975
  test("a reply naming an old thread keeps the reminder with the original first draft", async () => {
    const { client, host, user } = setup();
    await user.keyboard("review{Enter}");
    await act(async () => client.callsTo("threads.create")[0]?.resolve(thread("t1", "", "w1")));
    expect(host.window.get(SELECTED_THREAD)).toBeUndefined();
    expect(screen.getByTestId("send-status").textContent).toBe("This may have been sent. Check your threads.");
    expect(screen.getByTestId("composer-input")).toHaveProperty("value", "review");
    expect(host.window.get(draftKey("t1")).text).toBe("");
    act(() => {
      threadActions(host).discardDraft();
      threadActions(host).openDraft("w1");
    });
    expect(screen.getByTestId("send-status").textContent).toBe("");
  });

  // spec: UI-023, UI-030, UI-064, UI-1971, UI-1975
  test("a failed first prompt selects the surviving thread and retries its full draft without creating another", async () => {
    const { client, host, user, flush } = setup();
    const message = {
      text: "review [Paste #1, 12 chars]\n  ",
      pastes: [{ id: 1, text: "first\nsecond" }],
      images: [{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" }],
    };
    act(() => {
      host.window.set(DRAFT_THREAD, { workspaceId: "w1", model: "fake/chosen" });
      host.window.set(DRAFT_MESSAGE, message);
    });
    await user.click(screen.getByTestId("send"));
    client.index({ workspaces: [workspace("w1")], threads: [thread("survivor", "", "w1")] });
    client.thread("survivor", []);
    flush();
    await act(async () =>
      client.callsTo("threads.create")[0]?.reject(
        new CallError({
          kind: "daemon",
          error: { code: "omp_error", message: "prompt rejected", details: { threadId: "survivor" } },
        }),
      ),
    );
    expect(host.window.get(SELECTED_THREAD)).toBe("survivor");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
    expect(screen.getByTestId("send-status").textContent).toBe("");
    expect(host.window.get(draftKey("survivor"))).toEqual(message);
    expect(host.window.get(ERRORS).length).toBe(1);
    expect(client.callsTo("threads.create")[0]?.params).toEqual({
      workspace: { id: "w1" },
      prompt: "review first\nsecond",
      images: message.images,
      model: "fake/chosen",
    });
    await user.click(screen.getByTestId("send"));
    expect(client.callsTo("thread.prompt").map((call) => call.params)).toEqual([
      { threadId: "survivor", text: "review first\nsecond", images: message.images },
    ]);
    await act(async () => client.callsTo("thread.prompt")[0]?.resolve({ promptId: "retry", agentInvoked: true }));
    expect(client.callsTo("threads.create").length).toBe(1);
    expect(client.callsTo("threads.delete").length).toBe(0);
    expect(host.window.get(draftKey("survivor")).text).toBe("");
  });

  // spec: UI-023
  test("Esc leaves the composer, discarding the draft only when it is empty", async () => {
    const { host, user } = setup();
    await user.type(screen.getByTestId("composer-input"), "keep{Escape}");
    expect(host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });
    await user.clear(screen.getByTestId("composer-input"));
    await user.keyboard("{Escape}");
    expect(host.window.get(DRAFT_THREAD)).toBeUndefined();
    expect(screen.queryByTestId("draft-thread-view")).toBeNull();
    expect(screen.getByTestId("no-thread")).toBeDefined();
  });

  // spec: UI-360, UI-023
  test("a large paste in the draft thread's composer is a chip, expanded in the first message", async () => {
    const { client, host, user } = setup();
    const input = screen.getByTestId("composer-input");
    await user.type(input, "look: ");
    const long = Array.from({ length: 30 }, (_, index) => `row ${index}`).join("\n");
    act(() => {
      fireEvent.paste(input, { clipboardData: { files: [], getData: () => long } });
    });
    expect(screen.getAllByTestId("paste-toggle").map((chip) => chip.textContent)).toEqual([
      "Pasted text #1 · 30 lines",
    ]);
    expect(host.window.get(DRAFT_MESSAGE).text).toBe("look: [Paste #1, +30 lines]");
    await user.keyboard("{Enter}");
    expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
      { workspace: { id: "w1" }, prompt: `look: ${long}` },
    ]);
  });

  // spec: UI-421, UI-422, UI-1273, UI-023
  test("on a touch screen the draft's Enter makes a new line and Send creates the thread", async () => {
    const pointer = new PointerMedia(true);
    try {
      const { client, user } = setup();
      const input = screen.getByTestId("composer-input");
      expect(
        ["autocorrect", "autocapitalize", "spellcheck", "autocomplete", "enterkeyhint"].map((name) =>
          input.getAttribute(name),
        ),
      ).toEqual(["on", "sentences", "true", "on", "enter"]);
      expect(screen.getByTestId("composer").querySelectorAll(".omfp-compose__hint, .omfp-kbd").length).toBe(0);
      await user.type(input, "fix{Enter}the checkout");
      expect(client.callsTo("threads.create")).toHaveLength(0);
      await user.click(screen.getByTestId("send"));
      expect(client.callsTo("threads.create").map((call) => call.params)).toEqual([
        { workspace: { id: "w1" }, prompt: "fix\nthe checkout" },
      ]);
    } finally {
      pointer.restore();
    }
  });
});

describe("draft thread readline keys", () => {
  // spec: UI-760
  test("the draft's composer takes the same keys, editing its own message; no history at its ends", async () => {
    const { host, user, client } = setup();
    const handler = createKeyHandler({ bindings: DEFAULT_BINDINGS, commands: host.commands, now: () => 0 });
    document.addEventListener("keydown", handler);
    try {
      const field = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      await waitFor(() => expect(document.activeElement === field).toBe(true));
      await user.keyboard("fix the bug");
      const ctrl = (key: string) => act(() => void fireEvent.keyDown(field, { key, ctrlKey: true }));
      ctrl("a");
      expect(field.selectionStart).toBe(0);
      ctrl("k");
      expect(field.value).toBe("");
      expect(host.window.get(DRAFT_MESSAGE).text).toBe("");
      ctrl("y");
      expect(field.value).toBe("fix the bug");
      expect(host.window.get(DRAFT_MESSAGE).text).toBe("fix the bug");
      ctrl("p");
      expect(field.selectionStart).toBe(0);
      ctrl("n");
      expect(field.selectionStart).toBe(11);
      expect(client.callsTo("prompts.history")).toHaveLength(0);
    } finally {
      document.removeEventListener("keydown", handler);
    }
  });
});

describe("draft thread word completion", () => {
  // spec: UI-175, UI-176, UI-023
  test("the draft's composer asks for the word too, and Tab accepts it", async () => {
    const { client, user, flush } = setup();
    // The workspace, with the default flavor's methods.
    act(() => client.views("w1"));
    flush();
    const field = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    await waitFor(() => expect(document.activeElement === field).toBe(true));
    await user.keyboard("fix the che");
    const asked = client.methodCalls("prompts.predict_word");
    expect(asked.at(-1)?.params).toEqual({ text: "fix the che", cursor: 11 });
    await act(async () => asked.at(-1)?.resolve({ suffix: "ckout" }));
    expect(screen.getByTestId("composer-ghost").textContent).toBe("ckout");
    await user.keyboard("{Tab}");
    expect(field.value).toBe("fix the checkout ");
    expect(client.methodCalls("prompts.predict_word_feedback").map((call) => call.params)).toEqual([
      { text: "fix the che", cursor: 11, suggestion: "ckout", accepted: true },
    ]);
    expect(screen.queryByTestId("composer-ghost")).toBeNull();
  });
});
