/**
 * omfp's own context menu (UI-314..UI-319) on messages, files and threads, instead of the browser's or WebKit's: a
 * kit `Menu` in a `Popover` at the pointer, with the items of `sdk/context-menu.ts` (the built-in ones, then those of
 * init files and widgets) whose commands answer for the target. A right click opens it, a finger resting on the target
 * (UI-318), and `menu.open` (`Shift-F10`, the menu key, `:menu`) on the focused target (UI-317). Shift-right-click, a
 * text field, selected text and a target without items keep the native menu, as does a widget that handled the event;
 * where the window answers every right click (UI-1005, `text-menu.ts`), a text field and selected text get omfp's text
 * menu instead and the rest no menu, Shift-right-click alone keeping WebKit's. A right click in a native web view's
 * page that the Linux window reports (UI-1007) opens the page's menu: editing, its link and image, back, forward,
 * reload.
 */

import {
  actOnWebView,
  Menu,
  MenuItem,
  Popover,
  WEB_VIEW_MENU_EVENT,
  type WebViewMenu,
  type WebViewMenuAction,
  webViewMenuOf,
} from "@omfp/kit";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type ContextMenuEntry,
  type ContextTarget,
  type ContextTargetKind,
  contextMenuEntries,
  contextTargetAt,
  type OmfpHost,
  reportError,
  runContextEntry,
  type UrlActions,
  useCommand,
  useHost,
  useUrlActions,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { ownsEveryMenu, selectedAt, type TextAction, type TextMenu, textMenuAt } from "./text-menu.ts";

const text = strings.shell.contextMenu;

/** How long a finger rests on a target before its menu opens (the left column's drag waits as long, UI-623). */
export const MENU_LONG_PRESS_MS = 500;
/** How far a finger may move while resting; farther, it scrolls (or, once the menu opened, drags). */
const TOUCH_SLOP = 8;

/** What an open menu shows and does: a target's commands, the text menu's actions or a web page's. */
interface MenuItems {
  readonly kind: ContextTargetKind | "text" | "page";
  readonly items: readonly { readonly key: string; readonly title: string; readonly command?: string }[];
  /** Runs the item of `key`. */
  readonly run: (key: string) => void;
}

interface OpenMenu extends MenuItems {
  /** Which opening this is: a new one (another right click while open) places a new popover. */
  readonly serial: number;
  readonly x: number;
  readonly y: number;
}

const TEXT_TITLES: Readonly<Record<TextAction, string>> = {
  cut: text.cut,
  copy: text.copy,
  paste: text.paste,
  selectAll: text.selectAll,
};

/** The items of `target`'s menu, each running its command on the target. */
function targetItems(host: OmfpHost, target: ContextTarget, entries: readonly ContextMenuEntry[]): MenuItems {
  return {
    kind: target.kind,
    items: entries,
    run: (key) => {
      const entry = entries.find((candidate) => candidate.key === key);
      if (entry !== undefined) {
        runContextEntry(host.commands, entry, target);
      }
    },
  };
}

/** The items of the text menu `menu`, each saying so when the engine refused it. */
function textItems(host: OmfpHost, menu: TextMenu): MenuItems {
  return {
    kind: "text",
    items: menu.actions.map((action) => ({ key: action, title: TEXT_TITLES[action] })),
    run: (key) => {
      const action = menu.actions.find((candidate) => candidate === key);
      if (action !== undefined && !menu.run(action)) {
        reportError(host, text.refused(TEXT_TITLES[action]));
      }
    },
  };
}

