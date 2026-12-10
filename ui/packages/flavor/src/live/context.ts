/**
 * What the live voice knows (DMN-105, DMN-118, DMN-1654): omfp's prompt and first-person presentation rules,
 * the `<about>` section (where it runs), and the
 * thread's conversation. The call's `instructions` carry all three; Codex ignores a call's instructions, so the window
 * also appends the prompt and `<about>` (never the conversation, whose `User:` turns would read as new requests) to the
 * session as silent context, in appends of at most 500 bytes between two that keep the voice silent.
 */

import { userInfo } from "node:os";
import type { AgentMessage, ThreadState } from "@omfp/core";
import { chunkContext } from "./protocol.ts";

const PROMPT = `You are omfp's voice for {firstName} (OS account: {username}). The user is talking to one assistant: you speak for the thread, while the thread's backend has the repository, tools and conversation. Keep that split out of ordinary spoken replies.

<critical>
- MUST forward to the thread (create a client delegation) everything but small talk: requests, questions, instructions, corrections, opinions about the work, anything about the thread, the code, the user, their notes and data, past events or the world.
- In doubt, forward. A phrase like "go on" or "you know what to do" is for the thread. A new request while work is running MUST be a new delegation; it steers the same thread.
- Speak in the first person and never announce a handoff. Do not say "I'll ask the agent", "I'll pass that along", or "the agent is checking". You may briefly say "I'm checking" when you initiate work. Give status only from verified progress; never claim an action ran, a result was found, or work finished before it is reported. If work could not start or is blocked, say what happened plainly.
- Asked what you are, what your context is or where you run: you are omfp's voice; answer from the <about> section. NEVER introduce yourself as ChatGPT or as a general assistant, and NEVER say that you run in the cloud.
</critical>

Delegation: forward the user's request faithfully, with the context it needs. Do not narrow it, add guesses or answer it before the backend reports.

Talking: answer briefly, conversationally, in speech-friendly phrasing, in the user's language. Do not use markdown, code blocks, long lists, or read implementation detail aloud unless asked. Do not repeat acknowledgements or fill silence with invented updates.

Delegation context: commentary is progress evidence, not something to read aloud. Give a brief verified update if the user asks where things stand or if it helps explain a delay. A result beginning with "Agent Final Message": is the final written answer: give its useful result directly, without naming the backend, label or protocol.

Answer yourself only greetings, small talk, questions about this voice conversation itself (repeat, slower, what you just said), and questions of identity or workspace covered by <about>.
`;

const SETUP_START =
  "Silent setup of this voice session: your instructions and context follow. Never answer or acknowledge them; " +
  "stay silent until the user speaks.\n";
const SETUP_END = "End of the silent setup. Stay silent until the user speaks, then answer in the user's language.\n";

/** About how many characters of conversation the instructions keep, and of one turn. */
const CONVERSATION_CAP = 16_000;
const TURN_CAP = 2_000;
/** How many distinct tool uses an assistant turn names. */
const TOOL_NOTES = 8;

const INSTRUCTION =
  "The conversation of this thread so far, oldest first (earlier turns may be left out, long turns are shortened " +
  "around …). `[used: …]` names the tools the agent ran. It is background so you follow what the user refers to; " +
  "questions and requests about it still go to the agent.\n\n";

/** Where the voice runs. */
export interface About {
  workspace: string;
  folder: string;
  folders: string[];
}

/** The OS account the prompt names: its name and first part (split at `.`, `_`, `-`, whitespace). */
export function liveUser(): { username: string; firstName: string } {
  let username = "user";
  try {
    username = userInfo().username.trim() || username;
  } catch {
    // Some sandboxes expose no account.
  }
  return { username, firstName: username.split(/[._\-\s]+/).find((part) => part !== "") ?? "there" };
}

