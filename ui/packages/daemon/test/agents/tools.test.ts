// The agent tools end to end: a real daemon with its real hosts, a scripted model calling the tools, and a protocol
// client as the user's window that answers what the agent waits for.

import { afterEach, expect, test } from "bun:test";
import { until } from "../kernel/support.ts";
import { type Agents, agents, answer, callRaw, callTool, callTools, newThread, prompt, stateOf } from "./support.ts";

const running: Agents[] = [];

afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

/** Makes the test's client a window: one that reported its state, as the app's windows do (DMN-1360). */
async function reported(a: Agents): Promise<void> {
  await a.client.call("widgets.report", { workspaceId: a.workspaceId, widgets: [] });
}

async function started(...args: Parameters<typeof agents>): Promise<Agents> {
  const a = await agents(...args);
  running.push(a);
  return a;
}

// spec: AGT-550, AGT-551
test("Pi lists and revises the user's palette by named tools and sees the same presets from omfp_call", async () => {
  const a = await started();
  const thread = await newThread(a);
  const first = await callTool(a, thread, "palette_list", {});
  expect(first.isError).toBe(false);
  expect(JSON.parse(first.text)).toMatchObject({ revision: "initial", actions: [] });
  const action = {
    id: "focus",
    command: "view.focus",
    title: "Focus view",
    pinned: true,
    shortcuts: [{ mode: "normal" as const, keys: "Space z f" }],
  };
  const change = { kind: "put", action };
  const made = await callTool(a, thread, "palette_edit", { expected: "initial", change });
  expect(made.isError).toBe(false);
  const saved = await a.client.call("palette.list", { workspaceId: a.workspaceId });
  expect(saved.actions).toEqual([action]);
  const viaRpc = await callTool(a, thread, "omfp_call", { method: "palette.list" });
  expect(JSON.parse(viaRpc.text)).toEqual(saved);
  const stale = await callTool(a, thread, "palette_edit", { expected: "initial", change: { kind: "reset" } });
  expect(stale.isError).toBe(true);
  expect(stale.text).toContain("changed");
  expect(
    (
      await callTool(a, thread, "omfp_call", {
        method: "palette.edit",
        params: { expected: saved.revision, change: { kind: "undo" } },
      })
    ).isError,
  ).toBe(false);
  expect((await a.client.call("palette.list", { workspaceId: a.workspaceId })).actions).toEqual([]);
}, 20000);

// spec: DMN-1020
test("local:// is the thread's own folder for read, write and edit", async () => {
  const a = await started();
  const thread = await newThread(a);
  const results = await callTools(a, thread, [
    { name: "write", args: { path: "local://plan.md", content: "step one\n" } },
  ]);
  expect(results[0]?.isError).toBe(false);
  const [edited] = await callTools(a, thread, [
    { name: "edit", args: { path: "local://plan.md", edits: [{ oldText: "one", newText: "two" }] } },
  ]);
  expect(edited?.isError).toBe(false);
  const [read, listed, escaped] = await callTools(a, thread, [
    { name: "read", args: { path: "local://plan.md" } },
    { name: "read", args: { path: "local://" } },
    { name: "read", args: { path: "local://../escape.md" } },
  ]);
  expect(read?.text).toContain("step two");
  expect(listed?.text).toBe("local://plan.md");
  expect(escaped?.isError).toBe(true);
  expect(escaped?.text).toContain("leaves the thread's local:// folder");
});

// spec: AGT-410
test("pi's grep, find and ls search the workspace and local://, and refuse omfp://", async () => {
  const a = await started({ "src/hello.ts": "export const greeting = 'needle-42';\n" });
  const thread = await newThread(a);
  const [grep, find, ls] = await callTools(a, thread, [
    { name: "grep", args: { pattern: "needle-42" } },
    { name: "find", args: { pattern: "*.ts" } },
    { name: "ls", args: { path: "src" } },
  ]);
  expect(grep).toMatchObject({ isError: false });
  expect(grep?.text).toContain("src/hello.ts");
  expect(find).toMatchObject({ isError: false });
  expect(find?.text).toContain("src/hello.ts");
  expect(ls).toMatchObject({ isError: false });
  expect(ls?.text).toContain("hello.ts");
  await callTools(a, thread, [{ name: "write", args: { path: "local://notes/plan.md", content: "step needle\n" } }]);
  const [grepLocal, findLocal, lsLocal, omfp] = await callTools(a, thread, [
    { name: "grep", args: { pattern: "step needle", path: "local://" } },
    { name: "find", args: { pattern: "*.md", path: "local://" } },
    { name: "ls", args: { path: "local://notes" } },
    { name: "ls", args: { path: "omfp://docs" } },
  ]);
  expect(grepLocal?.text).toContain("plan.md");
  expect(grepLocal?.text).not.toContain("hello.ts");
  expect(findLocal?.text).toContain("notes/plan.md");
  expect(lsLocal?.text).toContain("plan.md");
  expect(omfp?.isError).toBe(true);
  expect(omfp?.text).toContain("read it with read");
});

