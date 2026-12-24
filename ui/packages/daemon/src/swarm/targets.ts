/** DMN-1747. A restart expires offers. A saved run keeps a separate, private digest of its enrolled recipe. */
import { createHash, createHmac } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { decode } from "@omfp/core";
import { type Commit, GitBranch, ProfileName, SwarmTarget } from "@omfp/protocol";
import { secret } from "../kernel/ids.ts";
import { field, path, reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";
import type { Delivery } from "./book.ts";
import { remoteHead } from "./git.ts";

const { where, exact, struct, bounded } = decode;
const destination = where(field, (s) => {
  if (/[\r\n]/.test(s)) return false;
  if (isAbsolute(s)) return true;
  if (!/^(?:ssh|https):\/\//.test(s)) return false;
  const u = new URL(s);
  return !u.password && !u.search && !u.hash && (u.protocol === "ssh:" || !u.username) && u.hostname.length > 0;
});
const rule = exact(
  struct({
    name: ProfileName,
    workspace: path,
    branch: GitBranch,
    destination,
    suite: ProfileName,
    check: bounded(field, 32, 1),
  }),
);
type Rule = decode.Of<typeof rule>;
const Config = exact(struct({ version: where(decode.int, (n) => n === 1), targets: bounded(rule, 64) }));
const channel = (r: Rule) =>
  createHash("sha256")
    .update(JSON.stringify([r.destination, r.branch]))
    .digest("hex");
const digest = (target: Rule) => createHash("sha256").update(JSON.stringify(target)).digest("hex");
function changed(): never {
  throw new RpcFailure(
    "conflict",
    "The integration grant changed. No new publication was sent. Check the original target and refresh the available branches.",
  );
}
export class Targets {
  readonly #epoch = secret();
  constructor(private readonly configDir: string | undefined) {}
  #for(cwd: string) {
    try {
      const root = realpathSync(cwd);
      const config = this.configDir && settings(this.configDir, "integrations.json", Config);
      if (!config) return [];
      const selected = config.targets.filter((t) => t.workspace === root);
      if (selected.length > 8 || new Set(selected.map((r) => r.name)).size !== selected.length) decode.fail();
      return selected;
    } catch (cause) {
      throw new RpcFailure(
        "conflict",
        "Cannot use integrations.json. No target was selected. Check file ownership, branch names, check commands and destinations.",
        { reason: reasonOf(cause) },
      );
    }
  }
  #offer(target: Rule, base: Commit) {
    const { name, branch, suite } = target;
    const offer = createHmac("sha256", this.#epoch).update(digest(target)).update(base).digest("hex");
    return SwarmTarget({ name, branch, suite, base, offer });
  }
  readonly #pending = new Map<string, Promise<readonly SwarmTarget[]>>();
  async list(cwd: string) {
    const active = this.#pending.get(cwd);
    if (active) return active;
    if (this.#pending.size >= 4)
      throw new RpcFailure(
        "limit_reached",
        "Four branch lookups are running. No new lookup started. Try again after one finishes.",
      );
    const lookup = this.#lookup(cwd);
    this.#pending.set(cwd, lookup);
    try {
      return await lookup;
    } finally {
      this.#pending.delete(cwd);
    }
  }
  async #lookup(cwd: string) {
    const targets = this.#for(cwd);
    const controller = new AbortController();
    try {
      return Object.freeze(
        await Promise.all(
          targets.map(async (target) => this.#offer(target, await remoteHead(cwd, target, controller.signal))),
        ),
      );
    } finally {
      controller.abort();
    }
  }
  admit(cwd: string, choice: SwarmTarget) {
    const rule = this.#match(cwd, choice);
    if (this.#offer(rule, choice.base).offer !== choice.offer) changed();
    return Object.freeze({ revision: digest(rule), lock: channel(rule) });
  }
  #match(cwd: string, choice: SwarmTarget) {
    return (
      this.#for(cwd).find((t) => t.name === choice.name && t.branch === choice.branch && t.suite === choice.suite) ??
      changed()
    );
  }
  resolve(cwd: string, choice: SwarmTarget, grant: Delivery) {
    const target = this.#match(cwd, choice);
    if (digest(target) !== grant.revision || channel(target) !== grant.lock) changed();
    return target;
  }
}
