/** A remote conversation in the same window, with two origins and one sidebar (UI-1727). */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../daemon/src/index.ts";
import { client } from "../../daemon/test/kernel/support.ts";
import { webBundle } from "../src/journey.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1727
test(
  "sign in and chat in the imported workspace without leaving the local window",
  async () => {
    const j = await start("import", { folders: ["local"] });
    const workspace = join(j.dir, "docs");
    mkdirSync(workspace);
    const init = join(j.dir, "config", "init.ts");
    const peerInit = join(j.dir, "peer-init.ts");
    const flavor = 'import flavor from "@omfp/flavor"; export default ctx=>{ctx.plugin(flavor);';
    writeFileSync(peerInit, `${flavor}}`);
    const peer = await startDaemon({
      dataDir: join(j.dir, "peer"),
      workspaces: [workspace],
      userInit: peerInit,
      webDir: await webBundle(),
      model: { faux: new URL("../src/faux.ts", import.meta.url).pathname },
    });
    const c = client(peer);
    let stopped = false;
    try {
      const { workspaces } = await c.call("workspaces.list", {});
      const docs = workspaces[0];
      if (!docs) throw new Error("Missing peer workspace");
      await c.call("threads.create", { workspace: { id: docs.id }, title: "Publish", prompt: "hello peer" });
      const origin = `http://127.0.0.1:${peer.port}`;
      const tokenFile = join(j.dir, "peer-token");
      writeFileSync(tokenFile, peer.token);
      writeFileSync(
        init,
        `${flavor}ctx.workspaces.remote("docs",${JSON.stringify({ origin, machine: "build", tokenFile })});}`,
      );
      await j.call("workspaces.reload_init", {});
      await j.click(".omfp-thread-row", "Publish");
      const frame = await j.element("[data-testid=remote-workspace]");
      await j.session.frame(frame);
      await j.click("[data-testid=token-input]");
      await j.type("[data-testid=token-input]", "wrong-token", { enter: true });
      await j.element("[data-testid=token-rejected]");
      await j.click("[data-testid=token-input]");
      await j.type("[data-testid=token-input]", peer.token, { enter: true });
      await j.element("[data-testid=message]", "you said hello peer");
      expect(await j.texts("[data-testid=sidebar]")).toEqual([]);
      expect(await j.session.execute("return document.featurePolicy.allowsFeature('microphone')")).toBe(true);
      expect(await j.session.execute("return document.featurePolicy.allowsFeature('camera')")).toBe(false);
      await j.type("[data-testid=composer-input]", "from the panel", { enter: true });
      await j.element("[data-testid=message]", "you said from the panel");
      await j.session.frame();
      await j.screenshot("remote");
      await j.session.execute("window.peerFrame = document.querySelector('[data-testid=remote-workspace]')");
      await j.call("workspaces.reload_init", {});
      expect(await j.session.execute("return window.peerFrame.isConnected")).toBe(true);
      await j.session.frame(frame);
      await j.element("[data-testid=message]", "you said from the panel");
      await j.session.frame();
      c.close();
      await peer.stop();
      stopped = true;
      await j.element(".omfp-remote-bar", "offline");
      await j.element("[data-testid=remote-workspace][inert]");
      await j.element(".omfp-thread-row:disabled", "Publish");
      await j.click("[data-testid=add-thread]");
      await j.gone("[data-testid=remote-workspace]");
      expect(await j.session.execute("return location.origin")).toBe(j.origin);
    } finally {
      c.close();
      if (!stopped) await peer.stop();
    }
  },
  JOURNEY_MS,
);
