/**
 * The shell's command line and completion menu (UI-168), help dialog (UI-198), and which-key panel (UI-320).
 * These are presentational; the app supplies bindings, descriptions, and key handling.
 */

import { type HTMLAttributes, type ReactNode, type RefObject, useEffect, useRef } from "react";
import { Dialog as AriaDialog, Modal, ModalOverlay } from "react-aria-components";
import { BorderBox, BoxRule } from "./cards.tsx";
import { cx } from "./class.ts";
import { Kbd } from "./kbd.tsx";

export type CommandLineProps = HTMLAttributes<HTMLSpanElement>;

/**
 * The `:` line (UI-168): a gradient `:` prompt, then the input (give it the `omfp-cmd__input` class) or static
 * text.
 */
export function CommandLine({ className, children, ...props }: CommandLineProps) {
  return (
    <span {...props} className={cx("omfp-cmd", className)}>
      <span className="omfp-cmd__prompt" aria-hidden="true">
        :
      </span>
      {children}
    </span>
  );
}

export interface CommandMenuProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** The title after `╭─` (`commands` by default). */
  title?: ReactNode;
  /** The key row under the items (`tab`, `enter`, `esc` chips). */
  footer?: ReactNode;
  /** {@link CommandItem}s. */
  children?: ReactNode;
  /** Props of the list element (its `id`, `role`, `aria-*`). */
  listProps?: HTMLAttributes<HTMLDivElement>;
}

/** The command line's completions, a popover above it titled `╭─ commands` (UI-168). */
export function CommandMenu({
  title = "commands",
  footer,
  className,
  children,
  listProps,
  ...props
}: CommandMenuProps) {
  return (
    <div {...props} className={cx("omfp-popover omfp-cmdmenu", className)}>
      <div className="omfp-cmdmenu__title" aria-hidden="true">
        {title}
      </div>
      <div role="listbox" {...listProps}>
        {children}
      </div>
      {footer !== undefined && <div className="omfp-cmdmenu__foot">{footer}</div>}
    </div>
  );
}

export interface CommandItemProps extends HTMLAttributes<HTMLDivElement> {
  /** The command, without its colon. */
  command: string;
  /** How many leading characters of `command` the typed text matched. */
  matched?: number;
  description?: ReactNode;
  selected?: boolean;
}

/** One completion: `▸` and the soft gradient when selected, the matched part in tertiary bold. */
export function CommandItem({
  command,
  matched = 0,
  description,
  selected = false,
  className,
  ...props
}: CommandItemProps) {
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      {...props}
      className={cx("omfp-cmdmenu__item", className)}
      data-selected={selected || undefined}
    >
      <span className="omfp-cmdmenu__command">
        {matched > 0 && <b>{command.slice(0, matched)}</b>}
        {command.slice(matched)}
      </span>
      {description !== undefined && <span className="omfp-cmdmenu__description">{description}</span>}
    </div>
  );
}

export interface HelpDialogProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** The title on the top border (`help` by default). */
  title?: ReactNode;
  /** The dialog's accessible name. */
  label: string;
  /** The filter field above the sections. */
  filter: ReactNode;
  /** Metadata at the right end of the top border (the closing keys). */
  end?: ReactNode;
  /** Escape, a click outside or the caller's own close key. */
  onClose?: () => void;
  /** Renders in place, without the modal overlay (the `/kit` gallery). */
  inline?: boolean;
  /** {@link HelpSection}s, or an empty-state line. */
  children?: ReactNode;
}

/**
 * The help panel (UI-198): a modal border box titled `help` on its top border (UI-187) with a filter field and the
 * sections under it, which scroll on their own; Escape or a click outside closes it, and focus returns where it was.
 */
export function HelpDialog({
  title = "help",
  label,
  filter,
  end,
  onClose,
  inline = false,
  className,
  children,
  ...props
}: HelpDialogProps) {
  const dialog = (
    <AriaDialog aria-label={label} className="omfp-help-dialog">
      <BorderBox
        {...props}
        title={title}
        level={2}
        end={end}
        className={cx("omfp-help", className)}
        bodyClassName="omfp-help__body"
      >
        <div className="omfp-help__filter">{filter}</div>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region the keyboard must reach to scroll (UI-092). */}
        <section className="omfp-help__list" aria-label={label} tabIndex={0}>
          {children}
        </section>
      </BorderBox>
    </AriaDialog>
  );
  if (inline) {
    return <div className="omfp-modal omfp-help-modal">{dialog}</div>;
  }
  return (
    <ModalOverlay
      isOpen
      isDismissable
      onOpenChange={(open) => {
        if (!open) {
          onClose?.();
        }
      }}
      className="omfp-modal-overlay"
    >
      <Modal className="omfp-modal omfp-help-modal">{dialog}</Modal>
    </ModalOverlay>
  );
}

export interface HelpSectionProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** The label on the section's rule (`├─ normal ──┤`). */
  title: ReactNode;
  /** A line under the rule. */
  note?: ReactNode;
  /** {@link HelpRow}s. */
  children?: ReactNode;
}

