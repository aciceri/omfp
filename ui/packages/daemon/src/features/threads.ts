/**
 * Threads: the `thread/<id>` topics (hydrated from the thread's session file before its host ever ran; their images
 * served by reference under `<imageBase>/<threadId>/<sha256>`, DMN-1697, `kernel/thread-images.ts`) and the methods
 * `threads.create` (in an existing workspace, or a new one made as `workspaces.create` makes it, DMN-930, with an
 * optional title and first message: text and/or images), `thread.prompt` (text and/or images; a `!command` runs as the
 * user's bash in the session instead, `!!command` out of the model's context), `thread.state` (starts the thread's
 * host; with the session's model and thinking level) and `thread.stop`. A thread whose host cannot start for its first
 * prompt is not created, nor is the workspace made for it; any other failure of the first prompt keeps it and answers
 * the error with `details.threadId` (DMN-211). Every message the host admits goes through `admitMessage` (other
 * features sending messages to threads call it too): the first names an untitled thread (DMN-1070), each may
 * ask for a generated title (`titles.ts`), continues an interrupted turn (DMN-373), and the user's enter the prompt
 * history (DMN-218). Features hear the prompts started this way, with their `promptId`, through `onPromptAccepted`
 * (`omfp_thread_wait`, AGT-345).
 *
 * An agent's `threads.create` may make the new thread a child of its own (`parentThreadId`, AGT-420): in the parent's
 * workspace, one level deeper, at most `agents.maxDepth` levels down (`checkChildDepth`), read-only unless asked
 * otherwise. What a window sends a read-only child is refused, and every other message a window sends a thread is
 * heard by `onWindowMessage` listeners (`checkSender`, AGT-421, AGT-425).
 *
 * `threads.create { ephemeral: true }` makes a disposable thread, deleted once its run settled (`ephemeral.ts`).
 *
 * `threads.create { tools }` limits the thread's agent to the tools named (AGT-500, checked by `threadTools`), stored
 * with the thread; a thread whose list lacks `bash` takes a `!command` as a message (AGT-505, `userBashAllowed`).
 *
 * The other thread methods: `threads/manage.ts` (list, update, archive, delete, reorder, fork), `threads/agent.ts`
 * (steer, follow-up, abort, compact, tree, navigate, label, bash, commands, session, restart, resume) and
 * `threads/interrupted.ts` (turns a daemon stop or a crash interrupted).
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { activity, decode, type ThreadState } from "@omfp/core";
import type { PromptResult, ThreadSummary, ThreadsStopped } from "@omfp/protocol";
import { Image, type Said, type Taken } from "../agent/conversation.ts";
import { type ChatSnapshot, chatHandoff, chatRecord } from "../handoff/chat.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { Params, ProtocolError, toErrorBody } from "../kernel/errors.ts";
import type { ThreadRuntime } from "../kernel/threads.ts";
import type { WorkspaceRuntime } from "../kernel/workspaces.ts";
import { planReading, selectSpawnHarness } from "../native/frontier.ts";
import { NativeModels } from "../native/models.ts";
import { machine } from "../native/profiles.ts";
import { checkToolList } from "../pi/tool-names.ts";
import { RpcFailure } from "../rpc.ts";
import { DEFAULT_MAX_DEPTH } from "../workspace/settings.ts";
import { approvalMode, rememberApprovalMode } from "./approvals.ts";
import {
  copyStoredChoice,
  createdChoice,
  creationAgents,
  installChoices,
  rememberCreatedChoice,
  rememberWorkspaceChoice,
  savedChoice,
  storedChoice,
} from "./auth/models.ts";
import { installHarnesses } from "./harnesses.ts";
import { recordPrompt } from "./history.ts";
import { installAgentMethods } from "./threads/agent.ts";
import { clearInterrupted, installInterruptions } from "./threads/interrupted.ts";
import { callingThread, installManagement, optionalApprovalMode } from "./threads/manage.ts";
import { considerTitle } from "./titles.ts";
import { createWorkspace } from "./workspaces.ts";

/** Words and characters of a first message that make a thread's placeholder title (DMN-1070). */
const PLACEHOLDER_WORDS = 6;
const PLACEHOLDER_CHARS = 48;

