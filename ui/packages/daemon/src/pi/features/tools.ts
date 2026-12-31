/**
 * The omfp agent tools of every thread (#396): the tools acting through the kernel (`tools/omfp.ts`), `ask`
 * and `omfp_card` (`tools/interactions.ts`), and the routing of pi extensions' `ctx.ui` dialogs to the windows. The
 * kernel's `interaction.respond` and `card.answer` reach this host through `agent/operations.ts`.
 */

import { Cards as CardOperations } from "../../agent/operations.ts";
import { serve } from "../../capability.ts";
import type { InteractionAnswer } from "../../features/agents/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { Cards, Dialogs, registerInteractionTools } from "./tools/interactions.ts";
import { registerOmfpTools } from "./tools/omfp.ts";

/** The waits of each thread host, shared by its extension parts and its kernel handlers. */
const waits = new WeakMap<ThreadHostContext, { dialogs: Dialogs; cards: Cards }>();

function waitsOf(host: ThreadHostContext): { dialogs: Dialogs; cards: Cards } {
  let found = waits.get(host);
  if (found === undefined) {
    found = { dialogs: new Dialogs(host), cards: new Cards() };
    waits.set(host, found);
  }
  return found;
}

/** A conversation's `answer` with pi: the dialog of its extension UI that waits for it. */
export const answer = (host: ThreadHostContext, answered: InteractionAnswer) => waitsOf(host).dialogs.respond(answered);

export const tools: ThreadFeature = {
  name: "tools",
  extension(pi, host) {
    const { dialogs, cards } = waitsOf(host);
    registerOmfpTools(pi, host);
    registerInteractionTools(pi, host, dialogs, cards);
    // Every bind gives the runner a new `ctx.ui` and then starts the session: its dialogs come here from then on.
    pi.on("session_start", () => dialogs.install(host.session().extensionRunner));
  },
  attach(host) {
    const { cards } = waitsOf(host);
    serve(host.endpoint, CardOperations, { cardAnswer: (params) => cards.answer(params) });
  },
};
