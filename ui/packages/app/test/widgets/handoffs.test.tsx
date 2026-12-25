/** UI-1755, UI-1756, UI-1758, UI-1759, UI-1760. Sending a draft, reviewing it on arrival and following either end of a link. */
import { afterEach, expect, test } from "bun:test";
import { SendDraft } from "@omfp/protocol";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HandoffWindow } from "../../src/frame/handoffs.tsx";
import { draftKey, HANDOFF, SELECTED_THREAD } from "../../src/sdk/index.ts";
import { HandoffDialog } from "../../src/widgets/header/handoff.tsx";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);
const id = "445cff5a-9b41-490c-8e55-2c154b88e995";
const peer = { node: "Home", project: "atlas", origin: "https://omfp.invalid" };
const offer = "b".repeat(64),
  grant = "d".repeat(64);
const incoming = {
  kind: "draft",
  ...peer,
  id,
  grant,
  workspaceId: "w1",
  prompt: "from the other laptop",
  expiresAt: 2000000000000,
};
const source = thread("t1", "Local secret", "w1");
const created = thread("t2", "New", "w1", { approvalMode: "always-ask", provenance: { createdBy: { kind: "user" } } });
function showing(page: "inbox" | "open" | "send", response: unknown = incoming, origin = peer.origin) {
  const base = testHost();
  const { host, client } = base;
  host.window.set(SELECTED_THREAD, "t1");
  if (page !== "send") host.window.set(HANDOFF, page === "inbox" ? "inbox" : { id });
  client.answers.set("harnesses.list", () => ({ profiles: [] }));
  client.answers.set("handoffs.open", () => response);
  client.answers.set("handoffs.list", () => ({ targets: [{ ...peer, origin, offer }], links: [] }));
  client.answers.set("handoffs.inbox", () => ({
    paired: true,
    pending: [{ id, node: peer.node, project: peer.project, workspaceId: "w1", at: 1000 }],
  }));
  client.answers.set("handoffs.start", () => created);
  client.answers.set("handoffs.send", (p) => ({ id: SendDraft(p).id }));
  const t = renderWithHost(
    page === "send" ? <HandoffDialog source={source} close={() => {}} /> : <HandoffWindow />,
    base,
  );
  t.client.connected();
  t.client.index({ workspaces: [workspace("w1", [])], threads: [source, created] });
  t.flush();
  return { ...t, user: userEvent.setup() };
}
// spec: UI-1755
test("send just a note, keep the current tab and offer a clean link to the paired machine", async () => {
  const t = showing("send");
  await t.user.click(within(screen.getByTestId("handoff-target")).getByRole("button"));
  await t.user.click(await screen.findByRole("option", { name: /Home.*atlas/ }));
  expect(screen.getByTestId("handoff-dialog").textContent).toContain(peer.origin);
  await t.user.type(screen.getByRole("textbox"), "one line");
  await t.user.click(screen.getByTestId("handoff-send"));
  const link = await screen.findByRole("link", { name: /Home/ });
  const sent = t.client.callsTo("handoffs.send");
  expect(sent).toHaveLength(1);
  const receipt = SendDraft(sent[0]?.params).id;
  expect(sent[0]?.params).toEqual({ workspaceId: "w1", threadId: "t1", offer, prompt: "one line", id: receipt });
  expect(link.getAttribute("href")).toBe(`${peer.origin}/#handoff=${receipt}`);
  expect(link.getAttribute("rel")).toContain("noreferrer");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
});
// spec: UI-1755
test("a malformed destination can never be offered or receive the draft", async () => {
  const t = showing("send", incoming, "https://wrong.invalid/#token=untrusted");
  await t.user.click(within(screen.getByTestId("handoff-target")).getByRole("button"));
  await screen.findByRole("option", { name: /Pi.*Supervised/ });
  expect(screen.queryByRole("option", { name: /Home/ })).toBeNull();
  expect(t.client.callsTo("handoffs.send")).toHaveLength(0);
});
// spec: UI-1756
test("the inbox previews no text, opens the selected draft for editing and requires an explicit account", async () => {
  const t = showing("inbox");
  const row = await screen.findByRole("button", { name: /Home.*atlas/ });
  expect(document.body.textContent).not.toContain(incoming.prompt);
  expect(t.client.callsTo("handoffs.open")).toHaveLength(0);
  await t.user.click(row);
  const field = await screen.findByRole("textbox");
  expect((field as HTMLTextAreaElement).value).toBe(incoming.prompt);
  expect(t.client.callsTo("handoffs.start")).toHaveLength(0);
  expect((screen.getByTestId("handoff-send") as HTMLButtonElement).disabled).toBe(true);
  await t.user.clear(field);
  await t.user.type(field, "approved");
  await t.user.click(within(screen.getByTestId("handoff-target")).getByRole("button"));
  await t.user.click(await screen.findByRole("option", { name: /Pi.*Supervised/ }));
  await t.user.click(screen.getByTestId("handoff-send"));
  await waitFor(() => expect(t.host.window.get(SELECTED_THREAD)).toBe("t2"));
  expect(t.client.callsTo("handoffs.start").map((c) => c.params)).toEqual([
    { id, grant, workspaceId: "w1", prompt: "approved", offer: "pi", access: "supervised" },
  ]);
  expect(t.host.window.get(HANDOFF)).toBeUndefined();
});
// spec: UI-1756
test("a return link selects a saved thread without offering a second start", async () => {
  const t = showing("open", { kind: "thread", workspaceId: "w1", id, threadId: "t2" });
  await waitFor(() => expect(t.host.window.get(SELECTED_THREAD)).toBe("t2"));
  expect(t.client.callsTo("handoffs.start")).toHaveLength(0);
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
});
// spec: UI-1756
test("a response for another link cannot replace the selected conversation or display its draft", async () => {
  const t = showing("open", { ...incoming, id: crypto.randomUUID() });
  await screen.findByRole("alert");
  expect(document.body.textContent).not.toContain(incoming.prompt);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
});

