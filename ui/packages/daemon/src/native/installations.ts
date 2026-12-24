/**
 * The parts of an installation the daemon can use without starting a session (ARC-014).
 * Each native kind must name its own login store, launch shape and evidence of readiness.
 */
import { isObject } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";

type Kind = HarnessIdentity["kind"];
type State = "pending" | "ready" | "unavailable";
interface Launch {
  readonly command: readonly string[];
  readonly sdk?: string;
  readonly login?: string;
  readonly model?: string;
  readonly tools: HarnessIdentity["tools"];
}
interface Installation {
  readonly directory: string;
  readonly variable: string;
  readonly privateStorage?: Readonly<Record<string, string>>;
  readonly accepts: (profile: Launch) => boolean;
  readonly organization?: string;
  readonly steer: boolean;
  readonly showResult: (qualifiedName: string) => boolean;
  readonly state: (
    server: Readonly<Record<string, unknown>>,
    required: readonly string[],
    startupReady?: boolean,
  ) => State;
}
const installation = (definition: Installation) => Object.freeze(definition);
export const installations = Object.freeze({
  claude: installation({
    directory: ".claude",
    variable: "CLAUDE_CONFIG_DIR",
    accepts: ({ command, sdk }) => command.length === 1 && sdk !== undefined,
    organization: "organization",
    steer: false,
    showResult: (name) => name !== "claude.Agent" && name !== "claude.Task",
    state({ status, tools }, required) {
      if (status === "pending") return "pending";
      if (status !== "connected" || !Array.isArray(tools) || tools.length > 128) return "unavailable";
      return required.every((name) => tools.some((t) => isObject(t) && t.name === name)) ? "ready" : "unavailable";
    },
  }),
  antigravity: installation({
    directory: ".gemini",
    variable: "GEMINI_HOME",
    privateStorage: Object.freeze({
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    }),
    accepts: ({ command, sdk, login, model, tools }) =>
      command.length === 1 && sdk === undefined && login === undefined && model === undefined && tools === "native",
    steer: false,
    showResult: () => false,
    state: () => "unavailable",
  }),
  codex: installation({
    directory: ".codex",
    variable: "CODEX_HOME",
    accepts: ({ sdk }) => sdk === undefined,
    organization: "workspaceName",
    steer: true,
    showResult: (name) => name === "codex.commandExecution",
    state(server, required, startupReady) {
      const { runtimeStatus, tools, serverInfo } = server;
      if (runtimeStatus === "starting") return "pending";
      if (!isObject(tools)) return "unavailable";
      if (Object.hasOwn(server, "runtimeStatus"))
        return runtimeStatus === "connected" &&
          required.every((name) => Object.hasOwn(tools, name) && isObject(tools[name]))
          ? "ready"
          : "unavailable";
      // Older app-servers report startup separately. A list without a current thread's ready event is insufficient.
      return startupReady &&
        isObject(serverInfo) &&
        serverInfo.name === "omfp" &&
        serverInfo.version === "1" &&
        required.every((name) => Object.hasOwn(tools, name) && isObject(tools[name]) && tools[name].name === name)
        ? "ready"
        : "unavailable";
    },
  }),
} satisfies Record<Kind, Installation>);
