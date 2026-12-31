/**
 * Every text the UI shows, in English (one module, so wording changes and a later translation touch nothing else).
 * Split by area; components import `strings` and never inline user-visible text.
 */

import { chat } from "./chat.ts";
import { init } from "./init.ts";
import { keys } from "./keys.ts";
import { shell } from "./shell.ts";
import { swarm } from "./swarm.ts";
import { widgets } from "./widgets.ts";

export const strings = { chat, init, keys, shell, swarm, widgets } as const;