// spec: DMN-1021, AGT-347
test("omfp:// reads the docs index, the docs and the method catalogue, paged by lines", async () => {
  const a = await started();
  const thread = await newThread(a);
  const [index, widgets, methods, one, page, unknown, keys, topic] = await callTools(a, thread, [
    { name: "read", args: { path: "omfp://docs" } },
    { name: "read", args: { path: "omfp://docs/widgets" } },
    { name: "read", args: { path: "omfp://protocol/methods" } },
    { name: "read", args: { path: "omfp://protocol/methods/threads.create" } },
    { name: "read", args: { path: "omfp://docs/widgets", offset: 2, limit: 3 } },
    { name: "read", args: { path: "omfp://nope" } },
    { name: "read", args: { path: "omfp://keymap" } },
    { name: "read", args: { path: "omfp://docs/nope" } },
  ]);
  expect(index?.text).toContain("omfp://docs/widgets");
  expect(index?.text).toContain("omfp://protocol/methods");
  expect(widgets?.text).toContain("omfp/kit");
  expect(methods?.text).toContain("- `threads.create` —");
  // Methods needing a window's connection are left out.
  expect(methods?.text).not.toContain("`system.hello`");
  expect(one?.text).toContain("## Params: `CreateThreadParams`");
  expect(one?.text).toContain("export type CreateThreadParams");
  expect(page?.text).toContain("read on with offset 5");
  expect(unknown?.isError).toBe(true);
  expect(unknown?.text).toContain("not_found: unknown omfp URL omfp://nope");
  expect(keys?.text).toContain("- `j` → `thread.next`");
  // An unknown topic answers the index, so the agent picks a real one.
  expect(topic?.isError).toBe(true);
  expect(topic?.text).toContain("unknown docs topic omfp://docs/nope");
  expect(topic?.text).toContain("omfp://docs/checking");
});

// spec: DMN-1021
test("omfp://widgets/builtin lists the built-ins of the web bundle and reads their sources", async () => {
  const b = await started(
    {},
    { webFiles: { "builtin-widgets/chat/index.tsx": "export default function Chat() {}\n" } },
  );
  const thread = await newThread(b);
  const [list, folder, file] = await callTools(b, thread, [
    { name: "read", args: { path: "omfp://widgets/builtin" } },
    { name: "read", args: { path: "omfp://widgets/builtin/chat" } },
    { name: "read", args: { path: "omfp://widgets/builtin/chat/index.tsx" } },
  ]);
  expect(list?.text).toContain("- `omfp:chat`: index.tsx");
  expect(folder?.text).toContain("Entry `index.tsx`");
  expect(file?.text).toBe("export default function Chat() {}\n");
});

// spec: AGT-041
test("omfp_call runs any protocol method as the agent and refuses connection-only ones", async () => {
  const a = await started();
  const thread = await newThread(a);
  const [listed, hello, missing] = await callTools(a, thread, [
    { name: "omfp_call", args: { method: "workspaces.list" } },
    { name: "omfp_call", args: { method: "system.hello", params: {} } },
    { name: "omfp_call", args: { method: "threads.create", params: {} } },
  ]);
  expect(listed?.isError).toBe(false);
  expect(JSON.parse(listed?.text ?? "").workspaces[0].id).toBe(a.workspaceId);
  expect(hello?.isError).toBe(true);
  expect(hello?.text).toContain("needs a window's connection");
  expect(missing?.isError).toBe(true);
  expect(missing?.text).toStartWith("bad_request: ");
  expect(missing?.text).toContain("omfp://protocol/methods/threads.create");
});

