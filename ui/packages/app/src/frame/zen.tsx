/**
 * Zen mode (UI-1986): a layout overlay over the active workspace that hides surrounding chrome (left column, strip,
 * mode line, phone bar, thread header, side pane, tab strips and composer key hints) so the meaningful I/O — the
 * transcript and composer, or the active view — fills the window. Mirrors Geobase Wiki's Zen: off by default,
 * remembered per browser in `localStorage` (`ZEN_MODE`), toggled via `window.zen` (`:zen`, `Space z`, `Alt-z`, or the
 * command palette), preserves focus when hiding the focused control, keeps errors and approvals visible, and leaves a
 * subtle floating command button on touch screens (hidden on hover-capable desktops until focused).
 */

import { Icon } from "@omfp/kit";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { MAC } from "../keymap/keymap.ts";
import { useCommand, useHost, useWindowState, ZEN_MODE } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";

const HINT_MS = 6000;

/**
 * Keeps `<html data-zen="true">` in sync with {@link ZEN_MODE}, registers `window.zen` (`:zen`), moves focus into the
 * main area if enabling Zen hid the focused element, and returns a transient status hint for {@link PaletteOverlay}.
 */
export function useZenMode(
  appRef: RefObject<HTMLDivElement | null>,
  phone: boolean,
): {
  readonly active: boolean;
  readonly hint: string;
} {
  const [zen, setZen] = useWindowState(ZEN_MODE);
  const [hint, setHint] = useState("");
  const text = strings.shell.zen;

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (zen) {
      root.setAttribute("data-zen", "true");
    } else {
      root.removeAttribute("data-zen");
    }
    return () => {
      root.removeAttribute("data-zen");
    };
  }, [zen]);

  // If entering Zen hid the element that held focus (e.g. a thread row or mode-line button), move focus into the main
  // view so keyboard chords (`Cmd+K`, `:`, `Space z`, `i`) stay alive.
  useEffect(() => {
    if (!zen) {
      setHint("");
      return;
    }
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      focused !== document.body &&
      !focused.checkVisibility?.() &&
      focused.getClientRects().length === 0
    ) {
      const target =
        appRef.current?.querySelector<HTMLElement>(
          ".omfp-frame__main [data-testid='composer-input'], .omfp-frame__main .omfp-view__item",
        ) ?? null;
      target?.focus({ preventScroll: true });
    }
  }, [zen, appRef]);

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(""), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);

  const apply = (next: boolean) => {
    setZen(next);
    if (next) {
      setHint(phone ? text.hintTouch : text.hintDesktop(MAC ? "Cmd+K" : "Ctrl+K"));
    } else {
      setHint("");
    }
  };

  useCommand({
    id: "window.zen",
    title: zen ? text.exit : text.enter,
    description: text.description,
    aliases: ["zen"],
    args: (before) => (before.length === 0 ? ["on", "off"] : []),
    optionalArgs: true,
    run: ([arg]) => {
      if (arg === "on") apply(true);
      else if (arg === "off") apply(false);
      else apply(!zen);
    },
  });

  return { active: zen, hint };
}

/**
 * The frame's own way to the command palette, plus Zen's transient hint pill. In Zen a subtle translucent `⋯` floats in
 * the corner (visually hidden on hover-capable desktops until focused via keyboard). A phone always has the button: its
 * other one is in the `phoneBar` slot's widget, which the keyboard covers, an init file may leave out, and a failed or
 * slow module never draws. The styles hide this one only while that other one shows (UI-2121).
 */
export function PaletteOverlay({ active, phone, hint }: { active: boolean; phone: boolean; hint: string }): ReactNode {
  const { commands } = useHost();
  if (!active && !phone) return null;
  return (
    <div className="omfp-zen-controls" data-testid="zen-controls">
      <button
        type="button"
        className="omfp-zen-commands omfp-focus-ring"
        data-testid="zen-commands"
        aria-label={strings.shell.zen.openCommands}
        aria-haspopup="dialog"
        // The palette acts in the scopes of what had the focus, and a press must not close the keyboard first.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => commands.run("palette.open", phone ? ["touch"] : [])}
      >
        <Icon name="ellipsis" />
      </button>
      <p className="omfp-zen-hint" role="status" data-testid="zen-hint">
        {hint}
      </p>
    </div>
  );
}