/** One group of the help panel: a labelled rule (UI-187), an optional note, then its rows. */
export function HelpSection({ title, note, className, children, ...props }: HelpSectionProps) {
  return (
    <section {...props} className={cx("omfp-help__section", className)}>
      <BoxRule label={title} level={3} />
      {note !== undefined && <p className="omfp-help__note">{note}</p>}
      <dl className="omfp-help__rows">{children}</dl>
    </section>
  );
}

export interface HelpRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  /** Key chip labels (UI-148): `spc n`, `ctrl+c`, `:rescan`. */
  keys: readonly string[];
  /** A command's argument values, after its chips. */
  args?: string | undefined;
  description: ReactNode;
}

/** One binding or command of the help panel: its key chips, then what it does. */
export function HelpRow({ keys, args, description, className, ...props }: HelpRowProps) {
  return (
    <div {...props} className={cx("omfp-help__row", className)}>
      <dt className="omfp-help__keys">
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
        {args !== undefined && <span className="omfp-help__args">{args}</span>}
      </dt>
      <dd className="omfp-help__description">{description}</dd>
    </div>
  );
}

export interface WhichKeyProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** The chip label of the keys typed so far (`spc`, `g`), after `╭─`. */
  keys: string;
  /** The panel's accessible name. */
  label: string;
  /** The key row under the groups (`esc` cancel). */
  footer?: ReactNode;
  /** {@link WhichKeyGroup}s. */
  children?: ReactNode;
}

/**
 * The which-key panel (UI-320): a popover titled `╭─ <keys>` listing, in groups laid out in columns, the keys that
 * complete a started sequence. A labelled region that never takes the focus: the keys keep going to the page. When the
 * keys do not fit, only the groups scroll, between the title and the footer.
 */
export function WhichKey({ keys, label, footer, className, children, ...props }: WhichKeyProps) {
  const groups = useScrollEdges();
  return (
    <section {...props} aria-label={label} className={cx("omfp-popover omfp-whichkey", className)}>
      <div className="omfp-whichkey__title" aria-hidden="true">
        <Kbd>{keys}</Kbd>
      </div>
      <div ref={groups} className="omfp-whichkey__groups">
        {children}
      </div>
      {footer !== undefined && <div className="omfp-whichkey__foot">{footer}</div>}
    </section>
  );
}

/**
 * Marks the edges of an element scrolled vertically with more content past them (`data-more-start`, `data-more-end`),
 * like the view tab bars sideways (UI-452), so a cut list shows that it scrolls where scrollbars are overlays or hidden.
 * Marks again after every render (the content changed) and on every resize.
 */
function useScrollEdges(): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (element === null) {
      return undefined;
    }
    const mark = () => {
      element.toggleAttribute("data-more-start", element.scrollTop > 1);
      element.toggleAttribute("data-more-end", element.scrollTop + element.clientHeight < element.scrollHeight - 1);
    };
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(mark);
    observer?.observe(element);
    element.addEventListener("scroll", mark, { passive: true });
    mark();
    return () => {
      observer?.disconnect();
      element.removeEventListener("scroll", mark);
    };
  });
  return ref;
}

export interface WhichKeyGroupProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** The group's name above its keys (`threads`); none when the panel has a single group. */
  title?: string | undefined;
  /** {@link WhichKeyItem}s. */
  children?: ReactNode;
}

/** One group of the which-key panel: its name (read before its keys), then its keys. */
export function WhichKeyGroup({ title, children, ...props }: WhichKeyGroupProps) {
  return (
    <div {...props}>
      {title !== undefined && <div className="omfp-whichkey__group-title">{title}</div>}
      <dl className="omfp-whichkey__rows">{children}</dl>
    </div>
  );
}

export interface WhichKeyItemProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  /** The next key's chip label (`n`, `spc`). */
  chip: string;
  description: ReactNode;
  /** The binding's arguments, after the description. */
  args?: string | undefined;
  /** `prefix`: the key starts longer bindings, the description names them (`help…`); `command` by default. */
  kind?: "command" | "prefix";
  /** No command answers to the key now: dimmed. */
  disabled?: boolean;
}

/** One key of the which-key panel: its chip, an arrow, then what it runs or the group it opens. */
export function WhichKeyItem({
  chip,
  description,
  args,
  kind = "command",
  disabled = false,
  className,
  ...props
}: WhichKeyItemProps) {
  return (
    <div
      {...props}
      className={cx("omfp-whichkey__item", className)}
      data-kind={kind}
      data-disabled={disabled || undefined}
    >
      <dt className="omfp-whichkey__key">
        <Kbd>{chip}</Kbd>
        <span className="omfp-whichkey__arrow" aria-hidden="true">
          →
        </span>
      </dt>
      <dd className="omfp-whichkey__description">
        {description}
        {args !== undefined && <span className="omfp-whichkey__args">{args}</span>}
      </dd>
    </div>
  );
}