// spec: DMN-1024
test("agents.set_title renames the thread for good", async () => {
  const a = await started();
  const thread = await newThread(a);
  const result = await callTool(a, thread, "omfp_call", {
    method: "agents.set_title",
    params: { title: "  Checkout v2 " },
  });
  expect(JSON.parse(result.text)).toEqual({});
  await until(a.client, "the new title", (model) => model.index.threads.get(thread)?.title === "Checkout v2");
  expect(a.client.model.index.threads.get(thread)?.titleSource).toBe("set");
  const refused = await callTool(a, thread, "omfp_call", {
    method: "agents.set_title",
    params: { title: "x".repeat(201) },
  });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("at most 200 characters");
});

// spec: DMN-1022, DMN-1023
test("agents.notify and agents.open_file name the user's window in the thread's events", async () => {
  const a = await started();
  await reported(a);
  const thread = await newThread(a);
  const [notified, opened] = await callTools(a, thread, [
    { name: "omfp_call", args: { method: "agents.notify", params: { title: " Tests ", body: "All pass." } } },
    { name: "omfp_call", args: { method: "agents.open_file", params: { path: "src/main.ts", line: 12 } } },
  ]);
  expect(JSON.parse(notified?.text ?? "")).toEqual({ window: true, devices: 0 });
  expect(JSON.parse(opened?.text ?? "")).toEqual({ connection: a.connection });
  const state = stateOf(a, thread);
  expect(state.notify).toMatchObject({ connection: a.connection, title: "Tests", body: "All pass." });
  expect(state.open_file).toMatchObject({ connection: a.connection, path: "src/main.ts", line: 12 });
  const blank = await callTool(a, thread, "omfp_call", { method: "agents.notify", params: { title: " ", body: "x" } });
  expect(blank.isError).toBe(true);
  expect(blank.text).toStartWith("bad_request: ");
});

// spec: PRT-240
test("notify.send notifies the user's window and refuses bad params", async () => {
  const a = await started();
  await reported(a);
  expect(await a.client.call("notify.send", { title: "Deploy", body: "Done" })).toEqual({ window: true, devices: 0 });
  await expect(a.client.call("notify.send", { title: " ", body: "x" })).rejects.toThrow("`title` must not be blank");
  await expect(a.client.call("notify.send", { title: "t", body: "b", url: "//evil" })).rejects.toThrow("`url`");
  await expect(a.client.call("notify.send", { title: "x".repeat(101), body: "b" })).rejects.toThrow("at most 100");
});

// spec: AGT-343, PRT-370, DMN-1025, DMN-1724
test("ask shows its form as an interaction that interaction.respond answers once", async () => {
  const a = await started();
  const thread = await newThread(a);
  const html = '<form><label><input type="radio" name="store" value="sqlite" checked> SQLite</label></form>';
  const before = await prompt(a, thread, JSON.stringify({ calls: [{ name: "ask", args: { html } }] }));
  await until(a.client, "the ask form", (model) => (model.thread(thread)?.state.interactions.length ?? 0) > 0);
  const [request] = stateOf(a, thread).interactions;
  expect(request).toMatchObject({ method: "form", html });
  const interactionId = request?.id ?? "";
  await expect(
    a.client.call("interaction.respond", { threadId: thread, interactionId, response: { data: {}, cancelled: true } }),
  ).rejects.toThrow(/response/);
  expect(stateOf(a, thread).interactions[0]?.id).toBe(interactionId);
  await a.client.call("interaction.respond", {
    threadId: thread,
    interactionId,
    response: { data: { store: "redis" } },
  });
  const text = await answer(a, thread, "results: ", before);
  expect(text).toContain("User answers:");
  expect(text).toContain('\\"store\\": \\"redis\\"');
  expect(stateOf(a, thread).interactions).toEqual([]);
  // Awaited right as the window handles the settled turn: `expect(…).rejects` spins Bun's event loop there, which
  // must not cost the window its connection (the next prompt still goes through).
  await expect(
    a.client.call("interaction.respond", { threadId: thread, interactionId, response: { data: {} } }),
  ).rejects.toThrow(/already_resolved|not pending/);
  const unnamed = await callTool(a, thread, "ask", { html: "<form><p>hi</p></form>" });
  expect(unnamed.isError).toBe(true);
  expect(unnamed.text).toContain("no named controls");
});

