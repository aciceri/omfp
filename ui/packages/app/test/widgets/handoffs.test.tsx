/** UI-1755, UI-1756, UI-1758, UI-1759. Sending a draft, reviewing it on arrival and following either end of a link. */
import { afterEach, expect, test } from "bun:test";
import { SendDraft } from "@omfp/protocol";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HandoffWindow } from "../../src/frame/handoffs.tsx";
import { HANDOFF, SELECTED_THREAD } from "../../src/sdk/index.ts";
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
