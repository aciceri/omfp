/** L4: `omfp:workspace` over a fake client. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DRAFT_THREAD, ERRORS, type OmfpHost, SELECTED_THREAD, SUCCESSES } from "../../../app/src/sdk/index.ts";
import { folder, thread, workspace } from "../../../app/test/support/fixtures.ts";
import { renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { WorkspaceWidget } from "../../src/widgets/workspace/index.ts";

afterEach(cleanup);

/** Renders the widget after `select` picked what the window shows (the thread `t1` by default). */
function setup(select: (host: OmfpHost) => void = (host) => host.window.set(SELECTED_THREAD, "t1")) {
  const base = testHost();
  base.client.answers.set("workspaces.update", () => ({}));
  select(base.host);
  const test = renderWithHost(<WorkspaceWidget />, base);
  test.client.connected();
  test.client.index({
    workspaces: [
      { ...workspace("w1", [folder("w1", "fe"), folder("w1", "be", "/src/be")]), name: "checkout" },
      { ...workspace("w2"), name: "other" },
    ],
    threads: [thread("t1", "one", "w1"), thread("t2", "two", "w1"), thread("t3", "three", "w2")],
  });
  test.flush();
  return { ...test, user: userEvent.setup() };
}

function rows(): HTMLElement[] {
  return screen.getAllByTestId("workspace-folder");
}

function row(name: string): HTMLElement {
  const found = rows().find((element) => element.dataset.name === name);
  if (found === undefined) {
    throw new Error(`no folder row ${name}`);
  }
  return found;
}

describe("omfp:workspace", () => {
  // spec: UI-025, DMN-027
  test("the header shows the selected thread's workspace: name, folder and a shared warning; no Rescan button", () => {
    const { client } = setup();
    expect(client.subscribed.some((topic) => topic.startsWith("workspace/"))).toBe(false);
    expect(screen.getByTestId("workspace-name").textContent).toBe("checkout");
    expect(screen.getByTestId("workspace-path").textContent).toBe("/work/w1");
    expect(screen.getByTestId("shared-warning").textContent).toBe("shared by 2 threads");
    expect(screen.queryByTestId("refresh-workspace")).toBeNull();
  });

  // spec: UI-025, UI-187
  test("the folders box is titled on its top border, with no repository actions", () => {
    setup();
    const folders = screen.getByRole("region", { name: "Folders" });
    expect(folders.classList.contains("omfp-bbox")).toBe(true);
    expect(folders.querySelector(".omfp-bbox__head > h3.omfp-bbox__label")?.textContent).toBe("Folders");
    expect(within(folders).getAllByTestId("workspace-folder").length).toBe(2);
    expect(screen.queryByTestId("add-repo")).toBeNull();
    expect(screen.queryByTestId("remove-repo")).toBeNull();
  });

  // spec: UI-025, UI-023
  test("without a selected thread it shows the draft thread's workspace, else none", () => {
    setup((host) => host.window.set(DRAFT_THREAD, { workspaceId: "w2" }));
    expect(screen.getByTestId("workspace-name").textContent).toBe("other");
    expect(screen.queryAllByTestId("workspace-folder")).toHaveLength(0);
    cleanup();
    setup(() => {});
    expect(screen.getByTestId("no-workspace")).toBeDefined();
  });

  // spec: UI-025, UI-520
  test("the folder path is copied to the clipboard, with a success toast", async () => {
    const { host, user } = setup();
    await user.click(screen.getByTestId("copy-workspace-path"));
    expect(await navigator.clipboard.readText()).toBe("/work/w1");
    await waitFor(() =>
      expect(host.window.get(SUCCESSES).map((success) => success.text)).toEqual(["Folder path copied"]),
    );
  });

  // spec: UI-025
  test("the name is edited in place", async () => {
    const { client, user } = setup();
    await user.click(screen.getByTestId("rename-workspace"));
    const input = screen.getByTestId("workspace-name-input");
    await user.clear(input);
    await user.type(input, "checkout-v2{Enter}");
    expect(client.callsTo("workspaces.update").map((call) => call.params)).toEqual([
      { workspaceId: "w1", name: "checkout-v2" },
    ]);
    expect(screen.getByTestId("workspace-name")).toBeDefined();
  });

  // spec: UI-025
  test("each top-level folder shows its name, and a symlink its target", () => {
    setup();
    expect(rows().map((element) => [element.dataset.name, element.dataset.link])).toEqual([
      ["fe", undefined],
      ["be", "true"],
    ]);
    expect(within(row("be")).getByTestId("folder-target").textContent).toBe("→ /src/be");
    expect(within(row("fe")).queryByTestId("folder-target")).toBeNull();
  });

  // spec: UI-025
  test("a failed rename lands in the window's errors", async () => {
    const { client, host, user } = setup();
    client.answers.delete("workspaces.update");
    await user.click(screen.getByTestId("rename-workspace"));
    const input = screen.getByTestId("workspace-name-input");
    await user.clear(input);
    await user.type(input, "renamed{Enter}");
    act(() => client.callsTo("workspaces.update")[0]?.reject(new Error("conflict: taken")));
    await waitFor(() => expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["conflict: taken"]));
  });
});
