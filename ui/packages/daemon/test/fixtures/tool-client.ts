// The scripted CLIs exercise the same stdio helper as the installed agents (DMN-1738).
import { decode, isObject } from "@omfp/core";
import { requests } from "../../src/native/requests.ts";

const peer = decode.struct({
  command: decode.str,
  args: decode.arrayOf(decode.str),
  env: decode.struct({ OMFP_TOOL_SOCKET: decode.str, OMFP_TOOL_KEY: decode.str }),
});
export async function connectTools(config: unknown) {
  if (!isObject(config) || !config.omfp) return;
  const { command, args, env } = peer(config.omfp);
  const rpc = requests({ command: [command, ...args], cwd: process.cwd(), env }, () => {}, "jsonrpc");
  await rpc.ask("tools/list", {});
  async function call(name: string, args: unknown) {
    const result = await rpc.ask("tools/call", { name, arguments: args });
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    if (!isObject(first) || typeof first.text !== "string") throw new Error("Missing tool result");
    return result.isError ? "declined" : first.text;
  }
  const current = async () =>
    decode.struct({ activation: decode.str })(JSON.parse(await call("omfp_catalog", {}))).activation;
  return {
    close: rpc.close,
    async invoke(text: string) {
      const activation = await current();
      if (text === "overlay") {
        const catalog = decode.struct({ tools: decode.arrayOf(decode.struct({ name: decode.str })) })(
          JSON.parse(await call("omfp_catalog", {})),
        );
        for (const name of ["overlay_inspect", "overlay_preview", "overlay_edit"])
          if (catalog.tools.filter((tool) => tool.name === name).length !== 1) return `missing ${name}`;
        const send = (name: string, args: unknown, active = activation) =>
          call("omfp_call", { activation: active, name, args });
        const query = await send("overlay_inspect", {});
        if (query === "declined") return query;
        const { head } = decode.struct({ head: decode.str })(JSON.parse(query));
        const entry = {
          expected: head,
          summary: "Track the queue",
          change: {
            kind: "apply",
            layer: { version: 1, panels: [{ id: "queue", title: "Queue", rows: [{ label: "Ready", value: "3" }] }] },
          },
        };
        if ((await send("overlay_preview", entry)) === "declined") return "no preview";
        if ((await send("overlay_edit", entry, "00000000-0000-0000-0000-000000000000")) !== "declined")
          return "accepted old activation";
        if ((await send("overlay_edit", { ...entry, workspaceId: "different" })) !== "declined")
          return "accepted scope";
        if ((await send("overlay_edit", entry)) === "declined") return "not saved";
        if ((await send("overlay_edit", entry)) !== "declined") return "accepted stale revision";
        return "panel saved";
      }
      if (text === "palette") {
        const catalog = decode.struct({
          tools: decode.arrayOf(
            decode.struct({ name: decode.str, description: decode.str, parameters: decode.object }),
          ),
        })(JSON.parse(await call("omfp_catalog", {})));
        for (const name of ["palette_list", "palette_edit"]) {
          if (catalog.tools.filter((t) => t.name === name).length !== 1) return `missing ${name}`;
        }
        const send = (name: string, args: unknown, active = activation) =>
          call("omfp_call", { activation: active, name, args });
        const list = await send("palette_list", { query: "view" });
        if (list === "declined") return list;
        const { revision: expected } = decode.struct({ revision: decode.str })(JSON.parse(list));
        const edit = {
          expected,
          change: {
            kind: "put",
            action: {
              id: "focus",
              title: "Focus view",
              command: "view.focus",
              shortcuts: [{ mode: "normal", keys: "Space z f" }],
            },
          },
        };
        if ((await send("palette_edit", edit, "00000000-0000-0000-0000-000000000000")) !== "declined")
          return "old activation accepted";
        if ((await send("palette_edit", { ...edit, workspaceId: "different" })) !== "declined") return "scope accepted";
        if ((await send("palette_edit", edit)) === "declined") return "declined";
        if ((await send("palette_edit", edit)) !== "declined") return "old revision accepted";
        return "palette edited";
      }
      if (text === "delegate" || text === "nested") {
        const tasks =
          text === "delegate"
            ? [
                { id: "writer", goal: "tool:nested", on: "Work" },
                { id: "panel", goal: "swarm worker", on: "pi" },
              ]
            : [{ id: "writer-review", goal: "review", on: "Home" }];
        const run = (args: unknown) => call("omfp_call", { activation, name: "task", args });
        if ((await run({ tasks: [{ id: "cross", goal: "skip", on: "foreign" }] })) !== "declined")
          throw new Error("An unselected account was used.");
        const first = await run({ tasks });
        if (first === "declined" || (await run({ tasks })) !== first)
          throw new Error("A repeated delegation lost its receipt.");
        const wait = await call("omfp_call", { activation, name: "task_wait", args: {} });
        if (!wait.includes("end your turn")) throw new Error("The agent could not yield its slot.");
        return first;
      }
      if (text === "review") return call("omfp_call", { activation, name: "review", args: { value: "tested" } });
      if (text === "edit") {
        const code = `ctx.methods.define("board",()=> "ready");
      ctx.agents.tool({name:"review",description:"Review",parameters:{type:"object",properties:{value:{type:"string"}},required:["value"]},
      run:({value},call)=>({content:[{type:"text",text:value+" for "+call.threadId}]})});
      return "installed";`;
        if ((await call("omfp_eval", { activation, name: "review_board", code })) === "declined") return "declined";
        if ((await call("omfp_call", { activation, name: "review", args: { value: "stale" } })) !== "declined")
          throw new Error("An old activation ran");
        return call("omfp_call", { activation: await current(), name: "review", args: { value: "fresh" } });
      }
      return call("omfp_eval", { activation, name: "review_board", code: text });
    },
  };
}
