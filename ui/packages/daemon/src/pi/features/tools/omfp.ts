/**
 * The agent tools that act through the kernel (AGT-040): `omfp_call` (AGT-041), `omfp_thread_wait` (AGT-043),
 * `set_thread_title` (DMN-060), `omfp_notify` (DMN-125), `omfp_open_file` (DMN-060), the mount tools
 * `omfp_ui_mount` / `omfp_ui_update` / `omfp_ui_remove` (AGT-061..AGT-063, over `views.mount*`), the checks
 * `omfp_widget_check` (`windows.check_widget`) and `omfp_workspace_check` (AGT-342), and the window tools
 * `omfp_windows` / `omfp_window_run` (AGT-081, AGT-082, over `windows.*`). Each answers in text the model reads; a
 * failed call is the tool's error with the protocol's code.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  Mounted,
  NotifySent,
  RanInWindow,
  Unmounted,
  WidgetChecked,
  WindowList,
  WindowState,
  WindowView,
} from "@omfp/protocol";
import { Type } from "typebox";
import {
  CALL_TOOL,
  METHODS_URL,
  notForAgents,
  READS_OWN_THREAD,
  READS_OWN_WORKSPACE,
} from "../../../features/agents/catalog.ts";
import { AgentMethods, type ThreadWaitAnswer } from "../../../features/agents/contract.ts";
import type { ThreadHostContext } from "../../feature.ts";
import { callKernel, errorText, textResult, workspaceOf } from "./common.ts";

/** Longest title of `set_thread_title` (DMN-060). */
const MAX_TITLE_CHARS = 200;
/** Longest title and body of `omfp_notify` (DMN-127). */
const MAX_NOTIFY_TITLE_CHARS = 100;
const MAX_NOTIFY_BODY_CHARS = 500;
/** The longest `timeoutSeconds` of `omfp_thread_wait` (AGT-044). */
const MAX_WAIT_SECONDS = 3600;

const WORKSPACE_ID = Type.Optional(
  Type.String({ minLength: 1, description: "The workspace (default: this thread's)." }),
);

