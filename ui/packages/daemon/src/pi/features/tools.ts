/**
 * The omfp agent tools of every thread (AGT-040, #396): the tools acting through the kernel (`tools/omfp.ts`), `ask`
 * and `omfp_card` (`tools/interactions.ts`), and the routing of pi extensions' `ctx.ui` dialogs to the windows. The
 * kernel's `interaction.respond` and `card.answer` reach this host as `ThreadHostMethods`.
 */

import { type CardAnswerToHost, type InteractionAnswer, ThreadHostMethods } from "../../features/agents/contract.ts";
import type { ThreadFeature, ThreadHostContext } from "../feature.ts";
import { Cards, Dialogs, registerInteractionTools } from "./tools/interactions.ts";
import { registerOmfpTools } from "./tools/omfp.ts";

/**
 * The waits of each thread host, shared by its extension parts and its kernel handlers. Keyed by the host's endpoint:
 * its subagents' sessions (`subagents/runtime.ts`) have host contexts of their own on the same endpoint, and the
 * kernel's answers to their dialogs and cards come to the thread host's handlers.
 */
const waits = new WeakMap<ThreadHostContext["endpoint"], { dialogs: Dialogs; cards: Cards }>();

function waitsOf(host: ThreadHostContext): { dialogs: Dialogs; cards: Cards } {
  let found = waits.get(host.endpoint);
  if (found === undefined) {
    found = { dialogs: new Dialogs(host), cards: new Cards() };
    waits.set(host.endpoint, found);
  }
  return found;
}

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
    const { dialogs, cards } = waitsOf(host);
    host.endpoint.handle(ThreadHostMethods.respond, (params) => dialogs.respond(params as InteractionAnswer));
    host.endpoint.handle(ThreadHostMethods.cardAnswer, (params) => cards.answer(params as CardAnswerToHost));
  },
};
