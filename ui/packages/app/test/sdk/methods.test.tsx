/** L4: `useMethod` (UI-900) over a fake client: a workspace method called through `workspace.call`. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { useMethod, type WidgetInfoScope, WidgetScope } from "../../src/sdk/index.ts";
import { renderWithHost } from "../support/host.tsx";

afterEach(cleanup);

const SCOPE: WidgetInfoScope = { instance: "greeter", reference: "./widgets/greeter", workspaceId: "w1" };

/** A widget greeting through the workspace's `hello` method. */
function Greeter() {
  const hello = useMethod<{ name: string }, string>("hello");
  const [text, setText] = useState("");
  return (
    <button
      type="button"
      data-testid="greet"
      onClick={() => hello({ name: "ada" }).then(setText, (error: unknown) => setText(`failed: ${String(error)}`))}
    >
      {text}
    </button>
  );
}

describe("useMethod", () => {
  // spec: UI-900
  test("calls the method of the widget's workspace through workspace.call and gives its result", async () => {
    const test = renderWithHost(
      <WidgetScope value={SCOPE}>
        <Greeter />
      </WidgetScope>,
    );
    fireEvent.click(screen.getByTestId("greet"));
    const [call] = test.client.callsTo("workspace.call");
    expect(call?.params).toEqual({ workspaceId: "w1", method: "hello", params: { name: "ada" } });
    await act(async () => {
      call?.resolve("hello ada");
    });
    expect(screen.getByTestId("greet").textContent).toBe("hello ada");
  });

  // spec: UI-900
  test("rejects without a workspace instead of calling", async () => {
    const test = renderWithHost(<Greeter />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("greet"));
    });
    expect(test.client.callsTo("workspace.call")).toEqual([]);
    expect(screen.getByTestId("greet").textContent).toBe("failed: Error: cannot call hello: no workspace");
  });
});
