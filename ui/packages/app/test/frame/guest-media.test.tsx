/** L4: the desktop guest media prompt over a fake main-process bridge (UI-1708). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Frame } from "../../src/frame/frame.tsx";
import { GuestMediaDialog, type GuestMediaPrompt } from "../../src/frame/guest-media.tsx";
import { renderWithHost } from "../support/host.tsx";

const prompt: GuestMediaPrompt = {
  id: "media-1",
  origin: "https://meet.example.test:8443",
  devices: ["camera", "microphone"],
};

function bridge() {
  let listener: ((request: GuestMediaPrompt | null) => void) | undefined;
  const answers: [string, boolean, boolean][] = [];
  const fake = {
    accept: true,
    subscribe(next: NonNullable<typeof listener>) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    answer(id: string, allowed: boolean, remember: boolean) {
      answers.push([id, allowed, remember]);
      return fake.accept;
    },
  };
  Object.defineProperty(window, "omfpGuestMedia", { configurable: true, value: fake });
  return {
    fake,
    answers,
    emit: (request: GuestMediaPrompt | null) => act(() => listener?.(request)),
    subscribed: () => listener !== undefined,
  };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "omfpGuestMedia");
});

const dialog = () => screen.getByRole("dialog", { name: "Media permission" });
const absent = () => screen.queryAllByTestId("guest-media-dialog").length;
const remember = () => within(dialog()).getByRole<HTMLInputElement>("checkbox", { name: "Remember for this site" });

// spec: UI-1708
test("the frame shows the exact origin and requested devices and allows once by default", async () => {
  const { emit, answers } = bridge();
  renderWithHost(<Frame registry={new Map()} />);
  expect(absent()).toBe(0);
  emit(prompt);
  expect(dialog().textContent).toContain(prompt.origin);
  expect(dialog().textContent).toContain("camera and microphone");
  expect(remember().checked).toBe(false);
  expect(document.activeElement?.getAttribute("data-testid")).toBe("guest-media-block");
  const allow = within(dialog()).getByRole<HTMLButtonElement>("button", { name: "Allow" });
  expect(allow.disabled).toBe(true);
  expect(answers).toEqual([]);
  await waitFor(() => expect(allow.disabled).toBe(false));
  await userEvent.setup().click(allow);
  expect(answers).toEqual([[prompt.id, true, false]]);
  expect(absent()).toBe(0);
});

// spec: UI-1708
test("remember applies only to the current explicit choice; Escape blocks once even when checked", async () => {
  const { emit, answers } = bridge();
  render(<GuestMediaDialog />);
  const user = userEvent.setup();
  emit(prompt);
  await user.click(remember());
  emit({ id: "media-2", origin: prompt.origin, devices: ["microphone"] });
  expect(remember().checked).toBe(false);
  expect(dialog().textContent).toContain("microphone");
  expect(dialog().textContent).not.toContain("camera");
  await user.click(remember());
  await user.keyboard("{Escape}");
  expect(answers).toEqual([["media-2", false, false]]);
  expect(absent()).toBe(0);
  emit(prompt);
  await user.click(remember());
  const block = within(dialog()).getByRole<HTMLButtonElement>("button", { name: "Block" });
  await waitFor(() => expect(block.disabled).toBe(false));
  await user.click(block);
  expect(answers).toEqual([
    ["media-2", false, false],
    [prompt.id, false, true],
  ]);
  expect(absent()).toBe(0);
});

// spec: UI-1708
test("clicking outside blocks once without saving the checked choice", async () => {
  const { emit, answers } = bridge();
  render(<GuestMediaDialog />);
  const user = userEvent.setup();
  emit(prompt);
  await user.click(remember());
  const overlay = document.querySelector<HTMLElement>(".omfp-modal-overlay");
  if (overlay === null) throw new Error("No modal overlay");
  await user.click(overlay);
  expect(answers).toEqual([[prompt.id, false, false]]);
  expect(absent()).toBe(0);
});

// spec: UI-1708
test("the shell can cancel without a reply, and unmounting denies the outstanding request and unsubscribes", () => {
  const { emit, answers, subscribed } = bridge();
  const { unmount } = render(<GuestMediaDialog />);
  emit(prompt);
  expect(absent()).toBe(1);
  emit(null);
  expect(absent()).toBe(0);
  expect(answers).toEqual([]);
  emit({ ...prompt, id: "media-2" });
  unmount();
  expect(subscribed()).toBe(false);
  expect(answers).toEqual([["media-2", false, false]]);
});

// spec: UI-1708
test("a rejected answer does not close the prompt or turn into an accepted choice", async () => {
  const { fake, emit, answers } = bridge();
  render(<GuestMediaDialog />);
  emit(prompt);
  fake.accept = false;
  const allow = within(dialog()).getByRole<HTMLButtonElement>("button", { name: "Allow" });
  await waitFor(() => expect(allow.disabled).toBe(false));
  await userEvent.setup().click(allow);
  expect(answers).toEqual([[prompt.id, true, false]]);
  expect(absent()).toBe(1);
  emit(null);
  expect(absent()).toBe(0);
});
