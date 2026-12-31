/**
 * The `:` command line (UI-095), also the command palette: an input with a listbox of completions (ARIA combobox
 * pattern). Tab completes, the arrows move through the options, Enter runs the line (or the highlighted option),
 * Escape closes. Commands run in the scopes around the element that had the focus before the line opened, and the
 * focus goes back there first. `cmdline.open` with arguments opens the line on them, followed by a space, so a
 * command with arguments can immediately offer its completions. A highlighted option whose command has a `preview`
 * shows it until the highlight moves or the line closes without running it (UI-1002). A live update can move
 * the highlighted command but cannot silently substitute the new occupant of its row (UI-1977).
 */

import { CommandItem, CommandMenu, Kbd, KeyHint, ModeSegment, CommandLine as Prompt } from "@omfp/kit";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useReducer, useRef, useState } from "react";
import { CMDLINE_ATTRIBUTE } from "../keymap/handler.ts";
import { type Binding, keyLabel, keysFor } from "../keymap/keymap.ts";
import { reportError, scopesAt, useCommand, useHost } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { type Completion, completions, onlyScope, parseCommandLine } from "./cmdline.ts";

const text = strings.shell.frame;

export function CommandLine({ bindings }: { bindings: readonly Binding[] }): ReactNode {
  // The line's first text while open; `undefined` while closed.
  const [open, setOpen] = useState<string | undefined>(undefined);
  const previous = useRef<Element | null>(null);
  useCommand({
    id: "cmdline.open",
    title: strings.shell.commands.cmdline,
    run: (args) => {
      previous.current = document.activeElement;
      setOpen(args.length === 0 ? "" : `${args.join(" ")} `);
    },
  });
  if (open === undefined) {
    return null;
  }
  /** Closes the line; `refocus` puts the focus back where it was (not when the user clicked elsewhere). */
  const close = (refocus: boolean) => {
    setOpen(undefined);
    const back = previous.current;
    if (refocus && back instanceof HTMLElement && back.isConnected) {
      back.focus();
    }
  };
  return (
    <CommandLineInput initial={open} bindings={bindings} close={close} scopes={() => scopesAt(previous.current)} />
  );
}

