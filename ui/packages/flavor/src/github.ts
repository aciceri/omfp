/**
 * `pr://` and `issue://` for agents' `read` (`ctx.agents.uri`): GitHub pull requests and issues, read-only, through the
 * GitHub CLI (`gh`, with the user's own login) in the workspace host, answered as Markdown. Pass the host's current
 * environment explicitly to `gh` (DMN-1825); Git remote lookup keeps its repository-filtered environment.
 *
 * - `pr://<n>`, `issue://<n>`: number `n` in the tree containing the thread's working directory;
 *   add `?path=<encoded path>` to use the tree containing a file or directory instead (DMN-1445);
 * - `pr://<owner>/<repo>/<n>`, `issue://<owner>/<repo>/<n>`: of any repository (`<host>/<owner>/<repo>/<n>` beyond
 *   github.com);
 * - `pr://<n>/diff`: the pull request's diff;
 * - `pr://`, `issue://` (and `pr://<owner>/<repo>`): the open ones, newest first.
 *
 * The commands, the remotes tried, the hosts taken for GitHub, the time a command may take and how much a list holds
 * are options.
 */

import { stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Context, UriReadCall, UriText } from "@omfp/daemon/workspace";
import { gitEnv } from "./git.ts";

/** What `github` takes. */
export interface GithubOptions {
  /** The GitHub CLI; `gh` from `PATH` by default. */
  gh?: string;
  /** Git, to read the working tree's remotes; `git` from `PATH` by default. */
  git?: string;
  /** The working tree's remotes to try, in order; `["upstream", "origin"]` by default. */
  remotes?: readonly string[];
  /** The hosts whose remotes are GitHub repositories; `["github.com"]` by default. */
  hosts?: readonly string[];
  /** How long one command may take, in ms; 30 s by default. */
  timeoutMs?: number;
  /** How many open pull requests or issues a list shows; 30 by default. */
  listLimit?: number;
}

const DEFAULTS: Required<GithubOptions> = {
  gh: "gh",
  git: "git",
  remotes: ["upstream", "origin"],
  hosts: ["github.com"],
  timeoutMs: 30_000,
  listLimit: 30,
};

/** A repository: `[<host>/]<owner>/<repo>` as `gh --repo` takes it. */
type Repo = string;

/** What a URI names. */
type Target =
  | { kind: "list"; repo: Repo | undefined }
  | { kind: "one"; repo: Repo | undefined; number: number; diff: boolean };

const PR_FIELDS = [
  "number",
  "title",
  "state",
  "isDraft",
  "author",
  "url",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "headRefName",
  "baseRefName",
  "labels",
  "body",
  "statusCheckRollup",
  "reviews",
  "comments",
].join(",");
const ISSUE_FIELDS = [
  "number",
  "title",
  "state",
  "author",
  "url",
  "createdAt",
  "updatedAt",
  "labels",
  "assignees",
  "body",
  "comments",
].join(",");
const LIST_FIELDS = "number,title,author,updatedAt";

/** Parses what follows `pr://` or `issue://`. */
export function parseTarget(rest: string, diffAllowed: boolean): Target {
  const parts = rest.split("/").filter((part) => part !== "");
  const diff = diffAllowed && parts.at(-1) === "diff";
  if (diff) parts.pop();
  const last = parts.at(-1);
  if (last !== undefined && /^\d+$/.test(last)) {
    const repo = parts.slice(0, -1);
    if (repo.length === 0 || repo.length === 2 || repo.length === 3) {
      return { kind: "one", repo: repo.length === 0 ? undefined : repo.join("/"), number: Number(last), diff };
    }
  } else if (!diff && (parts.length === 0 || parts.length === 2 || parts.length === 3)) {
    return { kind: "list", repo: parts.length === 0 ? undefined : parts.join("/") };
  }
  throw new Error(
    `expected <n>, <owner>/<repo>/<n>${diffAllowed ? " (then /diff for the diff)" : ""} or <owner>/<repo>: ${rest}`,
  );
}

/** The GitHub repository a remote URL names (`[<host>/]<owner>/<repo>`), when its host is one of `hosts`. */
export function repoOfRemote(url: string, hosts: readonly string[]): Repo | undefined {
  const match =
    /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim()) ?? undefined;
  if (match === undefined) return undefined;
  const [, host = "", owner = "", repo = ""] = match;
  if (!hosts.includes(host.toLowerCase())) return undefined;
  return host.toLowerCase() === "github.com" ? `${owner}/${repo}` : `${host}/${owner}/${repo}`;
}

/** Reads pull requests and issues with `gh`. */
export class GithubReader {
  private readonly options: Required<GithubOptions>;