/** Registers the tools on the thread's inline extension. */
export function registerOmfpTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  pi.registerTool({
    name: CALL_TOOL,
    label: "omfp call",
    description:
      "Calls any omfp protocol method, as the user's omfp windows do: list, create and drive threads (threads.list, " +
      "threads.create, thread.prompt, interaction.respond), manage workspaces, read their files, run jobs, change " +
      `views. ${METHODS_URL} lists every method; ${METHODS_URL}/<name> gives its params and result types. Answers ` +
      "the method's JSON result.",
    parameters: Type.Object({
      method: Type.String({
        minLength: 1,
        description: `The method's name, e.g. \`threads.list\` (see ${METHODS_URL}).`,
      }),
      params: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: `The method's params (see ${METHODS_URL}/<name>); default \`{}\`.`,
        }),
      ),
    }),
    async execute(_id, args) {
      const method = args.method.trim();
      const refused = notForAgents(method);
      if (refused !== undefined) throw new Error(refused);
      const params: Record<string, unknown> = { ...(args.params ?? {}) };
      if (READS_OWN_THREAD.includes(method)) params.threadId ??= host.init.threadId;
      if (READS_OWN_WORKSPACE.includes(method)) params.workspaceId ??= host.init.workspaceId;
      try {
        const result = await host.callKernel(method, params);
        return textResult(JSON.stringify(result ?? null, null, 2), { method });
      } catch (error) {
        let text = errorText(error);
        if (text.includes("threadId")) text += ` (your own thread is ${host.init.threadId})`;
        if (text.includes("workspaceId")) text += ` (your own workspace is ${host.init.workspaceId})`;
        throw new Error(`${text}; ${METHODS_URL} lists the methods and ${METHODS_URL}/${method} their params`);
      }
    },
  });

  pi.registerTool({
    name: "omfp_thread_wait",
    label: "Wait for thread",
    description:
      "Waits until another omfp thread is done, instead of polling it: until its last prompt (one still on its way " +
      "included) finished and its session settled (call it once thread.prompt answered, not in the same batch of " +
      "parallel tool calls). Answers JSON { threadId, status, lastAssistantText }; status is done, needs_attention " +
      "(it waits for an answer: see interaction.respond), stopped, failed or timeout.",
    parameters: Type.Object({
      threadId: Type.String({ minLength: 1, description: "The thread to wait for (not your own)." }),
      promptId: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "The promptId thread.prompt answered: the wait ends once that prompt's run ended, whatever the thread does after it.",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_WAIT_SECONDS,
          description: "Give up after this long (default 600); the answer's status is then timeout.",
        }),
      ),
    }),
    async execute(_id, args, signal) {
      if (signal?.aborted) throw new Error("The wait was cancelled");
      // The kernel's wait lasts until its timeout: an abort ends it there too, by its id.
      const waitId = crypto.randomUUID();
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => {
        host.callKernel(AgentMethods.threadWaitCancel, { waitId }).catch(() => undefined);
        aborted.reject(new Error("The wait was cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const answer = await Promise.race([
          callKernel<ThreadWaitAnswer>(host, AgentMethods.threadWait, { ...args, waitId }),
          aborted.promise,
        ]);
        return textResult(JSON.stringify(answer, null, 2), answer);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });

  pi.registerTool({
    name: "set_thread_title",
    label: "Set thread title",
    description: "Renames this thread in the omfp thread list, e.g. when the user asks for another title.",
    parameters: Type.Object({
      title: Type.String({
        minLength: 1,
        maxLength: MAX_TITLE_CHARS,
        description: "The new title: a few words saying what the thread is about.",
      }),
    }),
    async execute(_id, args) {
      const title = args.title.trim();
      await callKernel(host, AgentMethods.setTitle, { title });
      return textResult(`The thread is now titled "${title}".`, { title });
    },
  });

  pi.registerTool({
    name: "omfp_notify",
    label: "Notify",
    description:
      "Notifies the user about this thread in omfp: a notice in the omfp window they use (a system notification " +
      "while it is in the background), and while no omfp window has the focus a push notification on the devices " +
      "they subscribed (their phone). Opening it shows this thread. Use it when a long task finished or you need the " +
      "user (a decision, an approval), at most once per occasion, never for progress. Fails only when no omfp window " +
      "is open and no device got it.",
    parameters: Type.Object({
      title: Type.String({
        minLength: 1,
        maxLength: MAX_NOTIFY_TITLE_CHARS,
        description: "A few words: what it is about.",
      }),
      body: Type.String({
        minLength: 1,
        maxLength: MAX_NOTIFY_BODY_CHARS,
        description: "One or two sentences: what happened or what you need from the user.",
      }),
      urgency: Type.Optional(
        Type.Union([Type.Literal("normal"), Type.Literal("high")], {
          description:
            "`high` reaches the user's phones even while they use an omfp window; only when it cannot wait. Default `normal`.",
        }),
      ),
    }),
    async execute(_id, args) {
      const sent = await callKernel<NotifySent>(host, AgentMethods.notify, args);
      const devices = sent.devices === 1 ? "their device" : `${sent.devices} devices`;
      const text = !sent.window
        ? `Notified the user on ${devices}.`
        : sent.devices === 0
          ? "Notified the user in their omfp window."
          : `Notified the user in their omfp window and on ${devices}.`;
      return textResult(text, sent);
    },
  });

  pi.registerTool({
    name: "omfp_open_file",
    label: "Open file",
    description:
      "Opens a file for the user in omfp, as a file tab of the omfp window they use, as if they clicked its path. " +
      "Fails when no omfp window is open.",
    parameters: Type.Object({
      path: Type.String({
        minLength: 1,
        description:
          "File to open: relative to the workspace folder (or one of its top-level folders), absolute, or a bare or " +
          "partial name the user's window looks up.",
      }),
      line: Type.Optional(Type.Integer({ minimum: 1, description: "Line to scroll to." })),
    }),
    async execute(_id, args) {
      const path = args.path.trim();
      await callKernel(host, AgentMethods.openFile, { ...args, path });
      const shown = args.line === undefined ? path : `${path}:${args.line}`;
      return textResult(`Opened ${shown} in the user's omfp window.`, { path, line: args.line ?? null });
    },
  });

  registerMountTools(pi, host);
  registerCheckTools(pi, host);
  registerWindowTools(pi, host);
}

const MOUNT_ID =
  "The mount id (letters, digits, `_`, `-`, `.` not first): the widget's `instance` (its useStored state), the " +
  "panel's id, and the name of the widget inline `code` becomes.";

/** Where a mount is, as a phrase. */
function placed(mounted: Mounted): string {
  return mounted.view === undefined || mounted.view === null
    ? `as the floating panel "${mounted.id}"`
    : `in view "${mounted.view}"`;
}

function registerMountTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  pi.registerTool({
    name: "omfp_ui_mount",
    label: "Mount UI",
    description:
      "Shows a widget to the user, live in every open omfp window: in a view of the workspace at `place` (`view` " +
      "names the view; a new name makes a view showing only it) or as a floating panel over every view (`panel: " +
      "true`). The widget is `code` (a React component in TSX, default export, imports only from react, omfp/sdk " +
      "and omfp/kit) or `widget`, a reference: a widget the workspace declares (`ctx.widgets.define`, a bare name) or " +
      "`omfp:<name>`. Mounting an id again replaces it and omfp_ui_remove { id } removes it. Pass data as `props` " +
      "and change them later with omfp_ui_update. A mount lives until the workspace's init files reload: to keep a " +
      'widget, declare it in .omfp/init.ts. Check new code with omfp_widget_check { name: "<id>" }; ' +
      "omfp://docs/widgets documents the SDK and kit.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: MOUNT_ID }),
      code: Type.Optional(Type.String({ description: "The component's source (TSX); exclusive with `widget`." })),
      widget: Type.Optional(
        Type.String({
          minLength: 1,
          description: "A widget reference: a declared widget's name or `omfp:<name>`; exclusive with `code`.",
        }),
      ),
      props: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: "The widget's props; `title` labels its tab or panel.",
        }),
      ),
      view: Type.Optional(
        Type.String({
          minLength: 1,
          description: "The view (default: the default view); a new id creates a view showing only this widget.",
        }),
      ),
      place: Type.Optional(
        Type.Union([Type.Literal("side_tab"), Type.Literal("main_tab"), Type.Literal("end")], {
          description:
            'Where in the view: side_tab (default: the last tab of the view\'s `tabs` with "id": "side"), main_tab ' +
            "(the last tab of its main slot, next to the conversation) or end (the end of the view's root container).",
        }),
      ),
      panel: Type.Optional(Type.Boolean({ description: "Float it over every view instead of placing it in a view." })),
      workspaceId: WORKSPACE_ID,
    }),
    async execute(_id, args) {
      const mounted = await callKernel<Mounted>(host, "views.mount", { ...args, workspaceId: workspaceOf(host, args) });
      let text = `Mounted ${mounted.reference} as "${mounted.id}" ${placed(mounted)}${mounted.replaced ? ", replacing the earlier mount" : ""}; open windows show it now.`;
      if (args.code !== undefined) text += ` Check its code with omfp_widget_check { name: "${mounted.id}" }.`;
      return textResult(text, mounted);
    },
  });

  pi.registerTool({
    name: "omfp_ui_update",
    label: "Update UI",
    description:
      "Changes a widget mounted with omfp_ui_mount, live in every open window without losing its state: `props` " +
      "are merged into its props (null deletes one), `code` replaces its inline source. Use it to drive a mounted " +
      "widget (a progress value, a status, a list).",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "The mount id." }),
      props: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), { description: "Props to merge; a null value deletes the prop." }),
      ),
      code: Type.Optional(Type.String({ description: "New source of the mount's inline code." })),
      workspaceId: WORKSPACE_ID,
    }),
    async execute(_id, args) {
      const mounted = await callKernel<Mounted>(host, "views.mount_update", {
        ...args,
        workspaceId: workspaceOf(host, args),
      });
      return textResult(
        `Updated ${mounted.id} (${mounted.reference} ${placed(mounted)}); open windows re-render it in place.`,
        mounted,
      );
    },
  });

  pi.registerTool({
    name: "omfp_ui_remove",
    label: "Remove UI",
    description:
      "Removes a widget mounted with omfp_ui_mount (or a floating panel) from the workspace's views; a view left " +
      "empty goes too.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "The mount or panel id." }),
      workspaceId: WORKSPACE_ID,
    }),
    async execute(_id, args) {
      const removed = await callKernel<Unmounted>(host, "views.unmount", {
        id: args.id,
        workspaceId: workspaceOf(host, args),
      });
      const quoted = (ids: string[]) => ids.map((id) => `"${id}"`).join(", ");
      const parts = [
        ...(removed.panel ? ["closed its floating panel"] : []),
        ...(removed.views.length > 0 ? [`took it out of view(s) ${quoted(removed.views)}`] : []),
        ...(removed.removedViews.length > 0 ? [`removed the view(s) it filled, ${quoted(removed.removedViews)}`] : []),
      ];
      return textResult(`Removed "${args.id}": ${parts.join("; ") || "nothing showed it"}.`, removed);
    },
  });
}

function registerCheckTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  pi.registerTool({
    name: "omfp_widget_check",
    label: "Check widget",
    description:
      "Renders a widget of the workspace out of sight in the omfp window the user focused last that shows the " +
      "workspace, at its current version, and reports what it shows: its state (rendered, compile, load or render " +
      "error), the errors and console errors, and the text it renders. Use it after writing or changing a widget.",
    parameters: Type.Object({
      name: Type.String({
        minLength: 1,
        description: "The widget: its declared name, or `omfp:<name>` for a built-in the workspace overrides.",
      }),
      windowId: Type.Optional(Type.Integer({ minimum: 1, description: "A window id from omfp_windows." })),
      workspaceId: WORKSPACE_ID,
    }),
    async execute(_id, args) {
      const checked = await callKernel<WidgetChecked>(host, "windows.check_widget", {
        workspaceId: workspaceOf(host, args),
        widget: args.name,
        ...(args.windowId === undefined ? {} : { windowId: args.windowId }),
      });
      const { report } = checked;
      const lines = [
        `${report.reference} in window ${checked.windowId}: ${report.state.replaceAll("_", " ")}${checked.settled ? "" : " (it had not settled when the window stopped waiting)"}${report.version ? `, version ${report.version}` : ""}.`,
        ...(report.errors.length > 0 ? ["Errors:", ...report.errors.map((error) => `- ${error}`)] : []),
        ...(report.console.length > 0 ? ["Console:", ...report.console.map((line) => `- ${line}`)] : []),
        ...(report.text.trim() === "" ? ["It renders no text."] : ["Text it renders:", report.text.trim()]),
      ];
      return textResult(lines.join("\n"), checked);
    },
  });

  pi.registerTool({
    name: "omfp_workspace_check",
    label: "Check workspace",
    description:
      "Checks the workspace's init files (.omfp/init.ts and the user's init file) and widgets without touching what " +
      "runs: type-checks the init files, loads them in a throwaway workspace host (what fails to load, what they " +
      "declare), and renders every declared widget out of sight in an open window. Use it after changing an init file " +
      "or a widget, then reload its init files (workspaces.reload_init through omfp_call) to apply the change.",
    parameters: Type.Object({ workspaceId: WORKSPACE_ID }),
    async execute(_id, args) {
      const { text } = await callKernel<{ text: string }>(host, AgentMethods.workspaceCheck, {
        workspaceId: workspaceOf(host, args),
      });
      return textResult(text, {});
    },
  });
}

/** A view of a window, as one line. */
function viewLine(view: WindowView, active: boolean, isDefault: boolean): string {
  const widgets = view.widgets.length === 0 ? "no widgets" : view.widgets.join(", ");
  return `  ${active ? "*" : "-"} ${view.id} "${view.title}" (${view.source}${isDefault ? ", the default view" : ""}): ${widgets}`;
}

