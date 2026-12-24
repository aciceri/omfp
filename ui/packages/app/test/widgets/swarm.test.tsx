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

// spec: UI-1733
test("a reopened run shows task placement, sends guidance at the observed revision and distinguishes branch stop", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() =>
    client
      .callsTo("swarms.list")
      .at(-1)
      ?.resolve({ runs: [{ runId: "batch", coordinator: "lead", status: "blocked" }] }),
  );
  await user.click(await panel.findByRole("button", { name: /lead.*batch/ }));
  const receipt = {
    version: 1,
    runId: "batch",
    workspaceId: id,
    access: "full",
    slots: 1,
    depth: 2,
    retries: 1,
    revision: 6,
    epoch: 1,
    mode: "running",
    pool: offers.map((p) => ({ kind: "native", name: p.identity.id, identity: p.identity })),
    jobs: [
      {
        task: { id: "lead", goal: "Collect" },
        attempt: 1,
        refusals: 0,
        seen: 0,
        step: { kind: "waiting", at: { member: "Work", threadId: "leader" } },
      },
      {
        task: { id: "review", goal: "Check", parent: "lead" },
        attempt: 1,
        refusals: 0,
        seen: 0,
        step: { kind: "blocked", at: { member: "Home", threadId: "child" }, reason: "question" },
      },
    ],
  };
  act(() => client.callsTo("swarms.get").at(-1)?.resolve(receipt));
  await user.click(await panel.findByRole("button", { name: /review.*Blocked/i }));
  expect(screen.getByRole("dialog").textContent).toContain("personal");
  expect(screen.getByRole("dialog").textContent).toContain("book");
  await user.type(panel.getByRole("textbox", { name: "Guidance" }), "Skip that action");
  await user.click(panel.getByRole("button", { name: "Send guidance" }));
  const sent = client.callsTo("swarms.control")[0];
  expect(sent?.params).toEqual({
    runId: "batch",
    revision: 6,
    taskId: "review",
    action: "steer",
    text: "Skip that action",
  });
  act(() => sent?.resolve({ ...receipt, revision: 7 }));
  await user.click(await panel.findByRole("button", { name: "Stop branch" }));
  const branch = client.callsTo("swarms.control")[1];
  expect(branch?.params).toEqual({ runId: "batch", taskId: "review", action: "stop_branch" });
  act(() => branch?.resolve({ ...receipt, revision: 8 }));
  await user.click(await panel.findByRole("button", { name: "Stop swarm" }));
  expect(client.callsTo("swarms.control")[2]?.params).toEqual({ runId: "batch", action: "stop" });
});

// spec: UI-1732
test("changing permission or removing an account cannot put pinned work back into the general pool", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  const work = await panel.findByRole("checkbox", { name: /Work.*office/ });
  const home = panel.getByRole("checkbox", { name: /Home.*personal/ });
  await user.click(work);
  await user.click(home);
  await user.click(panel.getByRole("button", { name: "Add task" }));
  await user.type(panel.getByRole("textbox", { name: "Task 1" }), "Check the queue");
  await user.click(panel.getByRole("button", { name: /Run on/ }));
  await user.click(await screen.findByRole("option", { name: /Work.*office/ }));
  const submit = panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  await user.click(work);
  expect(submit.disabled).toBe(true);
  expect(panel.getByRole("alert").textContent).toContain("no longer selected");
  await user.click(panel.getByRole("radio", { name: "Supervised" }));
  await user.click(panel.getByRole("checkbox", { name: /Pi · local daemon/ }));
  expect(submit.disabled).toBe(true);
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  await user.click(work);
  await user.click(submit);
  expect(client.callsTo("swarms.start").at(-1)?.params).toMatchObject({
    tasks: [{ id: "lead" }, { id: "task-1", on: "Work" }],
  });
});
