/**
 * Internal URLs of a thread's file tools (DMN-1020, AGT-410): pi's `read`, `write` and `edit`, and its search tools
 * `grep`, `find` and `ls`, registered again under their own names around pi's own definitions (an extension tool
 * replaces the built-in of the same name), so they also take
 *
 * - `local://<name>`: the thread's shared artifacts folder, `<sessionDir>/local/` (a child's is its topmost parent's,
 *   AGT-422: plans, notes, reports the agent and its subagents hand each other), read, written and searched like
 *   files (`local://` alone lists it with `read`);
 * - `omfp://…` (`read` only): omfp's docs, the method catalogue and the built-in widgets' sources, which the kernel
 *   serves (`agents.read`, `features/agents/uris.ts`); `offset` (1-based line) and `limit` (lines) page through them.
 *   The other tools refuse it;
 * - `thread://<id>` (`read` only, AGT-430): a thread's transcript as text, which the kernel renders without starting
 *   the thread's host (`features/agents/thread-uri.ts`), paged like `omfp://`; `thread://` alone lists the thread's
 *   child threads. The other tools refuse it.
 *
 * Every other path is pi's built-in behavior.
 */

import { type Dirent, mkdirSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  type AgentToolResult,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ReadToolDetails,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { AgentMethods, THREAD_SCHEME, type UriContent } from "../../features/agents/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { errorText, textResult } from "./tools/common.ts";

export const LOCAL_SCHEME = "local://";
export const OMFP_SCHEME = "omfp://";

/** Lines an `omfp://` or `thread://` read returns without `limit`. */
const PAGE_LINES = 2000;

/** The thread's shared artifacts folder (its topmost parent's for a child). */
export function localDir(host: ThreadHostContext): string {
  return host.init.localDir;
}

/**
 * `definition` with its `path` argument's `local://` URLs mapped into the thread's folder (made on first use) and
 * `omfp://` and `thread://` URLs refused (`read` answers them before this).
 */
function withLocal<P extends TSchema, D>(
  host: ThreadHostContext,
  definition: ToolDefinition<P, D>,
  note: string,
): ToolDefinition<P, D> {
  return {
    ...definition,
    description: `${definition.description}\n\n${note}`,
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const path = typeof params === "object" && params !== null && "path" in params ? params.path : undefined;
      if (typeof path === "string" && path.startsWith(OMFP_SCHEME)) {
        return Promise.reject(new Error(`${path} is omfp's read-only docs: read it with read`));
      }
      if (typeof path === "string" && path.startsWith(THREAD_SCHEME)) {
        return Promise.reject(new Error(`${path} is a thread's read-only transcript: read it with read`));
      }
      if (typeof path !== "string" || !path.startsWith(LOCAL_SCHEME)) {
        return definition.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const root = localDir(host);
      const file = resolve(root, path.slice(LOCAL_SCHEME.length));
      if (file !== root && !file.startsWith(root + sep)) {
        return Promise.reject(new Error(`${path} leaves the thread's local:// folder`));
      }
      mkdirSync(root, { recursive: true });
      return definition.execute(toolCallId, { ...params, path: file }, signal, onUpdate, ctx);
    },
  };
}

/** Reads `omfp://…` or `thread://…` from the kernel, `offset`/`limit` applied by lines. */
async function readKernel(
  host: ThreadHostContext,
  uri: string,
  offset: number | undefined,
  limit: number | undefined,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  let content: UriContent;
  try {
    content = (await host.callKernel(AgentMethods.read, { uri })) as UriContent;
  } catch (error) {
    throw new Error(errorText(error));
  }
  const lines = content.text.split("\n");
  const start = Math.max(1, offset ?? 1);
  const end = Math.min(lines.length, start - 1 + (limit ?? PAGE_LINES));
  const page = lines.slice(start - 1, end).join("\n");
  const more =
    end < lines.length ? `\n\n[lines ${start}-${end} of ${lines.length}; read on with offset ${end + 1}]` : "";
  return textResult(page + more, undefined);
}

/** Lists the thread's `local://` folder. */
function listLocal(host: ThreadHostContext): AgentToolResult<ReadToolDetails | undefined> {
  const root = localDir(host);
  mkdirSync(root, { recursive: true });
  const entries: Dirent[] = readdirSync(root, { recursive: true, withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => `${LOCAL_SCHEME}${relative(root, join(entry.parentPath, entry.name))}`)
    .sort();
  return textResult(names.length === 0 ? "local:// is empty." : names.join("\n"), undefined);
}

const LOCAL_NOTE =
  "`local://<name>` is this thread's shared artifacts folder (plans, notes, reports to hand subagents or keep for " +
  "later), kept with the session of the thread (of its topmost parent, for a subagent's thread).";

/** What the search tools add to pi's descriptions: their `path` may be `local://`. */
const SEARCH_NOTE = "`path` may be `local://`, this thread's shared artifacts folder.";

export const uris: ThreadFeature = {
  name: "uris",
  extension(pi, host) {
    const cwd = host.init.cwd;
    const read = withLocal(
      host,
      createReadToolDefinition(cwd),
      `${LOCAL_NOTE} \`local://\` alone lists it. \`omfp://…\` reads omfp's docs and references: start at omfp://docs. ` +
        "`thread://<id>` reads a thread's transcript (`thread://` alone lists this thread's child threads).",
    );
    pi.registerTool({
      ...read,
      execute(toolCallId, params, signal, onUpdate, ctx) {
        if (params.path.startsWith(OMFP_SCHEME) || params.path.startsWith(THREAD_SCHEME)) {
          return readKernel(host, params.path, params.offset, params.limit);
        }
        if (params.path === LOCAL_SCHEME) return Promise.resolve(listLocal(host));
        return read.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
    pi.registerTool(withLocal(host, createWriteToolDefinition(cwd), LOCAL_NOTE));
    pi.registerTool(withLocal(host, createEditToolDefinition(cwd), LOCAL_NOTE));
    pi.registerTool(withLocal(host, createGrepToolDefinition(cwd), SEARCH_NOTE));
    pi.registerTool(withLocal(host, createFindToolDefinition(cwd), SEARCH_NOTE));
    pi.registerTool(withLocal(host, createLsToolDefinition(cwd), SEARCH_NOTE));
  },
};