/** One window, as `omfp_windows` describes it (AGT-081). */
function describeWindow(state: WindowState): string {
  const head = `Window ${state.windowId} (${state.client})${state.focused ? ", focused" : ""}`;
  if (state.workspaceId === undefined || state.workspaceId === null) {
    return `${head}: shows no workspace, so no views, commands or errors.`;
  }
  const lines = [
    `${head}: workspace ${state.workspaceId}, ${state.threadId ? `thread ${state.threadId}` : "no thread selected"}`,
  ];
  if (state.views.length === 0) lines.push("Views: none reported yet.");
  else {
    lines.push("Views (switcher order; * the one it shows):");
    for (const view of state.views) {
      lines.push(viewLine(view, state.activeView === view.id, state.defaultView === view.id));
    }
  }
  if (state.commands.length === 0) lines.push("Commands added by init files and widgets: none.");
  else {
    lines.push("Commands added by init files and widgets:");
    for (const command of state.commands) {
      const keys = (command.bindings ?? []).map((binding) => `${binding.keys} (${binding.mode})`);
      lines.push(
        `  - ${command.id} "${command.title}" (${command.widget ? `widget ${command.widget}` : command.source}` +
          `${command.aliases?.length ? `; aliases ${command.aliases.join(", ")}` : ""}` +
          `${keys.length > 0 ? `; keys ${keys.join(", ")}` : "; no keys"}${command.enabled ? "" : "; disabled now"})`,
      );
    }
  }
  if (state.widgets.length > 0) {
    lines.push(
      `Widgets in the view it shows: ${state.widgets.map((widget) => `${widget.instance} (${widget.state.replaceAll("_", " ")})`).join(", ")}`,
    );
  }
  const errors = [
    ...state.fileErrors.map(
      (error) => `${error.file === "user" ? "the user's init file" : error.file}: ${error.message}`,
    ),
    ...state.widgets.flatMap((widget) => [
      ...widget.errors.map((error) => `${widget.instance}: ${error}`),
      ...widget.console.map((error) => `${widget.instance} (console): ${error}`),
    ]),
  ];
  lines.push(errors.length === 0 ? "Errors: none." : `Errors:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  return lines.join("\n");
}

function registerWindowTools(pi: ExtensionAPI, host: ThreadHostContext): void {
  pi.registerTool({
    name: "omfp_windows",
    label: "Windows",
    description:
      "Describes the open omfp windows showing the workspace, the most recently focused first, as the user sees " +
      "them: each window's id, focus and thread; its views (where each comes from, which widgets, the active one); " +
      "the commands init files and widgets added, with their keys; and the errors it shows (init files, widgets). " +
      "Read it after changing an init file or a widget, and to find the command or view to pass omfp_window_run.",
    parameters: Type.Object({
      windowId: Type.Optional(Type.Integer({ minimum: 1, description: "Describe only this window." })),
      workspaceId: Type.Optional(Type.String({ minLength: 1, description: "The workspace (default: this thread's)." })),
    }),
    async execute(_id, args) {
      if (args.windowId !== undefined) {
        const state = await callKernel<WindowState>(host, "windows.state", { windowId: args.windowId });
        return textResult(describeWindow(state), { windows: [state] });
      }
      const workspaceId = workspaceOf(host, args);
      const list = await callKernel<WindowList>(host, "windows.list", {});
      const states: WindowState[] = [];
      for (const summary of list.windows) {
        if (summary.workspaceId !== workspaceId) continue;
        // A window closing meanwhile is left out.
        const state = await callKernel<WindowState>(host, "windows.state", { windowId: summary.windowId }).catch(
          () => undefined,
        );
        if (state !== undefined) states.push(state);
      }
      const others = list.windows.length - states.length;
      if (states.length === 0) {
        const text =
          others === 0
            ? "No omfp window is open: no window runs this workspace's views, init files or widgets now; the user sees them once they open omfp."
            : `No omfp window shows this workspace; ${others} window(s) show another workspace or none (omfp_windows { "windowId": <id> } describes one).`;
        return textResult(text, { windows: [] });
      }
      const head = `${states.length} window(s) show this workspace, the most recently focused first${others > 0 ? `; ${others} other window(s) show another workspace or none` : ""}.`;
      return textResult([head, ...states.map(describeWindow)].join("\n\n"), { windows: states });
    },
  });

  pi.registerTool({
    name: "omfp_window_run",
    label: "Run in window",
    description:
      "Runs a command in an open omfp window, as the user's `:<command> <args>` would: a registered command id or " +
      "alias with string args, never JavaScript. Built-ins such as view.switch (args: the view id), view.next, " +
      "window.theme, or a command an init file or widget registered (omfp_windows lists them). E.g. { command: " +
      '"view.switch", args: ["ops"] } shows the view ops so you can check it. Default window: the most recently ' +
      "focused one showing the workspace. Read omfp_windows afterwards to see the result.",
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "A command id or alias, e.g. view.switch or view." }),
      args: Type.Optional(Type.Array(Type.String(), { description: 'The command\'s arguments, e.g. ["ops"].' })),
      windowId: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "A window id from omfp_windows (default: the most recently focused showing the workspace).",
        }),
      ),
      workspaceId: WORKSPACE_ID,
    }),
    async execute(_id, args) {
      const ran = await callKernel<RanInWindow>(host, "windows.run", {
        command: args.command,
        args: args.args ?? [],
        workspaceId: workspaceOf(host, args),
        ...(args.windowId === undefined ? {} : { windowId: args.windowId }),
      });
      const shown = args.args?.length ? `${args.command} ${JSON.stringify(args.args)}` : args.command;
      return textResult(
        `Window ${ran.windowId} ran ${shown} (command ${ran.command}). omfp_windows { "windowId": ${ran.windowId} } shows what the window shows now.`,
        ran,
      );
    },
  });
}
