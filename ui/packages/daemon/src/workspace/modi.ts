/**
 * What `ctx.modi.define` takes (D-42, DMN-1860): a modus is a way of working — its own views and keys over every
 * workspace — which a window switches to without leaving its thread, workspace or data. Checked when declared, so a
 * mistake fails the init file with its reason instead of reaching the windows.
 */

import { isObject } from "@omfp/core";
import type { KeymapEntry, Modus } from "@omfp/protocol";
import { checkManifest, viewIds } from "../features/views/manifest.ts";

/** A key binding of a modus, as `ctx.keys.bind` takes it; `mode` is `normal` by default, command `""` unbinds. */
export type ModusBinding = Omit<KeymapEntry, "mode"> & { mode?: KeymapEntry["mode"] };

/** A modus as an init file writes it. */
export interface ModusSpec {
  title: string;
  /** What it is for, shown and searched in the palette. */
  description?: string;
  /** Its views by id, `{ title, layout }` as `ctx.views.define` takes them. The first is where the modus opens. */
  views?: Record<string, { title: string; layout: unknown }>;
  keys?: readonly ModusBinding[];
}

/** Part of a command id, an address and a view's id: nothing that needs quoting in any of them. */
const ID = /^[a-z0-9][a-z0-9-]*$/;
/** The window without a modus. */
const GENERAL = "general";
const FIELDS = ["title", "description", "views", "keys"];
const MODES: readonly string[] = ["normal", "threads", "view", "insert", "cmdline"] satisfies KeymapEntry["mode"][];

/** The modus `id` declared as `spec`, plain data by now; throws a `TypeError` saying what is wrong. */
export function checkModus(id: string, spec: unknown): Modus {
  const wrong = (reason: string) => new TypeError(`modi.define(${id}): ${reason}`);
  if (typeof id !== "string" || !ID.test(id)) {
    throw wrong("the id must be lowercase letters, digits and `-`, since it is part of a command's name");
  }
  if (id === GENERAL) throw wrong("`general` is the window without a modus, choose another id");
  if (!isObject(spec)) throw wrong("expected { title, description?, views?, keys? }");
  const unknown = Object.keys(spec).find((key) => !FIELDS.includes(key));
  if (unknown !== undefined) throw wrong(`unknown field \`${unknown}\`, expected ${FIELDS.join(", ")}`);
  const { title, description, views = {}, keys = [] } = spec;
  if (typeof title !== "string" || title.trim() === "") throw wrong("`title` must be a text, the palette shows it");
  if (description !== undefined && typeof description !== "string") throw wrong("`description` must be a text");
  if (!isObject(views)) throw wrong("`views` must be views by id: { overview: { title, layout } }");
  const ids = viewIds(views);
  if (ids.length > 0) {
    const refused = checkManifest({ views });
    if (refused !== undefined) throw wrong(refused);
  }
  if (!Array.isArray(keys)) throw wrong("`keys` must be a list of { keys, command, args?, mode? }");
  return {
    id,
    title,
    ...(description === undefined ? {} : { description }),
    views: ids.map((view) => {
      // `checkManifest` checked the shape.
      const { title: name, layout } = views[view] as { title?: unknown; layout: unknown };
      return { id: view, title: typeof name === "string" ? name : view, layout };
    }),
    keymap: keys.map((entry: unknown): KeymapEntry => {
      if (!isObject(entry)) throw wrong("each of `keys` must be { keys, command, args?, mode? }");
      const { keys: chord, command, args, mode = "normal" } = entry;
      const known = typeof mode === "string" && MODES.includes(mode);
      const listed = args === undefined || (Array.isArray(args) && args.every((arg) => typeof arg === "string"));
      if (typeof chord !== "string" || typeof command !== "string" || !known || !listed) {
        throw wrong(`the binding ${JSON.stringify(entry)} must be { keys, command, args?, mode? } of a known mode`);
      }
      return {
        mode: mode as KeymapEntry["mode"],
        keys: chord,
        command,
        ...(args === undefined ? {} : { args: args as string[] }),
      };
    }),
  };
}