// spec: AGT-343
test("a cancelled ask form ends the turn", async () => {
  const a = await started();
  const thread = await newThread(a);
  const html = '<form><input name="why"></form>';
  await prompt(a, thread, JSON.stringify({ calls: [{ name: "ask", args: { html } }] }));
  await until(a.client, "the ask form", (model) => (model.thread(thread)?.state.interactions.length ?? 0) > 0);
  const interactionId = stateOf(a, thread).interactions[0]?.id ?? "";
  await a.client.call("interaction.respond", { threadId: thread, interactionId, response: { cancelled: true } });
  await until(a.client, "the aborted turn", (model) => {
    const state = model.thread(thread)?.state;
    return state?.settled === true && state.interactions.length === 0;
  });
  const run = stateOf(a, thread).tools.find((tool) => tool.tool_name === "ask");
  expect(run?.status).toBe("failed");
});

// spec: AGT-346, PRT-224, DMN-911
test("omfp_card shows at once without wait, and with wait answers what card.answer sent", async () => {
  const a = await started();
  const thread = await newThread(a);
  const shown = await callTool(a, thread, "omfp_card", { widget: "omfp:chat" });
  expect(JSON.parse(shown.text)).toEqual({ status: "shown" });
  const both = await callTool(a, thread, "omfp_card", { widget: "omfp:chat", code: "x" });
  expect(both.isError).toBe(true);
  const before = await prompt(
    a,
    thread,
    JSON.stringify({ calls: [{ name: "omfp_card", args: { widget: "omfp:chat", wait: true } }] }),
  );
  let toolCallId = "";
  // The call's partial result says the wait is registered.
  await until(a.client, "the waiting card", (model) => {
    const run = model.thread(thread)?.state.tools.findLast((tool) => tool.tool_name === "omfp_card");
    toolCallId = run?.status === "running" && run.partial_result !== null ? run.tool_call_id : "";
    return toolCallId !== "";
  });
  // A waiting card needs the user, as a pending dialog does.
  await until(
    a.client,
    "the thread needing the user",
    (model) => model.index.threads.get(thread)?.needsAttention === true,
  );
  await a.client.call("card.answer", { threadId: thread, toolCallId, answer: { kind: "submit", value: 7 } });
  const text = await answer(a, thread, "results: ", before);
  expect(text).toContain('{\\"status\\":\\"submitted\\",\\"value\\":7}');
  expect(a.client.model.index.threads.get(thread)?.needsAttention).toBe(false);
  await expect(
    a.client.call("card.answer", { threadId: thread, toolCallId, answer: { kind: "cancel" } }),
  ).rejects.toThrow(/already_resolved|no omfp_card call/);
  const timedOut = await callTool(a, thread, "omfp_card", { widget: "omfp:chat", wait: true, timeoutSeconds: 1 });
  expect(JSON.parse(timedOut.text)).toEqual({ status: "timeout" });
});

// spec: AGT-345
test("omfp_thread_wait waits for another thread to settle and answers its last reply", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const other = await newThread(a);
  await prompt(a, other, "hello there");
  const [waited, self] = await callTools(a, waiter, [
    { name: "omfp_thread_wait", args: { threadId: other, timeoutSeconds: 30 } },
    { name: "omfp_thread_wait", args: { threadId: waiter } },
  ]);
  expect(JSON.parse(waited?.text ?? "")).toEqual({
    threadId: other,
    status: "done",
    lastAssistantText: "you said hello there",
  });
  expect(self?.isError).toBe(true);
  expect(self?.text).toContain("cannot wait for itself");
});

