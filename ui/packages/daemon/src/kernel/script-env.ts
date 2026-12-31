/**
 * What the daemon's scripts get to reach it back (DMN-1411): the commands of jobs and terminals run with `OMFP_URL`
 * (the daemon's base URL, `http://<host>:<port>`, a wildcard listen address as loopback) and `OMFP_TOKEN` (its access
 * token), so `omfp call` there needs no options. {@link LAUNCH_ENV} is the environment the daemon's process started
 * with, taken when this module loads, before the daemon sets its own variables (`PI_OFFLINE`, …): a job's command
 * runs in it, as it always did, plus those two.
 */

import { OWN_VARIABLES } from "../releases/child.ts";

/** The process's environment as it started, before the daemon set variables of its own. */
export const LAUNCH_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !OWN_VARIABLES.includes(entry[0]),
  ),
);

/** `OMFP_URL` and `OMFP_TOKEN` of a daemon listening on `hostname:port` with `token`. */
export function scriptVariables(hostname: string, port: number, token: string): Record<string, string> {
  const local = hostname === "0.0.0.0" ? "127.0.0.1" : hostname === "::" ? "::1" : hostname;
  const host = local.includes(":") ? `[${local}]` : local;
  return { OMFP_URL: `http://${host}:${port}`, OMFP_TOKEN: token };
}
