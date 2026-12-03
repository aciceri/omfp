// omfp's core alone: without a user init file the window has no threads column and no flavor keys, a hint says how to
// load the default flavor, the core's view (header over the chat) shows a thread opened by its address and the agent
// answers in it, and `?` lists only the core's keys.

import { afterEach, test } from "bun:test";
import { Journey } from "../src/journey.ts";
import { Keys } from "../src/webdriver.ts";
import { JOURNEY_MS } from "./support.ts";

let journey: Journey | undefined;

afterEach(async () => {
  await journey?.stop();
  journey = undefined;
});

test(
  "without the flavor the window is the core: no threads column, a hint, the chat, the core's keys",
  async () => {
    journey = await Journey.start("core", { folders: ["alpha"], flavor: false });
    await journey.element("[data-testid=view]");
    await journey.gone("[data-testid=connection-banner]");
    await journey.element("[data-testid=no-flavor]", "No flavor loaded");
    await journey.gone("[data-testid=left-column]");
    await journey.element('[data-testid=widget][data-widget="omfp:header"]');
    await journey.element('[data-testid=widget][data-widget="omfp:chat"]');
    await journey.screenshot("core");

    // A thread opened by its address (`#thread=`, UI-218): the agent answers in the core's chat.
    const thread = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "hello core",
    });
    // A new load: the window reads its launch fragment when the page loads.
    await journey.session.navigate(`${journey.origin}/?core#token=${journey.daemon.token}&thread=${thread.id}`);
    await journey.element("[data-testid=message]", "you said hello core");

    // `?` is a core key; the help lists no Threads mode, whose keys are the flavor's.
    await journey.session.execute("document.activeElement?.blur();");
    await journey.keys("?");
    await journey.element("[data-testid=help] [data-section=normal]");
    await journey.gone("[data-testid=help] [data-section=threads]");
    await journey.keys(Keys.escape);
    await journey.gone("[data-testid=help]");

    await journey.click("[data-testid=no-flavor-close]");
    await journey.gone("[data-testid=no-flavor]");
  },
  JOURNEY_MS,
);
