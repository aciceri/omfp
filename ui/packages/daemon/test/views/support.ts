/**
 * Helpers of the views and widgets tests: a daemon with the real workspace host on one workspace (port 0, a temporary
 * directory), its HTTP origin and widget base, a protocol client following the workspace's `views/<id>`, and a raw
 * socket for what the typed client hides (window requests).
 */

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type HelloResult, INDEX_TOPIC, PROTOCOL_VERSION, type ViewsState, viewsTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import type { DaemonOptions } from "../../src/index.ts";
import { workspaceId } from "../../src/kernel/ids.ts";
import {
  RawSocket,
  removeDir,
  resultOf,
  type TestDaemon,
  type TestDaemonPaths,
  testDaemon,
  until,
  client as wsClient,
} from "../kernel/support.ts";

const WORKSPACE_HOST = new URL("../../src/hosts/workspace.ts", import.meta.url);

/** A running daemon with one workspace and a client following its views. */
export interface ViewsTest {
  test: TestDaemon;
  /** The temporary directory holding everything. */
  dir: string;
  /** The workspace folder and id. */
  folder: string;
  id: string;
  client: Client;
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  widgetBase: string;
  /** Stops the daemon and starts another on the same folders and data, with a new client (`test`, `client` change). */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

/** Writes `files` (path relative to `dir` → content), creating their folders. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/**
 * Starts a daemon whose workspace `ws` holds `files` (no workspace with `null`), with the real workspace host;
 * `userInit` files go to a config folder whose `init.ts` is the user's init file; `bundle` files make the web bundle
 * folder. `withHome` enables workspace creation in a temporary root; `features` can install test observers.
 */
export async function viewsTest(
  files: Record<string, string> | null,
  options: {
    userInit?: Record<string, string>;
    bundle?: Record<string, string>;
    withHome?: boolean;
    features?: DaemonOptions["features"];
    timing?: DaemonOptions["timing"];
  } = {},
): Promise<ViewsTest> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-views-")));
  const folder = join(dir, "ws");
  mkdirSync(folder);
  if (files !== null) writeFiles(folder, files);
  const config = join(dir, "config");
  if (options.userInit !== undefined) writeFiles(config, options.userInit);
  const bundle = join(dir, "bundle");
  if (options.bundle !== undefined) writeFiles(bundle, options.bundle);
  const paths: TestDaemonPaths = { dir, dataDir: join(dir, "data"), workspaces: files === null ? [] : [folder] };
  const options_ = {
    workspaceHost: WORKSPACE_HOST,
    ...(options.userInit === undefined ? {} : { userInit: join(config, "init.ts") }),
    ...(options.bundle === undefined ? {} : { webDir: bundle }),
    ...(options.withHome ? { home: join(dir, "home") } : {}),
    ...(options.features === undefined ? {} : { features: options.features }),
    ...(options.timing === undefined ? {} : { timing: options.timing }),
  };
  const id = workspaceId(folder);
  const follow = (test: TestDaemon): Client => {
    const client = wsClient(test.daemon, { name: "views-test" });
    client.subscribe(INDEX_TOPIC);
    if (files !== null) client.subscribe(viewsTopic(id));
    return client;
  };
  const test = await testDaemon(options_, paths);
  const result: ViewsTest = {
    test,
    dir,
    folder,
    id,
    client: follow(test),
    origin: `http://127.0.0.1:${test.daemon.port}`,
    widgetBase: await widgetBaseOf(test),
    async restart() {
      result.client.close();
      await result.test.stop();
      result.test = await testDaemon(options_, paths);
      result.client = follow(result.test);
      result.origin = `http://127.0.0.1:${result.test.daemon.port}`;
      result.widgetBase = await widgetBaseOf(result.test);
    },
    async stop() {
      result.client.close();
      await result.test.stop();
      removeDir(result.test);
    },
  };
  return result;
}

/** The daemon's widget base, as `system.hello` answers it. */
async function widgetBaseOf(test: TestDaemon): Promise<string> {
  const socket = await RawSocket.open(test.daemon.url);
  const hello = resultOf(
    await socket.request("system.hello", { token: test.daemon.token, protocol: PROTOCOL_VERSION, client: "probe" }),
  ) as HelloResult;
  socket.close();
  return hello.widgetBase;
}

/** Waits until the workspace's views state satisfies `check`; returns it. */
export async function views(test: ViewsTest, what: string, check: (state: ViewsState) => boolean): Promise<ViewsState> {
  let state: ViewsState | undefined;
  await until(test.client, what, (model) => {
    state = model.views.get(test.id);
    return state !== undefined && check(state);
  });
  if (state === undefined) throw new Error("no views state");
  return state;
}

/** Calls a method, in the protocol's table or not. */
export function call(test: ViewsTest, method: string, params: unknown): Promise<unknown> {
  return (test.client.call as (method: string, params: unknown) => Promise<unknown>)(method, params);
}

/** Fetches a path of the daemon. */
export function get(test: ViewsTest, path: string): Promise<Response> {
  return fetch(`${test.origin}${path}`);
}

/** The widget base URL of `widget`'s entry, as the app builds it (segment by segment). */
export function widgetPath(test: ViewsTest, widget: { name: string; version: string; entry?: string | null }): string {
  const entry = (widget.entry ?? "").split("/").map(encodeURIComponent).join("/");
  return `${test.widgetBase}/${test.id}/${encodeURIComponent(widget.name)}/${widget.version}/${entry}`;
}
