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
 *   child threads. The other tools refuse it;
 * - `job://<id-or-name>` (`read` only): a background job of the thread's agent, its status then its output
 *   (`features/jobs/job-uri.ts`), paged like `omfp://`; `job://` alone lists the thread's jobs. Reading it leaves its
 *   end on its way to the agent. The other tools (`grep` included) refuse it;
 * - `<scheme>://…` (`read` only) of a scheme the workspace's init files declare (`ctx.agents.uri`: `https://`,
 *   `pr://`, …), read when the session starts (`tools.declared`, with the declared tools) and listed in `read`'s
 *   description: the kernel reads it in the workspace's host (`agents.read`), paged like `omfp://`; an aborted call
 *   cancels it there (`agents.read_cancel`). The other tools refuse it.
 * - `<file>[:<selector>]` (`read` only) of a file whose name ends with an extension a file reader of the workspace
 *   declares (`ctx.agents.reader`, `readers.ts`): the kernel reads it with the reader in the workspace's host
 *   (`agents.read_file`), paged like `omfp://` unless the reader paged it itself; an aborted call cancels it there.
 *   `read` takes `raw: true` then, for pi's own read of the file.
 *
 * Every other path is pi's built-in behavior.
 */

import { type Dirent, mkdirSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  type AgentToolResult,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ReadToolDetails,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TObject, type TSchema, Type } from "typebox";
import type { FileText } from "../../contracts.ts";
import {
  AgentMethods,
  JOB_SCHEME,
  type ReadFile,
  THREAD_SCHEME,
  type UriContent,
} from "../../features/agents/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { declaredOfWorkspace } from "./declared-tools.ts";
import { previewingEdit } from "./edit-preview.ts";
import { FileReaders, type ReaderTarget } from "./readers.ts";
import { errorText, textResult } from "./tools/common.ts";

export const LOCAL_SCHEME = "local://";
export const OMFP_SCHEME = "omfp://";

/** Lines an `omfp://`, `thread://` or `job://` read returns without `limit`. */
const PAGE_LINES = 2000;

/** The thread's shared artifacts folder (its topmost parent's for a child). */
export function localDir(host: ThreadHostContext): string {
  return host.init.localDir;
}

/** `<scheme>://…`: the scheme. */
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//;

/**
 * `definition` with its `path` argument's `local://` URLs mapped into the thread's folder (made on first use) and
 * `omfp://`, `thread://` and `job://` URLs and those of declared schemes (`declared`) refused (`read` answers them
 * before this).
 */