/** The items of omfp's menu over a native view's page (UI-1007), each acting on that page or on what was clicked. */
function pageItems(urls: UrlActions, menu: WebViewMenu): MenuItems {
  const entries: { key: string; title: string; run: () => void }[] = [];
  const add = (key: string, title: string, run: () => void) => {
    entries.push({ key, title, run });
  };
  const act = (action: WebViewMenuAction) => () => actOnWebView(menu.id, action);
  if (menu.editable && menu.selection) {
    add("cut", text.cut, act("cut"));
  }
  if (menu.selection) {
    add("copy", text.copy, act("copy"));
  }
  if (menu.editable) {
    add("paste", text.paste, act("paste"));
    add("selectAll", text.selectAll, act("selectAll"));
  }
  const { link, image } = menu;
  if (link !== undefined && /^https?:/i.test(link)) {
    add("openLink", text.openLink, () => urls.open(link));
  }
  if (link !== undefined) {
    add("copyLink", text.copyLink, () => urls.copy(link));
  }
  if (image !== undefined) {
    add("copyImage", text.copyImage, () => urls.copy(image));
  }
  if (menu.canGoBack) {
    add("back", text.back, act("back"));
  }
  if (menu.canGoForward) {
    add("forward", text.forward, act("forward"));
  }
  add("reload", text.reload, act("reload"));
  return {
    kind: "page",
    items: entries.map(({ key, title }) => ({ key, title })),
    run: (key) => entries.find((entry) => entry.key === key)?.run(),
  };
}

/** Whether `element` is in a text field, whose own menu (paste, spelling) stays. */
function editable(element: Element): boolean {
  return element.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null;
}

/** Where a menu opened without a pointer shows: at the start of the element's first visible line. */
function elementPoint(element: Element): { x: number; y: number } {
  const box = element.getBoundingClientRect();
  return { x: box.left, y: Math.min(Math.max(box.top, 0), window.innerHeight) };
}