type PromptListener = (thread: ThreadRuntime, accepted: Taken) => void;

/** The listeners of {@link onPromptAccepted}, per kernel. */
const promptListeners = new WeakMap<KernelContext, Set<PromptListener>>();

/**
 * Calls `listener` with every prompt a thread's host accepted through `thread.prompt`, `threads.create`'s first
 * message or `thread.resume`, with the `promptId` answered and whether pi `handled` it without a run of the agent,
 * until the returned function is called.
 */
export function onPromptAccepted(k: KernelContext, listener: PromptListener): () => void {
  let listeners = promptListeners.get(k);
  if (listeners === undefined) {
    listeners = new Set();
    promptListeners.set(k, listeners);
  }
  listeners.add(listener);
  const registered = listeners;
  return () => registered.delete(listener);
}

/** Tells the {@link onPromptAccepted} listeners that `thread`'s host accepted a prompt (once it is admitted). */
export function promptAccepted(k: KernelContext, thread: ThreadRuntime, accepted: Taken): void {
  for (const listener of promptListeners.get(k) ?? []) listener(thread, accepted);
}

/** The listeners of {@link onWindowMessage}, per kernel. */
const windowListeners = new WeakMap<KernelContext, Set<(thread: ThreadRuntime) => void>>();

/** Calls `listener` with every thread a window sends a message, a steer, a follow-up or a command (AGT-425). */
export function onWindowMessage(k: KernelContext, listener: (thread: ThreadRuntime) => void): void {
  let listeners = windowListeners.get(k);
  if (listeners === undefined) {
    listeners = new Set();
    windowListeners.set(k, listeners);
  }
  listeners.add(listener);
}

/**
 * Before a message, steer, follow-up or command reaches `thread`'s agent: a window may send none to a read-only child
 * (`unauthorized`, AGT-421; its parent's agent and other agents may); `onWindowMessage` listeners hear a window's.
 */
export function checkSender(k: KernelContext, thread: ThreadRuntime, call: CallContext): void {
  thread.requireIndependent();
  if (call.principal.kind !== "window") return;
  if (thread.row.readOnly) {
    throw new RpcFailure(
      "unauthorized",
      `thread ${thread.id} is read-only: the agent of thread ${thread.row.parentThreadId} started it`,
    );
  }
  for (const listener of windowListeners.get(k) ?? []) listener(thread);
}

/** `limit_reached` when a child of `parent` would be deeper than its workspace's `agents.maxDepth` (AGT-420). */
export function checkChildDepth(parent: ThreadRuntime): void {
  const maxDepth = parent.workspace.settings().agents?.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (parent.row.depth + 1 > maxDepth) {
    throw new RpcFailure(
      "limit_reached",
      `thread ${parent.id} is ${parent.row.depth} level(s) down: agents.maxDepth ${maxDepth} allows no child of it`,
    );
  }
}

/**
 * Sends `text` as a prompt to `thread`'s agent (its host started first when needed) and admits it; `onPromptAccepted`
 * listeners hear it once admitted. Answers what the host accepted.
 */
export async function promptThread(
  k: KernelContext,
  thread: ThreadRuntime,
  said: Said,
  call?: CallContext,
  titleText = said.text,
): Promise<Taken> {
  const accepted = await thread.conversation.say(said);
  admitMessage(k, thread, said.text, call, titleText);
  promptAccepted(k, thread, accepted);
  return accepted;
}

