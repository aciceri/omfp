/**
 * The flavor's keys (UI-095): vim-style navigation and the `Space` leader over the core's few keys (`:`, `i`, `?`,
 * `Esc`, `Ctrl-c`). In Threads mode the moves step through the threads (UI-989), in View mode they go to the focused
 * widget (the transcript's messages, UI-370); `v`/`Enter` and `Esc` switch between them. `Space` alone opens the leader
 * menu (UI-324): the flat leader keys stay as they were; the groups `Space h` (help), `Space p` (workspace), `Space f`
 * (files) and `Space v` (views) hold the rest (UI-326). Declared with `ctx.keys.bindIn` from the user's init file, they
 * reach every window as the daemon's keymap (`Settings.keymap`); a later `ctx.keys.bind` of the same keys wins.
 */

import type { Context } from "@omfp/daemon/workspace";
import type { KeymapMode } from "@omfp/protocol";

/** One binding: keys in a mode to a command id, with its arguments. */
export interface FlavorBinding {
  readonly mode: KeymapMode;
  readonly keys: string;
  readonly command: string;
  readonly args?: readonly string[];
}

/** The flavor's bindings. */
export const BINDINGS: readonly FlavorBinding[] = [
  { mode: "threads", keys: "j", command: "thread.next" },
  { mode: "threads", keys: "k", command: "thread.prev" },
  { mode: "threads", keys: "g g", command: "thread.first" },
  { mode: "threads", keys: "G", command: "thread.last" },
  { mode: "threads", keys: "Ctrl-d", command: "thread.halfDown" },
  { mode: "threads", keys: "Ctrl-u", command: "thread.halfUp" },
  { mode: "threads", keys: "v", command: "view.focus" },
  { mode: "threads", keys: "Enter", command: "view.focus" },
  // On the focused row or workspace section of the left column, else the selected thread or its workspace (UI-020,
  // UI-022).
  { mode: "threads", keys: "d d", command: "nav.delete" },
  { mode: "threads", keys: "z a", command: "nav.toggleSection" },
  // Move the focused row or section of the left column, else the selected thread; with Shift, a thread into the
  // previous or next workspace (UI-624).
  { mode: "threads", keys: "Alt-ArrowUp", command: "threads.moveUp" },
  { mode: "threads", keys: "Alt-ArrowDown", command: "threads.moveDown" },
  { mode: "threads", keys: "Alt-Shift-ArrowUp", command: "threads.moveToPrevWorkspace" },
  { mode: "threads", keys: "Alt-Shift-ArrowDown", command: "threads.moveToNextWorkspace" },
  // The focused widget's moves: its `nav.*` commands (the transcript's messages, UI-370, UI-371).
  { mode: "view", keys: "j", command: "nav.next" },
  { mode: "view", keys: "k", command: "nav.prev" },
  { mode: "view", keys: "g g", command: "nav.top" },
  { mode: "view", keys: "G", command: "nav.bottom" },
  { mode: "view", keys: "Ctrl-d", command: "nav.halfDown" },
  { mode: "view", keys: "Ctrl-u", command: "nav.halfUp" },
  // Panes as vim's windows, tabs as its tab pages.
  { mode: "view", keys: "Ctrl-w h", command: "pane.left" },
  { mode: "view", keys: "Ctrl-w j", command: "pane.down" },
  { mode: "view", keys: "Ctrl-w k", command: "pane.up" },
  { mode: "view", keys: "Ctrl-w l", command: "pane.right" },
  { mode: "view", keys: "g t", command: "tab.next" },
  { mode: "view", keys: "g T", command: "tab.prev" },
  { mode: "normal", keys: "/", command: "nav.search" },
  { mode: "normal", keys: "Space /", command: "threads.pick" },
  // View cycling stays independent of the fuzzy picker (UI-302).
  { mode: "normal", keys: "] v", command: "view.next" },
  { mode: "normal", keys: "[ v", command: "view.prev" },
  // Every effective binding and `:` command, filterable (UI-198).
  // The context menu of the focused message, file or thread, as the platforms' own keys open one (UI-317).
  { mode: "normal", keys: "Shift-F10", command: "menu.open" },
  { mode: "normal", keys: "ContextMenu", command: "menu.open" },
  { mode: "normal", keys: "Space a", command: "thread.nextAttention" },
  { mode: "normal", keys: "] a", command: "thread.nextAttention" },
  { mode: "normal", keys: "Space n", command: "thread.new" },
  { mode: "normal", keys: "Space w", command: "workspace.new" },
  { mode: "normal", keys: "Space r", command: "thread.rename" },
  { mode: "normal", keys: "Space x", command: "thread.archive" },
  { mode: "normal", keys: "Space u", command: "thread.unarchive" },
  { mode: "normal", keys: "Space d", command: "thread.delete" },
  { mode: "normal", keys: "Space s", command: "thread.stop" },
  { mode: "normal", keys: "Space S", command: "thread.stopSpawned" },
  { mode: "normal", keys: "Space R", command: "thread.restart" },
  // Focus the column in a wide window; toggle its drawer in a narrow one.
  { mode: "normal", keys: "Space t", command: "threads.toggle" },
  // Hide the wide column, or show it again (UI-985).
  { mode: "normal", keys: "Space b", command: "threads.collapse" },
  // Toggle distraction-free Zen mode (UI-1986).
  { mode: "normal", keys: "Space Z", command: "window.zen" },
  { mode: "normal", keys: "Alt-z", command: "window.zen" },
  { mode: "insert", keys: "Alt-z", command: "window.zen" },
  { mode: "normal", keys: "Space :", command: "cmdline.open" },
  // The full command line from the leader menu (UI-325); `:` stays.
  { mode: "normal", keys: "Space Space", command: "cmdline.open" },
  // Leader groups (UI-326).
  { mode: "normal", keys: "Space h h", command: "help.open" },
  { mode: "normal", keys: "Space h k", command: "help.describeKey" },
  // The notices and toasts that went by, as Emacs's `C-h e` (UI-522).
  { mode: "normal", keys: "Space h e", command: "help.messages" },
  { mode: "normal", keys: "Space p n", command: "workspace.new" },
  { mode: "normal", keys: "Space p r", command: "workspace.rescan" },
  { mode: "normal", keys: "Space f", command: "file.pick" },
  { mode: "normal", keys: "Space v", command: "view.pick" },
  // `u` restores the last draft the composer's `Ctrl-c` cleared (UI-063).
  { mode: "normal", keys: "u", command: "composer.restore" },
  // One chord reaches the next waiting thread from anywhere, even while typing (UI-021).
  { mode: "normal", keys: "Alt-a", command: "thread.nextAttention" },
  { mode: "insert", keys: "Alt-a", command: "thread.nextAttention" },
  // The next and previous thread of the left column, across workspaces, from anywhere (UI-989).
  { mode: "normal", keys: "Alt-j", command: "thread.next" },
  { mode: "insert", keys: "Alt-j", command: "thread.next" },
  { mode: "normal", keys: "Alt-k", command: "thread.prev" },
  { mode: "insert", keys: "Alt-k", command: "thread.prev" },
  // The previous and next view, from anywhere, beside the threads' Alt-j / Alt-k (UI-302).
  { mode: "normal", keys: "Alt-h", command: "view.prev" },
  { mode: "insert", keys: "Alt-h", command: "view.prev" },
  { mode: "normal", keys: "Alt-l", command: "view.next" },
  { mode: "insert", keys: "Alt-l", command: "view.next" },
  { mode: "normal", keys: "Alt-n", command: "thread.new" },
  { mode: "insert", keys: "Alt-n", command: "thread.new" },
  // readline's line editing in the composer (UI-760); `Ctrl-Shift-a` keeps select-all. A browser tab never gets
  // `Ctrl-w`, `Ctrl-n`, `Ctrl-t`: `Alt-Backspace` kills a word there too.
  { mode: "insert", keys: "Ctrl-a", command: "composer.lineStart" },
  { mode: "insert", keys: "Ctrl-e", command: "composer.lineEnd" },
  { mode: "insert", keys: "Ctrl-b", command: "composer.charBack" },
  { mode: "insert", keys: "Ctrl-f", command: "composer.charForward" },
  { mode: "insert", keys: "Alt-b", command: "composer.wordBack" },
  { mode: "insert", keys: "Alt-f", command: "composer.wordForward" },
  { mode: "insert", keys: "Ctrl-p", command: "composer.linePrev" },
  { mode: "insert", keys: "Ctrl-n", command: "composer.lineNext" },
  { mode: "insert", keys: "Ctrl-d", command: "composer.deleteForward" },
  { mode: "insert", keys: "Ctrl-h", command: "composer.deleteBack" },
  { mode: "insert", keys: "Ctrl-k", command: "composer.killLineEnd" },
  { mode: "insert", keys: "Ctrl-u", command: "composer.killLineStart" },
  { mode: "insert", keys: "Ctrl-w", command: "composer.killWordBack" },
  { mode: "insert", keys: "Alt-Backspace", command: "composer.killWordBack" },
  { mode: "insert", keys: "Alt-d", command: "composer.killWordForward" },
  { mode: "insert", keys: "Ctrl-y", command: "composer.yank" },
  { mode: "insert", keys: "Ctrl-t", command: "composer.transpose" },
  { mode: "insert", keys: "Ctrl-Shift-a", command: "composer.selectAll" },
];

/** Binds {@link BINDINGS}. */
export function keys(ctx: Context): void {
  for (const { mode, keys: sequence, command, args } of BINDINGS) {
    ctx.keys.bindIn(mode, sequence, command, ...(args ?? []));
  }
}
