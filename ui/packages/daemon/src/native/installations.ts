/**
 * The parts of an installation the daemon can use without starting a session (ARC-014).
 * Each native kind must name its own login store, launch shape and evidence of readiness.
 */
import { isObject } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";

type Kind = HarnessIdentity["kind"];
type State = "pending" | "ready" | "unavailable";
interface Installation {
  readonly directory: string;
  readonly variable: string;
  readonly launch: "sdk" | "cli";
  readonly organization: string;
  readonly steer: boolean;
  readonly showResult: (qualifiedName: string) => boolean;
  readonly state: (server: Readonly<Record<string, unknown>>, required: readonly string[]) => State;
}
const installation = (definition: Installation) => Object.freeze(definition);
export const installations = Object.freeze({
  claude: installation({
    directory: ".claude",
    variable: "CLAUDE_CONFIG_DIR",
    launch: "sdk",
    organization: "organization",
    steer: false,
    showResult: (name) => name !== "claude.Agent" && name !== "claude.Task",
    state({ status, tools }, required) {
      if (status === "pending") return "pending";
      if (status !== "connected" || !Array.isArray(tools) || tools.length > 128) return "unavailable";
      return required.every((name) => tools.some((t) => isObject(t) && t.name === name)) ? "ready" : "unavailable";
    },
  }),
  codex: installation({
    directory: ".codex",
    variable: "CODEX_HOME",
    launch: "cli",
    organization: "workspaceName",
    steer: true,
    showResult: (name) => name === "codex.commandExecution",
    state({ runtimeStatus, tools }, required) {
      if (runtimeStatus === "starting") return "pending";
      return runtimeStatus === "connected" &&
        isObject(tools) &&
        required.every((name) => Object.hasOwn(tools, name) && isObject(tools[name]))
        ? "ready"
        : "unavailable";
    },
  }),
} satisfies Record<Kind, Installation>);