// spec: AGT-345
test("omfp_thread_wait with a promptId waits for that prompt's run, whatever the thread does after it", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const other = await newThread(a);
  const before = stateOf(a, other).transcript.length;
  const hello = await a.client.call("thread.prompt", { threadId: other, text: "hello there" });
  await answer(a, other, "you said hello there", before);
  const card = await a.client.call("thread.prompt", {
    threadId: other,
    text: JSON.stringify({ calls: [{ name: "omfp_card", args: { widget: "omfp:chat", wait: true } }] }),
  });
  await until(a.client, "the waiting card", (model) => model.index.threads.get(other)?.needsAttention === true);
  const [helloDone, cardWaiting, thread] = await callTools(a, waiter, [
    { name: "omfp_thread_wait", args: { threadId: other, promptId: hello.promptId } },
    { name: "omfp_thread_wait", args: { threadId: other, promptId: card.promptId } },
    { name: "omfp_thread_wait", args: { threadId: other } },
  ]);
  expect(JSON.parse(helloDone?.text ?? "")).toMatchObject({ threadId: other, status: "done" });
  expect(JSON.parse(cardWaiting?.text ?? "")).toMatchObject({ status: "needs_attention" });
  expect(JSON.parse(thread?.text ?? "")).toMatchObject({ status: "needs_attention" });
  const toolCallId = stateOf(a, other).tools.findLast((tool) => tool.tool_name === "omfp_card")?.tool_call_id ?? "";
  await a.client.call("card.answer", { threadId: other, toolCallId, answer: { kind: "submit", value: 1 } });
  const [cardDone] = await callTools(a, waiter, [
    { name: "omfp_thread_wait", args: { threadId: other, promptId: card.promptId, timeoutSeconds: 30 } },
  ]);
  const waited = JSON.parse(cardDone?.text ?? "") as { status: string; lastAssistantText: string };
  expect(waited.status).toBe("done");
  expect(waited.lastAssistantText).toStartWith("results: ");
});

// spec: AGT-345
test("a local command runs no turn: omfp_thread_wait answers done at once, by its promptId or by the thread", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const other = await newThread(a);
  // pi's MCP extension handles `/mcp` itself: no run of the agent follows.
  const command = await a.client.call("thread.prompt", { threadId: other, text: "/mcp" });
  expect(command.agentInvoked).toBe(false);
  const [byPrompt, byThread] = await callTools(a, waiter, [
    { name: "omfp_thread_wait", args: { threadId: other, promptId: command.promptId, timeoutSeconds: 5 } },
    { name: "omfp_thread_wait", args: { threadId: other, timeoutSeconds: 5 } },
  ]);
  expect(JSON.parse(byPrompt?.text ?? "")).toMatchObject({ threadId: other, status: "done" });
  expect(JSON.parse(byThread?.text ?? "")).toMatchObject({ threadId: other, status: "done" });
});

// spec: PRT-451, PRT-452
test("the agents' methods refuse a window; the catalogue lists only those that are protocol methods", async () => {
  const a = await started();
  await expect(callRaw(a, "agents.read", { uri: "omfp://docs" })).rejects.toThrow(
    "agents.read is for a thread's agent",
  );
  await expect(callRaw(a, "agents.notify", { title: "t", body: "b" })).rejects.toThrow(
    "agents.notify is for a thread's agent",
  );
  const thread = await newThread(a);
  const catalogue = await callTool(a, thread, "read", { path: "omfp://protocol/methods" });
  for (const method of ["agents.notify", "agents.open_file", "agents.set_title", "workspaces.check"]) {
    expect(catalogue.text).toContain(`- \`${method}\` — `);
  }
  for (const method of ["agents.read", "agents.context", "agents.thread_wait"]) {
    expect(catalogue.text).not.toContain(`\`${method}\``);
  }
});

// spec: AGT-345
test("omfp_thread_wait answers stopped when the thread it waits for is stopped mid-turn", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const busy = await newThread(a);
  // A waiting card keeps the busy thread mid-turn without needing the user through a dialog.
  await prompt(a, busy, JSON.stringify({ calls: [{ name: "omfp_card", args: { widget: "omfp:chat", wait: true } }] }));
  await until(a.client, "the busy thread's waiting card", (model) =>
    (model.thread(busy)?.state.tools ?? []).some(
      (tool) => tool.tool_name === "omfp_card" && tool.partial_result !== null,
    ),
  );
  const before = await prompt(
    a,
    waiter,
    JSON.stringify({ calls: [{ name: "omfp_thread_wait", args: { threadId: busy, timeoutSeconds: 60 } }] }),
  );
  await until(a.client, "the wait to start", (model) =>
    (model.thread(waiter)?.state.tools ?? []).some(
      (tool) => tool.tool_name === "omfp_thread_wait" && tool.status === "running",
    ),
  );
  await a.client.call("thread.stop", { threadId: busy });
  const text = await answer(a, waiter, "results: ", before);
  expect(text).toContain('\\"status\\": \\"stopped\\"');
});

