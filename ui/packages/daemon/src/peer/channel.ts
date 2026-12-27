/** A bounded exchange over a trusted loopback forward or HTTPS. A peer key never authorizes a window (DMN-1752). */
import type { HttpHandler } from "../kernel/context.ts";
import { ulid } from "../kernel/ids.ts";
import { authorise, type Receive, type Send, sameProject } from "./enrollment.ts";
import { endpoint, post } from "./http.ts";
import { type Command, type Reply, RequestBody, ResponseBody } from "./protocol.ts";

export const route = "/api/swarm/v1";
export function channel(configDir: string | undefined, handle: (rule: Receive, cmd: Command) => Reply): HttpHandler {
  return endpoint(
    route,
    (header) => authorise(configDir, header),
    RequestBody,
    (sender, request) => {
      if (!sameProject(sender, request)) return;
      return ResponseBody({ version: 1, id: request.id, reply: handle(sender, request.command) });
    },
  );
}

export async function exchange(rule: Send, source: string, command: Command, parent?: AbortSignal): Promise<Reply> {
  const request = RequestBody({ version: 1, id: ulid(), source, project: rule.project, command });
  const result = await post(
    rule,
    route,
    request,
    ResponseBody,
    command.action,
    "The worker response could not be confirmed. The outcome may be unknown. Inspect the assigned task before retrying.",
    parent,
  );
  return result.reply;
}
