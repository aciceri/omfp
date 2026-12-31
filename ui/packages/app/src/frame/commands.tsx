/**
 * The global commands of the frame (UI-095), shared by the keymap and the `:` line: a draft thread in the current
 * workspace and thread actions on the selected thread (UI-021, UI-023, UI-026, UI-030; copying and exporting its
 * conversation, UI-790, UI-791; compacting its context, UI-910) — archiving, unarchiving, copying and exporting take a
 * thread id as their argument instead, as a thread's context menu passes it (UI-316) —, a rescan of the current
 * workspace (DMN-932), opening and copying a file's path (UI-116, UI-316), colour scheme (UI-091, window-local),
 * density and `:set` (daemon settings, UI-094, UI-097), the
 * view switch (UI-1110), the next and previous view (UI-302) and `:view-reset` (UI-1103, UI-1104), adding a widget to
 * the view (UI-300), copying a widget into the workspace (UI-106) and
 * the current workspace's declared jobs (UI-745); the selected
 * thread's approval mode (UI-1050); how much of the agent's work the chat shows (UI-2132, UI-2133).
 */

import type { ApprovalMode } from "@omfp/protocol";
import type { ReactNode } from "react";
import {
  COLOR_SCHEME,
  chooseView,
  currentWorkspaceId,
  FOCUS_COMPOSER,
  type JobActions,
  jobActions,
  type OpenFileOptions,
  openFile,
  RENAMING_THREAD,
  RESET_VIEWS,
  REVEAL_WIDGET,
  reportError,
  reportSuccess,
  SELECTED_THREAD,
  SHOW_IO,
  supports,
  useCommand,
  useConversationActions,
  useHost,
  useSetSettings,
  useThreadActions,
  useWindowState,
} from "../sdk/index.ts";
import { iosApp, serverPicker } from "../sdk/ios-app.ts";
import { HIDDEN_TABS, SHOWN_VIEW, WORKSPACE_APP } from "../sdk/keys.ts";
import { threadLaunchPath } from "../sdk/thread-link.tsx";
import { strings } from "../strings/index.ts";
import { applyUserTheme, effectiveTheme, THEME_ATTRIBUTE, userTheme } from "../theme/theme.ts";
import { hiddenIn, hiddenKey, withShown } from "../vm/hidden-tabs.ts";
import { tagLabel } from "../vm/tags.ts";
import { displayTitle, isArchived, nextNeedingAttention, spawnerOf } from "../vm/threads.ts";
import { DENSITIES, parseSet, parseTheme, SET_KEYS, themeArgs } from "./set.ts";

/** The path the focused element or its nearest ancestor carries for `:open` (`data-omfp-path`, UI-116). */
function focusedPath(element: Element | null): { path: string; options: OpenFileOptions } | undefined {
  const holder = element?.closest("[data-omfp-path]");
  const path = holder?.getAttribute("data-omfp-path");
  if (holder === null || holder === undefined || path === null || path === undefined || path === "") {
    return undefined;
  }
  const line = Number(holder.getAttribute("data-omfp-line"));
  return {
    path,
    options: {
      line: Number.isInteger(line) && line > 0 ? line : undefined,
      diff: holder.hasAttribute("data-omfp-diff"),
    },
  };
}

export interface GlobalCommandsProps {
  /** The views of the window, in the order the mode line lists them. */
  readonly viewIds: readonly string[];
  /** The view the window shows. */
  readonly currentView: string | undefined;
  /** What `:widget add` completes (UI-300). */
  readonly widgets: readonly string[];
  /** Adds a widget to the current view (UI-300); resolves to whether `views.json` was written. */
  readonly addWidget: (reference: string) => Promise<boolean>;
}

/** `widget` actions, completed as the first argument of `:widget`. */
const WIDGET_ACTIONS = ["add", "copy"];

