import { describe, expect, test } from "bun:test";
import type { AvailableSlashCommand } from "@omfp/core";
import { slashSuggestions } from "../../src/vm/composer.ts";
import {
  PI_BUILTIN_COMMANDS,
  slashAction,
  slashEntries,
  slashLineCommands,
  withSlashCommand,
} from "../../src/vm/slash.ts";

/** What a pi thread announces (`commands`): its extensions' commands, prompt templates and skills. */
const ANNOUNCED: AvailableSlashCommand[] = [
  { name: "review", source: "extension", description: "Review the working tree" },
  { name: "security", source: "prompt", description: "Look for security issues" },
  { name: "skill:release", source: "skill", description: "Cut a release" },
];

const action = (draft: string, commands: readonly AvailableSlashCommand[] = ANNOUNCED) => slashAction(draft, commands);

describe("slash commands of a pi thread", () => {
  // spec: UI-975
  test("a draft that is no command, or a command pi runs, is sent", () => {
    expect(action("hello")).toEqual({ type: "send" });
    expect(action("/")).toEqual({ type: "send" });
    expect(action("/home/me/notes.md explain this")).toEqual({ type: "send" });
    expect(action("/review")).toEqual({ type: "send", command: "review" });
    expect(action("/security the login form")).toEqual({ type: "send", command: "security" });
    expect(action("/skill:release 1.2.0")).toEqual({ type: "send", command: "skill:release" });
    // No builtin of pi and nothing announced: plain text for the model.
    expect(action("/etc/hosts has a typo")).toEqual({ type: "send" });
  });

  // spec: UI-976
  test("routed builtins run their omfp equivalent", () => {
    const route = (draft: string) => {
      const result = action(draft);
      return result.type === "route" ? [result.name, result.route] : result;
    };
    expect(route("/login")).toEqual(["login", { type: "command", id: "auth.login", args: [] }]);
    expect(route("/login  anthropic ")).toEqual(["login", { type: "command", id: "auth.login", args: ["anthropic"] }]);
    expect(route("/logout openai")).toEqual(["logout", { type: "command", id: "auth.logout", args: ["openai"] }]);
    expect(route("/model")).toEqual(["model", { type: "command", id: "thread.pickModel", args: [] }]);
    expect(route("/compact")).toEqual(["compact", { type: "command", id: "thread.compact", args: [] }]);
    expect(route("/compact keep the test plan")).toEqual([
      "compact",
      { type: "command", id: "thread.compact", args: ["keep the test plan"] },
    ]);
    expect(route("/fork")).toEqual(["fork", { type: "fork" }]);
    expect(route("/copy")).toEqual(["copy", { type: "command", id: "thread.copy", args: [] }]);
    expect(route("/export")).toEqual(["export", { type: "command", id: "thread.export", args: [] }]);
    expect(route("/name The new title")).toEqual([
      "name",
      { type: "command", id: "thread.rename", args: ["The new title"] },
    ]);
    expect(route("/new")).toEqual(["new", { type: "command", id: "thread.new", args: [] }]);
    expect(route("/hotkeys")).toEqual(["hotkeys", { type: "command", id: "help.open", args: [] }]);
    expect(route("/resume")).toEqual(["resume", { type: "command", id: "threads.pick", args: [] }]);
  });

  // spec: UI-975, UI-976
  test("an announced command goes to pi whatever its name, a builtin's included", () => {
    const own: AvailableSlashCommand[] = [...ANNOUNCED, { name: "settings", source: "extension" }];
    expect(action("/settings", own)).toEqual({ type: "send", command: "settings" });
    expect(action("/login", [{ name: "login", source: "prompt" }])).toEqual({ type: "send", command: "login" });
  });

  // spec: UI-977
  test("builtins of pi's terminal UI are refused with the reason, and the omfp way when there is one", () => {
    expect(action("/settings")).toEqual({ type: "refuse", message: "/settings was not sent: Needs pi's terminal UI" });
    expect(action("/tree")).toEqual({
      type: "refuse",
      message: "/tree was not sent: Needs pi's terminal UI; omfp:tree navigates the session tree",
    });
    expect(action("/quit")).toEqual({
      type: "refuse",
      message: "/quit was not sent: Needs pi's terminal UI; :stop stops the thread",
    });
    expect(action("/model anthropic/claude")).toEqual({
      type: "refuse",
      message: "/model was not sent: omfp runs it without arguments",
    });
    expect(action("/fork pane")).toEqual({
      type: "refuse",
      message: "/fork was not sent: omfp runs it without arguments",
    });
  });

  // spec: UI-978
  test("suggestions: the announced commands, then pi's builtins, routed ones described, the others disabled", () => {
    const entries = slashEntries(ANNOUNCED);
    expect(entries.map((entry) => entry.name)).toEqual([
      ...ANNOUNCED.map((command) => command.name),
      ...PI_BUILTIN_COMMANDS,
    ]);
    expect(entries.find((entry) => entry.name === "login")).toEqual({
      name: "login",
      aliases: [],
      description: "Log in to a Pi provider (:login)",
      hint: "[<provider>]",
      disabled: false,
    });
    expect(entries.find((entry) => entry.name === "reload")).toEqual({
      name: "reload",
      aliases: [],
      description: "Needs pi's terminal UI",
      hint: undefined,
      disabled: true,
    });
    const shown = (draft: string) =>
      slashSuggestions(draft, ANNOUNCED).map((suggestion) => `${suggestion.name}${suggestion.disabled ? "!" : ""}`);
    expect(shown("/s")).toEqual(["security", "skill:release", "settings!", "scoped-models!", "share!", "session!"]);
    expect(shown("/lo")).toEqual(["login", "logout"]);
    expect(shown("/re")).toEqual(["review", "resume", "reload!"]);
  });

  // spec: UI-978
  test("an announced command shadows the builtin of the same name or alias", () => {
    const own: AvailableSlashCommand[] = [
      { name: "settings", source: "extension", description: "Project settings" },
      { name: "mine", source: "prompt", aliases: ["quit"] },
    ];
    const entries = slashEntries(own);
    expect(entries.filter((entry) => entry.name === "settings")).toEqual([
      { name: "settings", aliases: [], description: "Project settings", hint: undefined, disabled: false },
    ]);
    expect(entries.some((entry) => entry.name === "quit")).toBe(false);
  });

  // spec: UI-1083
  test("the announced commands are window commands named /<name> and /<alias>, titled by their description", () => {
    const commands = slashLineCommands([...ANNOUNCED, { name: "plan", source: "extension", aliases: ["p"] }]);
    expect(commands.map(({ id, name, aliases, title }) => [id, name, aliases, title])).toEqual([
      ["slash.review", "review", ["/review"], "Review the working tree"],
      ["slash.security", "security", ["/security"], "Look for security issues"],
      ["slash.skill:release", "skill:release", ["/skill:release"], "Cut a release"],
      ["slash.plan", "plan", ["/plan", "/p"], "pi's /plan"],
    ]);
    expect(commands[0]?.description).toContain("/review");
    // pi's builtins are no announced commands: the routed ones are `:` commands of their own (UI-976).
    expect(slashLineCommands([])).toEqual([]);
  });

  // spec: UI-1084
  test("running one puts /<name> and its arguments at the start of the draft, the text typed after it", () => {
    const put = (draft: string, name: string, args: readonly string[] = []) =>
      withSlashCommand(draft, name, args, ANNOUNCED);
    expect(put("", "review")).toBe("/review ");
    expect(put("", "skill:release", ["1.2.0"])).toBe("/skill:release 1.2.0 ");
    expect(put("the login form", "security")).toBe("/security the login form");
    expect(put("  the login form", "security", ["only"])).toBe("/security only the login form");
    // An announced command at the start is replaced, what follows it kept.
    expect(put("/review the parser", "security")).toBe("/security the parser");
    expect(put("/review", "security")).toBe("/security ");
    // A leading path, or a word naming no announced command, is text.
    expect(put("/etc/hosts has a typo", "review")).toBe("/review /etc/hosts has a typo");
    expect(put("/settings", "review")).toBe("/review /settings");
  });
});
