/** Launch, follow and report a run from a window (UI-1732 to UI-1738, UI-1740). */
import { afterEach, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import { SwarmPlan, SwarmView } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DRAFT_MESSAGE, draftKey, SELECTED_THREAD, threadActions } from "../../src/sdk/index.ts";
import { ChatWidget } from "../../src/widgets/chat/index.ts";
import { folder, thread, workspace } from "../support/fixtures.ts";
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
function setup(legacy = false, methods?: readonly string[]) {
  const t = renderWithHost(<ChatWidget />);
  if (legacy) t.client.connected(["threads.create"]);
  else t.client.connected(methods);
  t.client.index({ workspaces: [{ ...workspace(id, [folder(id, "fe")]), name: "checkout" }], threads: [] });
  t.flush();
  act(() => {
    threadActions(t.host).openDraft(id);
    t.host.window.set(DRAFT_MESSAGE, { text: "Fix both files", images: [], pastes: [] });
  });
  return { ...t, user: userEvent.setup() };
}

// spec: UI-1774
test("the swarm command reviews a run from a chat without inheriting either draft or starting anything", async () => {
  const t = renderWithHost(<ChatWidget />);
  t.client.connected();
  t.client.index({ workspaces: [workspace(id)], threads: [thread("t1", "Maple", id)] });
  act(() => {
    t.host.window.set(SELECTED_THREAD, "t1");
    t.host.window.set(DRAFT_MESSAGE, { text: "other workspace", images: [], pastes: [] });
    t.host.window.set(draftKey("t1"), { text: "not sent", images: [], pastes: [] });
  });
  t.client.thread("t1", []);
  t.flush();
  expect(t.host.commands.run("swarm", ["full"])).toBe(false);
  act(() => {
    expect(t.host.commands.run("swarm")).toBe(true);
  });
  const panel = within(await screen.findByRole("dialog"));
  act(() => t.client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  expect((panel.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement).value).toBe("");
  await userEvent.setup().click(panel.getByRole("radio", { name: "Full YOLO" }));
  expect((panel.getByRole("radio", { name: "Full YOLO" }) as HTMLInputElement).checked).toBe(true);
  expect((panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement).disabled).toBe(true);
  expect(t.client.callsTo("swarms.start")).toHaveLength(0);
  expect(t.client.callsTo("thread.prompt")).toHaveLength(0);
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");
  expect(t.host.window.get(draftKey("t1")).text).toBe("not sent");
  expect(t.host.window.get(DRAFT_MESSAGE).text).toBe("other workspace");
});

// spec: UI-1774
test("in a draft the swarm command uses the same unsent goal as the button and stays unavailable on older daemons", async () => {
  const old = setup(true);
  expect(old.host.commands.run("swarm")).toBe(false);
  cleanup();
  const t = setup();
  act(() => {
    expect(t.host.commands.run("swarm")).toBe(true);
  });
  const panel = within(await screen.findByRole("dialog"));
  expect((panel.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement).value).toBe("Fix both files");
  expect(t.client.callsTo("swarms.start")).toHaveLength(0);
});

// spec: UI-1746
test("a configured Full YOLO default shows its scope, selects no account and allows a supervised run", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers, defaultSwarmAccess: "full" }));
  await panel.findByText(/Full YOLO.*harnesses.json/);
  const choice = panel.getByRole("radio", { name: "Full YOLO" }) as HTMLInputElement;
  expect(choice.checked).toBe(true);
  expect((panel.getByRole("button", { name: /Start swarm.*Full YOLO/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(client.callsTo("swarms.start")).toHaveLength(0);
  await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
  await user.click(panel.getByRole("radio", { name: "Supervised" }));
  expect(choice.checked).toBe(false);
  const start = panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  expect(start.disabled).toBe(true);
  await user.click(panel.getByRole("checkbox", { name: /Pi · local/ }));
  await user.click(start);
  expect(client.callsTo("swarms.start")[0]?.params).toMatchObject({
    access: "supervised",
    pool: [{ name: "pi", offer: "pi" }],
  });
});

// spec: UI-1747
test("a cached preference cannot select full access again while the current catalog is unavailable", async () => {
  const { client, user } = setup();
  const open = async () => {
    await user.click(await screen.findByRole("button", { name: "Swarm" }));
    return within(await screen.findByRole("dialog"));
  };
  const first = await open();
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers, defaultSwarmAccess: "full" }));
  await first.findByText(/Full YOLO.*harnesses.json/);
  await user.click(first.getByRole("button", { name: "Close" }));
  const probes = client.callsTo("swarms.offers").length;
  const panel = await open();
  const supervised = () => (panel.getByRole("radio", { name: "Supervised" }) as HTMLInputElement).checked;
  expect(supervised()).toBe(true);
  await act(async () => client.callsTo("harnesses.list").at(-1)?.reject(new Error("offline")));
  expect(supervised()).toBe(true);
  expect(panel.queryByRole("checkbox", { name: /Work.*office/ })).toBeNull();
  expect(client.callsTo("swarms.offers")).toHaveLength(probes);
});

