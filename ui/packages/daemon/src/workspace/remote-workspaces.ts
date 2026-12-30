/**
 * ctx.workspaces.remote (PRT-633). One read-only projection of a peer's native index. Never relay
 * settings (including the peer's own imports), widget code, credentials or arbitrary protocol calls.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, webSocketConnector } from "@omfp/client";
import type { RemoteWorkspaceIndex } from "@omfp/protocol";
import type { Context } from "cordis";

export function registerRemote(
  ctx: Context,
  name: string,
  config: { machine: string; origin: string; tokenFile: string },
): void {
  const { machine, tokenFile } = config;
  if (!name.trim() || !machine.trim()) throw new TypeError("workspaces.remote: expected a workspace and machine name");
  const url = new URL(config.origin);
  const { origin } = url;
  if (!["https:", "http:"].includes(url.protocol) || url.href !== `${origin}/`)
    throw new TypeError("workspaces.remote: expected an HTTP(S) origin");
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!token) throw new TypeError("workspaces.remote: empty token file");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/ws";
  const client = connect({ connector: webSocketConnector(url.href), token, client: "omfp/import" });
  ctx.effect(() => () => client.close(), "remote workspace");
  client.subscribe("index");
  const key = createHash("sha256")
    .update(JSON.stringify([origin, name]))
    .digest("hex");
  ctx.methods.define(`remote.index.${key}`, (): RemoteWorkspaceIndex => {
    const model = client.model;
    const { workspaces, threads } = model.index;
    const workspace = [...workspaces.values()].find((w) => w.name === name);
    const online = model.connection.kind === "connected" && model.topic("index")?.sync.kind === "live";
    if (!workspace) return { name, machine, origin, online: false, threads: [] };
    return {
      name,
      machine,
      origin,
      online,
      workspaceId: workspace.id,
      threads: [...threads.values()]
        .filter((t) => t.workspaceId === workspace.id && t.archivedAt == null)
        .sort((a, b) => a.position - b.position)
        .map(({ id, title, settled, needsAttention, updatedAt }) => ({
          id,
          title,
          settled,
          needsAttention,
          updatedAt,
        })),
    };
  });
}
