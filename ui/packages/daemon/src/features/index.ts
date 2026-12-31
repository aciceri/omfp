/**
 * The daemon's features, installed in this order at start (`KernelContext`, `kernel/context.ts`). A new feature is a
 * module `features/<name>.ts` exporting `install(k)`, added to this list.
 */

import type { Feature } from "../kernel/context.ts";
import * as agentCalls from "./agent-calls.ts";
import * as agents from "./agents.ts";
import * as approvals from "./approvals.ts";
import * as auth from "./auth.ts";
import * as declaredSearch from "./declared-search.ts";
import * as declaredTools from "./declared-tools.ts";
import * as ephemeral from "./ephemeral.ts";
import * as files from "./files.ts";
import * as history from "./history.ts";
import * as interactions from "./interactions.ts";
import * as jobs from "./jobs.ts";
import * as lifecycle from "./lifecycle.ts";
import * as mcp from "./mcp.ts";
import * as pluginHosts from "./plugin-hosts.ts";
import * as push from "./push.ts";
import * as releases from "./releases.ts";
import * as search from "./search.ts";
import * as settings from "./settings.ts";
import * as subagents from "./subagents.ts";
import * as telemetry from "./telemetry.ts";
import * as terminals from "./terminals.ts";
import * as threads from "./threads.ts";
import * as titles from "./titles.ts";
import * as views from "./views.ts";
import * as widgets from "./widgets.ts";
import * as workspaces from "./workspaces.ts";

export const FEATURES: readonly Feature[] = [
  workspaces,
  settings,
  telemetry,
  threads,
  files,
  auth,
  approvals,
  terminals,
  push,
  mcp,
  declaredTools,
  declaredSearch,
  subagents,
  jobs,
  views,
  widgets,
  history,
  titles,
  search,
  agentCalls,
  pluginHosts,
  agents,
  interactions,
  lifecycle,
  ephemeral,
  releases,
];
