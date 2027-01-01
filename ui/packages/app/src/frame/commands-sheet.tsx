/**
 * The window's searchable palette for desktop and phone (UI-460..464, UI-1775..1779, UI-2158, UI-2195).
 * Selection stays local until a deliberate choice. A command runs against the original focus, after the modal closes.
 */
import { Button, Dialog, Icon, IconButton, type IconName, Kbd, TextField } from "@omfp/kit";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Binding, bindingsIn, keyLabel, MAC, type WindowMode } from "../keymap/keymap.ts";
import type { usePalette } from "../keymap/palette.ts";
import {
  currentWorkspaceId,
  SELECTED_THREAD,
  scopesAt,
  useCall,
  useCommand,
  useHost,
  useReportError,
  useSupports,
  useThreadActions,
  useThreads,
  useWindowState,
  useWorkspaces,
} from "../sdk/index.ts";
import type { ShellViews } from "../sdk/shell-controls.ts";
import { strings } from "../strings/index.ts";
import { SEARCH_DELAY_MS } from "../vm/threads.ts";
import { relativeAge } from "../widgets/threads/age.ts";
import { grouped } from "./commands-sheet.ts";
import {
  asksForArgs,
  buildChoices,
  type Choice,
  filterChoices,
  latestWorkspaceThread,
  parsePaletteQuery,
  type Shelf,
} from "./palette-model.ts";
import { PaletteSettings } from "./palette-settings.tsx";
import { WorkspaceChanges } from "./workspace-changes.tsx";

const text = strings.shell.palette;
const mobile = strings.shell.commandsSheet;
const BACK_ENTRY = "omfpCommandsSheet";
const STEP = 40;
const none: ReadonlyMap<string, string> = new Map();
const icons = new Map<string, IconName>([
  ["thread.new", "plus"],
  ["thread.access", "external-link"],
  ["thread.archive", "archive"],
  ["window.theme", "settings-2"],
  ["window.zen", "fold-vertical"],
  ["window.io", "wrench"],
  ["view.thinking", "brain"],
  ["side.toggle", "panel-right"],
  ["help.messages", "message-square"],
  ["palette.customize", "wrench"],
  ["swarm.open", "git-fork"],
  ["file.open", "folder-open"],
  ["thread.search", "search"],
  ["cmdline.open", "terminal"],
]);
function choiceIcon(row: Choice): IconName {
  if (row.kind === "workspace") return "folder";
  if (row.kind === "thread") return row.archived ? "archive" : "message-square";
  if (row.kind === "view") return "panel-right";
  return icons.get(row.id) ?? (row.custom ? "settings-2" : "command");
}

export interface PaletteProps {
  readonly workspaceId: string | undefined;
  readonly phone: boolean;
  readonly standalone: boolean;
  readonly state: ReturnType<typeof usePalette>;
  readonly views: ShellViews;
}