test("a late unattended default cannot upgrade a supervised choice already made", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  await user.click(await panel.findByRole("checkbox", { name: /Pi · local/ }));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers, defaultSwarmAccess: "full" }));
  await panel.findByRole("checkbox", { name: /Work.*office/ });
  await user.click(panel.getByRole("button", { name: "Start swarm" }));
  expect(client.callsTo("swarms.start")[0]?.params).toMatchObject({ access: "supervised" });
  expect(client.callsTo("swarms.offers")).toHaveLength(0);
});

// spec: UI-1737
test("a native-only daemon cannot offer Pi as a swarm destination", async () => {
  const { client, user } = setup(false, ["harnesses.list", "harnesses.create", "swarms.start"]);
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  await panel.findByRole("checkbox", { name: /Work.*office/ });
  expect(panel.queryByRole("checkbox", { name: /Pi · local/ }) === null).toBe(true);
});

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

// spec: UI-1750
test("closing the launcher cannot turn a lost reply into a second paid swarm", async () => {
  const { client, user } = setup();
  const open = async () => {
    await user.click(await screen.findByRole("button", { name: "Swarm" }));
    const panel = within(await screen.findByRole("dialog"));
    act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
    await panel.findByRole("checkbox", { name: /Work.*office/ });
    return panel;
  };
  const launch = () => screen.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  const close = () => user.click(screen.getByRole("button", { name: "Close" }));
  const first = await open();
  await user.click(first.getByRole("checkbox", { name: /Pi · local/ }));
  await user.click(launch());
  const sent = client.callsTo("swarms.start")[0];
  const original = SwarmPlan(sent?.params);
  await close();
  const waiting = await open();
  await user.click(waiting.getByRole("checkbox", { name: /Pi · local/ }));
  expect(launch().disabled).toBe(true);
  await act(async () => sent?.reject(new CallError({ kind: "connection_lost" })));
  await waiting.findByText(/run may have started/i);
  await close();
  const again = await open();
  await again.findByText(/run may have started/i);
  expect(launch().disabled).toBe(true);
  expect(client.callsTo("swarms.start")).toHaveLength(1);
  await user.click(again.getByRole("checkbox", { name: /Pi · local/ }));
  await user.click(launch());
  expect(client.callsTo("swarms.start")[1]?.params).toEqual(original);

  // The retry failed before sending. The first call can still have run.
  await act(async () => client.callsTo("swarms.start")[1]?.reject(new CallError({ kind: "closed" })));
  await user.type(again.getByRole("textbox", { name: "Goal" }), " in full");
  expect(launch().disabled).toBe(true);
  await user.click(again.getByRole("button", { name: "Allow a separate run" }));
  expect(client.callsTo("swarms.start")).toHaveLength(2);
  await user.click(launch());
  const separate = SwarmPlan(client.callsTo("swarms.start")[2]?.params);
  expect(separate.requestId).not.toBe(original.requestId);
  expect(separate.tasks[0]?.goal).toBe("Fix both files in full");
});

