/**
 * Optional user-host plugin (UI-1726). One index subscription per configured daemon, shared across windows.
 * Never forward calls or expose a remote token, widget or settings to a window.
 */
import { readFileSync } from "node:fs";
import { connect, webSocketConnector } from "@omfp/client";
import type { Context } from "@omfp/daemon/workspace";
import { shellWidgetEntry } from "./layout.ts";
import type { RemoteIndex } from "./widgets/remotes/types.ts";

type Servers = Record<string, { origin: string; tokenFile: string }>;

function apply(ctx: Context, servers: Servers) {
  const sources = Object.entries(servers).map(([name, config]) => {
    const url = new URL(config.origin);
    if (!["https:", "http:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new Error(`Invalid remote origin for ${name}: expected an HTTP(S) origin`);
    }
    const token = readFileSync(config.tokenFile, "utf8").trim();
    if (!token) throw new Error(`Empty token for ${name}`);
    const origin = url.origin;
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/api/ws";
    return { name, origin, token, connector: webSocketConnector(url.href) };
  });
  const readers = sources.map(({ name, origin, connector, token }) => {
    const client = connect({ connector, token, client: "omfp/remotes" });
    ctx.effect(() => () => client.close(), "remote index");
    client.subscribe("index");
    return (): RemoteIndex => {
      const model = client.model;
      const online = model.connection.kind === "connected" && model.topic("index")?.sync.kind === "live";
      const { workspaces, threads } = model.index;
      return {
        name,
        origin,
        online,
        workspaces: [...workspaces.values()]
          .sort((a, b) => a.position - b.position)
          .map(({ id, name }) => ({ id, name })),
        threads: [...threads.values()]
          .filter((thread) => thread.archivedAt == null)
          .sort((a, b) => a.position - b.position)
          .map(({ id, workspaceId, title, needsAttention, settled }) => ({
            id,
            workspaceId,
            title,
            needsAttention,
            settled,
          })),
      };
    };
  });
  ctx.methods.define("remotes.list", () => readers.map((read) => read()));
  ctx.widgets.define("remotes", shellWidgetEntry("remotes"));
  ctx.shell.slot("threadsFooter", "omfp:remotes");
}

/** Like live voice, only the user host provides auth. Never start a follower per workspace. */
export const remotesPlugin = { name: "flavor-remotes", inject: ["auth"], apply };
