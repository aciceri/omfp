/** Named workspace palette tools for Pi and the native MCP catalog (AGT-550).
 * The schema guides the model. The protocol decoder owns the request and the kernel verifies the caller's workspace.
 */
import { decode, isObject } from "@omfp/core";
import { type PaletteEditParams, PaletteEditRequest, type PaletteListParams, PaletteListRequest } from "@omfp/protocol";
import { Type } from "typebox";
import { RpcFailure } from "../rpc.ts";

const exact = { additionalProperties: false };
const id = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$" });
const command = Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$" });
const shortcut = Type.Object(
  {
    mode: Type.Union([Type.Literal("normal"), Type.Literal("view"), Type.Literal("threads"), Type.Literal("insert")]),
    keys: Type.String({
      minLength: 1,
      maxLength: 100,
      description:
        "One to four space-separated keys, e.g. Space z f. Insert accepts a single Ctrl or Meta chord or function key. Escape and editing keys are protected.",
    }),
    replaces: Type.Optional(
      Type.String({
        maxLength: 128,
        description:
          "Only to deliberately replace this exact command's current shortcut. Never replaces a longer or shorter sequence.",
      }),
    ),
  },
  exact,
);
const action = Type.Object(
  {
    id,
    title: Type.String({ minLength: 1, maxLength: 96 }),
    command,
    args: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 12 })),
    keywords: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 48 }), { maxItems: 12 })),
    pinned: Type.Optional(Type.Boolean()),
    shortcuts: Type.Optional(Type.Array(shortcut, { maxItems: 6 })),
  },
  exact,
);

export const paletteTools = [
  {
    name: "palette_list",
    description:
      "List this workspace's saved palette actions, revision and undo state. When a compatible window is connected, also discover command IDs, aliases and current keys. Search window commands by query and page by offset (40 per page). No window means availability is unknown.",
    parameters: Type.Object(
      {
        query: Type.Optional(Type.String({ maxLength: 128 })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 512 })),
      },
      exact,
    ),
  },
  {
    name: "palette_edit",
    description:
      "Change this workspace's command palette and shortcuts. First use palette_list. Put a whole preset, using an exact window command ID and literal arguments. Reuse an action ID to rebind it. Choose free keys unless the user requests a replacement. Remove by action ID, undo the last change or reset all custom actions. Never save secrets. Does not run the action. List again to verify window bindings or resolve conflicts.",
    parameters: Type.Object(
      {
        expected: Type.String({ description: "Exact revision from the latest palette_list in this workspace." }),
        change: Type.Union([
          Type.Object({ kind: Type.Literal("put"), action }, exact),
          Type.Object({ kind: Type.Literal("remove"), id }, exact),
          Type.Object({ kind: Type.Literal("reset") }, exact),
          Type.Object({ kind: Type.Literal("undo") }, exact),
        ]),
      },
      exact,
    ),
  },
] as const;
export type PaletteTool = (typeof paletteTools)[number]["name"];
export function isPaletteTool(name: string): name is PaletteTool {
  return paletteTools.some((tool) => tool.name === name);
}

type Operation =
  | { readonly method: "palette.list"; readonly params: PaletteListParams }
  | { readonly method: "palette.edit"; readonly params: PaletteEditParams };
export type InvokePalette = (request: Operation) => Promise<unknown>;

export function paletteRequest(name: PaletteTool, args: unknown, workspaceId: string): Operation {
  if (isObject(args) && !Object.hasOwn(args, "workspaceId")) {
    const raw = { ...args, workspaceId };
    if (name === "palette_list") {
      const params = decode.decodeOrUndefined(PaletteListRequest, raw);
      if (params) return Object.freeze({ method: "palette.list", params });
    } else {
      const params = decode.decodeOrUndefined(PaletteEditRequest, raw);
      if (params) return Object.freeze({ method: "palette.edit", params });
    }
  }
  throw new RpcFailure(
    "bad_request",
    "This tool needs valid palette arguments without a workspace ID. Nothing changed. Check the tool schema and read palette_list in this workspace.",
  );
}