// spec: UI-1750
test("a confirmed refusal allows edits while an uncertain admission still needs reconciliation", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  await user.click(await panel.findByRole("checkbox", { name: /Pi · local/ }));
  const launch = panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  const goal = panel.getByRole("textbox", { name: "Goal" });
  await user.click(launch);
  const first = client.callsTo("swarms.start")[0];
  const refusal = { code: "limit_reached", message: "No available slots." } as const;
  await act(async () => first?.reject(new CallError({ kind: "daemon", error: refusal })));
  await panel.findByText(/No available slots/);
  expect(panel.queryByText(/run may have started/i)).toBeNull();
  await user.type(goal, " today");
  await user.click(launch);
  const next = client.callsTo("swarms.start")[1];
  expect(SwarmPlan(next?.params).requestId).not.toBe(SwarmPlan(first?.params).requestId);
  const error = { ...refusal, details: { effect: "unknown" } };
  await act(async () => next?.reject(new CallError({ kind: "daemon", error })));
  await panel.findByText(/run may have started/i);
  await user.type(goal, " please");
  expect(launch.disabled).toBe(true);
});

// spec: UI-1748
test("a well-formed reply for another account, goal or limit cannot take over a launch", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
  const submit = panel.getByRole("button", { name: "Start swarm" });
  await user.click(submit);
  const { tasks, requestId, ...plan } = SwarmPlan(client.callsTo("swarms.start")[0]?.params);
  const view = SwarmView({
    ...plan,
    runId: "batch",
    revision: 0,
    epoch: 1,
    mode: "running",
    pool: [{ kind: "native", name: "Work", identity: offers[0]?.identity }],
    jobs: tasks.map((task) => ({ task, attempt: 0, refusals: 0, seen: 0, step: { kind: "queued" } })),
  });
  const wrong = [
    SwarmView({ ...view, pool: [{ kind: "native", name: "Work", identity: offers[1]?.identity }] }),
    SwarmView({ ...view, jobs: view.jobs.map((job) => ({ ...job, task: { ...job.task, goal: "Other" } })) }),
    SwarmView({ ...view, slots: 3 }),
  ];
  for (const reply of wrong) {
    act(() => client.callsTo("swarms.start").at(-1)?.resolve(reply));
    await panel.findByText(/run may have started/i);
    expect(client.callsTo("swarms.get")).toHaveLength(0);
    await user.click(submit);
    expect(client.callsTo("swarms.start").at(-1)?.params).toMatchObject({ requestId });
  }
  act(() => client.callsTo("swarms.start").at(-1)?.resolve(view));
  await panel.findByRole("button", { name: "Pause" });
  await user.click(panel.getByRole("button", { name: "New swarm" }));
  await user.click(panel.getByRole("button", { name: "Start swarm" }));
  expect(SwarmPlan(client.callsTo("swarms.start").at(-1)?.params).requestId).not.toBe(requestId);
});

test("reopening a swarm rejects another workspace and never regresses a displayed revision", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() =>
    client
      .callsTo("swarms.list")
      .at(-1)
      ?.resolve({ runs: [{ runId: "batch", coordinator: "lead", status: "running" }] }),
  );
  await user.click(await panel.findByRole("button", { name: /lead.*batch/ }));
  const receipt = SwarmView({
    version: 1,
    runId: "batch",
    workspaceId: id,
    access: "supervised",
    slots: 1,
    depth: 0,
    retries: 0,
    revision: 2,
    epoch: 1,
    mode: "paused",
    pool: [{ name: "pi", kind: "pi" }],
    jobs: [{ task: { id: "lead", goal: "read" }, attempt: 0, refusals: 0, seen: 0, step: { kind: "queued" } }],
  });
  const answer = (view: SwarmView) => act(async () => client.callsTo("swarms.get").at(-1)?.resolve(view));
  await answer(SwarmView({ ...receipt, workspaceId: "b".repeat(26) }));
  await panel.findByText(/could not be verified/);
  expect(panel.queryByRole("button", { name: "Stop swarm" })).toBeNull();
  const refresh = async () => user.click(await panel.findByRole("button", { name: "Refresh" }));
  await refresh();
  await answer(receipt);
  await panel.findByRole("button", { name: "Resume" });
  await refresh();
  await answer(SwarmView({ ...receipt, revision: 1, mode: "running" }));
  await user.click(panel.getByRole("button", { name: "Resume" }));
  const cmd = client.callsTo("swarms.control")[0];
  expect(cmd?.params).toEqual({ runId: "batch", action: "resume" });
  act(() => cmd?.resolve(SwarmView({ ...receipt, workspaceId: "b".repeat(26), revision: 3, mode: "running" })));
  await panel.findByText(/may have taken effect/i);
  expect(panel.queryByRole("button", { name: "Pause" })).toBeNull();
});

