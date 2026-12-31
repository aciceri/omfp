/**
 * omfp's text menu (UI-1005, UI-1006, UI-2161) in desktop windows that set `window.omfpOwnMenus`. A field gets
 * its focus and selection back for native editing, including image paste. Outside fields, keep the selected text
 * itself. Even a cloned Range changes when a streaming or virtualized reply replaces its text nodes.
 */

/** What an item of the text menu does, as the engine's editing command of that name. */
export type TextAction = "cut" | "copy" | "paste" | "selectAll";

/** The text menu of one right click: its items, and how one runs on what that click had focused and selected. */
export interface TextMenu {
  readonly actions: readonly TextAction[];
  /** Runs `action` on the original selection or field. Returns `false` when the window refuses it. */
  readonly run: (action: TextAction) => boolean | Promise<boolean>;
}

/** Whether the window answers every right click itself, with no engine menu worth keeping (UI-1005). */
export function ownsEveryMenu(): boolean {
  return (window as Window & { omfpOwnMenus?: unknown }).omfpOwnMenus === true;
}

/** The `<input>` types holding text one can select, cut and paste. */
const TEXT_INPUTS: Readonly<Record<string, true>> = {
  text: true,
  search: true,
  url: true,
  tel: true,
  email: true,
  password: true,
  number: true,
};

/** The text field `element` is in: a text `<input>`, a `<textarea>` or an editable element; `undefined` outside one. */
function fieldAt(element: Element): HTMLElement | undefined {
  const field = element.closest("input, textarea, [contenteditable]:not([contenteditable='false'])");
  if (!(field instanceof HTMLElement) || (field instanceof HTMLInputElement && TEXT_INPUTS[field.type] !== true)) {
    return undefined;
  }
  return field;
}

/** The page's selected ranges now, copied: the menu's focus and click may change the live ones. */
function selectedRanges(selection: Selection): Range[] {
  return Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange());
}

/**
 * A press inside the highlight, including a selection spanning several elements. An unselected word can belong to
 * the very same paragraph. Without a pointer or layout, use the event target alone.
 */
function hitsSelection(selection: Selection, element: Element, { clientX: x, clientY: y }: MouseEvent): boolean {
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (!range.intersectsNode(element)) continue;
    if (x === 0 && y === 0) return true;
    const boxes = range.getClientRects();
    if (boxes.length === 0) return true;
    for (const r of boxes) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
  }
  return false;
}

/** Copy exactly what was highlighted when the menu opened, even if the DOM changes underneath it. */
export function selectionMenuAt(element: Element, event: MouseEvent): TextMenu | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !hitsSelection(selection, element, event)) return undefined;
  const value = selection.toString();
  if (!value) return undefined;
  // A plain HTTP page may lack the Clipboard API. Keep ranges only for that engine's native command.
  const ranges = typeof navigator.clipboard?.writeText === "function" ? undefined : selectedRanges(selection);
  return {
    actions: ["copy"],
    run: async () => {
      if (navigator.userActivation?.isActive === false) return false;
      if (ranges) return restoreAndRun(ranges, "copy", value);
      await navigator.clipboard.writeText(value);
      return true;
    },
  };
}

/** Selects `ranges` again (none: a field's own selection stays) and runs `action` on the selection. */
function restoreAndRun(ranges: readonly Range[], action: TextAction, expected?: string): boolean | Promise<boolean> {
  const selection = window.getSelection();
  if (selection !== null && ranges.length > 0) {
    selection.removeAllRanges();
    for (const range of ranges) {
      selection.addRange(range);
    }
  }
  if (expected !== undefined && selection?.toString() !== expected) return false;
  const { omfpEdit } = window as Window & {
    omfpEdit?: (action: Exclude<TextAction, "selectAll">) => boolean | Promise<boolean>;
  };
  if (action !== "selectAll" && omfpEdit !== undefined) {
    return omfpEdit(action);
  }
  // Select all is local; older desktop shells do not provide the native editing bridge.
  return typeof document.execCommand === "function" && document.execCommand(action);
}

/**
 * A text field offers Cut and Copy with text selected in it (Cut only where the field can change), Paste where it
 * can change and Select all.
 * An input without a selection range (`email`, `number`) does not say what is selected in it: Cut and Copy stay.
 * `undefined` when there is nothing to offer.
 */
export function fieldMenuAt(element: Element): TextMenu | undefined {
  const field = fieldAt(element);
  if (field === undefined) return undefined;
  const selection = window.getSelection();
  const ranges = selection === null ? [] : selectedRanges(selection);
  const control = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field : undefined;
  const changes = control === undefined ? field.isContentEditable : !control.readOnly && !control.disabled;
  const kept =
    control === undefined
      ? undefined
      : { start: control.selectionStart, end: control.selectionEnd, direction: control.selectionDirection };
  const selected =
    kept === undefined
      ? selection !== null && !selection.isCollapsed && field.contains(selection.anchorNode)
      : kept.start === null || kept.start !== kept.end;
  const actions: TextAction[] = [];
  if (selected && changes) {
    actions.push("cut");
  }
  if (selected) {
    actions.push("copy");
  }
  if (changes) {
    actions.push("paste");
  }
  actions.push("selectAll");
  return {
    actions,
    run: (action) => {
      field.focus({ preventScroll: true });
      if (control === undefined || kept === undefined) {
        return restoreAndRun(ranges, action);
      }
      // A text control keeps its own selection, which a focus may move: put it back where it has a selection range.
      if (kept.start !== null && kept.end !== null) {
        control.setSelectionRange(kept.start, kept.end, kept.direction ?? undefined);
      }
      return restoreAndRun([], action);
    },
  };
}
