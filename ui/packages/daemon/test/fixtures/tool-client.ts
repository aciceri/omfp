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