// spec: AGT-345
test("aborting a turn ends its omfp_thread_wait at once", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const busy = await newThread(a);
  await prompt(a, busy, JSON.stringify({ calls: [{ name: "omfp_card", args: { widget: "omfp:chat", wait: true } }] }));
  await until(a.client, "the busy thread's waiting card", (model) =>
    (model.thread(busy)?.state.tools ?? []).some(
      (tool) => tool.tool_name === "omfp_card" && tool.partial_result !== null,
    ),
  );
  await prompt(
    a,
    waiter,
    JSON.stringify({ calls: [{ name: "omfp_thread_wait", args: { threadId: busy, timeoutSeconds: 3600 } }] }),
  );
  await until(a.client, "the wait to start", (model) =>
    (model.thread(waiter)?.state.tools ?? []).some(
      (tool) => tool.tool_name === "omfp_thread_wait" && tool.status === "running",
    ),
  );
  await a.client.call("thread.abort", { threadId: waiter });
  // Well before the wait's hour: the abort ended it.
  await until(a.client, "the aborted wait", (model) => {
    const state = model.thread(waiter)?.state;
    const run = state?.tools.find((tool) => tool.tool_name === "omfp_thread_wait");
    return state?.settled === true && run?.status === "failed";
  });
});

// spec: AGT-345
test("omfp_thread_wait on a thread created without a prompt answers at once", async () => {
  const a = await started();
  const waiter = await newThread(a);
  const idle = await newThread(a);
  const [waited] = await callTools(a, waiter, [
    { name: "omfp_thread_wait", args: { threadId: idle, timeoutSeconds: 3600 } },
  ]);
  expect(JSON.parse(waited?.text ?? "")).toMatchObject({ threadId: idle, status: "done" });
});

// spec: AGT-343
test("an ask form made only of a booldeck's named cards is answered card by card", async () => {
  const a = await started();
  const thread = await newThread(a);
  const html = '<form><booldeck><card name="fix"><p>Fix this issue?</p></card></booldeck></form>';
  const before = await prompt(a, thread, JSON.stringify({ calls: [{ name: "ask", args: { html } }] }));
  await until(a.client, "the booldeck form", (model) => (model.thread(thread)?.state.interactions.length ?? 0) > 0);
  const interactionId = stateOf(a, thread).interactions[0]?.id ?? "";
  await a.client.call("interaction.respond", { threadId: thread, interactionId, response: { data: { fix: true } } });
  const text = await answer(a, thread, "results: ", before);
  expect(text).toContain('"isError":false');
  expect(text).toContain('\\"fix\\": true');
});

// spec: AGT-552
test("Pi previews, saves, inspects and steps back a layer by name without supplying workspace scope", async () => {
  const a = await started();
  const id = await newThread(a);
  const inspect = () => a.client.call("overlay.inspect", { workspaceId: a.workspaceId });
  const first = await inspect();
  const proposal = {
    expected: first.head,
    change: {
      kind: "apply",
      layer: { version: 1, panels: [{ id: "checks", title: "Checks", rows: [{ label: "Dune", value: "Ready" }] }] },
    },
  };
  const preview = await callTool(a, id, "overlay_preview", proposal);
  expect(preview.isError).toBe(false);
  expect(JSON.parse(preview.text)).toMatchObject({ head: first.head, changes: [{ kind: "panel", id: "checks" }] });
  expect(await inspect()).toEqual(first);
  const edit = await callTool(a, id, "overlay_edit", proposal);
  expect(edit.isError).toBe(false);
  const saved = await inspect();
  expect(saved.selected.actor).toEqual({ kind: "agent", threadId: id });
  expect(saved.document.panels).toEqual(proposal.change.layer.panels);
  const result = await callTool(a, id, "overlay_inspect", {});
  expect(JSON.parse(result.text)).toEqual(saved);
  const viaRpc = await callTool(a, id, "omfp_call", { method: "overlay.inspect" });
  expect(JSON.parse(viaRpc.text)).toEqual(saved);
  expect((await callTool(a, id, "overlay_edit", proposal)).isError).toBe(true);
  const inverse = { expected: saved.head, change: { kind: "revert", revision: saved.head } };
  const back = await callTool(a, id, "overlay_edit", inverse);
  expect(back.isError).toBe(false);
  expect((await inspect()).document).toEqual(first.document);
}, 30000);