/** The approval modes `:approvals` sets (DMN-952), completed as its argument (UI-1050). */
const APPROVAL_MODES: readonly ApprovalMode[] = ["yolo", "write", "always-ask", "always-ask-cached"];

function isApprovalMode(mode: string): mode is ApprovalMode {
  return (APPROVAL_MODES as readonly string[]).includes(mode);
}

export function GlobalCommands({ viewIds, currentView, widgets, addWidget }: GlobalCommandsProps): ReactNode {
  const host = useHost();
  const actions = useThreadActions();
  const conversation = useConversationActions();
  const setSettings = useSetSettings();
  const [selected] = useWindowState(SELECTED_THREAD);
  const [workspaceApp] = useWindowState(WORKSPACE_APP);
  const standalone = workspaceApp !== undefined;
  const summary = () => (selected === undefined ? undefined : host.frames.getSnapshot().index.threads.get(selected));
  const independent = () => {
    const thread = summary();
    return thread?.swarmId ? undefined : thread;
  };
  const live = () => {
    const thread = independent();
    return thread !== undefined && !isArchived(thread);
  };
  const onSelected = (run: (threadId: string) => unknown) => () => {
    if (selected !== undefined) {
      void run(selected);
    }
  };
  // The thread a command's first argument names (a thread's context menu, UI-316), else the selected one; a thread
  // the window does not know (gone since the menu opened, a typo) is none, never the selection.
  const targetOf = (args: readonly string[] | undefined): string | undefined => {
    const [named] = args ?? [];
    if (named === undefined) {
      return selected;
    }
    return host.frames.getSnapshot().index.threads.has(named) ? named : undefined;
  };
  const targetSummary = (args: readonly string[] | undefined) => {
    const threadId = targetOf(args);
    return threadId === undefined ? undefined : host.frames.getSnapshot().index.threads.get(threadId);
  };
  const onTarget = (run: (threadId: string) => unknown) => (args: readonly string[]) => {
    const threadId = targetOf(args);
    if (threadId !== undefined) {
      void run(threadId);
    }
  };
  const titles = strings.shell.commands;
  useCommand({
    id: "thread.new",
    title: titles.new,
    aliases: ["new"],
    enabled: () => !standalone,
    // Without a current workspace, the "+ workspace" field of the left column takes the focus.
    run: () => {
      const workspaceId = currentWorkspaceId(host);
      if (workspaceId === undefined) {
        host.commands.run("workspace.new", [], []);
      } else {
        actions.openDraft(workspaceId);
      }
    },
  });
  useCommand({
    id: "file.open",
    title: titles.open,
    aliases: ["open"],
    enabled: () => currentWorkspaceId(host) !== undefined,
    // `:open <path>[:<line>]`, else the path the focused element (or an ancestor) carries (UI-116); a context menu's
    // Open on a diff's reference (`omfp:changes`, an `edit` card) opens the diff, as clicking it does.
    run: (args, element) => {
      if (args.length > 0) {
        // Explicit filenames are not inline prose: unknown extensions and spaces still name files.
        const argument = args.join(" ");
        const suffix = /^(.*?):(\d+)(?::\d+)?$/.exec(argument);
        openFile(host, suffix?.[1] ?? argument, {
          line: suffix?.[2] === undefined ? undefined : Number(suffix[2]),
          diff: element === undefined ? undefined : focusedPath(element)?.options.diff,
        });
        return;
      }
      const target = focusedPath(document.activeElement);
      if (target !== undefined) {
        openFile(host, target.path, target.options);
      }
    },
  });
  useCommand({
    id: "file.copyPath",
    title: titles.copyPath,
    aliases: ["copy-path"],
    // `:copy-path <path>[:<line>]` (a file's context menu passes its reference so), else the focused element's path.
    run: (args) => {
      const path =
        args.length > 0 ? args.join(" ").replace(/:\d+(?::\d+)?$/, "") : focusedPath(document.activeElement)?.path;
      if (path === undefined || path === "") {
        reportError(host, strings.shell.contextMenu.noPath);
        return;
      }
      // `navigator.clipboard` is missing outside secure contexts: the throw becomes the rejection. Returned, so an
      // agent's `windows.run` hears of a refused copy (UI-305).
      return Promise.resolve()
        .then(() => navigator.clipboard.writeText(path))
        .then(
          () => reportSuccess(host, strings.shell.file.copiedPath(path)),
          (error: unknown) => reportError(host, error),
        );
    },
  });
  useCommand({
    id: "workspace.rescan",
    title: titles.rescan,
    aliases: ["rescan"],
    enabled: () => currentWorkspaceId(host) !== undefined,
    run: () => {
      const workspaceId = currentWorkspaceId(host);
      if (workspaceId !== undefined) {
        host.client.call("workspaces.rescan", { workspaceId }).catch((error: unknown) => reportError(host, error));
      }
    },
  });
  // UI-904: `:reload-init` evaluates the init files again (Emacs' `load-file`): the current workspace's, or with `all`
  // every workspace's (after an edit of the user's init file). Bound to no key by default.
  useCommand({
    id: "workspace.reloadInit",
    title: titles.reloadInit,
    aliases: ["reload-init"],
    args: (before = []) => (before.length === 0 ? ["all"] : []),
    run: ([scope] = []) => {
      const workspaceId = scope === "all" ? undefined : currentWorkspaceId(host);
      if (scope !== "all" && workspaceId === undefined) {
        reportError(host, strings.shell.layout.noWorkspace);
        return;
      }
      return host.client.call("workspaces.reload_init", workspaceId === undefined ? {} : { workspaceId }).then(
        ({ workspaces }) => {
          const failed = workspaces.flatMap((workspace) => workspace.errors);
          const [first] = failed;
          if (first === undefined) {
            reportSuccess(
              host,
              strings.shell.reloadInit.done(workspaces.flatMap((workspace) => workspace.loaded).length),
            );
          } else {
            reportError(host, strings.shell.reloadInit.failed(first.file, first.message, failed.length - 1));
          }
        },
        (error: unknown) => reportError(host, error),
      );
    },
  });
  const hasWorkspace = () => currentWorkspaceId(host) !== undefined;
  // The names of the current workspace's jobs, as its `jobs/<id>` holds them (the frame follows it, UI-748).
  const jobNames = (before: readonly string[]) => {
    const workspaceId = currentWorkspaceId(host);
    const jobs = workspaceId === undefined ? undefined : host.frames.getSnapshot().workspaceJobs.get(workspaceId);
    return before.length > 0 || jobs === undefined ? [] : jobs.state.jobs.map((job) => job.name);
  };
  // `:job-* <name>` on the current workspace's job, through the methods `omfp:jobs` calls (UI-743); errors are toasts.
  const onJob =
    (act: (jobs: JobActions, name: string) => Promise<unknown>, done?: (name: string) => string) =>
    (args: readonly string[]) => {
      const [name] = args;
      if (name === undefined || name === "") {
        reportError(host, strings.shell.jobs.needsName);
        return;
      }
      act(jobActions(host.client, currentWorkspaceId(host)), name).then(
        () => done !== undefined && reportSuccess(host, done(name)),
        (error: unknown) => reportError(host, error),
      );
    };
  useCommand({
    id: "job.run",
    title: titles.jobRun,
    aliases: ["job-run"],
    enabled: hasWorkspace,
    args: jobNames,
    run: onJob((jobs, name) => jobs.run(name), strings.shell.jobs.started),
  });
  useCommand({
    id: "job.kill",
    title: titles.jobKill,
    aliases: ["job-kill"],
    enabled: hasWorkspace,
    args: jobNames,
    run: onJob((jobs, name) => jobs.kill(name)),
  });
  useCommand({
    id: "job.enable",
    title: titles.jobEnable,
    aliases: ["job-enable"],
    enabled: hasWorkspace,
    args: jobNames,
    run: onJob((jobs, name) => jobs.enable(name, true)),
  });
  useCommand({
    id: "job.disable",
    title: titles.jobDisable,
    aliases: ["job-disable"],
    enabled: hasWorkspace,
    args: jobNames,
    run: onJob((jobs, name) => jobs.enable(name, false)),
  });
  useCommand({
    id: "job.list",
    title: titles.jobList,
    aliases: ["jobs"],
    enabled: hasWorkspace,
    // Like the left column's job counts for the current workspace (UI-741).
    run: () => host.window.set(REVEAL_WIDGET, { reference: "omfp:jobs", nonce: Date.now() }),
  });
  // The chat shows an agent's work as squares until asked for more (UI-2132), here or in a tab of its own (UI-2133).
  const [showIo, setShowIo] = useWindowState(SHOW_IO);
  useCommand({
    id: "window.io",
    title: showIo ? strings.shell.io.hide : strings.shell.io.show,
    description: strings.shell.io.description,
    aliases: ["io"],
    args: (before) => (before.length === 0 ? ["on", "off"] : []),
    optionalArgs: true,
    run: ([arg]) => setShowIo(arg === "on" || (arg !== "off" && !showIo)),
  });
  useCommand({
    id: "view.thinking",
    title: strings.shell.io.thinking,
    description: strings.shell.io.thinkingDescription,
    aliases: ["thinking"],
    run: () => host.window.set(REVEAL_WIDGET, { reference: "omfp:thinking", nonce: Date.now() }),
  });
  useCommand({
    id: "thread.archive",
    title: titles.archive,
    aliases: ["archive"],
    enabled: (args) => {
      const thread = targetSummary(args);
      return thread !== undefined && !isArchived(thread);
    },
    run: onTarget(actions.archive),
  });
  useCommand({
    id: "thread.unarchive",
    title: titles.unarchive,
    aliases: ["unarchive"],
    enabled: (args) => {
      const thread = targetSummary(args);
      return thread !== undefined && isArchived(thread);
    },
    run: onTarget(actions.unarchive),
  });
  useCommand({
    id: "thread.openWindow",
    title: titles.openWindow,
    description: titles.openWindowDescription,
    aliases: ["openwindow"],
    // An iPhone's app has one window.
    enabled: (args) => targetSummary(args) !== undefined && iosApp(window)?.windows !== false,
    run: onTarget((threadId) =>
      window.open(new URL(threadLaunchPath(threadId), window.location.href), "_blank", "noopener"),
    ),
  });
  useCommand({
    id: "thread.delete",
    title: titles.delete,
    description: titles.deleteDescription,
    aliases: ["delete"],
    enabled: (args) => targetSummary(args) !== undefined,
    run: onTarget(actions.remove),
  });
  useCommand({
    id: "thread.rename",
    title: titles.rename,
    aliases: ["rename"],
    enabled: () => summary() !== undefined,
    run: (args) =>
      onSelected((threadId) =>
        args.length > 0 ? actions.rename(threadId, args.join(" ")) : host.window.set(RENAMING_THREAD, threadId),
      )(),
  });
  // `:tag <tag>…` and `:untag <tag>…` (UI-2080): without a tag they open the `:` line to type one.
  const canTag = () => supports(host, "threads.tag") && summary() !== undefined;
  const onTags = (command: "tag" | "untag") => (args: readonly string[]) => {
    if (args.length === 0) {
      host.commands.run("cmdline.open", [command]);
      return;
    }
    onSelected(async (threadId) => {
      try {
        const { tags = [] } = await host.client.call("threads.tag", {
          threadId,
          [command === "tag" ? "add" : "remove"]: args,
        });
        reportSuccess(host, tags.length === 0 ? strings.shell.tags.none : strings.shell.tags.now(tagLabel(tags)));
      } catch (error) {
        reportError(host, error);
      }
    })();
  };
  useCommand({
    id: "thread.tag",
    title: titles.tag,
    description: titles.tagDescription,
    aliases: ["tag"],
    enabled: canTag,
    freeArgs: true,
    args: (before) => {
      const taken = new Set([...(summary()?.tags ?? []), ...before]);
      const known = [...host.frames.getSnapshot().index.threads.values()].flatMap((thread) => thread.tags ?? []);
      return [...new Set(known)].filter((tag) => !taken.has(tag)).sort();
    },
    run: onTags("tag"),
  });
  useCommand({
    id: "thread.untag",
    title: titles.untag,
    description: titles.untagDescription,
    aliases: ["untag"],
    enabled: () => canTag() && (summary()?.tags?.length ?? 0) > 0,
    freeArgs: true,
    args: (before) => (summary()?.tags ?? []).filter((tag) => !before.includes(tag)),
    run: onTags("untag"),
  });
  // `:approvals [mode]` (UI-1050): without a mode it says the selected thread's, with one it sets it.
  useCommand({
    id: "thread.approvals",
    title: titles.approvals,
    description: titles.approvalsDescription,
    aliases: ["approvals"],
    enabled: () => live() && summary()?.harness === undefined,
    args: (before) => (before.length === 0 ? [...APPROVAL_MODES] : []),
    run: ([mode] = []) =>
      onSelected(async (threadId) => {
        const text = strings.shell.approvals;
        try {
          if (mode === undefined || mode === "") {
            // The summary carries the mode unless it is the default (PRT-450).
            const approvalMode = host.frames.getSnapshot().index.threads.get(threadId)?.approvalMode;
            reportSuccess(host, text.current(approvalMode ?? "yolo"));
          } else if (!isApprovalMode(mode)) {
            reportError(host, text.unknown(mode));
          } else {
            await host.client.call("threads.update", { threadId, approvalMode: mode });
            reportSuccess(host, text.set(mode));
          }
        } catch (error) {
          reportError(host, error);
        }
      })(),
  });
  useCommand({
    id: "thread.stop",
    title: titles.stop,
    description: titles.stopDescription,
    aliases: ["stop"],
    enabled: () => ["running", "starting"].includes(independent()?.process.state ?? ""),
    run: onSelected(actions.stop),
  });
  useCommand({
    id: "thread.stopSpawned",
    title: titles.stopSpawned,
    aliases: ["stop!"],
    // Offered when the selected thread spawned threads (UI-242).
    enabled: () =>
      independent() !== undefined &&
      [...host.frames.getSnapshot().index.threads.values()].some((thread) => spawnerOf(thread) === selected),
    run: onSelected(async (threadId) => {
      try {
        const { threadIds } = await host.client.call("thread.stop", { threadId, cascade: true });
        const thread = summary();
        const stopped = strings.shell.threads.stoppedSpawned(threadIds.length);
        reportSuccess(host, thread === undefined ? stopped : `${displayTitle(thread)}: ${stopped}`);
      } catch (error) {
        reportError(host, error);
      }
    }),
  });
  useCommand({
    id: "thread.restart",
    title: titles.restart,
    aliases: ["restart"],
    enabled: () => ["stopped", "failed"].includes(independent()?.process.state ?? ""),
    run: onSelected(actions.restart),
  });
  // `:resume` (UI-934): the Resume of the chat's notice of a turn a daemon restart interrupted (UI-932).
  useCommand({
    id: "thread.resume",
    title: titles.resume,
    description: titles.resumeDescription,
    aliases: ["resume"],
    enabled: () => independent()?.interruptedAt != null,
    run: onSelected(actions.resume),
  });
  // The whole conversation; the transcript's `:copy` copies its focused message (UI-790, UI-791).
  useCommand({
    id: "thread.copy",
    title: titles.copy,
    description: titles.copyDescription,
    aliases: ["copy"],
    enabled: (args) => targetSummary(args) !== undefined,
    run: onTarget(conversation.copy),
  });
  useCommand({
    id: "thread.export",
    title: titles.export,
    description: titles.exportDescription,
    aliases: ["export"],
    enabled: (args) => targetSummary(args) !== undefined,
    run: onTarget(conversation.export),
  });
  // `:compact [focus]`: pi's compaction with the words as the summary's focus; `/compact` runs it too (UI-910, UI-976).
  useCommand({
    id: "thread.compact",
    title: titles.compact,
    description: titles.compactDescription,
    aliases: ["compact"],
    enabled: () => live() && supports(host, "thread.compact", selected),
    run: (args) => onSelected((threadId) => actions.compact(threadId, args.join(" ")))(),
  });
  useCommand({
    id: "thread.nextAttention",
    title: titles.nextAttention,
    aliases: ["next"],
    enabled: () => !standalone,
    run: () => {
      const threads = [...host.frames.getSnapshot().index.threads.values()];
      const next = nextNeedingAttention(threads, selected);
      if (next !== undefined) {
        actions.select(next);
        // The jump lands in the thread's composer (UI-286).
        host.window.set(FOCUS_COMPOSER, next);
      }
    },
  });
  useCommand({
    id: "window.theme",
    title: titles.theme,
    aliases: ["theme"],
    // UI-513: the window's colour scheme and the daemon's built-in theme, either or both.
    args: themeArgs,
    // UI-1002: the highlighted scheme or theme shows at once; the settings' next change takes over after a run.
    preview: (args) => {
      const parsed = parseTheme(args);
      if (!parsed.ok) {
        return undefined;
      }
      const root = document.documentElement;
      const { theme, colorScheme } = root.dataset;
      // The user theme's stylesheet goes with the theme (only `matugen` has one), once the page holds it as a
      // `<style>` (the index is live).
      const style = document.querySelector(`[${THEME_ATTRIBUTE}]`);
      const css = style instanceof HTMLStyleElement ? style.textContent : undefined;
      if (parsed.theme !== undefined) {
        root.dataset.theme = effectiveTheme(root, parsed.theme);
        if (css !== undefined) {
          applyUserTheme(document, userTheme(parsed.theme, host.frames.getSnapshot().index.theme.css));
        }
      }
      if (parsed.scheme !== undefined) {
        root.dataset.colorScheme = parsed.scheme;
      }
      const restore = (key: "theme" | "colorScheme", value: string | undefined) => {
        if (value === undefined) {
          delete root.dataset[key];
        } else {
          root.dataset[key] = value;
        }
      };
      return () => {
        restore("theme", theme);
        restore("colorScheme", colorScheme);
        if (css !== undefined) {
          applyUserTheme(document, css === "" ? null : css);
        }
      };
    },
    run: (args) => {
      const parsed = parseTheme(args);
      if (!parsed.ok) {
        reportError(host, new Error(parsed.error));
        return;
      }
      if (parsed.scheme !== undefined) {
        host.window.set(COLOR_SCHEME, parsed.scheme);
      }
      if (parsed.theme !== undefined) {
        void setSettings({ ui: { theme: parsed.theme } });
      }
    },
  });
  useCommand({
    id: "density.set",
    title: titles.density,
    aliases: ["density"],
    args: () => DENSITIES,
    run: ([density]) => {
      const chosen = DENSITIES.find((candidate) => candidate === density);
      if (chosen !== undefined) {
        void setSettings({ ui: { density: chosen } });
      }
    },
  });
  useCommand({
    id: "settings.set",
    title: titles.set,
    aliases: ["set"],
    args: () => SET_KEYS,
    run: (args) => {
      const parsed = parseSet(args.join(" "));
      if (parsed.ok) {
        void setSettings(parsed.patch);
      } else {
        reportError(host, new Error(parsed.error));
      }
    },
  });
  useCommand({
    id: "view.switch",
    title: titles.view,
    aliases: ["view"],
    enabled: () => !standalone,
    args: () => viewIds,
    run: ([view]) => {
      if (view !== undefined && viewIds.includes(view)) {
        chooseView(host, view);
      } else if (view !== undefined) {
        reportError(host, strings.shell.layout.noView(view));
      }
    },
  });
  // `] v` / `[ v` (UI-302): the next or previous view, round the list.
  const stepView = (step: number) => () => {
    const index = viewIds.indexOf(currentView ?? "");
    const next = viewIds[(index + step + viewIds.length) % viewIds.length];
    if (next !== undefined) {
      chooseView(host, next);
    }
  };
  useCommand({
    id: "view.next",
    title: titles.nextView,
    enabled: () => !standalone && viewIds.length > 1,
    run: stepView(1),
  });
  useCommand({
    id: "view.prev",
    title: titles.prevView,
    enabled: () => !standalone && viewIds.length > 1,
    run: stepView(-1),
  });
  // UI-1104: the reset of the live views is its own command and asks first (`ResetViewsDialog`).
  useCommand({
    id: "view.reset",
    title: titles.resetViews,
    aliases: ["view-reset"],
    run: () => {
      const workspaceId = currentWorkspaceId(host);
      if (workspaceId === undefined) {
        reportError(host, strings.shell.layout.noWorkspace);
      } else {
        host.window.set(RESET_VIEWS, workspaceId);
      }
    },
  });
  // UI-1131: the declared tabs this window closed in the view it shows come back.
  const shownViewKey = () => {
    const shown = host.window.get(SHOWN_VIEW);
    return shown?.workspaceId === undefined ? undefined : hiddenKey(shown.workspaceId, shown.viewId);
  };
  useCommand({
    id: "view.restoreTabs",
    title: titles.restoreTabs,
    aliases: ["tabs-restore"],
    enabled: () => {
      const key = shownViewKey();
      return key !== undefined && hiddenIn(host.window.get(HIDDEN_TABS), key).length > 0;
    },
    run: () => {
      const key = shownViewKey();
      if (key !== undefined) {
        host.window.set(HIDDEN_TABS, (all) => withShown(all, key, () => true));
      }
    },
  });
  useCommand({
    id: "widget.manage",
    title: titles.widget,
    aliases: ["widget"],
    // `:widget add ` completes the widgets it can add; the other actions take a reference or a name freely.
    args: ([action, ...rest] = []) =>
      action === undefined ? WIDGET_ACTIONS : action === "add" && rest.length === 0 ? widgets : [],
    run: async ([action, widget, name, ...rest]) => {
      const text = strings.shell.widgetCopy;
      if (action === "add" && widget !== undefined && name === undefined) {
        if (await addWidget(widget)) {
          reportSuccess(host, text.added(widget, currentView ?? ""));
        }
        return;
      }
      if (action !== "copy" || widget === undefined || rest.length > 0) {
        reportError(host, text.usage);
        return;
      }
      const workspaceId = currentWorkspaceId(host);
      if (workspaceId === undefined) {
        reportError(host, strings.shell.layout.noWorkspace);
        return;
      }
      try {
        const copied = await host.client.call("widgets.copy", {
          workspaceId,
          widget,
          ...(name === undefined ? {} : { name }),
        });
        reportSuccess(host, text.copied(copied.name));
      } catch (error) {
        reportError(host, error);
      }
    },
  });
  return serverPicker(window) ? <ServerCommand /> : null;
}

/** UI-2119. Only a window with the native picker has this command in its palette. */
function ServerCommand(): null {
  useCommand({
    id: "window.servers",
    title: strings.shell.commands.servers,
    description: strings.shell.commands.serversDescription,
    aliases: ["servers", "server"],
    enabled: () => serverPicker(window) !== undefined,
    run: () => serverPicker(window)?.(),
  });
  return null;
}
