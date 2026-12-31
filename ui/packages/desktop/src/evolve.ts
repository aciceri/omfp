/**
 * `omfp evolve` (D-41): makes a release of omfp from a checkout and hands it to the running daemon, or goes back to the
 * version before. It is a command, so an agent runs it like any other, under its thread's approval mode.
 *
 * Where `installation.json` names a trunk (D-43), the checkout is measured against it before any work: a release is
 * made of a clean checkout whose commit the trunk contains, and of anything else only when `--unlanded` says that a
 * trial is meant (DMN-2134). What was established goes into the release (DMN-2135).
 */

import { join, resolve } from "node:path";
import type { InstallationStatus, ReleasesState, TrunkStatus } from "@omfp/protocol";
import { checkoutAt, evolve, NotReleased } from "../../daemon/src/releases/evolve.ts";
import { ATTEMPTS } from "../../daemon/src/releases/follow.ts";
import { type ManifestRead, readManifest, shown, type Trunk } from "../../daemon/src/releases/installation.ts";
import type { Source } from "../../daemon/src/releases/store.ts";
import { treeDigest } from "../../daemon/src/releases/tree.ts";
import { commitOf, type Measured, measure } from "../../daemon/src/releases/trunk.ts";
import { defaultConfigDir, defaultDataDir, note } from "./daemon.ts";
import { Connection, resolveTarget } from "./remote.ts";

export const EVOLVE_USAGE = `omfp evolve [<checkout>] [--title <text>] [--check] [--unlanded] [--daemon <url>] [--token <token>]
                   [--data-dir <dir>] [--config-dir <dir>]
       omfp evolve --undo | --list [--daemon <url>] [--token <token>] [--data-dir <dir>]
       omfp evolve --base`;

/** The `ui` folder of the installation this command belongs to. */
const BASE_UI = join(import.meta.dirname, "../../..");

export interface EvolveCommand {
  readonly checkout: string | undefined;
  readonly title: string | undefined;
  readonly mode: "apply" | "check" | "undo" | "list" | "base";
  /** Make the release although nothing shows it is on the trunk: a trial (DMN-2134). */
  readonly unlanded: boolean;
  readonly daemon: string | undefined;
  readonly token: string | undefined;
  readonly dataDir: string | undefined;
  readonly configDir: string | undefined;
}

const short = (commit: string): string => commit.slice(0, 8);

