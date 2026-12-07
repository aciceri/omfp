/**
 * omfp's text menu (UI-1005, UI-1006) where the window answers every right click itself, the Linux desktop window,
 * whose page gets `window.omfpOwnMenus` from the window's own script: Cut, Copy, Paste and Select all on a text field,
 * Copy on text selected elsewhere. Clipboard actions go through the desktop shell's native editing commands, so a
 * paste is the field's own paste event, an image's included. The menu takes the focus and a click on it can drop the
 * selection: the focus and selection of the right click are kept and given back before the command runs.
 */

/** What an item of the text menu does, as the engine's editing command of that name. */
export type TextAction = "cut" | "copy" | "paste" | "selectAll";

/** The text menu of one right click: its items, and how one runs on what that click had focused and selected. */
export interface TextMenu {
  readonly actions: readonly TextAction[];
  /** Gives back the click's focus and selection, then runs `action`; `false` when the engine refused it. */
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
 * Whether text the page has selected lies in `element`, the one a right click landed on: the element holding the text
 * under the pointer. `Selection.containsNode` would not do: an element holding the whole selection is neither
 * contained in it nor partially contained.
 */
export function selectedAt(element: Element): boolean {
  const selection = window.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    selectedRanges(selection).some((range) => range.intersectsNode(element))
  );
}

/** Selects `ranges` again (none: a field's own selection stays) and runs `action` on the selection. */
function restoreAndRun(ranges: readonly Range[], action: TextAction): boolean | Promise<boolean> {
  const selection = window.getSelection();
  if (selection !== null && ranges.length > 0) {
    selection.removeAllRanges();
    for (const range of ranges) {
      selection.addRange(range);
    }
  }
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
 * The text menu of a right click on `element`: on a text field, Cut and Copy with text selected in it (Cut only where
 * the field can change), Paste where it can change and Select all; elsewhere, Copy on selected text reaching `element`.
 * An input without a selection range (`email`, `number`) does not say what is selected in it: Cut and Copy stay.
 * `undefined` when there is nothing to offer.
 */
export function textMenuAt(element: Element): TextMenu | undefined {
  const selection = window.getSelection();
  const ranges = selection === null ? [] : selectedRanges(selection);
  const field = fieldAt(element);
  if (field === undefined) {
    if (!selectedAt(element)) {
      return undefined;
    }
    return { actions: ["copy"], run: (action) => restoreAndRun(ranges, action) };
  }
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