/** The window's context menu: listens to the page, holds the open menu and registers `menu.open`. */
export function ContextMenuLayer(): ReactNode {
  const host = useHost();
  const urls = useUrlActions();
  const [open, setOpen] = useState<OpenMenu | undefined>(undefined);
  const anchor = useRef<HTMLSpanElement>(null);
  const serial = useRef(0);
  /** Opens a menu of `items` at `x`, `y`. */
  const place = useCallback((items: MenuItems, x: number, y: number) => {
    serial.current += 1;
    setOpen({ serial: serial.current, ...items, x, y });
  }, []);
  /** Opens `target`'s menu at `x`, `y`; `false` when it has no item now. */
  const show = useCallback(
    (target: ContextTarget, x: number, y: number): boolean => {
      const entries = contextMenuEntries(host.commands, host.contextMenus, target);
      if (entries.length === 0) {
        return false;
      }
      place(targetItems(host, target, entries), x, y);
      return true;
    },
    [host, place],
  );
  const close = useCallback(() => setOpen(undefined), []);
  /**
   * The item chosen, run once the menu is gone: while it shows, its focus containment takes back any focus elsewhere,
   * and the text menu must give the field of the right click its focus before its editing command runs.
   */
  const chosen = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const run = chosen.current;
    if (open === undefined && run !== undefined) {
      chosen.current = undefined;
      run();
    }
  }, [open]);

  useEffect(() => {
    /** The finger resting on a target now: opens its menu at once (the native long-press menu came first). */
    let press: { readonly open: () => void; readonly stop: () => void; opened: boolean } | undefined;
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) {
        return;
      }
      // The native menu of a long press (Android's) opens ours instead, once.
      if (press !== undefined) {
        press.open();
        if (press.opened) {
          event.preventDefault();
        }
        return;
      }
      if (event.shiftKey) {
        return;
      }
      const element = event.target;
      // The keyboard's menu key fires it without a pointer position.
      const at = (shown: Element) =>
        event.clientX === 0 && event.clientY === 0 ? elementPoint(shown) : { x: event.clientX, y: event.clientY };
      // A text field, or selected text there: the text's menu, not the target's.
      const onText = editable(element) || selectedAt(element);
      const target = onText ? undefined : contextTargetAt(element);
      if (target !== undefined) {
        const point = at(target.element);
        if (show(target, point.x, point.y)) {
          event.preventDefault();
          return;
        }
      }
      // The rest keeps the engine's menu, unless the window answers every right click (UI-1005).
      if (!ownsEveryMenu()) {
        return;
      }
      event.preventDefault();
      const menu = onText ? textMenuAt(element) : undefined;
      if (menu !== undefined) {
        const point = at(element);
        place(textItems(host, menu), point.x, point.y);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || !event.isPrimary || !(event.target instanceof Element)) {
        return;
      }
      const target = contextTargetAt(event.target);
      if (target === undefined || editable(event.target)) {
        return;
      }
      press?.stop();
      const { pointerId, clientX: x, clientY: y } = event;
      const move = (moved: PointerEvent) => {
        if (moved.pointerId === pointerId && Math.hypot(moved.clientX - x, moved.clientY - y) > TOUCH_SLOP) {
          // Sooner it scrolls; once the menu opened, the finger drags (a thread row, UI-623) and the menu goes.
          if (current.opened) {
            close();
          }
          current.stop();
        }
      };
      const up = (released: PointerEvent) => {
        if (released.pointerId !== pointerId) {
          return;
        }
        current.stop();
        if (current.opened) {
          // The click that follows the release is part of the press, not a press on the target.
          const click = (followed: MouseEvent) => {
            followed.preventDefault();
            followed.stopPropagation();
          };
          window.addEventListener("click", click, { capture: true, once: true });
          setTimeout(() => window.removeEventListener("click", click, { capture: true }), 0);
        }
      };
      const cancel = (cancelled: PointerEvent) => {
        if (cancelled.pointerId === pointerId) {
          current.stop();
        }
      };
      const current = {
        opened: false,
        open: () => {
          clearTimeout(timer);
          if (!current.opened) {
            current.opened = show(target, x, y);
          }
        },
        stop: () => {
          clearTimeout(timer);
          if (press === current) {
            press = undefined;
          }
          window.removeEventListener("pointermove", move, { capture: true });
          window.removeEventListener("pointerup", up, { capture: true });
          window.removeEventListener("pointercancel", cancel, { capture: true });
        },
      };
      const timer = setTimeout(current.open, MENU_LONG_PRESS_MS);
      press = current;
      // Captured, as the press is: file links stop the propagation of their releases too.
      window.addEventListener("pointermove", move, { capture: true });
      window.addEventListener("pointerup", up, { capture: true });
      window.addEventListener("pointercancel", cancel, { capture: true });
    };
    // A right click in a native web view's page (UI-1007): the window's script dispatches it on the placeholder.
    const onPageMenu = (event: Event) => {
      const menu = webViewMenuOf(event);
      if (menu !== undefined) {
        place(pageItems(urls, menu), menu.x, menu.y);
      }
    };
    document.addEventListener("contextmenu", onContextMenu);
    // Captured: file links stop the propagation of their presses (a tool card's path, `omfp:changes`).
    document.addEventListener("pointerdown", onPointerDown, { capture: true });
    document.addEventListener(WEB_VIEW_MENU_EVENT, onPageMenu);
    return () => {
      press?.stop();
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
      document.removeEventListener(WEB_VIEW_MENU_EVENT, onPageMenu);
    };
  }, [host, urls, place, show, close]);

  useCommand({
    id: "menu.open",
    title: strings.shell.commands.menu,
    aliases: ["menu"],
    run: () => {
      const target = contextTargetAt(document.activeElement);
      const point = target === undefined ? undefined : elementPoint(target.element);
      // With nothing such focused, or a target without items now, it says what to focus.
      if (target === undefined || point === undefined || !show(target, point.x, point.y)) {
        reportError(host, text.noTarget);
      }
    },
  });

  if (open === undefined) {
    return null;
  }
  return (
    <>
      <span
        key={`anchor-${open.serial}`}
        ref={anchor}
        aria-hidden="true"
        className="omfp-context-menu__anchor"
        style={{ left: open.x, top: open.y }}
      />
      <Popover
        key={`menu-${open.serial}`}
        triggerRef={anchor}
        isOpen
        onOpenChange={(isOpen) => !isOpen && close()}
        placement="bottom start"
        offset={0}
        className="omfp-context-menu"
      >
        <Menu
          aria-label={text.label(open.kind)}
          data-testid="context-menu"
          data-target={open.kind}
          autoFocus="first"
          items={open.items}
          onAction={(key) => {
            chosen.current = () => open.run(String(key));
            close();
          }}
        >
          {(item) => (
            <MenuItem id={item.key} textValue={item.title} data-testid="context-menu-item" data-command={item.command}>
              {item.title}
            </MenuItem>
          )}
        </Menu>
      </Popover>
    </>
  );
}