export function install(k: KernelContext): void {
  const native = new NativeModels();
  installChoices(k, native);
  k.topics.define("thread", async (id) => {
    if (id === undefined) throw new RpcFailure("bad_request", "unknown topic `thread`");
    const thread = k.threads.require(id);
    await thread.hydrate();
    return thread.log;
  });
  k.http.route(k.http.imageBase, (request, rest) => serveImage(k, request, rest));
  installHarnesses(k, native, async (spec, params, call, admit) => {
    const text = params.optionalString("prompt") ?? "";
    const images = promptImages(params);
    const defaults = spec.harness ? undefined : await creationAgents(k, spec.workspaceId, call.principal);
    const source = spec.createdBy?.kind === "user" ? spec.createdBy.handoffFrom : undefined;
    if (source && k.threads.get(source)?.row.workspaceId !== spec.workspaceId)
      throw new RpcFailure(
        "conflict",
        "The source thread is no longer in this workspace. Nothing was sent. Refresh the thread before handing it off.",
      );
    // Taken before anything is created: a chat that cannot be read leaves no thread behind (DMN-1921).
    const chat = source && params.optionalString("context") === "chat" ? await chatOf(k, source) : undefined;
    const handoff = admit?.();
    const thread = k.threads.create(spec, call.onThreadStart);
    if (handoff) {
      try {
        handoff.attach(thread.id);
      } catch (error) {
        k.threads.remove(thread.id);
        throw error;
      }
    }
    if (!spec.harness) {
      rememberApprovalMode(k, thread.id, params.string("access") === "full" ? "yolo" : "always-ask");
      rememberWorkspaceChoice(k, thread.id, defaults);
    } else {
      const modelId = params.optionalString("model");
      const thinkingLevel = params.optionalString("thinkingLevel");
      rememberCreatedChoice(k, thread.id, {
        ...(modelId !== undefined && { provider: spec.harness.identity.kind, modelId }),
        ...(thinkingLevel !== undefined && { thinkingLevel }),
      });
    }
    return firstPrompt(
      k,
      thread,
      call,
      source || handoff ? { handoff: text, ...(chat && { chat }) } : text,
      images,
      handoff ? () => handoff.rollback(thread.id) : undefined,
    );
  });
  if (k.options.pi !== false)
    k.methods.define("threads.create", (params, call) => createThread(k, native, params, call));
  k.methods.define("thread.prompt", (params, call) => prompt(k, params, call));
  k.methods.define("thread.state", (params) => threadState(k, native, params));
  k.methods.define("thread.stop", (params, call): ThreadsStopped => {
    const checked = new Params("thread.stop", params);
    const cascade = checked.optionalBoolean("cascade") ?? false;
    const thread = k.threads.require(checked.string("threadId"));
    thread.requireIndependent();
    return { threadIds: k.threads.stop(thread.id, cascade, callingThread(call)) };
  });
  installManagement(k);
  installAgentMethods(k);
  installInterruptions(k);
  k.threads.onEvent((thread, event) => {
    const step = activity(event);
    if (step?.type !== "agent_settled" || step.aborted) return;
    if (k.threads.get(thread.id) !== thread) return;
    if (thread.row.archivedAt !== null || thread.row.ephemeral) return;
    k.threads.update(thread.id, { updatedAt: Date.now() });
    k.threads.promote(thread.id);
  });
}

/**
 * A message the thread's host admitted: the thread was used now; its first message names it while it is still
 * untitled (DMN-1070; a set title is never replaced) and a generated title may follow; an interrupted turn is
 * continued (DMN-373); the user's message (`call` from a window) enters the prompt history (DMN-218).
 */
export function admitMessage(
  k: KernelContext,
  thread: ThreadRuntime,
  text: string,
  call?: CallContext,
  titleText = text,
): void {
  const untitled = thread.row.titleSource === "placeholder" && thread.row.title === "";
  const title = untitled ? placeholderTitle(titleText) : "";
  k.threads.update(thread.id, title === "" ? { updatedAt: Date.now() } : { title, updatedAt: Date.now() });
  k.threads.promote(thread.id);
  clearInterrupted(k, thread);
  if (call !== undefined) recordPrompt(k, call, thread, text);
  considerTitle(k, thread, titleText, untitled);
}

/**
 * The placeholder title of a first message (port of the Rust daemon's `titles::placeholder`, DMN-1070): its first
 * {@link PLACEHOLDER_WORDS} words, at most {@link PLACEHOLDER_CHARS} characters, `…` when cut; `""` without words.
 */
