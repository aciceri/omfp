/**
 * The windows' reports (after the Rust daemon's `server/services/windows.rs`, DMN-205, DMN-1440): every window's latest
 * `widgets.report` (PRT-043, PRT-122), trimmed, with the order the user focused them in; `windows.list` and
 * `windows.state` read them (PRT-123), `windows.run` runs a command in one and `windows.check_widget` renders a widget
 * out of sight in one (PRT-124), through the kernel's window requests. A report also tells the kernel whether the window
 * has the focus (`k.windows.setFocus`), which notices and pushes follow, and, in `omfp desktop`, which native window
 * shows it (PRT-460), so that scripts find it among the window manager's. It may also name its context (PRT-632).
 */

import { decode } from "@omfp/core";
import type {
  CheckWidgetParams,
  DesktopWindow,
  RanInWindow,
  ReportWidgetsParams,
  RunInWindowParams,
  ViewErrors,
  WidgetChecked,
  WindowAnswer,
  WindowList,
  WindowReport,
  WindowRequest,
  WindowState,
  WindowSummary,
} from "@omfp/protocol";
import { PaletteCommands, type PaletteListParams } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import { RpcFailure } from "../../rpc.ts";
import { hubOf, type ViewsHub } from "./hub.ts";

/** How long a window has to run a command (DMN-206). */
const RUN_TIMEOUT_MS = 5_000;
/** How long a window waits for an out-of-sight widget to render or fail (DMN-1440). */
export const RENDER_TIMEOUT_MS = 4_000;
/** How much longer than the render the daemon waits for the window's answer. */
const ANSWER_MARGIN_MS = 2_000;

/** What the daemon keeps of a report (PRT-043, DMN-205). */
const MAX_TEXT = 4000;
const MAX_ENTRIES = 20;
const MAX_TAIL = 10;
const MAX_ENTRY = 2000;
const MAX_VIEWS = 50;
const MAX_COMMANDS = 100;
const MAX_VIEW_WIDGETS = 100;
const MAX_NAME = 200;

/** `text` cut to `max` characters, with `…` when cut. */
function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/** The last `max` entries, each clipped. */
function last(entries: readonly string[], max: number): string[] {
  return entries.slice(Math.max(0, entries.length - max)).map((entry) => clip(entry, MAX_ENTRY));
}

/** A window's native desktop window as the daemon keeps it (PRT-460): clipped, `null` when malformed or absent. */
function nativeWindow(raw: unknown): DesktopWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { host, pid, title } = raw as Record<string, unknown>;
  if (typeof host !== "string" || typeof title !== "string" || typeof pid !== "number" || !Number.isInteger(pid)) {
    return null;
  }
  return { host: clip(host, MAX_NAME), pid, title: clip(title, MAX_NAME) };
}

/** A report as the daemon keeps it (PRT-043, DMN-205). */
function trimmed(report: ReportWidgetsParams): ReportWidgetsParams {
  const { context, palette: rawPalette, ...window } = report.window ?? {};
  const palette = decode.decodeOrUndefined(PaletteCommands, rawPalette);
  const hasContext = context === "thread" || context === "draft" || context === "workspace";
  return {
    ...report,
    widgets: report.widgets.map((widget) => ({
      ...widget,
      text: clip(widget.text, MAX_TEXT),
      errors: last(widget.errors, MAX_ENTRIES),
      console: last(widget.console, MAX_ENTRIES),
      jobs: widget.jobs.map((job) => ({ ...job, tail: last(job.tail, MAX_TAIL) })),
    })),
    fileErrors: (report.fileErrors ?? [])
      .slice(-MAX_ENTRIES)
      .map((error) => ({ ...error, message: clip(error.message, MAX_ENTRY) })),
    window:
      report.window === undefined || report.window === null
        ? null
        : {
            ...window,
            ...(palette && { palette }),
            ...(hasContext ? { context } : {}),
            desktop: nativeWindow(window.desktop),
            modus: typeof window.modus === "string" ? clip(window.modus, MAX_NAME) : null,
            views: (window.views ?? []).slice(0, MAX_VIEWS).map((view) => ({
              ...view,
              title: clip(view.title, MAX_NAME),
              widgets: view.widgets.slice(0, MAX_VIEW_WIDGETS),
              ...(view.hiddenTabs === undefined
                ? {}
                : { hiddenTabs: view.hiddenTabs.slice(0, MAX_VIEW_WIDGETS).map((title) => clip(title, MAX_NAME)) }),
            })),
            commands: (window.commands ?? []).slice(0, MAX_COMMANDS).map((command) => ({
              ...command,
              title: clip(command.title, MAX_NAME),
              aliases: (command.aliases ?? []).slice(0, MAX_ENTRIES),
              bindings: (command.bindings ?? []).slice(0, MAX_ENTRIES),
            })),
          },
  };
}