function CommandLineInput({
  initial,
  bindings,
  close,
  scopes,
}: {
  initial: string;
  bindings: readonly Binding[];
  close: (refocus: boolean) => void;
  scopes: () => string[];
}): ReactNode {
  const host = useHost();
  const { commands } = host;
  const [value, setValue] = useState(initial);
  const [selection, select] = useState<Completion | "removed" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const listId = useId();
  // Completions follow commands registered or removed while the line is open.
  const [, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => commands.subscribe(changed), [commands]);
  const options = completions(value, commands.list(), scopes());
  const chosen = selection === "removed" ? undefined : selection;
  const index = chosen === undefined ? -1 : options.findIndex((option) => sameChoice(option, chosen));
  const active = index < 0 ? undefined : index;
  const highlighted = active === undefined ? undefined : options[active];
  if (chosen && !highlighted) select("removed");
  const message = selection === "removed" ? text.choiceRemoved : error;
  // A registration or its arguments may also change before the next render.
  const stillOffered = (option: Completion) =>
    completions(value, commands.list(), scopes()).some((current) => sameChoice(current, option));
  const takesNewWords = () => {
    const parsed = parseCommandLine(value);
    return (
      parsed !== undefined &&
      /\s/.test(value.trimStart()) &&
      commands.resolve(parsed.name, scopes(), parsed.args)?.freeArgs === true
    );
  };
  // The arrows move the highlight past the menu's visible rows: keep the highlighted option in view (UI-336).
  useEffect(() => {
    if (active !== undefined) {
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [active, listId]);
  // UI-1002: the highlighted option's preview; running it keeps what the preview shows (`undo` dropped first).
  const undo = useRef<(() => void) | undefined>(undefined);
  const scopesNow = useRef(scopes);
  scopesNow.current = scopes;
  const highlightedLine = highlighted?.value;
  useEffect(() => {
    const parsed = highlightedLine === undefined ? undefined : parseCommandLine(highlightedLine);
    if (parsed !== undefined) {
      const command = commands.resolve(parsed.name, scopesNow.current(), parsed.args);
      undo.current = command?.preview?.(parsed.args);
    }
    return () => {
      undo.current?.();
      undo.current = undefined;
    };
  }, [highlightedLine, commands]);
  const run = (line: string, option?: Completion) => {
    const parsed = parseCommandLine(line);
    if (parsed === undefined) {
      close(true);
      return;
    }
    const where = scopes();
    // With the arguments: a command may answer for some only (a thread id, UI-316).
    const target = commands.resolve(parsed.name, where, parsed.args);
    if (option && (target?.id !== option.command || !stillOffered(option))) {
      select("removed");
      return;
    }
    if (target === undefined) {
      const scope = onlyScope(parsed.name, commands.list());
      setError(scope === undefined ? text.unknownCommand(parsed.name) : text.scopedCommand(parsed.name, scope));
      return;
    }
    // Running the previewed option keeps its preview; running another undoes it first (it may change less).
    if (line !== highlightedLine) {
      undo.current?.();
      undo.current = undefined;
    }
    close(true);
    // Restoring focus runs widget code synchronously. A new registration,
    // even with the same name, did not receive this user's confirmation.
    if ((option && !stillOffered(option)) || commands.resolve(parsed.name, scopes(), parsed.args) !== target) {
      reportError(host, text.choiceChangedOnFocus);
      return;
    }
    undo.current = undefined;
    void target.run(parsed.args);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const handled = handleKey(event.key, event.shiftKey);
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const handleKey = (key: string, shift: boolean): boolean => {
    switch (key) {
      case "Escape":
        close(true);
        return true;
      case "Enter":
        if (selection !== "removed") run(highlighted?.value ?? lineToRun(value, options, takesNewWords()), highlighted);
        return true;
      case "Tab": {
        const choice = highlighted ?? options[0];
        if (selection !== "removed" && choice !== undefined && !shift) {
          if (!stillOffered(choice)) {
            select("removed");
            return true;
          }
          setValue(`${choice.value} `);
          select(undefined);
        }
        return true;
      }
      case "ArrowDown":
      case "ArrowUp": {
        const next = step(active, options.length, key === "ArrowDown" ? 1 : -1);
        if (next !== undefined) {
          select(options[next]);
          setError(undefined);
        }
        return true;
      }
      default:
        return false;
    }
  };
  const typed = value.trimStart().toLowerCase();
  return (
    <div className="omfp-cmdline" data-testid="command-line">
      <CommandMenu
        className="omfp-cmdline__menu"
        title={text.commandMenu}
        hidden={options.length === 0}
        listProps={{ id: listId, "aria-label": text.commandLine }}
        footer={<MenuKeys />}
      >
        {options.map((option, index) => (
          <CommandOption
            key={option.value}
            id={`${listId}-${index}`}
            option={option}
            matched={option.value.toLowerCase().startsWith(typed) ? typed.length : 0}
            selected={index === active}
            keys={keysFor(bindings, option.command)}
            onChoose={() => run(option.value, option)}
          />
        ))}
      </CommandMenu>
      <Prompt>
        <input
          className="omfp-cmd__input"
          data-testid="command-line-input"
          {...{ [CMDLINE_ATTRIBUTE]: "" }}
          role="combobox"
          aria-label={text.commandLine}
          aria-expanded={options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={highlighted === undefined ? undefined : `${listId}-${active}`}
          autoComplete="off"
          // Commands are lower case and no prose (UI-2115).
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          // biome-ignore lint/a11y/noAutofocus: the line opens on `:` and takes the focus
          autoFocus
          // The caret after the text the line opened on.
          onFocus={(event) => event.currentTarget.setSelectionRange(value.length, value.length)}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            select(undefined);
            setError(undefined);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => close(false)}
        />
      </Prompt>
      {message !== undefined && (
        <ModeSegment kind="error" role="alert" data-testid="command-line-error">
          {message}
        </ModeSegment>
      )}
    </div>
  );
}

/** The key row of the completion menu: `tab` complete, `enter` run, `esc` cancel (UI-168). */
export function MenuKeys(): ReactNode {
  return (
    <>
      <KeyHint>
        <Kbd>{keyLabel("Tab")}</Kbd>
        <span>{text.commandKeys.complete}</span>
      </KeyHint>
      <KeyHint>
        <Kbd>{keyLabel("Enter")}</Kbd>
        <span>{text.commandKeys.run}</span>
      </KeyHint>
      <KeyHint>
        <Kbd>{keyLabel("Escape")}</Kbd>
        <span>{text.commandKeys.cancel}</span>
      </KeyHint>
    </>
  );
}

function sameChoice(a: Completion, b: Completion): boolean {
  return a.command === b.command && a.value === b.value;
}

/** The typed line when it is a completion itself or its command takes new words (`literal`), else the first
 * completion it starts (`arch` → `archive`). */
function lineToRun(value: string, options: readonly Completion[], literal: boolean): string {
  const typed = value.trim();
  if (literal || options.some((option) => option.value === typed)) {
    return typed;
  }
  return options.find((option) => option.value.startsWith(typed))?.value ?? typed;
}

function step(active: number | undefined, count: number, delta: number): number | undefined {
  if (count === 0) {
    return undefined;
  }
  if (active === undefined) {
    return delta > 0 ? 0 : count - 1;
  }
  return (active + delta + count) % count;
}

function CommandOption({
  id,
  option,
  matched,
  selected,
  keys,
  onChoose,
}: {
  id: string;
  option: Completion;
  matched: number;
  selected: boolean;
  keys: readonly string[];
  onChoose: () => void;
}): ReactNode {
  return (
    <CommandItem
      id={id}
      command={option.value}
      matched={matched}
      selected={selected}
      description={
        <>
          <span className="omfp-cmdline__title">{option.title}</span>
          {keys.map((key) => (
            <Kbd key={key}>{keyLabel(key)}</Kbd>
          ))}
        </>
      }
      data-testid="command-option"
      data-value={option.value}
      // Keeps the focus in the input, which would otherwise blur and close the line before the click.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    />
  );
}