function withLocal<P extends TSchema, D>(
  host: ThreadHostContext,
  definition: ToolDefinition<P, D>,
  note: string,
  declared: (path: string) => boolean,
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
      if (typeof path === "string" && path.startsWith(JOB_SCHEME)) {
        return Promise.reject(new Error(`${path} is a background job's read-only output: read it with read`));
      }
      if (typeof path === "string" && declared(path)) {
        return Promise.reject(new Error(`${path} is read-only: read it with read`));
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

/**
 * Calls the kernel's `method` for the `read` call `toolCallId`; `signal` aborted cancels a declared scheme's or
 * reader's read there.
 */
async function callRead(
  host: ThreadHostContext,
  method: string,
  params: unknown,
  toolCallId: string,
  signal: AbortSignal | undefined,
): Promise<FileText | UriContent> {
  const cancel = () => {
    // Best effort: a kernel that cannot take it has no read left to cancel.
    host.callKernel(AgentMethods.readCancel, { toolCallId }).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return (await host.callKernel(method, params)) as FileText | UriContent;
  } catch (error) {
    throw new Error(errorText(error));
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

/** `text` from line `offset` (1-based), `limit` lines (`PAGE_LINES` without), with how to read on. */
function page(text: string, offset: number | undefined, limit: number | undefined): string {
  const lines = text.split("\n");
  const start = Math.max(1, offset ?? 1);
  const end = Math.min(lines.length, start - 1 + (limit ?? PAGE_LINES));
  const shown = lines.slice(start - 1, end).join("\n");
  return end < lines.length
    ? `${shown}\n\n[lines ${start}-${end} of ${lines.length}; read on with offset ${end + 1}]`
    : shown;
}

/** Reads `omfp://…`, `thread://…`, `job://…` or a declared scheme's URI from the kernel, paged by lines. */
async function readKernel(
  host: ThreadHostContext,
  uri: string,
  offset: number | undefined,
  limit: number | undefined,
  toolCallId: string,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const content = await callRead(host, AgentMethods.read, { uri, toolCallId }, toolCallId, signal);
  return textResult(page(content.text, offset, limit), undefined);
}

/** Reads a file with its reader through the kernel, paged by lines unless the reader paged it itself. */
async function readFile(
  host: ThreadHostContext,
  target: ReaderTarget,
  offset: number | undefined,
  limit: number | undefined,
  toolCallId: string,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const params: ReadFile = {
    ...target,
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
    toolCallId,
  };
  const content = await callRead(host, AgentMethods.readFile, params, toolCallId, signal);
  const paged = "paged" in content && content.paged;
  return textResult(paged ? content.text : page(content.text, offset, limit), undefined);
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

/** The schemes `read` takes besides pi's paths, as its description tells them. */
const READ_NOTE =
  `${LOCAL_NOTE} \`local://\` alone lists it. \`omfp://…\` reads omfp's docs and references: start at omfp://docs. ` +
  "`thread://<id>` reads a thread's transcript (`thread://` alone lists this thread's child threads). " +
  "`job://<id-or-name>` reads one of your background jobs, status and output (`job://` alone lists them).";

/** `READ_NOTE` with the workspace's declared schemes and file readers. */
function readNote(schemes: ReadonlyMap<string, string>, readers: FileReaders): string {
  const lines = [...schemes].map(([scheme, description]) => `- \`${scheme}://\`: ${description}`);
  const declared =
    schemes.size === 0
      ? READ_NOTE
      : `${READ_NOTE}\n\nThis workspace's URI schemes, read-only and paged like omfp://:\n${lines.join("\n")}`;
  return readers.size === 0 ? declared : `${declared}\n\n${readers.note()}`;
}

/** `read`'s parameters with `raw`, once the workspace has file readers. */
function withRaw<P extends TObject>(parameters: P): P {
  const raw = Type.Optional(
    Type.Boolean({ description: "Read the file itself as plain text, not through this workspace's file reader" }),
  );
  // `raw` is optional, so the schema still takes every value of `P`; `execute` reads `raw` itself.
  const widened: TSchema = Type.Object({ ...parameters.properties, raw });
  return widened as P;
}

export const uris: ThreadFeature = {
  name: "uris",
  extension(pi, host) {
    const cwd = host.init.cwd;
    /** The workspace's declared schemes and their descriptions, read when the session starts. */
    const schemes = new Map<string, string>();
    /** The workspace's file readers, read when the session starts. */
    let readers = new FileReaders();
    const declared = (path: string) => {
      const scheme = SCHEME.exec(path)?.[1];
      return scheme !== undefined && schemes.has(scheme);
    };
    const registerRead = () => {
      const read = withLocal(host, createReadToolDefinition(cwd), readNote(schemes, readers), declared);
      pi.registerTool({
        ...read,
        parameters: readers.size === 0 ? read.parameters : withRaw(read.parameters),
        execute(toolCallId, given, signal, onUpdate, ctx) {
          const { raw, ...params } = given as typeof given & { raw?: boolean };
          const path = params.path;
          if (
            path.startsWith(OMFP_SCHEME) ||
            path.startsWith(THREAD_SCHEME) ||
            path.startsWith(JOB_SCHEME) ||
            declared(path)
          ) {
            return readKernel(host, path, params.offset, params.limit, toolCallId, signal);
          }
          if (params.path === LOCAL_SCHEME) return Promise.resolve(listLocal(host));
          const target = raw === true ? undefined : readers.match(path, cwd, localDir(host));
          if (target !== undefined) return readFile(host, target, params.offset, params.limit, toolCallId, signal);
          return read.execute(toolCallId, params, signal, onUpdate, ctx);
        },
      });
    };
    registerRead();
    pi.on("session_start", async () => {
      const { uris: declaredUris, readers: declaredReaders } = await declaredOfWorkspace(host);
      schemes.clear();
      for (const { scheme, description } of declaredUris) schemes.set(scheme, description);
      readers = new FileReaders(declaredReaders);
      if (schemes.size > 0 || readers.size > 0) registerRead();
    });
    pi.registerTool(withLocal(host, createWriteToolDefinition(cwd), LOCAL_NOTE, declared));
    pi.registerTool(withLocal(host, previewingEdit(cwd), LOCAL_NOTE, declared));
    pi.registerTool(withLocal(host, createGrepToolDefinition(cwd), SEARCH_NOTE, declared));
    pi.registerTool(withLocal(host, createFindToolDefinition(cwd), SEARCH_NOTE, declared));
    pi.registerTool(withLocal(host, createLsToolDefinition(cwd), SEARCH_NOTE, declared));
  },
};
