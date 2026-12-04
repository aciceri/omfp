/**
 * Superseded copies of the system prompt out of the model's requests (AGT-508). pi diffs the system prompt by section
 * before each run and, when a section changed, appends a `system` message carrying that section's whole new text. For
 * providers that take system messages mid-conversation those messages stay in place, so every earlier copy of a
 * changed section is sent again with each request: a large section (the project context files, one section) that
 * changes a few times can fill the context window with copies the model no longer needs.
 *
 * Before each request this feature finds the last system message that replaces or removes a section an earlier system
 * message set, and folds every system message up to it into one leading system message, as pi-ai's
 * `getCurrentSystemMessage` replays them (base text appended, sections patched by name, tools resolved); the other
 * messages keep their order. Later system messages that only add sections or change tools stay where they are, so the
 * cached prefix of the request survives them. Nothing folds while no section was replaced, so a thread whose prompt
 * never changes sends exactly what pi built.
 *
 * It runs on pi's `context_with_system` extension event, the request-time projection of the full transcript: pi's
 * `context` event hides system messages from its handlers (and restores them after), and the session file keeps every
 * system message as pi wrote it. pi's compaction and token accounting read the session, not the request, and the usage
 * the provider reports is that of the folded request, the one actually sent.
 */

import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import type { ThreadFeature } from "../feature.ts";

/** One message of a request's transcript. */
export type TranscriptMessage = ContextWithSystemEvent["messages"][number];

const isSystem = (message: TranscriptMessage): message is TranscriptMessage & SystemMessage =>
  message.role === "system";

/** Index of the last system message replacing or removing a section an earlier one set; -1 without one. */
function lastSectionUpdate(messages: readonly TranscriptMessage[]): number {
  const set = new Set<string>();
  let last = -1;
  messages.forEach((message, index) => {
    if (!isSystem(message)) return;
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (set.has(name)) last = index;
      if (value === null) set.delete(name);
      else set.add(name);
    }
  });
  return last;
}

/** `messages` with the system messages up to the last section update folded into one leading system message. */
export function foldSystemMessages(messages: TranscriptMessage[]): TranscriptMessage[] {
  const last = lastSectionUpdate(messages);
  if (last < 0) return messages;
  const prefix = messages.slice(0, last + 1);
  const head = getCurrentSystemMessage(prefix);
  const rest = [...prefix.filter((message) => !isSystem(message)), ...messages.slice(last + 1)];
  return head === undefined ? rest : [head, ...rest];
}

export const systemFoldFeature: ThreadFeature = {
  name: "system-fold",
  extension(pi) {
    pi.on("context_with_system", (event) => {
      const folded = foldSystemMessages(event.messages);
      return folded === event.messages ? undefined : { messages: folded };
    });
  },
};