export function placeholderTitle(message: string): string {
  // Only what the title can show is read: the first words, each cut one character past the most a title keeps, and
  // whether one more word follows. A huge first message costs no more than a short one.
  const words: string[] = [];
  let current = "";
  let length = 0;
  for (const char of message) {
    if (/\s/.test(char)) {
      if (current === "") continue;
      words.push(current);
      current = "";
      length = 0;
      if (words.length > PLACEHOLDER_WORDS) break;
      continue;
    }
    // A word this long is cut whatever follows.
    if (length > PLACEHOLDER_CHARS) break;
    current += char;
    length++;
  }
  if (current !== "" && words.length <= PLACEHOLDER_WORDS) words.push(current);
  let title = "";
  for (const word of words.slice(0, PLACEHOLDER_WORDS)) {
    const candidate = title === "" ? word : `${title} ${word}`;
    if ([...candidate].length > PLACEHOLDER_CHARS) {
      return `${title === "" ? [...word].slice(0, PLACEHOLDER_CHARS).join("") : title}…`;
    }
    title = candidate;
  }
  return words.length > PLACEHOLDER_WORDS ? `${title}…` : title;
}

async function createThread(
  k: KernelContext,
  native: NativeModels,
  raw: unknown,
  call: CallContext,
): Promise<ThreadSummary> {
  if (call.principal.kind === "agent" && k.threads.require(call.principal.threadId).row.swarmId)
    throw new RpcFailure(
      "unauthorized",
      "A swarm uses its selected pool. No thread started. Delegate with task instead.",
    );
  const params = new Params("threads.create", raw);
  const parent = parentOf(k, params, call);
  const target = params.optionalObject("workspace");
  if (target === undefined && parent === undefined) {
    throw new RpcFailure(
      "bad_request",
      'threads.create requires workspace: use { id: "…" } for an existing workspace or { new: { … } } for a new workspace',
    );
  }
  const title = params.optionalString("title")?.trim() ?? "";
  const text = params.optionalString("prompt") ?? "";
  // A first message may be images only (DMN-211, UI-060).
  const images = promptImages(params);
  const explicitApproval = optionalApprovalMode(params, call);
  // A thread an agent creates has its creator's approvals (DMN-956).
  const mode =
    explicitApproval ?? (call.principal.kind === "agent" ? approvalMode(k, call.principal.threadId) : undefined);
  const explicitModel = params.optionalString("model");
  const choice = await createdChoice(k, params, call.principal);
  // A disposable thread (DMN-1400): deleted by `ephemeral.ts` once its run settled.
  const ephemeral = params.optionalBoolean("ephemeral") ?? false;
  const listed = params.raw("tools");
  if (listed !== undefined && listed !== null && !Array.isArray(listed)) {
    throw params.invalid("`tools` must be an array of tool names");
  }
  const spawningId =
    call.principal.kind === "agent"
      ? call.principal.threadId
      : call.principal.kind === "window"
        ? params.optionalString("spawningThreadId")
        : undefined;
  const spawningThread = spawningId !== undefined ? k.threads.get(spawningId) : undefined;
  const fresh = parent === undefined ? target?.optionalObject("new") : undefined;
  let created: WorkspaceRuntime | undefined;
  if (fresh !== undefined) {
    const name = fresh.optionalString("name");
    const link = fresh.optionalString("link");
    // Without a name, the new workspace is named after the thread's title, else the first words of its message.
    const fallbackName = title !== "" ? title : placeholderTitle(text).replace(/…$/, "");
    created = createWorkspace(k, {
      ...(name === undefined ? {} : { name }),
      ...(link === undefined ? {} : { link }),
      ...(fallbackName === "" ? {} : { fallbackName }),
    });
  }
  // The workspace made for a refused thread goes with it, unless another thread adopted it
  // while creation waited for a host (including a thread created by that workspace's init files).
  const rollbackWorkspace = async (workspace: WorkspaceRuntime | undefined) => {
    if (workspace === undefined || k.threads.list().some((other) => other.row.workspaceId === workspace.id)) return;
    k.workspaces.remove(workspace.id);
    await rm(workspace.path, { recursive: true, force: true });
  };
  const workspaceId = created?.id ?? parent?.row.workspaceId ?? target?.string("id") ?? "";
  const piOnly =
    explicitModel !== undefined ||
    listed !== undefined ||
    ephemeral ||
    parent !== undefined ||
    explicitApproval !== undefined;
  const wantsNative =
    !piOnly &&
    (spawningThread?.row.harness !== undefined || (spawningThread === undefined && call.client !== "omfp/web"));
  if (wantsNative) {
    const workspace = k.workspaces.require(workspaceId);
    const { profiles, preferences } = machine(k.paths.configDir, workspace.path);
    const reading = await planReading(k.user, call);
    const selectedNative = selectSpawnHarness({
      reading,
      profiles,
      preferences,
      path: workspace.path,
      known: native,
      now: Date.now(),
      ...(spawningThread?.row.harness && {
        creator: {
          identity: spawningThread.row.harness.identity,
          choice: storedChoice(k, spawningThread.id),
        },
      }),
    });
    if (selectedNative === undefined && spawningThread?.row.harness !== undefined) {
      await rollbackWorkspace(created);
      throw new RpcFailure(
        "conflict",
        "No compatible native account is available in this workspace. No thread was created.",
      );
    }
    if (selectedNative !== undefined) {
      const thread = k.threads.create(
        {
          workspaceId,
          ...(title === "" ? {} : { title }),
          client: call.client,
          createdBy: spawningThread !== undefined ? { kind: "thread", threadId: spawningThread.id } : { kind: "user" },
          harness: selectedNative.harness,
        },
        call.onThreadStart,
      );
      const thinkingLevel = choice.thinkingLevel ?? selectedNative.thinkingLevel;
      rememberCreatedChoice(k, thread.id, {
        ...(selectedNative.model !== undefined && {
          provider: selectedNative.harness.identity.kind,
          modelId: selectedNative.model,
        }),
        ...(thinkingLevel !== undefined && { thinkingLevel }),
      });
      return firstPrompt(k, thread, call, text, images, () => rollbackWorkspace(created));
    }
  }
  let tools: string[] | undefined;
  if (Array.isArray(listed)) {
    try {
      tools = await threadTools(k.workspaces.require(workspaceId), listed, (why) => params.invalid(why), call);
    } catch (error) {
      await rollbackWorkspace(created);
      throw error;
    }
  }
  // Read before the thread exists, so its host never starts without the workspace's defaults (DMN-1362).
  const agents = await creationAgents(k, workspaceId, call.principal);
  const thread = k.threads.create(
    {
      workspaceId,
      ...(title === "" ? {} : { title }),
      client: call.client,
      createdBy:
        call.principal.kind === "agent" ? { kind: "thread", threadId: call.principal.threadId } : { kind: "user" },
      ...(parent === undefined
        ? {}
        : { parent: { threadId: parent.id, readOnly: params.optionalBoolean("readOnly") ?? true } }),
      ...(tools === undefined ? {} : { tools }),
      ...(ephemeral && { ephemeral: true }),
    },
    call.onThreadStart,
  );
  if (mode !== undefined) rememberApprovalMode(k, thread.id, mode);
  // A Pi thread spawning another Pi thread inherits its creator's model when none was specified.
  if (spawningThread !== undefined && spawningThread.row.harness === undefined && choice.modelId === undefined) {
    copyStoredChoice(k, spawningThread.id, thread.id);
  }
  // Before its host starts: the host applies it, so the first prompt runs on the chosen model.
  rememberCreatedChoice(k, thread.id, choice);
  // What the call left unset: the workspace's default model and thinking level, kept with the thread (DMN-1362).
  rememberWorkspaceChoice(k, thread.id, agents);
  return firstPrompt(k, thread, call, text, images, () => rollbackWorkspace(created));
}

