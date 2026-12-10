/**
 * The daemon's requests to this window for agents (PRT-124): `run_command` runs a registered command by id or alias in
 * the global scope, as `:<command> <args>` would — never JavaScript (UI-352), selecting first the tab out of sight (not
 * selected, or a declared tab this window closed) whose widget names the command (UI-1132); `check_widget` renders a
 * workspace or user widget out of sight, in a hidden container outside every view with the same slot, error boundary
 * and SDK host as a view, until it rendered or failed (at most the request's time), then unmounts it (UI-1210). The
 * reference resolves as a view's does: the workspace's widget first, then the user's, so a window without any
 * workspace checks the user's widgets. Each answer goes
 * back with `windows.answer`. A login's requests (`login_url`, `login_progress`, `login_input`) are the login's
 * (`login.tsx`, UI-380, UI-1606): never answered here.
 */

import type { ViewsState, WidgetReport, WindowAnswer } from "@omfp/protocol";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type Command,
  ERRORS,
  errorMessage,
  type OmfpHost,
  REVEAL_WIDGET,
  type ReportTimers,
  useHost,
  WidgetReporter,
} from "../sdk/index.ts";
import { SHOWN_VIEW, type ShownView } from "../sdk/keys.ts";
import { strings } from "../strings/index.ts";
import type { WidgetRegistry } from "../view/resolve.ts";
import { WidgetSlot } from "../view/slot.tsx";
import { namesCommand } from "../vm/hidden-tabs.ts";
import { onlyScope } from "./cmdline.ts";

const text = strings.shell.windowRequests;

/** How long a check waits after the widget rendered, for the errors of its effects, before it answers. */
export const SETTLE_MS = 500;

/** The global timers. */
const globalTimers: ReportTimers = {
  setTimeout: (run, ms) => {
    globalThis.setTimeout(run, ms);
  },
};

/** How long a command of a widget whose tab was shown or selected has to register (its widget mounting or its effects
 * running again) before it counts as unknown; the daemon gives the whole run 5 s (DMN-206). */
export const SHOW_WAIT_MS = 3000;

/** Whether `next` shows the same view for the same workspace and thread as `shown`. */
function sameShown(shown: ShownView, next: ShownView | undefined): boolean {
  return (
    next !== undefined &&
    next.workspaceId === shown.workspaceId &&
    next.threadId === shown.threadId &&
    next.viewId === shown.viewId
  );
}

/**
 * The command `name` once a widget of the view this window shows that names it (`<widget>.<…>`) came into sight and
 * registered it (UI-1132): a widget in a tab not selected of its `tabs` container (its effects paused, so its commands
 * unregistered), or in a declared tab this window closed (UI-1130), shown again. The tab is selected through a reveal
 * of that widget, in the view `shown` the request arrived in. `undefined` without such a widget, when one is already
 * active (another of its commands registered), when it did not register by `deadline` (epoch ms), or when the window
 * showed another workspace, thread or view meanwhile.
 */
function fromTabOutOfSight(
  host: OmfpHost,
  name: string,
  args: readonly string[],
  shown: ShownView,
  deadline: number,
): Promise<Command | undefined> {
  const waitMs = deadline - Date.now();
  if (shown.workspaceId === undefined || waitMs <= 0) {
    return Promise.resolve(undefined);
  }
  const registered = host.commands.list();
  // Only a widget the shown layout still holds, hidden tabs included: a hidden entry whose widget the layout lost since
  // (an init reload, a live change) opens nothing.
  const reference = (shown.widgets ?? []).find(
    (widget) => namesCommand(widget, name) && !registered.some((command) => namesCommand(widget, command.id)),
  );
  if (reference === undefined) {
    return Promise.resolve(undefined);
  }
  // The reveal shows the hidden tabs holding it and selects every tab around it, level by level (UI-1132).
  host.window.set(REVEAL_WIDGET, { reference, nonce: Date.now() });
  const { promise, resolve } = Promise.withResolvers<Command | undefined>();
  const timer = setTimeout(() => done(undefined), waitMs);
  // Another workspace, thread or view shown meanwhile: its widgets may register the same command, which must not run
  // there, so the wait gives up.
  const moved = () => !sameShown(shown, host.window.get(SHOWN_VIEW));
  const unwatch = host.window.subscribe(SHOWN_VIEW, () => {
    if (moved()) {
      done(undefined);
    }
  });
  const unsubscribe = host.commands.subscribe(() => {
    const command = moved() ? undefined : host.commands.resolve(name, [], args);
    if (command !== undefined) {
      done(command);
    }
  });
  let finished = false;
  function done(command: Command | undefined) {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    unwatch();
    unsubscribe();
    resolve(command);
  }
  return promise;
}

