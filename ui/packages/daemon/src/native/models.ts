/**
 * The model lists of the native accounts, kept by the daemon (DMN-2050). A list belongs to an installation and its
 * login store, not to a thread, so profiles which differ only in access share it. A list that has aged is answered
 * at once and read again behind it.
 */
import { decode } from "@omfp/core";
import type { AvailableModel, HarnessIdentity } from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import { profileEnvironment } from "./account.ts";
import type { LocalProfile } from "./profiles.ts";

export interface ModelsRequest {
  readonly kind: HarnessIdentity["kind"];
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly sdk?: string;
  readonly model?: string;
}

const FRESH_MS = 10 * 60_000;
const DEADLINE_MS = 45_000;
const { str, bool, optional, arrayOf } = decode;
const Listed = decode.struct({
  models: decode.bounded(
    decode.struct({
      provider: str,
      id: str,
      name: str,
      description: optional(str),
      thinkingLevels: optional(arrayOf(str)),
      defaultThinkingLevel: optional(str),
      isDefault: optional(bool),
      older: optional(bool),
    }),
    512,
  ),
});

type Models = readonly AvailableModel[];
interface Entry {
  models?: Models;
  at: number;
  reading?: Promise<Models>;
}

async function ask({ env, ...request }: ModelsRequest): Promise<Models> {
  const child = Bun.spawn(
    [process.execPath, Bun.fileURLToPath(new URL("../hosts/native-models.ts", import.meta.url))],
    {
      env,
      stdin: new Blob([JSON.stringify(request)]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: DEADLINE_MS,
    },
  );
  const text = await new Response(child.stdout).text();
  const listed = (await child.exited) === 0 ? decode.decodeOrUndefined(Listed, parse(text)) : undefined;
  if (!listed)
    throw new RpcFailure(
      "unsupported",
      "The installed agent did not report its models. Nothing was sent. Check that it is installed and signed in for this account. Its own default model still works.",
    );
  return listed.models;
}
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export class NativeModels {
  readonly #entries = new Map<string, Entry>();
  constructor(
    private readonly read: (request: ModelsRequest) => Promise<Models> = ask,
    private readonly now = Date.now,
  ) {}

  #key({ binding, home, store, command, sdk, model }: LocalProfile, cwd: string) {
    // A project's own settings can name another default, so the lists of two projects can differ in it.
    return JSON.stringify([binding.identity.kind, home, store, command, sdk, model, cwd]);
  }

  /** What is known without asking. */
  peek(profile: LocalProfile, cwd: string): Models | undefined {
    return this.#entries.get(this.#key(profile, cwd))?.models;
  }

  async list(profile: LocalProfile, cwd: string, purpose: "browse" | "confirm" = "browse"): Promise<Models> {
    const key = this.#key(profile, cwd);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { at: 0 };
      this.#entries.set(key, entry);
    }
    const kept = entry;
    const age = this.now() - kept.at;
    if (kept.models === undefined || age < 0 || age > FRESH_MS) {
      kept.reading ??= this.read({
        kind: profile.binding.identity.kind,
        command: profile.command,
        cwd,
        env: profileEnvironment(profile.binding.identity.kind, profile),
        ...(profile.sdk && { sdk: profile.sdk }),
        ...(profile.model && { model: profile.model }),
      })
        .then((models) => {
          kept.models = models;
          kept.at = this.now();
          return models;
        })
        .finally(() => {
          delete kept.reading;
        });
    }
    if (kept.reading && purpose === "confirm") return kept.reading;
    if (kept.models === undefined) return (await kept.reading) ?? [];
    // An aged list stays in use when it cannot be read again.
    void kept.reading?.catch(() => undefined);
    return kept.models;
  }
}