// spec: UI-1758
test("continue can follow a local child or its source without sending anything", async () => {
  const t = showing("send");
  const next = thread("t3", "Review this fix", "w1", {
    provenance: { createdBy: { kind: "user", handoffFrom: "t1" } },
  });
  t.client.index({ workspaces: [workspace("w1", [])], threads: [source, next, created] });
  t.flush();
  await t.user.click(await screen.findByRole("button", { name: /Review this fix/ }));
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t3");
  expect(t.client.callsTo("harnesses.handoff")).toHaveLength(0);
  expect(t.client.callsTo("handoffs.send")).toHaveLength(0);
});

// spec: UI-1759
test("the inbox row binds the review to its own project and sender even if the opaque id matches", async () => {
  const t = showing("inbox", { ...incoming, project: "other" });
  await t.user.click(await screen.findByTestId("handoff-pending"));
  await screen.findByRole("alert");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("handoffs.start")).toHaveLength(0);
});

// spec: UI-1759
test("a draft for a workspace missing from the live index stays hidden", async () => {
  const t = showing("open", { ...incoming, workspaceId: "missing" });
  await screen.findByRole("alert");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(t.client.callsTo("harnesses.list")).toHaveLength(0);
});

// spec: UI-1759
test("a valid link id cannot select a thread in a different workspace", async () => {
  const t = showing("open", { kind: "thread", workspaceId: "w1", id, threadId: "t3" });
  t.client.index({
    workspaces: [workspace("w1", []), workspace("w2", [])],
    threads: [source, created, thread("t3", "Other chat", "w2")],
  });
  t.flush();
  await screen.findByRole("alert");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
});

async function chooseChat(t: ReturnType<typeof showing>) {
  await t.user.click(await screen.findByTestId("handoff-existing"));
  await t.user.click(within(screen.getByTestId("handoff-target")).getByRole("button"));
  await t.user.click(await screen.findByRole("option", { name: /^New/ }));
}