/**
 * Runs the command `name` (an id or alias) with `args` in the global scope for an agent (UI-352): unknown, disabled,
 * a throw or rejection, or an error the command reported (the window's error list, an init file's error) is the
 * answer instead of `ran`. An unknown command of a widget of the shown view out of sight (a tab not selected, a declared
 * tab this window closed) selects that tab, showing it again, and runs once its widget registered it (UI-1132); such
 * recoveries take turns, each one's command run before the next one selects its tab, and one whose view changed or
 * whose `waitMs` ran out before its turn resolves and runs nothing.
 */
export async function runRequested(
  host: OmfpHost,
  name: string,
  args: readonly string[],
  waitMs = SHOW_WAIT_MS,
): Promise<WindowAnswer> {
  const command = host.commands.resolve(name, [], args);
  if (command !== undefined) {
    return runCommand(host, command, args);
  }
  // The view the request arrived in, and its time: a turn that comes after either changed resolves and runs nothing.
  const shown = host.window.get(SHOWN_VIEW);
  const deadline = Date.now() + waitMs;
  const stillShown = () => shown === undefined || sameShown(shown, host.window.get(SHOWN_VIEW));
  // Recoveries take turns: another one selecting its own tab meanwhile would pause this widget before it registered.
  return takeTurn(host, async () => {
    if (!stillShown() || Date.now() >= deadline) {
      return unknown(name);
    }
    const recovered =
      host.commands.resolve(name, [], args) ??
      (shown === undefined ? undefined : await fromTabOutOfSight(host, name, args, shown, deadline));
    if (recovered === undefined) {
      return stillShown() ? notRun(host, name) : unknown(name);
    }
    return runCommand(host, recovered, args);
  });
}

/** The recoveries of each window's commands (UI-1132), one after the other: the last one queued. */
const recoveries = new WeakMap<OmfpHost, Promise<unknown>>();

/** Runs `task` once the recoveries `host` queued before ended. */
function takeTurn(host: OmfpHost, task: () => Promise<WindowAnswer>): Promise<WindowAnswer> {
  const turn = (recoveries.get(host) ?? Promise.resolve()).then(task);
  // The queue only keeps the order: the caller gets `turn` and its failure.
  recoveries.set(
    host,
    turn.catch(() => {}),
  );
  return turn;
}

/** The answer to a command `name` no registered command resolves: disabled, scoped elsewhere, or unknown. */
function notRun(host: OmfpHost, name: string): WindowAnswer {
  const registered = host.commands.list();
  const global = registered.find(
    (candidate) =>
      candidate.scope === undefined && (candidate.id === name || (candidate.aliases?.includes(name) ?? false)),
  );
  if (global !== undefined) {
    return { kind: "not_run", reason: "disabled", message: text.disabled(global.id) };
  }
  const scoped = onlyScope(name, registered);
  return scoped === undefined
    ? unknown(name)
    : { kind: "not_run", reason: "unknown", message: text.scoped(name, scoped) };
}

/** The answer to a command `name` no window command is. */
function unknown(name: string): WindowAnswer {
  return { kind: "not_run", reason: "unknown", message: text.unknown(name) };
}

/** Runs `command` with `args`: a throw or rejection, or an error it reported, is the answer instead of `ran`. */
async function runCommand(host: OmfpHost, command: Command, args: readonly string[]): Promise<WindowAnswer> {
  const errors = host.window.get(ERRORS);
  const initErrors = host.init.getSnapshot().errors;
  try {
    await command.run(args);
  } catch (error) {
    return { kind: "not_run", reason: "failed", message: errorMessage(error) };
  }
  const reported = [
    ...host.window
      .get(ERRORS)
      .filter((error) => !errors.includes(error))
      .map((error) => error.text),
    ...host.init
      .getSnapshot()
      .errors.filter((error) => !initErrors.some((old) => old.file === error.file && old.message === error.message))
      .map((error) => error.message),
  ];
  return reported.length === 0
    ? { kind: "ran", command: command.id }
    : { kind: "not_run", reason: "failed", message: reported.join("\n") };
}