/** The latest report of one window. */
interface Window {
  id: number;
  client: string;
  report: ReportWidgetsParams;
  /** When the user last focused it, in focus order; 0 when never. */
  focusedAt: number;
}

function shows(window: Window, workspaceId: string | undefined | null): boolean {
  return workspaceId === undefined || workspaceId === null || window.report.workspaceId === workspaceId;
}

function stateOf(window: Window): WindowReport {
  return window.report.window ?? {};
}

/** Its init file errors and the widgets of its view in an error state. */
function errorCount(window: Window): number {
  const widgets = window.report.widgets.filter(
    (widget) => !(widget.state === "loading" || widget.state === "rendered") || widget.console.length > 0,
  ).length;
  return (window.report.fileErrors?.length ?? 0) + widgets;
}

function summary(window: Window): WindowSummary {
  const state = stateOf(window);
  return {
    windowId: window.id,
    client: window.client,
    workspaceId: window.report.workspaceId ?? null,
    threadId: state.threadId ?? null,
    ...(state.context === undefined ? {} : { context: state.context }),
    focused: state.focused ?? false,
    modus: state.modus ?? null,
    activeView: state.activeView ?? null,
    errors: errorCount(window),
    desktop: state.desktop ?? null,
  };
}

function full(window: Window): WindowState {
  const state = stateOf(window);
  return {
    windowId: window.id,
    client: window.client,
    workspaceId: window.report.workspaceId ?? null,
    threadId: state.threadId ?? null,
    ...(state.context === undefined ? {} : { context: state.context }),
    focused: state.focused ?? false,
    modus: state.modus ?? null,
    activeView: state.activeView ?? null,
    defaultView: state.defaultView ?? null,
    desktop: state.desktop ?? null,
    views: state.views ?? [],
    commands: state.commands ?? [],
    fileErrors: window.report.fileErrors ?? [],
    widgets: window.report.widgets,
  };
}

const REPORTS = new WeakMap<KernelContext, WindowReports>();

/** The reports shared by the widget methods and workspace checks. */
export function windowReportsOf(k: KernelContext): WindowReports {
  let reports = REPORTS.get(k);
  if (reports === undefined) {
    reports = new WindowReports(k, hubOf(k));
    REPORTS.set(k, reports);
  }
  return reports;
}

/** Every window that reported. */
export class WindowReports {
  readonly #windows = new Map<number, Window>();
  #focus = 0;