async function chatOf(k: KernelContext, threadId: string): Promise<ChatSnapshot> {
  const thread = k.threads.require(threadId);
  await thread.hydrate();
  const { transcript, settled } = thread.state;
  return { id: thread.id, title: thread.row.title, working: !settled, entries: transcript };
}

async function firstPrompt(
  k: KernelContext,
  thread: ThreadRuntime,
  call: CallContext,
  first: string | { readonly handoff: string; readonly chat?: ChatSnapshot },
  images: Image[] | undefined,
  rollback?: () => Promise<void> | void,
) {
  if (first !== "" || images !== undefined) {
    // Beside the thread's sessions, so that it is deleted with the thread.
    const record = join(dirname(thread.sessionDir), "handoff.md");
    try {
      if (typeof first !== "string" && first.chat) {
        await mkdir(dirname(record), { recursive: true });
        await writeFile(record, chatRecord(first.chat), { mode: 0o600, flag: "wx" });
      }
      await thread.start();
    } catch (error) {
      // The thread's host never ran for it: the call leaves nothing behind (DMN-211).
      const folder = dirname(thread.sessionDir);
      k.threads.remove(thread.id);
      await rm(folder, { recursive: true, force: true });
      await rollback?.();
      throw error;
    }
    try {
      // Only the selected excerpt should name this conversation. The agent and history keep a safe
      // introduction so a shell or slash command at the start of the excerpt stays ordinary text.
      const titleText = typeof first === "string" ? first : first.handoff;
      const text =
        typeof first === "string"
          ? first
          : `Continue from this user-selected handoff.\n\n${first.chat ? chatHandoff(first.handoff, first.chat, record) : first.handoff}`;
      await promptThread(
        k,
        thread,
        { text, ...(images === undefined ? {} : { images }), when: "alone" },
        call,
        titleText,
      );
    } catch (error) {
      // The thread exists: say which one, so the client can send the prompt again (DMN-211).
      const body = toErrorBody(error);
      const details = typeof body.details === "object" && body.details !== null ? body.details : {};
      throw new ProtocolError({ ...body, details: { ...details, threadId: thread.id } });
    }
  }
  return thread.summary();
}

