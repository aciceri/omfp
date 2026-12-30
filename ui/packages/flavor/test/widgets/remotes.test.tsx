/** The remote sidebar's links and stale state (UI-1727). */
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { FakeClient, renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import Remotes from "../../src/widgets/remotes/index.tsx";

afterEach(cleanup);

// spec: UI-1727
test("open remote destinations in their own origin and disable stale rows", async () => {
  const client = new FakeClient();
  let poll = () => {};
  const host = testHost(client, {
    filePoll: (check) => {
      poll = check;
      return () => {};
    },
  });
  client.connected();
  host.flush();
  let online = true;
  client.answers.set("user.call", () => [
    {
      name: "build",
      origin: "https://build.test",
      online,
      workspaces: [{ id: "w1", name: "docs" }],
      threads: [{ id: "t1", workspaceId: "w1", title: "Publish" }],
    },
  ]);
  renderWithHost(<Remotes />, host);
  const link = await screen.findByText("Publish");
  expect(link.getAttribute("href")).toBe("https://build.test/#thread=t1");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(screen.getByText("docs").getAttribute("href")).toBe("https://build.test/#workspace=w1");
  online = false;
  await act(async () => poll());
  await waitFor(() => expect(screen.getByText("Publish").getAttribute("href")).toBeNull());
  expect(screen.getByText(/offline/i)).toBeDefined();
  expect(screen.getByText("docs").getAttribute("href")).toBeNull();
});