  constructor(
    private readonly k: KernelContext,
    private readonly hub: ViewsHub,
  ) {
    k.windows.onClosed((connection) => this.#windows.delete(connection));
  }

  /** `widgets.report` from a window: replaces its report (PRT-043, PRT-122). */
  report(raw: unknown, call: CallContext): Record<string, never> {
    if (call.connection === null) throw new RpcFailure("bad_request", "widgets.report: only a window reports");
    const params = new Params("widgets.report", raw);
    if (!Array.isArray(params.raw("widgets"))) throw params.invalid("`widgets` must be an array");
    const report = trimmed(raw as ReportWidgetsParams);
    const focused = report.window?.focused === true;
    const previous = this.#windows.get(call.connection);
    const wasFocused = previous?.report.window?.focused === true;
    this.#windows.set(call.connection, {
      id: call.connection,
      client: call.client,
      report,
      focusedAt: focused && !wasFocused ? ++this.#focus : (previous?.focusedAt ?? 0),
    });
    this.k.windows.setFocus(call.connection, focused);
    return {};
  }

  /** Every window that reported, the most recently focused first (then the newest). */
  #byFocus(): Window[] {
    return [...this.#windows.values()].sort((a, b) => b.focusedAt - a.focusedAt || b.id - a.id);
  }

  #focusedWindow(workspaceId: string | null | undefined): Window | undefined {
    return this.#byFocus().find((window) => shows(window, workspaceId));
  }

  /** Whether a `windows.check_widget` scoped to this workspace has an eligible window. */
  hasWorkspaceWindow(workspaceId: string): boolean {
    return this.#focusedWindow(workspaceId) !== undefined;
  }

  /** Window `id`, else the most recently focused window showing `workspaceId` (any window without one). */
  #pick(id: number | null | undefined, workspaceId: string | null | undefined): Window {
    if (id !== undefined && id !== null) {
      const window = this.#windows.get(id);
      if (window === undefined)
        throw new RpcFailure("not_found", `no omfp window ${id}: windows.list names the open ones`);
      return window;
    }
    const found = this.#focusedWindow(workspaceId);
    if (found !== undefined) return found;
    throw new RpcFailure(
      "not_found",
      workspaceId !== undefined && workspaceId !== null && this.#windows.size > 0
        ? `no omfp window shows workspace ${workspaceId}; windows.list names the open ones and what they show`
        : "no omfp window is open",
    );
  }

  /** DMN-1810. The newest focused compatible window, scoped to this workspace. */
  palette({ workspaceId, query = "", offset = 0 }: PaletteListParams) {
    const window = this.#byFocus().find((w) => shows(w, workspaceId) && w.report.window?.palette !== undefined);
    const reported = window?.report.window?.palette;
    if (!window || !reported) return null;
    const words = query.toLowerCase().trim().split(/\s+/);
    const matches = reported.filter((c) => {
      const text = [c.id, c.title, ...c.aliases, ...c.keys.map((k) => k.keys)].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
    return Object.freeze({
      windowId: window.id,
      commands: Object.freeze(matches.slice(offset, offset + 40)),
      total: matches.length,
    });
  }

  /** `windows.list` (PRT-123). */
  list(raw: unknown): WindowList {
    const params = new Params("windows.list", raw ?? {});
    const workspaceId = params.optionalString("workspaceId");
    if (workspaceId !== undefined) this.k.workspaces.require(workspaceId);
    return {
      windows: this.#byFocus()
        .filter((window) => shows(window, workspaceId))
        .map(summary),
    };
  }

  /** `windows.state` (PRT-123). */
  state(raw: unknown): WindowState {
    const params = new Params("windows.state", raw);
    const windowId = params.raw("windowId");
    if (typeof windowId !== "number") throw params.invalid("`windowId` must be a number");
    return full(this.#pick(windowId, undefined));
  }

  /** `views.errors` (PRT-116): the init file errors of every window showing the workspace, in connection order. */
  errors(raw: unknown): ViewErrors {
    const workspaceId = new Params("views.errors", raw).string("workspaceId");
    this.k.workspaces.require(workspaceId);
    return {
      windows: [...this.#windows.values()]
        .sort((a, b) => a.id - b.id)
        .filter((window) => shows(window, workspaceId))
        .map((window) => ({ client: window.client, errors: window.report.fileErrors ?? [] })),
    };
  }

  /** `windows.run` (PRT-124, DMN-206). */
  async run(raw: unknown): Promise<RanInWindow> {
    const params = raw as RunInWindowParams;
    const checked = new Params("windows.run", raw);
    const command = checked.string("command").trim();
    if (command === "") throw checked.invalid("`command` must name a command (an id or an alias)");
    const args = params.args ?? [];
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
      throw checked.invalid("`args` must be strings");
    }
    if (params.workspaceId !== undefined && params.workspaceId !== null) this.k.workspaces.require(params.workspaceId);
    const window = this.#pick(params.windowId, params.workspaceId);
    const place = `omfp window ${window.id} (${window.client})`;
    const answer = await this.#ask(window, { kind: "run_command", command, args }, RUN_TIMEOUT_MS);
    switch (answer.kind) {
      case "ran":
        return { windowId: window.id, command: answer.command };
      case "not_run":
        if (answer.reason === "unknown") throw new RpcFailure("not_found", `${place}: ${answer.message}`);
        if (answer.reason === "disabled") throw new RpcFailure("conflict", `${place} refused it: ${answer.message}`);
        throw new RpcFailure("bad_request", `\`${command}\` failed in ${place}: ${answer.message}`);
      default:
        throw new RpcFailure("conflict", `${place} answered a command with something else`);
    }
  }

  /**
   * `windows.check_widget` (PRT-124, PRT-610, DMN-1440): renders widget `widget` (`./widgets/<name>`, `omfp:<name>` a
   * declaration overrides, or a bare name) out of sight in a window, at its current version. The name resolves as the
   * window resolves it: in the window's workspace first (`workspaceId`, else the one the window shows), then in what
   * the user's init file declares (the `index` topic's `widgets`), so a window without any workspace checks the user's.
   */
  async check(raw: unknown): Promise<WidgetChecked> {
    const params = raw as CheckWidgetParams;
    const checked = new Params("windows.check_widget", raw);
    const workspaceId = checked.optionalString("workspaceId");
    const asked = workspaceId === undefined ? undefined : this.k.workspaces.require(workspaceId);
    const widget = checked.string("widget").trim();
    const window = this.#pick(params.windowId, workspaceId);
    if (asked !== undefined && !shows(window, asked.id)) {
      throw new RpcFailure(
        "conflict",
        `omfp window ${window.id} shows another workspace: it can render only the widgets of the workspace it shows`,
      );
    }
    const shown = window.report.workspaceId ?? undefined;
    const workspace = asked ?? (shown === undefined ? undefined : this.k.workspaces.get(shown));
    const name = widget.replace(/^(\.\/widgets\/|omfp:)/, "");
    const info =
      (workspace === undefined ? undefined : this.hub.widgetInfo(workspace, name)) ?? this.hub.userWidgetInfo(name);
    if (info === undefined) {
      if (widget.startsWith("omfp:")) {
        throw new RpcFailure(
          "bad_request",
          `${widget} is a built-in widget; read its source at omfp://widgets/builtin/${name}, or declare a widget of that name in an init file to override it`,
        );
      }
      throw new RpcFailure(
        "bad_request",
        workspace === undefined
          ? `the user's init file declares no widget ${name} (ctx.widgets.define), and omfp window ${window.id} shows no workspace`
          : `workspace ${workspace.name} declares no widget ${name}, nor does the user's init file (ctx.widgets.define)`,
      );
    }
    // Windows get the current version before they render it.
    if (workspace === undefined) this.hub.refreshUser();
    else this.hub.refresh(workspace.id);
    return this.#render(window, `./widgets/${name}`, info.version);
  }

  /** Asks `window` to render `reference` out of sight, waiting for `version` (DMN-1440). */
  async #render(window: Window, reference: string, version: string | null): Promise<WidgetChecked> {
    const answer = await this.#ask(
      window,
      { kind: "check_widget", reference, version, timeoutMs: RENDER_TIMEOUT_MS },
      RENDER_TIMEOUT_MS + ANSWER_MARGIN_MS,
    );
    if (answer.kind === "checked") return { windowId: window.id, report: answer.report, settled: answer.settled };
    if (answer.kind === "not_run") {
      throw new RpcFailure("conflict", `omfp window ${window.id} could not render ${reference}: ${answer.message}`);
    }
    throw new RpcFailure("conflict", `omfp window ${window.id} answered a widget check with something else`);
  }

  /** Sends `request` to `window`, waiting at most `timeoutMs` (`conflict` after it, as DMN-206 says). */
  async #ask(window: Window, request: WindowRequest, timeoutMs: number): Promise<WindowAnswer> {
    try {
      return await this.k.windows.request(window.id, request, { timeoutMs });
    } catch (error) {
      if (error instanceof RpcFailure && error.code === "internal") {
        throw new RpcFailure(
          "conflict",
          `omfp window ${window.id} (${window.client}) did not answer within ${timeoutMs / 1000} s`,
        );
      }
      throw error;
    }
  }
}
