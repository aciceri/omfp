/**
 * The JSON reader: JSON and JSON Lines through `jq` (the binary, from `PATH` by default: the dev shell and the Nix
 * package of the daemon put it there, so it works offline; the real jq, whose filters agents know). The file reads
 * pretty-printed (`.`), JSON Lines one compact value per line; `<file>:<filter>` the filter's output. The filter goes
 * to jq in a file of its own (`--from-file`), never as an argument, so no filter is taken for an option (whatever
 * jq's version).
 * jq gets the host's current environment explicitly (DMN-1825). It is killed when the read is cancelled, takes
 * longer than `timeoutMs`, or writes more than `maxOutputBytes`.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileReadCall, ReaderAnswer } from "@omfp/daemon/workspace";
import { deadline, reasonOf } from "./common.ts";

/** What the JSON reader takes. */
export interface JsonOptions {
  /** The jq command; `jq` from `PATH` by default. */
  jq?: string;
  /** The JSON extensions; `[".json"]` by default. */
  json?: string[];
  /** The JSON Lines extensions; `[".jsonl", ".ndjson"]` by default. */
  jsonl?: string[];
  /** The most output kept, in bytes; the rest is cut with a note. 4 MiB by default. */
  maxOutputBytes?: number;
  /** How long jq may take, in ms; 30 s by default. */
  timeoutMs?: number;
}

const DEFAULTS: Required<JsonOptions> = {
  jq: "jq",
  json: [".json"],
  jsonl: [".jsonl", ".ndjson"],
  maxOutputBytes: 4 * 1024 * 1024,
  timeoutMs: 30_000,
};

/** What `read` tells the model about JSON files. */
export const JSON_DESCRIPTION =
  "JSON or JSON Lines through jq: the file pretty-printed (JSON Lines one value per line); `<file>:<jq filter>` the " +
  'filter\'s output, e.g. `package.json:.dependencies | keys` or `events.jsonl:select(.level == "error") | .msg`.';

/** The JSON reader's extensions and its `read`. */
export function jsonReader(options: JsonOptions = {}) {
  const settings = { ...DEFAULTS, ...options };
  const jsonl = settings.jsonl.map((extension) => extension.toLowerCase());
  return {
    extensions: [...settings.json, ...settings.jsonl],
    async read(path: string, call: FileReadCall): Promise<ReaderAnswer> {
      const lines = jsonl.some((extension) => path.toLowerCase().endsWith(extension));
      const filter = call.selector ?? ".";
      using read = deadline(call.signal, settings.timeoutMs, path);
      const text = await jq(settings, filter, path, lines, read.signal);
      return { text, contentType: lines || call.selector !== undefined ? "text/plain" : "application/json" };
    },
  };
}

/** Runs jq's `filter` on the file at `path`; its output, cut at `maxOutputBytes`. */
async function jq(
  settings: Required<JsonOptions>,
  filter: string,
  path: string,
  compact: boolean,
  signal: AbortSignal,
): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "omfp-jq-"));
  try {
    const program = join(folder, "filter.jq");
    await writeFile(program, filter);
    return await run(settings, [...(compact ? ["-c"] : []), "--from-file", program, path], signal);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** The most bytes of jq's error output kept for the message. */
const MAX_ERROR_BYTES = 16 * 1024;

/** The first `max` bytes of `stream` as text, read to its end so its writer never blocks. */
async function headOf(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const kept: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < max) kept.push(chunk.subarray(0, max - size));
    size += chunk.length;
  }
  return Buffer.concat(kept).toString("utf8");
}

/** Runs jq with `args`; its output, cut at `maxOutputBytes`. */
async function run(settings: Required<JsonOptions>, args: string[], signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw reasonOf(signal);
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([settings.jq, ...args], {
      env: { ...process.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new Error(
      `cannot run ${settings.jq} (${error instanceof Error ? error.message : String(error)}): install jq, set the ` +
        "readers' json.jq option, or read the file with raw: true",
    );
  }
  const kill = () => child.kill();
  signal.addEventListener("abort", kill, { once: true });
  // Drained alongside the output: a full error pipe would stop jq.
  const errorsRead = headOf(child.stderr, MAX_ERROR_BYTES);
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let cut = false;
    for await (const chunk of child.stdout) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > settings.maxOutputBytes) {
        cut = true;
        child.kill();
        break;
      }
    }
    const [errors, code] = await Promise.all([errorsRead, child.exited]);
    if (signal.aborted) throw reasonOf(signal);
    const output = Buffer.concat(chunks).subarray(0, settings.maxOutputBytes).toString("utf8");
    if (cut) return `${output}\n\n[cut at ${settings.maxOutputBytes} bytes of jq's output: narrow the filter]`;
    if (code !== 0) throw new Error(`jq failed: ${errors.trim() || `exit ${code}`}`);
    return output.replace(/\n$/, "");
  } finally {
    signal.removeEventListener("abort", kill);
  }
}
