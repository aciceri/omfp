/**
 * A daemon of the kernel tests (fake thread hosts, so an agent's message is a scripted `call <method> <JSON>`) with
 * real workspace hosts and a user's init file loading flavor parts: the flavor's methods run as in a user's daemon,
 * reached through `workspace.call`.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@omfp/protocol";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../../../daemon/test/kernel/support.ts";

const WORKSPACE_HOST = new URL("../../../daemon/src/hosts/workspace.ts", import.meta.url);

/** A daemon whose user's init file is `init`, a window's raw socket and the first workspace. */
export class FlavorDaemon {
  socket!: RawSocket;
  workspaceId = "";

  private constructor(
    public test: TestDaemon,
    private readonly configDir: string,
    private readonly overrides: Parameters<typeof testDaemon>[0],
  ) {}

  static async start(init: string, overrides: Parameters<typeof testDaemon>[0] = {}): Promise<FlavorDaemon> {
    const configDir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-flavor-config-")));
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "init.ts"), init);
    const daemon = new FlavorDaemon(
      await testDaemon({ ...FlavorDaemon.options(configDir), ...overrides }),
      configDir,
      overrides,
    );
    await daemon.connect();
    return daemon;
  }

  private static options(configDir: string) {
    return { workspaceHost: WORKSPACE_HOST, configDir, userInit: join(configDir, "init.ts") };
  }

  /** Stops the daemon and starts it again on the same data. */
  async restart(): Promise<void> {
    this.socket.close();
    await this.test.stop();
    this.test = await testDaemon({ ...FlavorDaemon.options(this.configDir), ...this.overrides }, this.test);
    await this.connect();
  }

  async stop(): Promise<void> {
    this.socket.close();
    await this.test.stop();
    removeDir(this.test);
    rmSync(this.configDir, { recursive: true, force: true });
  }

  /** The workspace method `method`'s answer (`workspace.call`); throws its error. */
  async call(method: string, params: unknown): Promise<unknown> {
    return resultOf(await this.socket.request("workspace.call", { workspaceId: this.workspaceId, method, params }));
  }

  /** The raw `workspace.call` response frame (to read an error). */
  request(method: string, params: unknown): Promise<Extract<ServerFrame, { type: "response" }>> {
    return this.socket.request("workspace.call", { workspaceId: this.workspaceId, method, params });
  }

  private async connect(): Promise<void> {
    this.socket = await RawSocket.ready(this.test.daemon);
    const { workspaces } = resultOf(await this.socket.request("workspaces.list", {})) as {
      workspaces: { id: string }[];
    };
    this.workspaceId = workspaces[0]?.id ?? "";
  }
}
