/** L4: one press copies a block of code, wherever a window shows one (UI-2198). */

import { afterEach, describe, expect, test } from "bun:test";
import { Code, Markdown } from "@omfp/kit";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { CodeCopying } from "../../src/sdk/copy-code.tsx";
import { ClockContext, ERRORS, SUCCESSES } from "../../src/sdk/index.ts";
import { renderWithHost } from "../support/host.tsx";
import { ManualClock } from "../widgets/chat/harness.tsx";

afterEach(cleanup);

describe("copying a block of code", () => {
  // spec: UI-2198
  test("one press takes the whole block and says so on its button, with no toast over the text", async () => {
    const clock = new ManualClock(0);
    const { host } = renderWithHost(
      <ClockContext value={clock}>
        <CodeCopying>
          <Markdown text={"Then run:\n\n```sh\njust check\ngit push\n```"} />
          <Code block code="line 9" source={"line 1\nline 9\n"} />
        </CodeCopying>
      </ClockContext>,
    );
    const [first, second] = screen.getAllByRole("button", { name: "Copy snippet" });
    if (first === undefined || second === undefined) throw new Error("Each block should have a button");
    fireEvent.click(first);
    await waitFor(() => expect(first.dataset.copied).toBe("true"));
    expect(await navigator.clipboard.readText()).toBe("just check\ngit push");
    fireEvent.click(second);
    await waitFor(() => expect(second.dataset.copied).toBe("true"));
    expect(await navigator.clipboard.readText()).toBe("line 1\nline 9");
    expect(host.window.get(SUCCESSES)).toHaveLength(0);
    expect(host.announcer.getSnapshot().message).toBe("Copied the snippet");
    act(() => clock.advance(2000));
    expect(document.querySelector("[data-copied=true]")).toBeNull();
  });

  // spec: UI-2198
  test("a block without text yet leaves the clipboard as it is", async () => {
    await navigator.clipboard.writeText("kept");
    const { host } = renderWithHost(
      <CodeCopying>
        <Markdown text={"```sh\n"} />
      </CodeCopying>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy snippet" }));
    await act(async () => {});
    expect(await navigator.clipboard.readText()).toBe("kept");
    expect(host.window.get(ERRORS)).toHaveLength(0);
  });

  // spec: UI-2198, UI-520
  test("a refused clipboard is reported, and the button confirms nothing", async () => {
    const { clipboard } = navigator;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new DOMException("denied", "NotAllowedError")) },
    });
    try {
      const { host } = renderWithHost(
        <CodeCopying>
          <Code block code="just check" />
        </CodeCopying>,
      );
      const button = screen.getByRole("button", { name: "Copy snippet" });
      fireEvent.click(button);
      await waitFor(() => expect(host.window.get(ERRORS)[0]?.text).toContain("denied"));
      expect(button.dataset.copied).toBeUndefined();
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    }
  });
});