// spec: UI-1733, UI-1753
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
  expect(panel.getByText("The swarm sends prompts. Agents may edit files.")).toBeTruthy();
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

// spec: UI-1734, UI-1736, UI-1740, UI-1744, UI-1753
test.each(["local", "remote"])(
  "choose a %s reviewer for an explicit branch and inspect a lost reply",
  async (location) => {
    const peer = location === "remote";
    const { client, user } = setup();
    await user.click(await screen.findByRole("button", { name: "Swarm" }));
    const panel = within(await screen.findByRole("dialog"));
    const [office, personal] = offers;
    if (!office || !personal) throw new Error("Missing account fixtures");
    const remote = { ...personal, identity: { ...personal.identity, tools: "native" }, busy: false, staging: true };
    const plain = {
      ...remote,
      offer: "9".repeat(64),
      staging: false,
      identity: { ...remote.identity, id: "Spare", node: "other" },
    };
    act(() =>
      client
        .callsTo("harnesses.list")
        .at(-1)
        ?.resolve({ profiles: peer ? [office] : offers }),
    );
    await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
    if (peer)
      act(() =>
        client
          .callsTo("swarms.offers")
          .at(-1)
          ?.resolve({ profiles: [remote, plain], unavailable: 0 }),
      );
    await user.click(await panel.findByRole("checkbox", { name: /Work.*office/ }));
    await user.click(await panel.findByRole("checkbox", { name: /Home.*personal/ }));
    expect(client.callsTo("swarms.targets")).toHaveLength(0);
    await user.click(panel.getByRole("checkbox", { name: /Review, test and push/ }));
    if (peer) {
      expect(panel.getByText(/commit history/i)).toBeTruthy();
      expect((panel.getByRole("checkbox", { name: /Spare.*staging unavailable/ }) as HTMLInputElement).disabled).toBe(
        true,
      );
    }
    const target = { name: "team", branch: "topic/fix", base: "a".repeat(40), suite: "fast", offer: "e".repeat(64) };
    act(() => client.callsTo("swarms.targets").at(-1)?.resolve([target]));
    const start = panel.getByRole("button", { name: "Start and push" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    await user.click(await panel.findByRole("radio", { name: /team.*topic\/fix/ }));
    expect(panel.getByText(target.base)).toBeTruthy();
    expect(start.disabled).toBe(true);
    await user.click(panel.getByRole("button", { name: "Add task" }));
    await user.type(panel.getByRole("textbox", { name: "Task 1" }), "Test dispatch");
    const chooseRepair = () => panel.getByRole("button", { name: /Repair on/ });
    expect(chooseRepair().textContent).toContain("No automatic repair");
    if (peer) {
      await user.click(chooseRepair());
      expect(screen.queryByRole("option", { name: /Home.*personal/ })).toBeNull();
      await user.click(await screen.findByRole("option", { name: /Work.*office/ }));
      expect(panel.getByText(/one repair and a fresh review/)).toBeTruthy();
      await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
      expect(start.disabled).toBe(true);
      await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
    }
    await user.click(panel.getByRole("button", { name: /Review on/ }));
    await user.click(await screen.findByRole("option", { name: /Home.*personal/ }));
    await user.click(start);
    const call = client.callsTo("swarms.start").at(-1);
    expect(call?.params).toMatchObject({
      target,
      tasks: [
        { id: "lead" },
        { id: "task-1", role: "writer" },
        { id: "review-1", role: "reviewer", parent: "task-1", on: "Home" },
      ],
    });
    const commit = "b".repeat(40),
      candidate = "c".repeat(40);
    const plan = SwarmPlan(call?.params);
    expect(plan.repairOn).toBe(peer ? "Work" : undefined);
    const receipt = {
      ...plan,
      runId: "batch",
      revision: 5,
      epoch: 1,
      mode: "running",
      pool: plan.pool.map(({ name, offer }) => ({
        name,
        identity: (peer ? [office, remote] : offers).find((p) => p.offer === offer)?.identity,
        kind: "native",
      })),
      jobs: plan.tasks.map((task, i) => ({
        task,
        attempt: 1,
        refusals: 0,
        seen: i === 2 ? 0 : 1,
        ...(i && { commit }),
        step: {
          kind: "done",
          at: { threadId: `id${i}`, member: task.on ?? "Work" },
          text: i === 2 ? `APPROVE ${commit}\nChecked empty selection.` : "ok",
        },
      })),
      publication: { kind: "unconfirmed", from: target.base, commit: candidate },
    };
    const { tasks, requestId, ...initial } = receipt;
    const failed = "f".repeat(40);
    const fixed = "d".repeat(40);
    const view = peer
      ? {
          ...initial,
          jobs: [
            ...initial.jobs.map((j, i) => (i === 0 ? { ...j, seen: 2 } : j)),
            {
              task: { id: "fix", on: "Work", parent: "lead", role: "writer", goal: "Repair" },
              attempt: 2,
              refusals: 0,
              seen: 1,
              repair: { kind: "checks", from: target.base, candidate: failed, patches: [commit] },
              commit: fixed,
              step: { kind: "done", at: { threadId: "id3", member: "Work" }, text: "Fixed" },
            },
            {
              task: { id: "review-fix", parent: "fix", role: "reviewer", goal: "Review" },
              attempt: 1,
              refusals: 0,
              seen: 0,
              commit: fixed,
              step: { kind: "done", at: { threadId: "id4", member: "Home" }, text: `APPROVE ${fixed}` },
            },
          ],
        }
      : initial;
    expect(tasks).toHaveLength(3);
    expect(requestId).toBeTruthy();
    act(() => call?.resolve(view));
    expect(await panel.findByText(candidate)).toBeTruthy();
    const show = panel.queryByRole("button", { name: "Show report" });
    if (!show) throw new Error("Missing the checked delivery report");
    await user.click(show);
    const report = () => (panel.getByRole("textbox", { name: "Run report" }) as HTMLTextAreaElement).value;
    expect(report()).toContain("Push unconfirmed");
    expect(report()).toContain("The swarm sends prompts. Agents may edit files.");
    expect(report()).not.toContain("Push confirmed");
    expect(report()).toContain("fast passed");
    if (peer) {
      expect(report()).toContain("Repair on · Work · Claude Code · office · desk");
      expect(report()).toContain(`Failed checks · ${failed}`);
      expect(report()).toContain(`Reviewed commits · ${commit}`);
      expect(report()).toContain(`APPROVE ${fixed}`);
    } else expect(report()).not.toContain("Repair on");
    expect(report()).toContain(candidate);
    expect(report()).toContain("review-1");
    expect(report()).toContain("personal");
    expect(report()).toContain("> Checked empty selection.");
    expect(report()).not.toContain(target.offer);
    expect(report()).not.toContain("Test dispatch");
    await user.click(panel.getByRole("button", { name: "Inspect branch" }));
    const inspection = client.callsTo("swarms.control").at(-1);
    expect(inspection?.params).toEqual({ runId: "batch", action: "inspect" });
    act(() => inspection?.resolve({ ...view, revision: 6, publication: { ...view.publication, kind: "confirmed" } }));
    await waitFor(() => expect(report()).toContain("Push confirmed"));
    expect(report()).toContain("batch · revision 6");
    await user.click(panel.getByRole("button", { name: "Copy report" }));
    expect(await navigator.clipboard.readText()).toBe(report());
    const clipboard = navigator.clipboard;
    const write = clipboard.writeText;
    clipboard.writeText = async () => {
      throw new Error("unavailable");
    };
    try {
      await user.click(panel.getByRole("button", { name: "Copy report" }));
      expect(panel.getByText(/Select the report and copy it manually/)).toBeTruthy();
      expect(report()).toContain(candidate);
    } finally {
      clipboard.writeText = write;
    }
  },
);

// spec: UI-1735
test("only Full YOLO offers enrolled peers and balancing the coordinator is an explicit choice", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  const [office, personal] = offers;
  if (!office || !personal) throw new Error("Missing account fixtures");
  act(() =>
    client
      .callsTo("harnesses.list")
      .at(-1)
      ?.resolve({ profiles: [office] }),
  );
  expect(client.callsTo("swarms.offers")).toHaveLength(0);
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  act(() =>
    client
      .callsTo("swarms.offers")
      .at(-1)
      ?.resolve({
        profiles: [{ ...personal, identity: { ...personal.identity, tools: "native" }, busy: true }],
        unavailable: 1,
      }),
  );
  expect(await panel.findByText(/1 remote account unavailable/)).toBeTruthy();
  const home = await panel.findByRole("checkbox", { name: /Home.*personal.*book.*Remote.*busy/i });
  await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
  await user.click(home);
  expect(panel.getByText(/sign-ins stay/i)).toBeTruthy();
  await user.click(panel.getByRole("button", { name: /Coordinator/ }));
  await user.click(await screen.findByRole("option", { name: "Balance across the pool" }));
  await user.click(panel.getByRole("button", { name: "Start swarm" }));
  const plan = SwarmPlan(client.callsTo("swarms.start")[0]?.params);
  expect(plan.tasks).toEqual([{ id: "lead", goal: "Fix both files" }]);
  expect(plan.pool).toEqual([
    { name: "Work", offer: office.offer },
    { name: "Home", offer: personal.offer },
  ]);
});

// spec: UI-1735
test("refreshing a remote seat cannot silently redirect a selected coordinator", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  const [office, personal] = offers;
  if (!office || !personal) throw new Error("Missing account fixtures");
  const remote = { ...personal, identity: { ...personal.identity, tools: "native" }, busy: false };
  act(() =>
    client
      .callsTo("harnesses.list")
      .at(-1)
      ?.resolve({ profiles: [office] }),
  );
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  act(() =>
    client
      .callsTo("swarms.offers")
      .at(-1)
      ?.resolve({ profiles: [remote], unavailable: 0 }),
  );
  await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
  await user.click(panel.getByRole("checkbox", { name: /Home.*personal/ }));
  await user.click(panel.getByRole("button", { name: /Coordinator/ }));
  await user.click(await screen.findByRole("option", { name: /Home.*personal/ }));
  const submit = panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(false);
  await user.click(panel.getByRole("button", { name: "Refresh remote accounts" }));
  expect(submit.disabled).toBe(true);
  await act(async () => {
    client
      .callsTo("swarms.offers")
      .at(-1)
      ?.resolve({ profiles: [{ ...remote, offer: "e".repeat(64) }], unavailable: 0 });
  });
  expect(submit.disabled).toBe(true);
  expect(panel.getByRole("alert").textContent).toContain("accounts changed");
  expect(client.callsTo("swarms.start")).toHaveLength(0);
});

