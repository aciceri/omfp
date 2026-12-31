/**
 * What the launcher (`launch.ts`) and the daemon it runs tell each other (D-41). The launcher hands over the
 * installation and the release through the environment, which the daemon clears so that no agent's command inherits it.
 * The daemon says over the process channel that it serves, and asks to be started again with {@link RESTART}.
 */

/** The daemon's exit status when it wants to be started again, on what the state then names. */
export const RESTART = 75;
/**
 * The daemon's exit status when another installation is installed than the one that runs (DMN-2141): the launcher
 * ends with it too, so that the service manager, which restarts a failed service, starts the installed command.
 */
export const RELAUNCH = 76;
/** The message of a daemon that serves. */
export const READY = "omfp-ready";

/** Only for the daemon itself: another daemon started from one of its jobs has its own launcher or none. */
export const VARIABLE = "OMFP_LAUNCHED";
/**
 * The command a service manager starts the daemon with, as the service's unit names it (DMN-2141). Only for the
 * service's own daemon: one started from a job or by an agent is nobody's service, whatever it inherits.
 */
export const INSTALLED = "OMFP_INSTALLED";
/** What the commands of jobs, terminals and agents must not inherit (DMN-2143). */
export const OWN_VARIABLES: readonly string[] = [VARIABLE, INSTALLED];

/** How a launched daemon runs. */
export interface Launched {
  /** The installation's `ui` folder and web bundle. */
  readonly baseUi: string;
  readonly baseWeb: string | null;
  /** The installation's `treeDigest`. */
  readonly base: string;
  /** The release running, `null` for the installation. */
  readonly release: string | null;
}

export function launchEnvironment(launched: Launched): Record<string, string> {
  return { [VARIABLE]: JSON.stringify(launched) };
}

/** Takes the launcher's words out of `env`; `undefined` for a daemon started without one. */
export function takeLaunched(env: Record<string, string | undefined>): Launched | undefined {
  const text = env[VARIABLE];
  delete env[VARIABLE];
  if (text === undefined) return undefined;
  const value = JSON.parse(text) as Partial<Launched>;
  if (typeof value.baseUi !== "string" || typeof value.base !== "string") {
    throw new Error(`${VARIABLE} does not say which installation runs. Start omfp with \`omfp daemon\`.`);
  }
  return {
    baseUi: value.baseUi,
    baseWeb: value.baseWeb ?? null,
    base: value.base,
    release: value.release ?? null,
  };
}

/** Takes the installed command the service's unit named out of `env`; `undefined` when it named none. */
export function takeInstalled(env: Record<string, string | undefined>): string | undefined {
  const command = env[INSTALLED];
  delete env[INSTALLED];
  return command === undefined || command === "" ? undefined : command;
}