/**
 * The tool list `listed` checked for a thread of `workspace` (AGT-500): exact names of a thread's tools, of the tools
 * the workspace declares now (its host's registry, once a starting host loaded its init files) or MCP tools; `invalid`
 * makes the error of a list that is not one. A list of a thread's own tools and MCP tools needs no declarations, so it
 * never waits for the host; nor does a call of the workspace's own host (its init files calling `threads.create`
 * while it starts), which would wait for itself: it is checked against what the registry holds now.
 */
export async function threadTools(
  workspace: WorkspaceRuntime,
  listed: readonly unknown[],
  invalid: (why: string) => Error,
  call?: CallContext,
): Promise<string[]> {
  const undeclared = checkToolList(listed, []);
  if (!("error" in undeclared)) return undeclared.tools;
  const own = call?.principal.kind === "workspace" && call.principal.workspaceId === workspace.row.id;
  // A failed start is logged by the host's `exited` hook; the check below then sees no declared tool.
  if (!own && workspace.host.state === "starting") await workspace.host.start().catch(() => {});
  const checked = checkToolList(
    listed,
    workspace.registry.tools.map((tool) => tool.name),
  );
  if ("error" in checked) throw invalid(checked.error);
  return checked.tools;
}

/**
 * Whether the user's `!command` may run in `thread` (AGT-505): a thread with a tool list runs none unless it lists
 * `bash`.
 */
export function userBashAllowed(thread: ThreadRuntime): boolean {
  return thread.offers("bash") && (thread.row.tools === null || thread.row.tools.includes("bash"));
}

/**
 * The parent of a child `threads.create` makes (AGT-420): only an agent names one, its own thread, which may have one
 * more level of children; a child lives in its parent's workspace.
 */
function parentOf(k: KernelContext, params: Params, call: CallContext): ThreadRuntime | undefined {
  const parentId = params.optionalString("parentThreadId");
  if (parentId === undefined) {
    if (params.optionalBoolean("readOnly") !== undefined) throw params.invalid("`readOnly` needs `parentThreadId`");
    return undefined;
  }
  if (call.principal.kind !== "agent" || call.principal.threadId !== parentId) {
    throw new RpcFailure("unauthorized", "only a thread's agent makes a child of its thread (`parentThreadId`)");
  }
  const parent = k.threads.require(parentId);
  const target = params.optionalObject("workspace");
  if (
    target !== undefined &&
    (target.optionalObject("new") !== undefined || target.string("id") !== parent.row.workspaceId)
  ) {
    throw params.invalid("a child lives in its parent's workspace: leave `workspace` out");
  }
  checkChildDepth(parent);
  return parent;
}