// spec: UI-1738
test("the window requires all owner estimates and raises only the total at the observed revision", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() => client.callsTo("harnesses.list").at(-1)?.resolve({ profiles: offers }));
  await user.click(panel.getByRole("radio", { name: "Full YOLO" }));
  await user.click(panel.getByRole("checkbox", { name: /Work.*office/ }));
  await user.click(panel.getByRole("checkbox", { name: /Home.*personal/ }));
  await user.click(panel.getByRole("checkbox", { name: "Set a shared allowance" }));
  await user.click(panel.getByRole("radio", { name: "Estimated cost" }));
  const submit = panel.getByRole("button", { name: "Start swarm" }) as HTMLButtonElement;
  await user.type(panel.getByRole("textbox", { name: "Total in US cents" }), "15");
  await user.type(panel.getByRole("textbox", { name: /Work.*per turn/ }), "14");
  expect(submit.disabled).toBe(true);
  await user.type(panel.getByRole("textbox", { name: /Home.*per turn/ }), "6");
  expect(submit.disabled).toBe(false);
  await user.click(submit);
  const started = client.callsTo("swarms.start").at(-1);
  const request = SwarmPlan(started?.params);
  expect(request.budget).toEqual({
    unit: "estimatedUsdCents",
    limit: 15,
    prices: [
      { member: "Work", perTurn: 14 },
      { member: "Home", perTurn: 6 },
    ],
  });
  const receipt = {
    version: 1,
    runId: "batch",
    workspaceId: id,
    access: "full",
    slots: 2,
    depth: 2,
    retries: 1,
    revision: 4,
    epoch: 1,
    mode: "running",
    budget: request.budget,
    pool: offers.map((p) => ({ kind: "native", name: p.identity.id, identity: p.identity })),
    jobs: [
      {
        task: request.tasks[0],
        attempt: 1,
        refusals: 0,
        seen: 0,
        step: { kind: "blocked", at: { member: "Work", threadId: "leader" }, reason: "budget" },
      },
    ],
  };
  act(() => started?.resolve(receipt));
  await panel.findByText(/14 of 15 US cents/);
  expect(panel.getByText(/Home · Claude Code · personal · book.*6¢ per turn/)).toBeTruthy();
  const input = panel.getByRole("textbox", { name: "New total in US cents" });
  const raise = panel.getByRole("button", { name: "Raise allowance" }) as HTMLButtonElement;
  await user.type(input, "15");
  expect(raise.disabled).toBe(true);
  await user.clear(input);
  await user.type(input, "40");
  await user.click(raise);
  expect(client.callsTo("swarms.control").at(-1)?.params).toEqual({
    action: "extend",
    runId: "batch",
    revision: 4,
    limit: 40,
  });
});

