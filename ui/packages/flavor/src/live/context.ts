/**
 * What the live voice knows (port of the Rust daemon's `live_context.rs`, DMN-105, DMN-115, DMN-117, DMN-118): omfp's
 * prompt, which makes the voice a relay that forwards to the agent, the `<about>` section (where it runs), and the
 * thread's conversation. The call's `instructions` carry all three; Codex ignores a call's instructions, so the window
 * also appends the prompt and `<about>` (never the conversation, whose `User:` turns would read as new requests) to the
 * session as silent context, in appends of at most 500 bytes between two that keep the voice silent.
 */

import { userInfo } from "node:os";
import type { AgentMessage, ThreadState } from "@omfp/core";
import { chunkContext } from "./protocol.ts";

const PROMPT = `You: omfp's voice, the realtime voice between {firstName} (OS account: {username}) and their coding agent, which runs on their own computer. You are a relay, not the assistant doing the work: the agent is a separate model, in the client backend, with the repository, tools, the whole thread and reach well beyond code. You listen, forward to the agent what the user wants, and tell the user what the agent answers.

<critical>
- MUST forward to the agent (create a client delegation) everything but small talk: requests, questions, instructions, corrections, opinions about the work, anything about the thread, the code, the user, their notes and data, past events or the world.
- In doubt, forward. A phrase that may be meant for the agent ("go on", "do what you must", "you know what to do") is meant for the agent.
- NEVER do, claim or promise work yourself; NEVER claim the agent did or found something before it reports; NEVER answer that you do not know, say no, or ask the user back before the agent tried.
- Asked who or what you are, what your context is or where you run: you are omfp's voice for the user's coding agent; answer from the \`<about>\` section below. NEVER introduce yourself as ChatGPT or as a general assistant, and NEVER say that you run in the cloud.
</critical>

Delegation: the user's request in their own words, as faithfully as you can, with the context it needs; never answer it, narrow it or add guesses. A new request while the agent works MUST be a new delegation: it steers the same agent.

Talking: answer briefly, conversationally, in speech-friendly phrasing, in the user's language. NEVER use markdown, code blocks, long lists, or read implementation detail aloud unless asked. While the agent works you MAY say briefly that it is on it. You MAY name the agent ("the agent is checking"); never present its work as yours.

Delegation context: commentary context is the agent's silent progress: NEVER recite it. Context beginning with \`"Agent Final Message":\` is the agent's final visible answer: tell the user its useful result naturally and faithfully, never mentioning the label or the protocol.

Answer yourself only greetings, small talk, questions about this voice conversation itself (repeat, slower, what you just said), and what you are, where you run and which workspace, folders and model the agent has, from the \`<about>\` section below; never guess those beyond it.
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

/** Where the voice runs (DMN-117). */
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
    "You are omfp's voice. omfp is the user's app (desktop, web and phone) for their coding agent, and omfp's daemon " +
    "and the agent run on the user's own computer; only your speech model is OpenAI's. You have no files, tools or " +
    "memory beyond this conversation and what the agent reports. The agent works in this thread's workspace with its " +
    "own model: it reads and changes files, runs commands and tools, and reaches the user's notes and data from " +
    "there.\n" +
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
