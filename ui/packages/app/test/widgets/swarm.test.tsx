import { afterEach, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DRAFT_MESSAGE, threadActions } from "../../src/sdk/index.ts";
import { ChatWidget } from "../../src/widgets/chat/index.ts";
import { folder, workspace } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";

afterEach(cleanup);
const id = "a".repeat(26);
const offers = ["office", "personal"].map((account, i) => ({
  offer: (i ? "b" : "c").repeat(64),
  identity: {
    id: i ? "Home" : "Work",
    node: i ? "book" : "desk",
    kind: "claude",
    account,
    access: "full",
    tools: "omfp",
    checksLogin: true,
  },
}));
function setup(legacy = false) {
  const t = renderWithHost(<ChatWidget />);
  if (legacy) t.client.connected(["threads.create"]);
  else t.client.connected();
  t.client.index({ workspaces: [{ ...workspace(id, [folder(id, "fe")]), name: "checkout" }], threads: [] });
  t.flush();
  act(() => {
    threadActions(t.host).openDraft(id);
    t.host.window.set(DRAFT_MESSAGE, { text: "Fix both files", images: [], pastes: [] });
  });
  return { ...t, user: userEvent.setup() };
}

// spec: UI-1732
test("a draft authorises exactly the selected accounts, chooses full access explicitly and keeps one retry key", async () => {
  const { client, user, host } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  expect((panel.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement).value).toBe("Fix both files");
  expect((panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement).disabled).toBe(true);
  expect((panel.getByRole("radio", { name: "Supervised" }) as HTMLInputElement).checked).toBe(true);
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  await user.click(await panel.findByRole("checkbox", { name: /Work.*office.*desk/ }));
  await user.click(panel.getByRole("checkbox", { name: /Home.*personal.*book/ }));
  await user.click(panel.getByRole("button", { name: "Add task" }));
  await user.type(panel.getByRole("textbox", { name: "Task 1" }), "Check the queue");
  await user.click(panel.getByRole("button", { name: "Start swarm" }));
  const first = client.callsTo("swarms.start")[0];
  if (!first) throw new Error("The confirmed swarm did not reach the daemon.");
  const captured = JSON.stringify(first.params);
  expect(structuredClone(first.params)).toMatchObject({
    version: 1,
    workspaceId: id,
    requestId: expect.any(String),
    access: "full",
    slots: 2,
    depth: 2,
    retries: 1,
    pool: [
      { name: "Work", offer: offers[0]?.offer },
      { name: "Home", offer: offers[1]?.offer },
    ],
    tasks: [
      { id: "lead", goal: "Fix both files", on: "Work" },
      { id: "task-1", parent: "lead", goal: "Check the queue" },
    ],
  });
  expect(JSON.stringify(first.params)).toBe(captured);
  act(() => first?.reject(new Error("offline")));
  await waitFor(() => expect(panel.getByRole("alert").textContent).toContain("offline"));
  await user.click(panel.getByRole("button", { name: "Start swarm" }));
  expect(JSON.stringify(client.callsTo("swarms.start")[1]?.params)).toBe(captured);
  expect(client.callsTo("threads.create")).toHaveLength(0);
  expect(host.window.get(DRAFT_MESSAGE).text).toBe("Fix both files");
});

// spec: UI-1732
test("older daemons with no managed launch do not show the control", () => {
  setup(true);
  expect(screen.queryByRole("button", { name: "Swarm" })).toBeNull();
});