export function PaletteButton({ bindings, mode }: { bindings: readonly Binding[]; mode: WindowMode }) {
  const { commands } = useHost();
  const keys = bindingsIn(bindings, mode).filter((b) => b.command === "palette.open");
  const preferred =
    keys.find((b) => b.keys === (MAC ? "Meta-k" : "Ctrl-k")) ??
    keys.find((b) => b.keys.startsWith(MAC ? "Meta-" : "Ctrl-")) ??
    keys[0];
  const key = preferred && keyLabel(preferred.keys);
  return (
    <Button
      data-testid="palette-open"
      className="omfp-palette-open"
      variant="quiet"
      size="sm"
      aria-label={key ? text.displayKey(key) : text.title}
      aria-haspopup="dialog"
      preventFocusOnPress
      onMouseDown={(e) => {
        // UI-1789. The body cannot be refocused like a control. Keep the click from making
        // this button the dialog's return target, which would take Space out of Threads mode.
        if (e.button === 0 && document.activeElement === document.body) e.preventDefault();
      }}
      icon={<Icon name="command" />}
      kbd={key}
      onPress={() => {
        commands.run("palette.open");
      }}
    >
      {text.button}
    </Button>
  );
}
interface Origin {
  readonly element: Element | null;
  readonly thread: string | undefined;
  readonly view: string | undefined;
  readonly scopes: readonly string[];
  readonly touch: boolean;
  readonly manage: false | "customize" | "changes";
}
export function PaletteWindow(props: PaletteProps) {
  const [thread] = useWindowState(SELECTED_THREAD);
  const view = props.views.current;
  const [session, setSession] = useState<Origin>();
  useLayoutEffect(() => {
    if (session && (thread !== session.thread || view !== session.view)) setSession(undefined);
  }, [session, thread, view]);
  const [recent, setRecent] = useState<readonly string[]>([]);
  const canInspect = useSupports("overlay.inspect");
  const open = (manage: Origin["manage"], touch: boolean) => {
    if (session) return;
    const element = document.activeElement;
    setSession({ element, scopes: scopesAt(element), touch, manage, thread, view });
  };
  useCommand({
    id: "palette.open",
    aliases: ["palette"],
    title: text.title,
    enabled: (args) => !args?.length || (args.length === 1 && args[0] === "touch"),
    run: (args) => open(false, args[0] === "touch"),
  });
  useCommand({
    id: "palette.customize",
    aliases: ["shortcuts"],
    title: text.customize,
    enabled: (args) => !args?.length,
    run: () => open("customize", false),
  });
  useCommand({
    id: "overlay.history",
    aliases: ["changes"],
    title: strings.shell.overlayHistory.title,
    enabled: (args) => canInspect && props.workspaceId !== undefined && !args?.length,
    run: () => open("changes", false),
  });
  if (!session) return null;
  return (
    <CommandsSheet
      {...props}
      origin={session}
      recent={recent}
      remember={(id) => setRecent((old) => Object.freeze([id, ...old.filter((i) => i !== id)].slice(0, 5)))}
      onClose={() => setSession(undefined)}
    />
  );
}

