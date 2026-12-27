/**
 * `omfp evolve` (D-41): makes a release of omfp from a checkout and hands it to the running daemon, or goes back to the
 * version before. It is a command, so an agent runs it like any other, under its thread's approval mode.
 */

import { join, resolve } from "node:path";
import type { ReleasesState } from "@omfp/protocol";
import { checkoutAt, evolve, NotReleased } from "../../daemon/src/releases/evolve.ts";
import { defaultDataDir, note } from "./daemon.ts";
import { Connection, resolveTarget } from "./remote.ts";

export const EVOLVE_USAGE = `omfp evolve [<checkout>] [--title <text>] [--check] [--daemon <url>] [--token <token>] [--data-dir <dir>]
       omfp evolve --undo | --list [--daemon <url>] [--token <token>] [--data-dir <dir>]`;

export interface EvolveCommand {
  readonly checkout: string | undefined;
  readonly title: string | undefined;
  readonly mode: "apply" | "check" | "undo" | "list";
  readonly daemon: string | undefined;
  readonly token: string | undefined;
  readonly dataDir: string | undefined;
}

/** What the change is called when nobody says: the checkout's last commit, marked when more was edited. */
async function nameOf(checkout: string): Promise<string> {
  const git = async (...args: string[]) => {
    const run = Bun.spawn(["git", "-C", checkout, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [text, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
    return code === 0 ? text.trim() : "";
  };
  try {
    const [subject, edited] = await Promise.all([git("log", "-1", "--format=%s"), git("status", "--porcelain", "ui")]);
    if (subject !== "") return edited === "" ? subject : `${subject} (edited)`;
  } catch {
    // Without git the checkout is a plain folder.
  }
  return "Local changes";
}

function describe(state: ReleasesState): string {
  const named = (id: string | null) =>
    id === null
      ? "the installed version"
      : `${id} “${state.releases.find((release) => release.id === id)?.title ?? "?"}”`;
  return `omfp runs ${named(state.current)}${state.waiting ? " after its next restart, once nothing is running" : ""}.`;
}

export async function runEvolve(command: EvolveCommand): Promise<number> {
  const dataDir = resolve(command.dataDir ?? defaultDataDir());
  const call = async (method: string, params: unknown): Promise<ReleasesState> => {
    const target = await resolveTarget({
      dataDir,
      ...(command.daemon === undefined ? {} : { daemon: command.daemon }),
      ...(command.token === undefined ? {} : { token: command.token }),
    });
    const connection = await Connection.open(target);
    try {
      // The daemon's own protocol, trusted as it types its results.
      return (await connection.call(method, params)) as ReleasesState;
    } finally {
      connection.close();
    }
  };
  if (command.mode === "undo") {
    console.log(describe(await call("releases.undo", {})));
    return 0;
  }
  if (command.mode === "list") {
    const state = await call("releases.list", {});
    for (const { id, title } of state.releases) console.log(`${id === state.current ? "*" : " "} ${id}  ${title}`);
    console.log(describe(state));
    if (state.problem !== null) console.log(`${state.problem.release} was taken back: ${state.problem.message}`);
    return 0;
  }
  const checkout = await checkoutAt(command.checkout ?? process.cwd());
  if (checkout === undefined) {
    throw new Error("this folder is no checkout of omfp. Go to one, or name it: `omfp evolve <checkout>`");
  }
  // Before the minute of work: whether the daemon can take it.
  if (command.mode === "apply") await call("releases.list", {});
  try {
    const release = await evolve({
      source: checkout,
      baseUi: join(import.meta.dirname, "../../.."),
      dataDir,
      title: command.title ?? (await nameOf(checkout)),
      say: (step) => note(`omfp evolve: ${step}…`),
    });
    if (command.mode === "check") {
      console.log(`${release.id} works. It is kept, not applied.`);
      return 0;
    }
    console.log(describe(await call("releases.apply", { id: release.id })));
    return 0;
  } catch (error) {
    if (!(error instanceof NotReleased)) throw error;
    note(`omfp evolve: ${error.message}`);
    return 1;
  }
}