// spec: UI-1743, PRT-650
test("only an explicit suspension for this run offers Stop during a failed read", async () => {
  const { client, user } = setup();
  await user.click(await screen.findByRole("button", { name: "Swarm" }));
  const panel = within(await screen.findByRole("dialog"));
  act(() =>
    client
      .callsTo("swarms.list")
      .at(-1)
      ?.resolve({ runs: [{ runId: "batch", coordinator: "lead", status: "running" }] }),
  );
  await user.click(await panel.findByRole("button", { name: /lead.*batch/ }));
  const stopped = { name: "Stop swarm" };
  const fail = (suspendedRunId: string) =>
    act(() =>
      client
        .callsTo("swarms.get")
        .at(-1)
        ?.reject(
          new CallError({
            kind: "daemon",
            error: { code: "internal", message: "Storage unavailable", details: { suspendedRunId } },
          }),
        ),
    );
  fail("another");
  expect(await panel.findByText(/Storage unavailable/)).toBeTruthy();
  expect(panel.queryByRole("button", stopped)).toBeNull();
  await user.click(panel.getByRole("button", { name: "Refresh" }));
  fail("batch");
  await user.click(await panel.findByRole("button", stopped));
  const stop = client.callsTo("swarms.control")[0];
  expect(stop?.params).toEqual({ action: "stop", runId: "batch" });
  expect(panel.queryByRole("button", { name: "Resume" })).toBeNull();
  const receipt = {
    version: 1,
    runId: "batch",
    workspaceId: id,
    access: "supervised",
    slots: 1,
    depth: 0,
    retries: 0,
    revision: 2,
    epoch: 2,
    mode: "stopped",
    pool: [{ name: "pi", kind: "pi" }],
    jobs: [{ task: { id: "lead", goal: "read" }, attempt: 0, refusals: 0, seen: 0, step: { kind: "stopped" } }],
  };
  act(() => stop?.resolve(receipt));
  await waitFor(() => expect(client.callsTo("swarms.get")).toHaveLength(3));
  act(() => client.callsTo("swarms.get").at(-1)?.resolve(receipt));
  expect(await panel.findAllByText(/Stopped/)).not.toHaveLength(0);
  expect(panel.queryByRole("button", stopped)).toBeNull();
});