  constructor(
    options: GithubOptions = {},
    /** The thread's working directory, currently the workspace folder. */
    private readonly cwd?: string,
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Reads `uri` (`pr://…` or `issue://…`) for a thread. */
  async read(uri: string, call: Pick<UriReadCall, "signal">): Promise<UriText> {
    const scheme = uri.startsWith("pr://") ? "pr" : uri.startsWith("issue://") ? "issue" : undefined;
    if (scheme === undefined) throw new Error(`${uri}: expected pr:// or issue://`);
    const queryAt = uri.indexOf("?");
    const target = parseTarget(uri.slice(`${scheme}://`.length, queryAt < 0 ? undefined : queryAt), scheme === "pr");
    const hint = queryAt < 0 ? null : new URLSearchParams(uri.slice(queryAt + 1)).get("path");
    const repo = target.repo ?? (await this.pathRepo(hint, call.signal, uri));
    const command = scheme === "pr" ? "pr" : "issue";
    if (target.kind === "list") {
      const json = await this.gh(
        [command, "list", "--repo", repo, "--limit", String(this.options.listLimit), "--json", LIST_FIELDS],
        call.signal,
      );
      return { text: renderList(scheme, repo, JSON.parse(json) as Listed[]), contentType: "text/markdown" };
    }
    if (target.diff) {
      const diff = await this.gh(["pr", "diff", String(target.number), "--repo", repo], call.signal);
      return { text: diff, contentType: "text/plain" };
    }
    const fields = scheme === "pr" ? PR_FIELDS : ISSUE_FIELDS;
    const json = await this.gh([command, "view", String(target.number), "--repo", repo, "--json", fields], call.signal);
    return { text: renderItem(scheme, repo, JSON.parse(json) as Item), contentType: "text/markdown" };
  }

  /** Resolve the supplied path, or use the thread's cwd. Never guess from neighboring repositories. */
  private async pathRepo(hint: string | null, signal: AbortSignal, uri: string): Promise<Repo> {
    const path =
      hint === null ? this.cwd : isAbsolute(hint) ? hint : this.cwd === undefined ? undefined : resolve(this.cwd, hint);
    if (path !== undefined) {
      const info = await stat(path).catch(() => undefined);
      if (info !== undefined) {
        const dir = info.isDirectory() ? path : dirname(path);
        const repo = await this.folderRepo(dir, signal);
        if (repo !== undefined) return repo;
      }
    }
    signal.throwIfAborted();
    throw new Error(
      `${uri}: no GitHub remote (${this.options.remotes.join(", ")}) in the working tree of ` +
        `${hint === null ? "the thread's working directory" : "that path"}; name the repository: <owner>/<repo>/<n>`,
    );
  }

  /** The first matching GitHub remote of the working tree containing `folder`. */
  private async folderRepo(folder: string, signal: AbortSignal): Promise<Repo | undefined> {
    const env = gitEnv();
    const git = (args: string[]) => run(this.options.git, ["-C", folder, ...args], signal, this.options.timeoutMs, env);
    if (!(await git(["rev-parse", "--show-toplevel"]).catch(() => undefined))) return undefined;
    for (const remote of this.options.remotes) {
      signal.throwIfAborted();
      const url = await git(["remote", "get-url", remote]).catch(() => undefined);
      const repo = url === undefined ? undefined : repoOfRemote(url, this.options.hosts);
      if (repo !== undefined) return repo;
    }
    return undefined;
  }

  private gh(args: string[], signal: AbortSignal | undefined): Promise<string> {
    return run(this.options.gh, args, signal, this.options.timeoutMs);
  }
}

/** Runs `command` and resolves with its output; rejects with its error output when it fails. */
async function run(
  command: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = { ...process.env },
): Promise<string> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([command, ...args], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
  } catch (error) {
    throw new Error(`cannot run ${command}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (timeout.aborted) throw new Error(`${command} ${args.join(" ")} took more than ${timeoutMs} ms`);
  if (code !== 0)
    throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${errors.trim() || `exit ${code}`}`);
  return output;
}

interface Login {
  login?: string;
}

interface Listed {
  number: number;
  title: string;
  author?: Login | null;
  updatedAt?: string;
}

interface Comment {
  author?: Login | null;
  body?: string;
  createdAt?: string;
}

interface Review {
  author?: Login | null;
  state?: string;
  body?: string;
  submittedAt?: string;
}

interface Check {
  name?: string;
  context?: string;
  status?: string;
  state?: string;
  conclusion?: string;
}

interface Item extends Listed {
  state?: string;
  isDraft?: boolean;
  url?: string;
  createdAt?: string;
  mergedAt?: string | null;
  headRefName?: string;
  baseRefName?: string;
  labels?: { name: string }[];
  assignees?: Login[];
  body?: string;
  statusCheckRollup?: Check[];
  reviews?: Review[];
  comments?: Comment[];
}

/** The open pull requests or issues of `repo` as a Markdown list. */
export function renderList(scheme: "pr" | "issue", repo: Repo, items: readonly Listed[]): string {
  const what = scheme === "pr" ? "pull requests" : "issues";
  if (items.length === 0) return `# Open ${what} of ${repo}\n\nNone.\n`;
  const rows = items.map(
    (item) =>
      `- ${scheme}://${repo}/${item.number}: ${item.title}` +
      (item.author?.login === undefined ? "" : ` (@${item.author.login}${dateOf(item.updatedAt, ", ")})`),
  );
  return `# Open ${what} of ${repo}\n\n${rows.join("\n")}\n`;
}

/** A pull request or issue as Markdown: its facts, body, checks, reviews and comments. */
export function renderItem(scheme: "pr" | "issue", repo: Repo, item: Item): string {
  const facts = [
    `${item.isDraft === true ? "draft " : ""}${(item.state ?? "").toLowerCase()}`.trim(),
    item.author?.login === undefined ? undefined : `by @${item.author.login}`,
    item.headRefName === undefined ? undefined : `${item.headRefName} → ${item.baseRefName ?? "?"}`,
    item.createdAt === undefined ? undefined : `opened ${dateOf(item.createdAt)}`,
    item.mergedAt == null ? undefined : `merged ${dateOf(item.mergedAt)}`,
    item.labels === undefined || item.labels.length === 0
      ? undefined
      : `labels: ${item.labels.map((label) => label.name).join(", ")}`,
    item.assignees === undefined || item.assignees.length === 0
      ? undefined
      : `assignees: ${item.assignees.map((assignee) => `@${assignee.login ?? "?"}`).join(", ")}`,
  ].filter((fact): fact is string => fact !== undefined && fact !== "");
  const sections = [
    `# ${scheme === "pr" ? "PR" : "Issue"} ${repo}#${item.number}: ${item.title}`,
    [item.url, facts.join(" · ")].filter((line) => line !== undefined && line !== "").join("\n"),
    item.body?.trim() || "*No description.*",
  ];
  const checks = item.statusCheckRollup ?? [];
  if (checks.length > 0) {
    const rows = checks.map(
      (check) =>
        `- ${check.name ?? check.context ?? "check"}: ${(check.conclusion || check.state || check.status || "?").toLowerCase()}`,
    );
    sections.push(`## Checks\n\n${rows.join("\n")}`);
  }
  const reviews = (item.reviews ?? []).filter((review) => review.state !== undefined);
  if (reviews.length > 0) {
    const rows = reviews.map(
      (review) =>
        `### @${review.author?.login ?? "?"} ${(review.state ?? "").toLowerCase()}${dateOf(review.submittedAt, ", ")}` +
        (review.body?.trim() ? `\n\n${review.body.trim()}` : ""),
    );
    sections.push(`## Reviews\n\n${rows.join("\n\n")}`);
  }
  const comments = item.comments ?? [];
  if (comments.length > 0) {
    const rows = comments.map(
      (comment) =>
        `### @${comment.author?.login ?? "?"}${dateOf(comment.createdAt, ", ")}\n\n${comment.body?.trim() ?? ""}`,
    );
    sections.push(`## Comments\n\n${rows.join("\n\n")}`);
  }
  return `${sections.join("\n\n")}\n`;
}

/** The day of an ISO time, after `prefix`; `""` without one. */
function dateOf(time: string | null | undefined, prefix = ""): string {
  return time == null || time === "" ? "" : `${prefix}${time.slice(0, 10)}`;
}

/** What `read` tells the model about `pr://`. */
export const PR_DESCRIPTION =
  "a GitHub pull request as Markdown (body, checks, reviews, comments), read-only through gh: pr://<n> in the tree " +
  "of the thread's working directory (or use ?path=<encoded file or directory>), pr://<owner>/<repo>/<n> of any; " +
  "pr://<n>/diff its diff; pr:// the open ones.";
/** What `read` tells the model about `issue://`. */
export const ISSUE_DESCRIPTION =
  "a GitHub issue as Markdown (body, comments), read-only through gh: issue://<n> in the tree of the thread's " +
  "working directory (or use ?path=<encoded file or directory>), issue://<owner>/<repo>/<n> of any; issue:// the open ones.";

/** Declares `pr://` and `issue://` in a workspace host (the bare schemes list the open ones through `read`). */
export function github(ctx: Context, options: GithubOptions = {}): void {
  const reader = new GithubReader(options, ctx.omfp.path);
  const read = (uri: string, call: UriReadCall) => reader.read(uri, call);
  ctx.agents.uri("pr", { description: PR_DESCRIPTION, read });
  ctx.agents.uri("issue", { description: ISSUE_DESCRIPTION, read });
}