// spec: UI-1760
test("take an edited answer to the original composer on arrival without starting, sending or dismissing it", async () => {
  const t = showing("open");
  await chooseChat(t);
  expect(screen.getByTestId("handoff-dialog").textContent).toContain("Supervised");
  const input = screen.getByRole("textbox");
  await t.user.clear(input);
  await t.user.type(input, "!show me");
  await t.user.click(screen.getByRole("button", { name: "Copy into chat" }));
  await waitFor(() => expect(t.host.window.get(SELECTED_THREAD)).toBe("t2"));
  expect(t.host.window.get(draftKey("t2"))).toEqual({ text: "From another chat\n\n!show me", images: [], pastes: [] });
  expect(t.host.window.get(HANDOFF)).toBeUndefined();
  expect(t.client.callsTo("handoffs.open")).toHaveLength(2);
  for (const method of ["handoffs.dismiss", "handoffs.start", "thread.prompt", "harnesses.handoff"] as const)
    expect(t.client.callsTo(method)).toHaveLength(0);
});

// spec: UI-1760
test("an existing text, paste or image wins even if it arrives during the return trip", async () => {
  const t = showing("open");
  await chooseChat(t);
  for (const old of [
    { text: "my draft", images: [], pastes: [] },
    { text: "", images: [], pastes: [{ id: 1, text: "my paste" }] },
    { text: "", images: [{ type: "image", mimeType: "image/png", data: "data" }], pastes: [] },
  ] as const) {
    t.client.answers.set("handoffs.open", () => {
      t.host.window.set(draftKey("t2"), old);
      return incoming;
    });
    await t.user.click(screen.getByTestId("handoff-send"));
    await screen.findByText(/already has a draft/);
    expect(t.host.window.get(draftKey("t2"))).toEqual(old);
    expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(incoming.prompt);
    t.host.window.reset(draftKey("t2"));
  }
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
});

// spec: UI-1760
test("a replaced review grant leaves both chats untouched", async () => {
  const t = showing("open");
  await chooseChat(t);
  t.client.answers.set("handoffs.open", () => ({ ...incoming, grant: "a".repeat(64) }));
  await t.user.click(screen.getByTestId("handoff-send"));
  await screen.findByRole("alert");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.host.window.get(draftKey("t2")).text).toBe("");
  expect(t.client.callsTo("handoffs.start")).toHaveLength(0);
});

// spec: UI-1760
test("local copies stay inside the project, exclude managed, read-only and archived chats", async () => {
  const t = showing("send");
  t.client.index({
    workspaces: [workspace("w1", []), workspace("w2", [])],
    threads: [
      source,
      created,
      thread("t3", "Foreign", "w2"),
      thread("t4", "Archive", "w1", { archivedAt: 4 }),
      thread("t5", "Managed", "w1", { swarmId: "run" }),
      thread("t6", "Automatic", "w1", { readOnly: true }),
    ],
  });
  t.flush();
  await t.user.click(screen.getByTestId("handoff-existing"));
  await t.user.click(within(screen.getByTestId("handoff-target")).getByRole("button"));
  const choice = await screen.findByRole("option", { name: /^New/ });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await t.user.click(choice);
  await t.user.type(screen.getByRole("textbox"), "Please compare");
  await t.user.click(screen.getByTestId("handoff-send"));
  await waitFor(() => expect(t.host.window.get(SELECTED_THREAD)).toBe("t2"));
  expect(t.host.window.get(draftKey("t2")).text).toEndWith("Please compare");
  for (const method of ["handoffs.open", "handoffs.send", "harnesses.handoff", "thread.prompt"] as const)
    expect(t.client.callsTo(method)).toHaveLength(0);
});

// spec: UI-1760
test("a change from supervised to unrestricted during pickup prevents copying", async () => {
  const t = showing("open");
  await chooseChat(t);
  t.client.answers.set("handoffs.open", () => {
    t.client.index({ workspaces: [workspace("w1", [])], threads: [source, { ...created, approvalMode: "yolo" }] });
    return incoming;
  });
  await t.user.click(screen.getByTestId("handoff-send"));
  await screen.findByText(/Nothing was copied/);
  expect(t.host.window.get(draftKey("t2")).text).toBe("");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
});

// spec: UI-1760
test("a disconnected review leaves the local chat alone and names the failed check", async () => {
  const t = showing("open");
  await chooseChat(t);
  t.client.answers.set("handoffs.open", () => {
    throw new Error("transport stopped");
  });
  await t.user.click(screen.getByTestId("handoff-send"));
  await screen.findByText(/Could not confirm the draft/);
  expect(t.host.window.get(draftKey("t2")).text).toBe("");
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
});
