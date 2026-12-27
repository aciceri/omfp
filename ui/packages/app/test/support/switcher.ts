/** Driving the model switcher of the message box (UI-2052). */

import { screen, waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";

/** The one button; it names the model and its effort. */
export function switcher(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("model-switcher");
}

export async function openSwitcher(user: UserEvent): Promise<HTMLElement> {
  if (screen.queryByTestId("model-switcher-dialog") === null) await user.click(switcher());
  return screen.findByTestId("model-switcher-dialog");
}

/** Picks one account, model or effort, leaving the switcher open as it stays for a user. */
export async function pick(user: UserEvent, name: string | RegExp): Promise<void> {
  await openSwitcher(user);
  await user.click(await screen.findByRole("option", { name }));
}

export async function closeSwitcher(user: UserEvent): Promise<void> {
  await user.keyboard("{Escape}");
  await waitFor(() => {
    if (screen.queryByTestId("model-switcher-dialog") !== null) throw new Error("the switcher is still open");
  });
}
