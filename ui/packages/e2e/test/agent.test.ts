// The agent's tools as the window shows them: an `ask` form answered in the chat (the agent continues with the
// answer), an `omfp_card` drawn in its tool card, a background job in the header's badge, a subagent as a read-only
// child thread nested under its parent, and prompts queued while the agent is busy.

import { afterEach, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

test(
  "an ask form answered in the chat lets the agent go on with the answer",
  async () => {
    const journey = await start("ask", { folders: ["alpha"] });
    await journey.openThread("alpha", "ask");
    await journey.element("[data-testid=interaction] [data-testid=form-form]");
    await journey.click("[data-testid=interaction] label", "Blue");
    await journey.screenshot("form");
    await journey.click("[data-testid=interaction] [data-testid=interaction-submit]");
    await journey.gone("[data-testid=interaction]");
    // The answer streams in: wait for the part carrying the form's value, not just its first words.
    await journey.element("[data-testid=message]", '"color": "blue"');
  },
  JOURNEY_MS,
);

test(
  "omfp_card draws its component in the tool's card",
  async () => {
    const journey = await start("card", { folders: ["alpha"] });
    await journey.openThread("alpha", "card");
    await journey.element("[data-testid=card-widget] [data-testid=card-hello]", "hello from a card");
    await journey.element("[data-testid=message]", "omfp_card done");
    await journey.screenshot("card");
  },
  JOURNEY_MS,
);

test(
  "a background job shows in the header's badge and its list",
  async () => {
    const journey = await start("background", { folders: ["alpha"] });
    await journey.openThread("alpha", "job sleep 60");
    await journey.element("[data-testid=message]", "job_start done");
    await journey.click("[data-testid=background-badge]");
    await journey.element("[data-testid=background-row]", "sleep 60");
    await journey.screenshot("badge");
  },
  JOURNEY_MS,
);

test(
  "a subagent the agent starts is a read-only child thread under its parent, which hears its result",
  async () => {
    const journey = await start("subagents", { folders: ["alpha"] });
    // The subagent's own model waits on a gate, so it is still running while the window looks.
    const gate = join(journey.dir, "subagent-gate");
    await journey.openThread("alpha", `task slow ${gate}`);
    await journey.element("[data-testid=message]", "task done");
    // Nested one step under its parent, with the parent's toggle.
    await journey.element("[data-testid=thread-children-toggle][aria-expanded=true]");
    await journey.click(".omfp-thread[data-depth='1'] [data-testid=thread-row]", "Helper");
    await journey.element(
      "[data-testid=composer-read-only]",
      "You can’t send prompts here. The agent may still edit files.",
    );
    await journey.element("[data-testid=read-only-stop]");
    await journey.screenshot("subagent");
    // Back to the parent; once the gate opens, the result reaches it as a message its agent answers.
    await journey.click("[data-testid=read-only-parent]");
    writeFileSync(gate, "");
    // The model's Markdown shows the name as code: its backticks are not in the text.
    await journey.element("[data-testid=message]", "you said Subagent Helper");
    await journey.element("[data-testid=message]", "slow done subagent-gate");
    // Finished, the read-only child is archived: it leaves the active list.
    await journey.gone(".omfp-thread[data-depth='1']:not([data-archived])");
  },
  JOURNEY_MS,
);

test(
  "a prompt sent while the agent is busy waits as a queue chip, then runs",
  async () => {
    const journey = await start("queue", { folders: ["alpha"] });
    const gate = join(journey.dir, "gate");
    await journey.openThread("alpha", `slow ${gate}`);
    await journey.element("[data-testid=composer][data-busy=true]");
    await journey.type("[data-testid=composer-input]", "second", { enter: true });
    await journey.element("[data-testid=queue-chip]", "second");
    await journey.screenshot("queued");
    writeFileSync(gate, "");
    await journey.element("[data-testid=message]", "slow done");
    await journey.element("[data-testid=message]", "you said second");
    await journey.gone("[data-testid=queue-chip]");
  },
  JOURNEY_MS,
);