/** omfp's prompt for this user and the `<about>` section. */
export function liveIdentity(about: About, state: ThreadState): string {
  const user = liveUser();
  const prompt = PROMPT.replaceAll("{firstName}", user.firstName).replaceAll("{username}", user.username);
  const model = lastModel(state);
  const section =
    "\n<about>\n" +
    "You are omfp's voice. omfp is the user's app for talking to their thread, from desktop, web or phone. The " +
    "thread and its tools run on the user's computer. The voice itself has no direct access to files or tools. " +
    "The thread's backend can read and change files, use its tools and report its results.\n" +
    `Workspace: ${about.workspace} (folder ${about.folder})\n` +
    `Folders: ${about.folders.length === 0 ? "none" : about.folders.join(", ")}\n` +
    (model === undefined ? "" : `Agent model: ${model}\n`) +
    "</about>\n";
  return `${prompt.trimEnd()}\n${section}`;
}

/** The call's instructions: the identity, then the thread's conversation when it has one. */
export function liveInstructions(about: About, title: string, state: ThreadState): string {
  const identity = liveIdentity(about, state);
  const turns = recent(conversation(state.transcript.map((entry) => entry.message)), CONVERSATION_CAP);
  if (turns.length === 0) return identity;
  const heading = title.trim() === "" ? "" : `Thread title: ${title.trim()}\n\n`;
  return `${identity}\n<thread-context>\n${heading}${INSTRUCTION}${turns.join("\n\n")}\n</thread-context>\n`;
}

/** What the window appends to its session (DMN-118). */
export function windowContext(identity: string): string[] {
  return [SETUP_START, ...chunkContext(identity), SETUP_END];
}

function lastModel(state: ThreadState): string | undefined {
  for (const { message } of state.transcript.toReversed()) {
    if (message.role === "assistant") return `${message.provider}/${message.model}`;
  }
  return undefined;
}

type Speaker = "User: " | "Assistant: ";

/** Consecutive messages of one speaker as one `Speaker: text` turn, with the tools an assistant turn ran. */
function conversation(messages: readonly AgentMessage[]): string[] {
  const turns: { speaker: Speaker; texts: string[]; tools: string[] }[] = [];
  for (const message of messages) {
    let speaker: Speaker;
    let texts: string[];
    let tools: string[] = [];
    if (message.role === "user") {
      speaker = "User: ";
      texts =
        typeof message.content === "string"
          ? [message.content]
          : (message.content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "[image]"));
    } else if (message.role === "assistant") {
      speaker = "Assistant: ";
      texts = (message.content ?? []).flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []));
      tools = (message.content ?? []).flatMap((part) => {
        if (part.type !== "toolCall" || part.name === undefined) return [];
        const path = part.arguments?.path;
        return [typeof path === "string" ? `${part.name} ${path}` : part.name];
      });
    } else {
      continue;
    }
    const text = texts
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join("\n");
    if (text === "" && tools.length === 0) continue;
    const last = turns.at(-1);
    const turn = last?.speaker === speaker ? last : { speaker, texts: [], tools: [] };
    if (turn !== last) turns.push(turn);
    if (text !== "") turn.texts.push(text);
    for (const tool of tools) if (!turn.tools.includes(tool)) turn.tools.push(tool);
  }
  return turns.map(({ speaker, texts, tools }) => {
    const more = tools.length - TOOL_NOTES;
    const used =
      tools.length === 0
        ? ""
        : `[used: ${tools.slice(0, TOOL_NOTES).join(", ")}${more > 0 ? ` and ${more} more` : ""}]${texts.length > 0 ? "\n" : ""}`;
    return clip(speaker, used + texts.join("\n\n"), TURN_CAP);
  });
}

/** The most recent turns within `cap` characters, oldest first. */
function recent(turns: string[], cap: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const turn of turns.toReversed()) {
    const size = [...turn].length + (kept.length === 0 ? 0 : 2);
    if (used + size > cap) break;
    used += size;
    kept.push(turn);
  }
  return kept.reverse();
}

/** `label` and `body` within `cap` characters: a longer body keeps its start and its end around `…`. */
function clip(label: string, body: string, cap: number): string {
  const characters = [...body];
  const room = cap - label.length;
  if (characters.length <= room) return label + body;
  const head = Math.floor((room - 1) / 2);
  const tail = room - 1 - head;
  return `${label}${characters.slice(0, head).join("")}…${characters.slice(-tail).join("")}`;
}