/** Sends the answer to request `requestId`; a lost answer makes the daemon's request time out. */
function answer(host: OmfpHost, requestId: string, answer: WindowAnswer): void {
  // Safe to drop: the daemon's request times out on its own and reports it there.
  host.client.call("windows.answer", { requestId, answer }).catch(() => {});
}

/** A widget check the window is running. */
interface Check {
  readonly id: string;
  readonly reference: string;
  readonly version: string | null;
  readonly timeoutMs: number;
}

export interface WindowRequestsProps {
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
  /** When checks give up and settle; the global timers by default. */
  readonly timers?: ReportTimers | undefined;
}

/** Answers the daemon's requests to this window (PRT-124) and renders the widgets being checked out of sight. */
export function WindowRequests({
  workspaceId,
  views,
  registry,
  timers = globalTimers,
}: WindowRequestsProps): ReactNode {
  const host = useHost();
  const [checks, setChecks] = useState<readonly Check[]>([]);
  useEffect(
    () =>
      host.client.onWindowRequest(({ id, request }) => {
        if (request.kind === "run_command") {
          void runRequested(host, request.command, request.args).then((ran) => answer(host, id, ran));
        } else if (request.kind === "check_widget") {
          // Without a workspace the slot resolves the user's widgets (UI-1210).
          const { reference, version, timeoutMs } = request;
          setChecks((running) => [...running, { id, reference, version: version ?? null, timeoutMs }]);
        }
      }),
    [host],
  );
  const done = useCallback(
    (id: string, checked: WindowAnswer) => {
      answer(host, id, checked);
      setChecks((running) => running.filter((check) => check.id !== id));
    },
    [host],
  );
  return checks.map((check) => (
    <OffscreenCheck
      key={check.id}
      check={check}
      workspaceId={workspaceId}
      views={views}
      registry={registry}
      timers={timers}
      onDone={done}
    />
  ));
}

interface OffscreenCheckProps {
  readonly check: Check;
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
  readonly timers: ReportTimers;
  readonly onDone: (id: string, answer: WindowAnswer) => void;
}

/** Whether `report` is the requested version, rendered or failed. */
function settledOn(report: WidgetReport | undefined, version: string | null): report is WidgetReport {
  return report !== undefined && report.state !== "loading" && (version === null || report.version === version);
}

/**
 * One widget check (UI-1210): the widget in a hidden container, reporting to its own reporter (not the window's
 * report); answered `SETTLE_MS` after it rendered or failed, or when the request's time is up.
 */
function OffscreenCheck({ check, workspaceId, views, registry, timers, onDone }: OffscreenCheckProps): ReactNode {
  const host = useHost();
  const latest = useRef<WidgetReport | undefined>(undefined);
  const finished = useRef(false);
  const finish = useCallback(() => {
    if (finished.current) {
      return;
    }
    finished.current = true;
    const report = latest.current;
    const settled = settledOn(report, check.version);
    onDone(check.id, {
      kind: "checked",
      settled,
      report: report ?? {
        reference: check.reference,
        instance: check.reference,
        source: "workspace",
        name: check.reference.replace(/^\.\/widgets\//, ""),
        version: null,
        state: "loading",
        errors: [text.unknownWidget(check.reference)],
        console: [],
        text: "",
        jobs: [],
      },
    });
  }, [check, onDone]);
  const [reporter] = useState(
    () =>
      new WidgetReporter(
        {
          report: ({ widgets }) => {
            const [report] = widgets;
            if (report !== undefined) {
              const first = !settledOn(latest.current, check.version);
              latest.current = report;
              if (first && settledOn(report, check.version)) {
                timers.setTimeout(finish, SETTLE_MS);
              }
            }
            return Promise.resolve();
          },
        },
        host.reports.timers,
        { anyWorkspace: true },
      ),
  );
  useEffect(() => reporter.show(workspaceId, undefined), [reporter, workspaceId]);
  useEffect(() => reporter.watchConsole(window), [reporter]);
  useEffect(() => {
    timers.setTimeout(finish, check.timeoutMs);
  }, [timers, finish, check.timeoutMs]);
  const props = useMemo(() => ({ instance: `${check.reference}@check` }), [check.reference]);
  return (
    <div
      className="omfp-offscreen-check"
      aria-hidden="true"
      inert
      data-testid="offscreen-check"
      data-request={check.id}
      data-widget={check.reference}
    >
      <WidgetSlot
        reference={check.reference}
        props={props}
        path="check"
        workspaceId={workspaceId}
        views={views}
        registry={registry}
        reporter={reporter}
      />
    </div>
  );
}