/** How long a trial lasts, in words. */
function trial(hours: number): string {
  if (hours === 0) return "at its next look at the trunk";
  return `after ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/** The second way on, the same after every refusal. */
const orTry = (hours: number): string =>
  `Or try it as it is with \`omfp evolve --unlanded\`: that release is a trial, and the daemon goes back to the trunk when the trunk moves or ${trial(hours)}.`;

/**
 * Why no release is made of a checkout that is not of the trunk: what was found, why a release of it would run code
 * that is on no trunk, and the two ways on (DMN-2134).
 */
export function refusal(found: Exclude<Measured, { kind: "landed" }>, trunk: Trunk, trialHours: number): string {
  const where = `${shown(trunk.url)} ${trunk.ref}`;
  const landing = "once the trunk contains it, the daemon takes it from there by itself.";
  switch (found.kind) {
    case "unlanded":
      return [
        `This checkout stands on ${short(found.commit)}, which the trunk (${where}, now at ${short(found.head)}) does not contain. A release made from it would run code that is on no trunk: no other machine has it, and the next change that lands takes its place. Nothing changed.`,
        "",
        `Land it first: ${landing}`,
        orTry(trialHours),
      ].join("\n");
    case "edited": {
      const count = found.files.length + found.more;
      return [
        `This checkout holds ${count} ${count === 1 ? "file" : "files"} under ui and docs/brand that no commit holds as ${count === 1 ? "it is" : "they are"}:`,
        ...found.files.map((file) => `  ${file}`),
        ...(found.more > 0 ? [`  and ${found.more} more`] : []),
        "`omfp evolve` copies the folder, not the commit, so a release made now would run them although no commit and no trunk has them. Nothing changed.",
        "",
        `Commit what should stay, remove the rest, and land the commit: ${landing}`,
        orTry(trialHours),
      ].join("\n");
    }
    case "no-checkout":
      return [
        `This folder is no git checkout whose commit holds its ui folder, so nothing says its code is on the trunk (${where}). A release made from it would run code that is on no trunk. Nothing changed.`,
        "",
        `Make the change in a checkout of the trunk and land it there: ${landing}`,
        orTry(trialHours),
      ].join("\n");
    case "unreachable":
      return [
        `The trunk (${where}) did not say where it is, so nothing shows that this checkout is on it:`,
        "",
        found.detail,
        "",
        "Nothing changed. Try again when the trunk answers.",
        orTry(trialHours),
      ].join("\n");
  }
}

/**
 * Where the release of `checkout` comes from, for its `release.json`; `undefined` where no trunk is named. Throws
 * {@link NotReleased} with the refusal when the checkout is not of the trunk and no trial was asked for.
 */
export async function originOf(checkout: string, read: ManifestRead, unlanded: boolean): Promise<Source | undefined> {
  if (read.kind === "absent") return undefined;
  if (unlanded) return { commit: await commitOf(checkout), landed: false };
  if (read.kind === "problem") {
    throw new NotReleased(
      [
        `${read.problem} Until it is corrected nothing says which trunk this installation follows, so nothing shows that this checkout is on it. Nothing changed.`,
        "",
        "Correct the file.",
        "Or try the checkout as it is with `omfp evolve --unlanded`: that release is a trial.",
      ].join("\n"),
    );
  }
  const { trunk, trialHours } = read.manifest;
  const found = await measure(checkout, trunk);
  if (found.kind === "landed") return { commit: found.commit, landed: true };
  throw new NotReleased(refusal(found, trunk, trialHours));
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

/** How the daemon follows its trunk, for `--list` (DMN-2144): one line, and one more when the trunk was not read. */
export function describeTrunk(trunk: TrunkStatus): string[] {
  if (trunk.kind === "misconfigured") return [trunk.problem];
  const follows = `It follows the trunk ${trunk.url} ${trunk.ref}`;
  const head = trunk.head === null ? "" : `its head ${short(trunk.head)}`;
  const unread = trunk.error === null ? [] : [`The trunk could not be read at the last look: ${trunk.error}`];
  if (trunk.outcome === null) return [`${follows}, which it has not looked at yet.`, ...unread];
  switch (trunk.outcome.kind) {
    case "applied":
      return [`${follows}: ${head} is release ${trunk.outcome.release}.`, ...unread];
    case "installation":
      return [`${follows}: ${head} is the installed version.`, ...unread];
    case "blocked":
      return [`${follows}: ${head} makes no release here. ${trunk.outcome.reason}`, ...unread];
    case "failed":
      return [
        `${follows}: ${head} failed ${trunk.outcome.attempts} of ${ATTEMPTS} times. ${trunk.outcome.reason}`,
        ...unread,
      ];
  }
}

/** What the installed version is to the daemon, for `--list` (DMN-2144): a line only when there is something to say. */
export function describeInstallation(installation: InstallationStatus): string[] {
  if (installation.problem !== null) return [installation.problem];
  if (!installation.pending || installation.installed === null) return [];
  return [
    `Another installation is installed (${short(installation.installed)} beside ${short(installation.launched)}): omfp moves to it once nothing is running.`,
  ];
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
  if (command.mode === "base") {
    // DMN-2136: what a daemon asks of the installed command before it moves to it.
    console.log(await treeDigest(BASE_UI));
    return 0;
  }
  if (command.mode === "undo") {
    console.log(describe(await call("releases.undo", {})));
    return 0;
  }
  if (command.mode === "list") {
    const state = await call("releases.list", {});
    for (const { id, title, source } of state.releases) {
      // A release of code that is on no trunk is a trial (DMN-2139).
      const trial = source?.landed === false ? "  (unlanded: a trial)" : "";
      console.log(`${id === state.current ? "*" : " "} ${id}  ${title}${trial}`);
    }
    console.log(describe(state));
    if (state.problem !== null) console.log(`${state.problem.release} was taken back: ${state.problem.message}`);
    for (const line of state.trunk === undefined ? [] : describeTrunk(state.trunk)) console.log(line);
    for (const line of state.installation === undefined ? [] : describeInstallation(state.installation)) {
      console.log(line);
    }
    return 0;
  }
  const checkout = await checkoutAt(command.checkout ?? process.cwd());
  if (checkout === undefined) {
    throw new Error("this folder is no checkout of omfp. Go to one, or name it: `omfp evolve <checkout>`");
  }
  try {
    // Before any work: whether this checkout is of the trunk.
    const origin = await originOf(
      checkout,
      readManifest(resolve(command.configDir ?? defaultConfigDir())),
      command.unlanded,
    );
    // Before the minute of work: whether the daemon can take it.
    if (command.mode === "apply") await call("releases.list", {});
    const release = await evolve({
      source: checkout,
      baseUi: BASE_UI,
      dataDir,
      title: command.title ?? (await nameOf(checkout)),
      ...(origin === undefined ? {} : { origin }),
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
