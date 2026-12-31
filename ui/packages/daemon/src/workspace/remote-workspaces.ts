/**
 * ctx.workspaces.remote (PRT-633, PRT-634). A projection of the native index, separate from the
 * private bridge target. Workspace hosts (including dry runs) validate without reading secrets or connecting.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import { connect, webSocketConnector } from "@omfp/client";
import type { RemoteWorkspaceIndex } from "@omfp/protocol";
import type { Context } from "cordis";
import type { PeerTarget } from "../contracts.ts";

export function registerRemote(
  ctx: Context | undefined,
  name: string,
  config: { machine: string; origin: string; tokenFile: string },
): PeerTarget | undefined {
  const { machine, tokenFile } = config;
  if (!name.trim() || !machine.trim()) throw new TypeError("workspaces.remote: expected a workspace and machine name");
  const url = URL.parse(config.origin);
  if (!url) throw new TypeError("workspaces.remote: invalid origin");
  const { origin, hostname } = url;
  const loopback =
    hostname === "localhost" || hostname === "[::1]" || (isIPv4(hostname) && hostname.startsWith("127."));
  if (url.href !== `${origin}/` || !(url.protocol === "https:" || (url.protocol === "http:" && loopback)))
    throw new TypeError("workspaces.remote: expected an HTTPS origin (HTTP only on loopback)");
  if (!isAbsolute(tokenFile)) throw new TypeError("workspaces.remote: expected an absolute tokenFile path");
  if (!ctx) return;
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!token) throw new TypeError("workspaces.remote: empty token file");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/ws";
  const client = connect({ connector: webSocketConnector(url.href), token, client: "omfp/import" });
  ctx.effect(() => () => client.close(), "remote workspace");
  client.subscribe("index");
  const method = `remote.index.${createHash("sha256")
    .update(JSON.stringify([origin, name]))
    .digest("hex")}`;
  ctx.methods.define(method, (): RemoteWorkspaceIndex => {
    const model = client.model;
    const { workspaces, threads } = model.index;
    const workspace = [...workspaces.values()].find((w) => w.name === name);
    const online = model.connection.kind === "connected" && model.topic("index")?.sync.kind === "live";
    // Never forward peer error text: it may contain credentials or other sensitive details.
    const unavailable = { name, machine, origin, online: false, threads: [] };
    if (model.connection.kind === "unauthenticated") return { ...unavailable, reason: "unauthorized" };
    if (model.connection.kind === "version_mismatch") return { ...unavailable, reason: "version_mismatch" };
    if (!workspace) return online ? { ...unavailable, reason: "workspace_not_found" } : unavailable;
    return {
      name,
      machine,
      origin,
      online,
      workspaceId: workspace.id,
      threads: [...threads.values()]
        .filter((t) => t.workspaceId === workspace.id && (!t.ephemeral || t.needsAttention))
        .sort((a, b) => a.position - b.position)
        .map(({ id, title, settled, needsAttention, updatedAt, archivedAt }) => ({
          ...(archivedAt == null ? {} : { archivedAt }),
          id,
          title,
          settled,
          needsAttention,
          updatedAt,
        })),
    };
  });
  return { method, origin, token };
}
