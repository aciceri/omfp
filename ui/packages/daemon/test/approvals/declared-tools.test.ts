// Approvals of the workspace's declared tools and of code-running tools, through the whole daemon (pi sessions on the
// scripted model of `../agents/faux-tools.ts`, a real workspace host): in `always-ask` a declared tool marked
// `readOnly` runs unasked while another asks, `tool/before` hooks apply to them, and the question before an
// `omfp_eval` shows its code.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Agents, agents, answer, callTool, newThread, prompt, stateOf } from "../agents/support.ts";
import { until } from "../kernel/support.ts";

const INIT = `
export default (ctx) => {
  ctx.agents.tool({
    name: "look",
    description: "Changes nothing.",
    parameters: { type: "object", properties: {} },
    readOnly: true,
    run: () => ({ content: [{ type: "text", text: "looked" }] }),
  });
  ctx.agents.tool({
    name: "touch",
    description: "Changes something.",
    parameters: { type: "object", properties: { deny: { type: "boolean" } } },
    run: () => ({ content: [{ type: "text", text: "touched" }] }),
  });
  ctx.agents.tool({
    name: "pick",
    description: "Peeks or pokes.",
    parameters: { type: "object", properties: { mode: { type: "string" } } },
    readOnly: ({ mode }) => mode === "peek",
    run: ({ mode }) => ({ content: [{ type: "text", text: mode }] }),
  });
  ctx.on("tool/before", (call) => (call.tool === "touch" && call.args.deny ? "deny" : undefined));
};
`;

let a: Agents;

beforeAll(async () => {
  a = await agents({ ".omfp/init.ts": INIT });
}, 30_000);

afterAll(async () => {
  await a.cleanup();
});

/** Has the model call `name` with `args`, denies the question it asks, and answers the question's JSON. */
async function deniedQuestion(thread: string, name: string, args: object): Promise<string> {
  const before = await prompt(a, thread, JSON.stringify({ calls: [{ name, args }] }));
  let asked: { id: string } | undefined;
  await until(a.client, `the question before ${name}`, (model) => {
    asked = model.thread(thread)?.state.interactions[0];
    return asked !== undefined;
  });
  await a.client.call("interaction.respond", {
    threadId: thread,
    interactionId: asked?.id ?? "",
    response: { confirmed: false },
  });
  expect(await answer(a, thread, "results: ", before)).toContain("Denied: the user did not allow this tool call.");
  return JSON.stringify(asked);
}

// spec: AGT-416, DMN-953
test("in always-ask a read-only declared tool runs unasked, another asks; tool/before hooks apply", async () => {
  const thread = await newThread(a);
  expect(await callTool(a, thread, "touch", { deny: true })).toMatchObject({
    isError: true,
    text: expect.stringContaining("Denied: the workspace's tool/before hook refused it"),
  });
  await a.client.call("threads.update", { threadId: thread, approvalMode: "always-ask" });
  expect(await callTool(a, thread, "look", {})).toEqual({ name: "look", isError: false, text: "looked" });
  expect(stateOf(a, thread).interactions).toEqual([]);
  expect(await deniedQuestion(thread, "touch", {})).toContain("touch");
});

// spec: DMN-1214, AGT-416
test("in always-ask a call its tool's readOnly function calls read-only runs unasked; another call asks", async () => {
  const thread = await newThread(a);
  await a.client.call("threads.update", { threadId: thread, approvalMode: "always-ask" });
  expect(await callTool(a, thread, "pick", { mode: "peek" })).toEqual({ name: "pick", isError: false, text: "peek" });
  expect(stateOf(a, thread).interactions).toEqual([]);
  expect(await deniedQuestion(thread, "pick", { mode: "poke" })).toContain("pick");
});

// spec: DMN-953
test("the question before an omfp_eval shows its code", async () => {
  const thread = await newThread(a);
  await a.client.call("threads.update", { threadId: thread, approvalMode: "always-ask" });
  expect(await deniedQuestion(thread, "omfp_eval", { code: "return 6 * 7;" })).toContain("omfp_eval: return 6 * 7;");
});
