/** The small stable MCP surface. Workspace tools behind it can change at any time (DMN-1737). */
import { isObject } from "@omfp/core";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { RpcFailure } from "../rpc.ts";

const activation = Type.String({
  pattern: "^[a-f0-9-]{36}$",
  description: "The current activation returned by omfp_catalog.",
});
const name = Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" });
const catalog = Type.Object({}, { additionalProperties: false });
const call = Type.Object(
  { activation, name, args: Type.Object({}, { additionalProperties: true }) },
  { additionalProperties: false },
);
const install = Type.Object(
  {
    activation,
    name,
    mode: Type.Optional(Type.Union([Type.Literal("staged"), Type.Literal("live")])),
    code: Type.String({ minLength: 1, maxLength: 65536 }),
  },
  { additionalProperties: false },
);
export const tools = [
  {
    name: "omfp_catalog",
    description:
      "Read the current activation and workspace tools. Use palette_list and palette_edit for commands and shortcuts. For persistent panels, grouped edits and history, call overlay_inspect, overlay_preview and overlay_edit through omfp_call. Read again after any plugin edit or stale activation.",
    inputSchema: catalog,
  },
  {
    name: "omfp_call",
    description: "Run a workspace tool by name under the current activation, with its declared arguments.",
    inputSchema: call,
  },
  {
    name: "omfp_eval",
    description:
      "Replace a named local TypeScript plugin. Default staged mode prepares ctx.methods.define, ctx.agents.tool, ctx.widgets.define and ctx.views.define together. Use ctx.call inside published callbacks. For effectful setup on a trusted full profile only, explicit live mode uses an independent name and has no rollback. Read omfp_catalog after activation.",
    inputSchema: install,
  },
] as const;
export type Invocation =
  | { readonly name: "omfp_catalog" }
  | { readonly name: "omfp_call"; readonly input: Readonly<Static<typeof call>> }
  | { readonly name: "omfp_eval"; readonly input: Readonly<Static<typeof install>> };

export function invocation(raw: unknown): Invocation {
  if (isObject(raw)) {
    const { name, arguments: args = {} } = raw;
    if (name === "omfp_catalog" && Check(catalog, args)) return { name };
    if (name === "omfp_call" && Check(call, args)) return { name, input: args };
    if (name === "omfp_eval" && Check(install, args)) return { name, input: args };
  }
  throw new RpcFailure(
    "bad_request",
    "This tool needs its declared arguments. Nothing ran. Read the current catalog and try again.",
  );
}