async function prompt(k: KernelContext, raw: unknown, call: CallContext): Promise<PromptResult> {
  const params = new Params("thread.prompt", raw);
  const thread = k.threads.require(params.string("threadId"));
  checkSender(k, thread, call);
  const text = params.string("text");
  const behavior = params.optionalString("behavior");
  if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp") {
    throw params.invalid("`behavior` must be `steer` or `followUp`");
  }
  const images = promptImages(params);
  // A thread without `bash` in its tool list takes a `!command` as a message (AGT-505).
  const bash = userBashAllowed(thread) ? /^(!!?)(.*)$/s.exec(text) : null;
  const command = bash?.[2]?.trim() ?? "";
  if (bash !== null && command !== "") {
    if (images !== undefined) throw params.invalid("a `!command` takes no images");
    // The user's `!command`, run in the session as pi's interactive mode runs it; no turn of the agent.
    // It answers once the command ended, however long it runs.
    await thread.agent.bash({ command, excludeFromContext: bash[1] === "!!" });
    recordPrompt(k, call, thread, text);
    return { agentInvoked: false, promptId: crypto.randomUUID() };
  }
  const sent: Said = {
    text,
    ...(images === undefined ? {} : { images }),
    when: behavior === undefined ? "alone" : behavior === "steer" ? "soon" : "after",
  };
  const { promptId, handled } = await promptThread(k, thread, sent, call);
  return { agentInvoked: handled !== true, promptId };
}

/** The thread's state with live model, thinking level and context usage for the header (DMN-1449). */
async function threadState(k: KernelContext, native: NativeModels, raw: unknown): Promise<ThreadState> {
  const thread = k.threads.require(new Params("thread.state", raw).string("threadId"));
  await thread.hydrate();
  if (thread.row.swarmId) return thread.state;
  if (thread.row.harness) {
    if (thread.hostState !== "running" || !thread.offers("current")) {
      return { ...thread.state, ...savedChoice(k, native, thread) };
    }
    const choice = await thread.agent.current(null).catch((error: unknown) => {
      k.log(`thread ${thread.id}: cannot read its model: ${String(error)}`);
      return undefined;
    });
    return choice === undefined ? thread.state : { ...thread.state, ...choice };
  }
  await thread.start();
  if (!thread.offers("current")) return thread.state;
  const choice = await thread.agent.current(null).catch((error: unknown) => {
    k.log(`thread ${thread.id}: cannot read its model: ${String(error)}`);
    return undefined;
  });
  return choice === undefined ? thread.state : { ...thread.state, ...choice };
}

/**
 * `GET <imageBase>/<threadId>/<sha256>` (DMN-1697): an image of the thread's topic while the topic shows it, with its
 * MIME type when it is an image's, else as bytes. The hash names the bytes, so they are cached for good; anything else
 * is `404`.
 */
function serveImage(k: KernelContext, request: Request, rest: string): Response {
  const [threadId = "", hash = "", ...more] = rest.split("/");
  const image = more.length === 0 ? k.threads.get(threadId)?.image(hash) : undefined;
  if ((request.method !== "GET" && request.method !== "HEAD") || image === undefined) {
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const type = /^image\/[\w.+-]+$/.test(image.mimeType) ? image.mimeType : "application/octet-stream";
  const headers = {
    "content-type": type,
    "cache-control": "private, max-age=31536000, immutable",
    etag: `"${hash}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox",
    "cross-origin-resource-policy": "same-origin",
  };
  if (request.headers.get("if-none-match") === `"${hash}"`) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : Buffer.from(image.data, "base64"), { headers });
}

const PromptImages = decode.arrayOf(decode.where(Image, (made) => made.mimeType.startsWith("image/")));

/** The images of a message (`images`: `{ type: "image", data, mimeType }` each, base64 data); `undefined` for none. */
export function promptImages(params: Params): Image[] | undefined {
  const images = params.raw("images");
  if (images === undefined || images === null) return undefined;
  if (!Array.isArray(images)) throw params.invalid("`images` must be an array");
  const made = decode.decodeOrUndefined(PromptImages, images);
  if (made === undefined) {
    throw params.invalid('each of `images` must be `{ type: "image", data: <base64>, mimeType: "image/…" }`');
  }
  return made.length === 0 ? undefined : made;
}
