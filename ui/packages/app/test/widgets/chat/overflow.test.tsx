/** L4: a reply that overflowed the context and that pi recovered from, as a quiet note (UI-1243). */

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import { MessageRow } from "../../../src/widgets/chat/message.tsx";
import { renderWithHost, testHost } from "../../support/host.tsx";

afterEach(cleanup);

function show(recovered: boolean) {
  renderWithHost(
    <MessageRow
      threadId="t1"
      cardKey="m1"
      streaming={false}
      continues={false}
      view={{
        role: "assistant",
        label: "Assistant",
        blocks: [],
        error: recovered ? undefined : "400 prompt is too long",
        steering: false,
        ...(recovered ? { recovered: true } : {}),
      }}
    />,
    testHost(),
  );
}

describe("an overflowed reply", () => {
  // spec: UI-1243
  test("shows the note that pi compacted and retried, not the provider's error", () => {
    show(true);
    expect(screen.getByTestId("message-recovered").textContent).toBe(
      "The request exceeded the model's context window: compacted and retried",
    );
    expect(screen.queryAllByTestId("message-error").length).toBe(0);
    cleanup();
    show(false);
    expect(screen.getByTestId("message-error").textContent).toBe("400 prompt is too long");
    expect(screen.queryAllByTestId("message-recovered").length).toBe(0);
  });
});
