/** L4: a read-only child thread's composer (AGT-421). */

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SELECTED_THREAD } from "../../../src/sdk/index.ts";
import { ComposerWidget } from "../../../src/widgets/chat/index.ts";
import { renderWithHost, testHost } from "../../support/host.tsx";
import { summary } from "./fixtures.ts";
import { THREAD } from "./harness.tsx";

afterEach(cleanup);

const PARENT = "01PARENT";

describe("child threads", () => {
  // spec: UI-1065
  test("a read-only child shows who started it and Stop in place of the composer", async () => {
    const test = testHost();
    test.client.answers.set("thread.abort", () => ({ steering: [], followUp: [] }));
    test.client.connected();
    test.client.index({
      threads: [
        { ...summary(THREAD), parentThreadId: PARENT, depth: 1, readOnly: true },
        { ...summary(PARENT), title: "The parent" },
      ],
    });
    test.host.window.set(SELECTED_THREAD, THREAD);
    renderWithHost(<ComposerWidget />, test);
    test.client.thread(THREAD, [{ kind: "pi", event: { type: "agent_start" } }]);
    test.flush();
    const user = userEvent.setup();
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.getByTestId("composer-read-only").textContent).toContain("read-only: started by");
    await user.click(screen.getByTestId("read-only-stop"));
    expect(test.client.callsTo("thread.abort").map((call) => call.params)).toEqual([{ threadId: THREAD }]);
    await user.click(screen.getByTestId("read-only-parent"));
    expect(test.host.window.get(SELECTED_THREAD)).toBe(PARENT);
  });
});