function useConversationSearch(search: string) {
  const call = useCall();
  const supported = useSupports("threads.search");
  const wanted = supported && search.length >= 2 ? search : "";
  const [answer, setAnswer] = useState<{
    readonly query: string;
    readonly snippets: ReadonlyMap<string, string>;
    readonly failed: boolean;
  }>();
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    const timer = setTimeout(() => {
      call("threads.search", { query: wanted }).then(
        ({ results }) => {
          if (current)
            setAnswer({ query: wanted, snippets: new Map(results.map((r) => [r.threadId, r.snippet])), failed: false });
        },
        () => {
          if (current) setAnswer({ query: wanted, snippets: none, failed: true });
        },
      );
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [wanted, call]);
  return wanted && answer?.query === wanted
    ? { snippets: answer.snippets, status: answer.failed ? text.conversationError : "" }
    : { snippets: none, status: wanted ? text.conversation : "" };
}
function rowId(item: Choice) {
  return `${item.kind}/${item.id}`;
}

interface SheetProps extends PaletteProps {
  readonly origin: Origin;
  readonly recent: readonly string[];
  remember(id: string): void;
  onClose(): void;
}
function CommandsSheet({
  origin,
  phone,
  standalone,
  state,
  workspaceId,
  views,
  recent,
  remember,
  onClose,
}: SheetProps) {
  const host = useHost();
  const { commands } = host;
  const report = useReportError();
  const index = useThreads();
  const workspaces = useWorkspaces();
  const actions = useThreadActions();
  const subscribe = useCallback((f: () => void) => commands.subscribe(f), [commands]);
  const registered = useSyncExternalStore(subscribe, () => commands.list());
  const [value, setValue] = useState("");
  const [shelf, setShelf] = useState<Shelf>("all");
  const [showing, show] = useState(STEP);
  const revision = state.palette?.revision;
  const [selection, select] = useState<{ readonly revision: string | undefined; readonly id?: string }>({ revision });
  const [manage, setManage] = useState(origin.manage);
  const chosen = useRef<(() => void) | undefined>(undefined);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const query = useMemo(() => parsePaletteQuery(value, shelf), [value, shelf]);
  const threaded = !standalone && query.shelf !== "views" && query.shelf !== "commands" && query.shelf !== "workspaces";
  const { snippets, status } = useConversationSearch(threaded && !manage ? query.words : "");
  const items = useMemo(
    () =>
      buildChoices({
        commands: registered,
        scopes: origin.scopes,
        bindings: state.bindings,
        threads: standalone ? [] : [...index.values()],
        workspaces: standalone ? new Map() : workspaces,
        views: standalone ? [] : views.views,
        recent,
        phone,
      }),
    [registered, origin, state.bindings, standalone, index, workspaces, views, recent, phone],
  );
  const found = useMemo(() => filterChoices(items, query, snippets), [items, query, snippets]);
  const groups = useMemo(() => grouped(found, phone, query), [found, phone, query]);
  const rows = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const active =
    selection.revision !== revision
      ? -1
      : selection.id
        ? rows.findIndex((item) => rowId(item) === selection.id)
        : query.search && rows.length
          ? 0
          : -1;
  const visible = phone && !query.search && query.shelf === "all" ? rows.length : showing;
  const selected = active < 0 ? undefined : rows[active];
  const rendered = selected && active < visible ? `${listId}-${active}` : undefined;
  const workspace = workspaceId === undefined ? undefined : workspaces.get(workspaceId);
  const choose = (row: Choice) => {
    if (chosen.current) return;
    if (row.kind === "command" && (row.id === "palette.customize" || row.id === "overlay.history")) {
      setManage(row.id === "overlay.history" ? "changes" : "customize");
      return;
    }
    chosen.current = () => {
      if (currentWorkspaceId(host) !== workspaceId || host.window.get(SELECTED_THREAD) !== origin.thread) return;
      if (row.kind === "workspace") {
        const snap = host.frames.getSnapshot().index;
        if (!snap.workspaces.has(row.id)) return;
        const latest = latestWorkspaceThread(snap.threads.values(), row.id);
        if (latest !== undefined) actions.select(latest.id);
        else actions.openDraft(row.id);
        return;
      }
      if (row.kind === "thread") {
        if (host.frames.getSnapshot().index.threads.has(row.id)) actions.select(row.id);
        return;
      }
      if (row.kind === "view") {
        views.onSelect(row.id);
        return;
      }
      const cmd = commands.resolve(row.id, origin.scopes);
      if (!cmd || cmd.id !== row.id) {
        report(new Error(text.missing));
        return;
      }
      remember(row.id);
      if (asksForArgs(cmd)) commands.run("cmdline.open", [row.name]);
      else if (!commands.run(row.id, [], origin.scopes)) report(new Error(text.missing));
    };
    onClose();
  };
  useBackCloses(phone, onClose);
  useEffect(
    () => () => {
      if (origin.element instanceof HTMLElement && origin.element.isConnected)
        origin.element.focus({ preventScroll: true });
      chosen.current?.();
    },
    [origin],
  );
  useLayoutEffect(() => {
    if (!manage && !origin.touch) search.current?.focus();
  }, [manage, origin]);
  useLayoutEffect(() => {
    if (rendered) document.getElementById(rendered)?.scrollIntoView?.({ block: "nearest" });
  }, [rendered]);
  const reset = () => {
    select({ revision });
    show(STEP);
    if (list.current) list.current.scrollTop = 0;
  };
  const move = (pos: number) => {
    const at = Math.min(Math.max(0, pos), rows.length - 1);
    const row = rows[at];
    if (!row) return;
    if (at >= visible) show(Math.min(rows.length, at + STEP));
    select({ revision, id: rowId(row) });
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case "ArrowDown":
        move(active + 1);
        break;
      case "ArrowUp":
        move(active < 0 ? rows.length - 1 : active - 1);
        break;
      case "PageDown":
        move(active + 7);
        break;
      case "PageUp":
        move(active - 7);
        break;
      case "Enter":
        if (selected) choose(selected);
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  const changeShelf = (next: Shelf) => {
    reset();
    setShelf(next);
    setValue((old) => old.replace(/^\s*[>:@#]\s*/, ""));
    if (!phone) search.current?.focus();
  };
  const [now] = useState(() => Date.now());
  let position = 0;
  const shelves: readonly Shelf[] = standalone
    ? ["commands"]
    : ["all", "commands", "threads", "workspaces", "views", "archive"];
  const title = phone ? mobile.title : text.title;
  return (
    <Dialog
      title={title}
      aria-label={title}
      isOpen
      isDismissable
      onOpenChange={(shown) => {
        if (!shown) onClose();
      }}
      className="omfp-palette"
    >
      <div data-testid="commands-sheet" className="omfp-palette__body" data-phone={phone || undefined}>
        {phone && <Grip close={onClose} />}
        <div className="omfp-palette__top">
          {manage ? (
            <Button variant="quiet" size="sm" onPress={() => setManage(false)} icon={<Icon name="command" />}>
              {text.previous}
            </Button>
          ) : (
            <TextField
              label={text.search}
              hideLabel
              className="omfp-palette__field"
              icon={<Icon name="search" />}
              inputRef={search}
              placeholder={phone ? text.phonePlaceholder : text.placeholder}
              value={value}
              onChange={(next) => {
                reset();
                setValue(next.slice(0, 256));
              }}
              inputProps={{
                "data-testid": "commands-search",
                role: "combobox",
                "aria-autocomplete": "list",
                "aria-expanded": true,
                "aria-controls": listId,
                "aria-activedescendant": rendered,
                autoComplete: "off",
                spellCheck: false,
                maxLength: 256,
                onKeyDown: keys,
              }}
            />
          )}
          {!manage && value && (
            <IconButton
              icon={<Icon name="circle-x" />}
              label={text.clear}
              onPress={() => {
                setValue("");
                reset();
                search.current?.focus();
              }}
            />
          )}
          <IconButton
            data-testid="sheet-close"
            label={phone ? mobile.close : text.close}
            icon={<Icon name="x" />}
            onPress={onClose}
          />
        </div>
        {manage === "changes" && workspaceId ? (
          <WorkspaceChanges key={workspaceId} workspaceId={workspaceId} workspace={workspace?.name} />
        ) : manage ? (
          <PaletteSettings
            state={state}
            workspaceId={workspaceId}
            onClose={onClose}
            standalone={standalone}
            onChanges={() => setManage("changes")}
          />
        ) : (
          <>
            <div className="omfp-palette__filters">
              {shelves.map((key) => (
                <Button
                  variant="quiet"
                  size="sm"
                  key={key}
                  aria-pressed={query.shelf === key}
                  onPress={() => changeShelf(key)}
                >
                  {text.shelves[key]}
                </Button>
              ))}
              <span className="omfp-palette__workspace" title={workspace?.name}>
                {workspace?.name}
              </span>
            </div>
            <div
              id={listId}
              role="listbox"
              aria-label={title}
              className="omfp-palette__list"
              ref={list}
              onScroll={(e) => {
                if (rows.length <= visible) return;
                const el = e.currentTarget;
                if (el.scrollHeight - el.scrollTop - el.clientHeight <= 160) {
                  show((v) => Math.min(rows.length, v + STEP));
                }
              }}
            >
              {rows.length === 0 && (
                <div data-testid="commands-empty" className="omfp-palette__empty">
                  <Icon name="search" />
                  <strong>{text.empty}</strong>
                  <span>{query.shelf === "tags" ? text.tryTag : text.try}</span>
                </div>
              )}
              {groups.map((group) => {
                if (position >= visible || !group.rows.length) return null;
                return (
                  <fieldset
                    key={group.key}
                    aria-label={group.title}
                    className="omfp-palette__group"
                    data-testid="commands-group"
                    data-group={group.key}
                  >
                    <h3>{group.title}</h3>
                    {group.rows.slice(0, visible - position).map((row) => {
                      const at = position++;
                      const highlighted = at === active;
                      const takesArgs = row.kind === "command" && row.takesArgs;
                      const chord = row.keys[0];
                      return (
                        <div
                          key={rowId(row)}
                          id={`${listId}-${at}`}
                          role="option"
                          aria-selected={highlighted}
                          className={
                            highlighted
                              ? "omfp-palette__item omfp-focus-item is-focus"
                              : "omfp-palette__item omfp-focus-item"
                          }
                          data-testid="commands-row"
                          data-command={row.kind === "command" ? row.id : undefined}
                          data-workspace={row.kind === "workspace" ? row.id : undefined}
                          data-highlight={highlighted || undefined}
                          data-more={takesArgs || undefined}
                          tabIndex={-1}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => choose(row)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              choose(row);
                            }
                          }}
                        >
                          <Icon name={choiceIcon(row)} />
                          <span className="omfp-palette__main">
                            <span className="omfp-sheet__label">{row.title}</span>
                            <span className="omfp-sheet__name">
                              {row.kind === "thread" && row.matchedConversation && row.workspace ? (
                                <>
                                  <span className="omfp-palette__ws">{row.workspace}</span>
                                  {" · "}
                                  {row.detail}
                                </>
                              ) : (
                                row.detail
                              )}
                            </span>
                          </span>
                          {row.kind === "thread" && row.updatedAt > 0 && (
                            <span className="omfp-palette__age" data-testid="palette-thread-age">
                              {relativeAge(row.updatedAt, now)}
                            </span>
                          )}
                          {row.kind === "workspace" && row.updatedAt > 0 && (
                            <span className="omfp-palette__age" data-testid="palette-workspace-age">
                              {relativeAge(row.updatedAt, now)}
                            </span>
                          )}
                          {chord && <Kbd>{keyLabel(chord)}</Kbd>}
                          {takesArgs && <Icon name="chevron-right" />}
                        </div>
                      );
                    })}
                  </fieldset>
                );
              })}
              {rows.length > visible && (
                <Button variant="quiet" size="sm" onPress={() => show((v) => v + STEP)}>
                  {text.more}
                </Button>
              )}
            </div>
            <div className="omfp-palette__foot">
              <Button
                size="sm"
                variant="quiet"
                icon={<Icon name="settings-2" />}
                onPress={() => setManage("customize")}
              >
                {text.shortcuts}
              </Button>
              <span aria-live="polite">
                {selection.revision !== revision && query.search
                  ? text.changed
                  : status || text.resultCount(rows.length)}
              </span>
              {!phone && (
                <span className="omfp-palette__hints">
                  <Kbd>{keyLabel("ArrowUp")}</Kbd>
                  <Kbd>{keyLabel("ArrowDown")}</Kbd> {text.move} <Kbd>enter</Kbd> {text.choose} <Kbd>esc</Kbd>
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** Only touches that start on the handle belong to this gesture. The scroll area retains native pan and selection. */
function Grip({ close }: { close: () => void }) {
  const start = useRef<{ x: number; y: number; id: number } | undefined>(undefined);
  return (
    <div
      data-testid="palette-grip"
      className="omfp-palette__grip"
      aria-hidden="true"
      onPointerDown={(e) => {
        if (e.pointerType === "touch") {
          start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }
      }}
      onPointerCancel={() => {
        start.current = undefined;
      }}
      onPointerUp={(e) => {
        const point = start.current;
        start.current = undefined;
        if (point && point.id === e.pointerId && e.clientY - point.y > Math.max(64, Math.abs(point.x - e.clientX) * 2))
          close();
      }}
    />
  );
}

/**
 * While mounted, an entry of the window's history whose back calls `close` (a phone's back gesture closes the sheet,
 * not the app); closed another way, it takes its entry back.
 */
function useBackCloses(phone: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!phone) return;
    let popped = false;
    window.history.pushState({ [BACK_ENTRY]: true }, "");
    const onPop = () => {
      popped = true;
      latest.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      const state: unknown = window.history.state;
      if (!popped && typeof state === "object" && state !== null && BACK_ENTRY in state) {
        window.history.back();
      }
    };
  }, [phone]);
}
