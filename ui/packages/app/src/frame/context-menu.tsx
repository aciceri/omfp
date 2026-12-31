/**
 * omfp's own context menu (UI-314..UI-319) on messages, files and threads, instead of the browser's or WebKit's: a
 * kit `Menu` in a `Popover` at the pointer, with the items of `sdk/context-menu.ts` (the built-in ones, then those of
 * init files and widgets) whose commands answer for the target. A right click opens it, and `menu.open` (`Shift-F10`,
 * the menu key, `:menu`) on the focused target (UI-317). A touch's long press keeps the phone's own text selection
 * and menu (UI-314). Shift-right-click, a text field, selected text and a target without items keep the native menu,
 * as does a widget that handled the event. Where the window answers every right click (UI-1005, `text-menu.ts`),
 * a field or a selection at the press (UI-2161) gets omfp's text menu. Shift-right-click keeps the native menu.
 * A web address (UI-2162) gets its own actions alongside Copy when the address is highlighted.
 * A right click in a native web view's page that the Linux window reports (UI-1007) opens the page's menu:
 * editing, its link and image, back, forward, reload.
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
import { linkAt } from "./link-menu.ts";
import { fieldMenuAt, ownsEveryMenu, selectionMenuAt, type TextAction, type TextMenu } from "./text-menu.ts";

const text = strings.shell.contextMenu;

/** What an open menu shows and does: a target's commands, the text menu's actions or a web page's. */
interface MenuItems {
  readonly kind: ContextTargetKind | "text" | "link" | "page";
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

interface Action {
  readonly key: string;
  readonly title: string;
  readonly run: () => void;
}

/** Text, links and embedded pages act on the click itself, independently of the focused message. */
function actionItems(kind: "text" | "link" | "page", entries: readonly Action[]): MenuItems {
  return {
    kind,
    items: entries.map(({ key, title }) => ({ key, title })),
    run: (key) => entries.find((entry) => entry.key === key)?.run(),
  };
}

function textActions(host: OmfpHost, menu: TextMenu): readonly Action[] {
  return menu.actions.map((action) => ({
    key: action,
    title: TEXT_TITLES[action],
    run: async () => {
      try {
        if (await menu.run(action)) return;
      } catch {
        // A disconnected or refusing desktop bridge is reported like a refused editing command.
      }
      reportError(host, text.refused(TEXT_TITLES[action]));
    },
  }));
}

/** Embedded pages can also supply a non-web link. Only offer to copy those (UI-1007). */
function linkActions(urls: UrlActions, link: string): readonly Action[] {
  const copy = { key: "copyLink", title: text.copyLink, run: () => urls.copy(link) };
  return /^https?:/i.test(link)
    ? [{ key: "openLink", title: text.openLink, run: () => urls.open(link) }, copy]
    : [copy];
}

/** The items of omfp's menu over a native view's page (UI-1007), each acting on that page or on what was clicked. */
function pageItems(urls: UrlActions, menu: WebViewMenu): MenuItems {
  const entries: Action[] = [];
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
  if (link !== undefined) {
    entries.push(...linkActions(urls, link));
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
  return actionItems("page", entries);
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
    /** The pointer of the last press, for engines whose `contextmenu` is no `PointerEvent` (Firefox). */
    let lastPointer = "";
    // The secondary press can change focus and collapse a selection before contextmenu (UI-2161).
    let pressed: { readonly element: Element; readonly menu: TextMenu } | undefined;
    const cancelPress = () => {
      pressed = undefined;
    };
    const onContextMenu = (event: MouseEvent) => {
      const press = pressed;
      pressed = undefined;
      if (event.defaultPrevented || !(event.target instanceof Element)) {
        return;
      }
      // A touch's long press (Android's) keeps the phone's own selection and menu.
      if (("pointerType" in event ? event.pointerType : lastPointer) === "touch") {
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
      const field = editable(element);
      const selected = field ? undefined : press?.element === element ? press.menu : selectionMenuAt(element, event);
      if (selected && !ownsEveryMenu()) return;
      const link = field ? undefined : linkAt(element, event);
      if (link !== undefined) {
        const point = at(element);
        const entries = selected ? textActions(host, selected) : [];
        place(actionItems("link", [...entries, ...linkActions(urls, link)]), point.x, point.y);
        event.preventDefault();
        return;
      }
      const target = field || selected ? undefined : contextTargetAt(element);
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
      const menu = field ? fieldMenuAt(element) : selected;
      if (menu !== undefined) {
        const point = at(element);
        place(actionItems("text", textActions(host, menu)), point.x, point.y);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      lastPointer = event.pointerType;
      pressed = undefined;
      const element = event.target;
      if (
        (event.button === 2 || (event.button === 0 && event.ctrlKey)) &&
        !event.shiftKey &&
        lastPointer !== "touch" &&
        ownsEveryMenu() &&
        element instanceof Element &&
        !editable(element)
      ) {
        const menu = selectionMenuAt(element, event);
        if (menu) pressed = { element, menu };
      }
    };
    // A right click in a native web view's page (UI-1007): the window's script dispatches it on the placeholder.
    const onPageMenu = (event: Event) => {
      const menu = webViewMenuOf(event);
      if (menu !== undefined) {
        place(pageItems(urls, menu), menu.x, menu.y);
      }
    };
    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("pointerdown", onPointerDown, { capture: true });
    document.addEventListener("pointercancel", cancelPress, { capture: true });
    document.addEventListener("keydown", cancelPress, { capture: true });
    document.addEventListener(WEB_VIEW_MENU_EVENT, onPageMenu);
    return () => {
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
      document.removeEventListener("pointercancel", cancelPress, { capture: true });
      document.removeEventListener("keydown", cancelPress, { capture: true });
      document.removeEventListener(WEB_VIEW_MENU_EVENT, onPageMenu);
    };
  }, [host, urls, place, show]);

  useCommand({
    id: "menu.open",
    title: strings.shell.commands.menu,
    aliases: ["menu"],
    run: () => {
      const focused = document.activeElement;
      if (focused && !editable(focused)) {
        const link = linkAt(focused);
        if (link !== undefined) {
          const point = elementPoint(focused);
          place(actionItems("link", linkActions(urls, link)), point.x, point.y);
          return;
        }
      }
      const target = contextTargetAt(focused);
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
