/**
 * The features of every thread host, installed in this order (`../feature.ts`). Each feature agent adds one line here.
 */

import type { ThreadFeature } from "../feature.ts";
import { approvals } from "./approvals.ts";
import { astGrepFeature } from "./ast-grep.ts";
import { backgroundFeature } from "./background.ts";
import { conventionsFeature } from "./conventions.ts";
import { declaredToolsFeature } from "./declared-tools.ts";
import { evalFeature } from "./eval.ts";
import { mcpFeature } from "./mcp.ts";
import { models } from "./models.ts";
import { sessionOps } from "./session-ops.ts";
import { subagentsFeature } from "./subagents.ts";
import { systemFoldFeature } from "./system-fold.ts";
import { todoFeature } from "./todo.ts";
import { tools } from "./tools.ts";
import { uris } from "./uris.ts";
import { webSearchFeature } from "./web-search.ts";

export const THREAD_FEATURES: readonly ThreadFeature[] = [
  evalFeature,
  models,
  approvals,
  sessionOps,
  subagentsFeature,
  backgroundFeature,
  tools,
  uris,
  conventionsFeature,
  systemFoldFeature,
  mcpFeature,
  declaredToolsFeature,
  todoFeature,
  webSearchFeature,
  astGrepFeature,
];
