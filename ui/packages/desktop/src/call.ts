/**
 * `omfp call <method> [<params JSON> | -]` (DMN-1300..DMN-1304): one protocol method on a daemon, for scripts outside
 * omfp. It reaches the daemon as `omfp theme set` does ({@link resolveTarget}: `--connect`, else `OMFP_URL`, else the
 * local daemon on 127.0.0.1:7420; `--token`, else `OMFP_TOKEN` unless `--connect` names the daemon, else the data
 * directory's token file; DMN-1411: a job's command gets both from the daemon), says `system.hello`, sends the one request and
 * prints its result as JSON on stdout (compact, `--pretty` indented). Failures go to stderr with an exit status per
 * kind ({@link EXIT}).
 */

import { Connection, MethodError, resolveTarget, type Target } from "./remote.ts";

/** The exit statuses of `omfp call`. */
export const EXIT = {
  ok: 0,
  /** The method answered an error. */
  method: 1,
  /** Bad arguments or params that are not JSON. */
  usage: 2,
  /** No daemon reached, `system.hello` refused (a wrong token), or the connection lost before the answer. */
  connection: 3,
  /** `--timeout` passed before the answer. */
  timeout: 4,
  /** The daemon answered or help was requested, but stdout failed. */
  output: 5,
} as const;

export const CALL_USAGE = `usage: omfp call <method> [<params JSON> | -] [--connect <url>] [--token <token>]
                 [--data-dir <dir>] [--pretty] [--timeout <seconds>]`;

export const CALL_HELP = `${CALL_USAGE}

Calls one protocol method on an omfp daemon and prints its result as JSON on stdout.

  <method>             a protocol method, e.g. threads.list, notify.send, threads.create
  <params JSON>        its params as one JSON argument; \`-\` reads them from stdin; default {}
  --connect <url>      the daemon (http(s)://, ws(s)://, host:port); default: $OMFP_URL, else the local one on
                       127.0.0.1:7420
  --token <token>      its access token; default: $OMFP_TOKEN (without --connect), else the token file of the data
                       directory
  --data-dir <dir>     the data directory holding the token file; default: $XDG_DATA_HOME/omfp, else
                       ~/.local/share/omfp

The commands of omfp's jobs and terminals get OMFP_URL and OMFP_TOKEN, so \`omfp call\` there reaches their daemon.
  --pretty             indent the JSON (compact, one line, by default)
  --timeout <seconds>  give up after this long (default: wait for the answer)

Exit status: 0 the result printed, 1 the method answered an error (its message and code on stderr),
2 bad arguments or params, 3 no daemon reached, the token refused or the connection lost, 4 timed out,
5 stdout failed (the method may already have run).

Examples:
  omfp call workspaces.list
  omfp call notify.send '{"title":"Build done","body":"all green"}'
  echo '{"workspace":{"id":"…"},"prompt":"hi"}' | omfp call threads.create -`;

/** What `omfp call` reads and writes, so tests can run it in process. */
export interface CallIo {
  stdout(text: string): void | Promise<void>;
  stderr(text: string): void | Promise<void>;
  stdin(): Promise<string>;
  /** The environment: `OMFP_URL` and `OMFP_TOKEN` (DMN-1412); default none. */
  env?: Readonly<Record<string, string | undefined>>;
}

const processIo: CallIo = {
  env: process.env,
  stdout: (text) => write(Bun.stdout, text),
  stderr: (text) => write(Bun.stderr, text),
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks).toString("utf8");
  },
};

class ShortWrite extends Error {
  constructor(
    readonly expected: number,
    readonly written: number,
  ) {
    super(`The CLI needed to write all ${expected} bytes but the stream accepted ${written}.`);
  }
}

// The CLI exits explicitly. A queued write alone can strand data in userspace when the pipe is full.
async function write(stream: typeof Bun.stdout, text: string): Promise<void> {
  const expected = Buffer.byteLength(text);
  const written = await Bun.write(stream, text);
  if (written !== expected) throw new ShortWrite(expected, written);
}

async function diagnose(io: CallIo, message: string): Promise<void> {
  try {
    await io.stderr(`omfp call: ${message}\n`);
  } catch {
    // A closed stderr leaves the exit status as the only channel.
  }
}

async function print(io: CallIo, text: string, kind: "help" | "result"): Promise<number> {
  try {
    await io.stdout(text);
    return EXIT.ok;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const reason =
      error instanceof ShortWrite
        ? `${error.written} of ${error.expected} bytes`
        : code === "EPIPE" || code === "ENOSPC" || code === "EIO" || code === "ECONNRESET" || code === "EBADF"
          ? code
          : "cause unavailable";
    const recovery =
      kind === "help"
        ? "Reopen stdout and ask for help again."
        : "The daemon answered. Check the workspace before retrying.";
    await diagnose(io, `Could not write the complete ${kind} to stdout (${reason}). ${recovery}`);
    return EXIT.output;
  }
}

/** A failure of one kind, with its exit status. */
class Failure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const VALUE_OPTIONS = new Set(["connect", "token", "data-dir", "timeout"]);
const FLAG_OPTIONS = new Set(["pretty"]);

interface Parsed {
  method: string;
  params: string | undefined;
  values: Map<string, string>;
  pretty: boolean;
}

function parse(args: string[]): Parsed | "help" {
  const values = new Map<string, string>();
  const positional: string[] = [];
  let pretty = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (arg === "--help" || arg === "-h") return "help";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals < 0 ? undefined : equals);
    if (FLAG_OPTIONS.has(name) && equals < 0) {
      pretty = true;
    } else if (VALUE_OPTIONS.has(name)) {
      let value: string | undefined;
      if (equals < 0) {
        at += 1;
        value = args[at];
      } else value = arg.slice(equals + 1);
      if (value === undefined) throw new Failure(EXIT.usage, `--${name} needs a value\n${CALL_USAGE}`);
      values.set(name, value);
    } else {
      throw new Failure(EXIT.usage, `unknown option ${arg}\n${CALL_USAGE}`);
    }
  }
  const [method, params, ...extra] = positional;
  if (method === undefined || method === "" || method === "-" || extra.length > 0) {
    throw new Failure(EXIT.usage, CALL_USAGE);
  }
  return { method, params, values, pretty };
}

/** `value` unless it is empty. */
function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

/** The params of `text` (`-`: stdin), parsed as JSON. */
async function readParams(text: string | undefined, io: CallIo): Promise<unknown> {
  if (text === undefined) return {};
  const source = text === "-" ? await io.stdin() : text;
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    const what = text === "-" ? "the params on stdin" : "the params";
    throw new Failure(EXIT.usage, `${what} are not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The seconds of `--timeout` as milliseconds. */
function timeoutMs(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const seconds = Number(text);
  if (text.trim() === "" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Failure(EXIT.usage, `--timeout takes a positive number of seconds, not ${JSON.stringify(text)}`);
  }
  return seconds * 1000;
}

async function callOnce(
  parsed: Parsed,
  params: unknown,
  deadline: Promise<never>,
  resolve: typeof resolveTarget,
  env: Readonly<Record<string, string | undefined>>,
): Promise<unknown> {
  let target: Target;
  let connection: Connection;
  try {
    const given = parsed.values.get("connect");
    // A job's command reaches its daemon without options (DMN-1412); `OMFP_TOKEN` is that daemon's, not `--connect`'s.
    const connect = given ?? nonEmpty(env.OMFP_URL);
    const token = parsed.values.get("token") ?? (given === undefined ? nonEmpty(env.OMFP_TOKEN) : undefined);
    const dataDir = parsed.values.get("data-dir");
    // Finding the local daemon probes it: the deadline bounds that too.
    target = await Promise.race([
      resolve({
        ...(connect === undefined ? {} : { daemon: connect }),
        ...(token === undefined ? {} : { token }),
        ...(dataDir === undefined ? {} : { dataDir }),
      }),
      deadline,
    ]);
    const opening = Connection.open(target);
    // A connection opened after the deadline is closed, not left holding the process.
    opening.then(
      (late) => deadline.catch(() => late.close()),
      () => {},
    );
    connection = await Promise.race([opening, deadline]);
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(EXIT.connection, error instanceof Error ? error.message : String(error));
  }
  try {
    const threadId = nonEmpty(env.OMFP_THREAD_ID);
    const request =
      parsed.method === "threads.create" &&
      threadId !== undefined &&
      typeof params === "object" &&
      params !== null &&
      !Array.isArray(params) &&
      !("spawningThreadId" in params)
        ? { ...(params as Record<string, unknown>), spawningThreadId: threadId }
        : params;
    return await Promise.race([connection.call(parsed.method, request), deadline]);
  } catch (error) {
    if (error instanceof Failure) throw error;
    // Only an answer of the daemon is the method's error; a connection ending before it is the daemon's absence.
    const status = error instanceof MethodError ? EXIT.method : EXIT.connection;
    throw new Failure(status, `${parsed.method}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    connection.close();
  }
}

/** Runs `omfp call <args>`; resolves with its exit status. `resolve` finds the daemon (tests replace it). */
export async function call(
  args: string[],
  io: CallIo = processIo,
  resolve: typeof resolveTarget = resolveTarget,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const parsed = parse(args);
    if (parsed === "help") return print(io, `${CALL_HELP}\n`, "help");
    const limit = timeoutMs(parsed.values.get("timeout"));
    const { promise: deadline, reject } = Promise.withResolvers<never>();
    // Only raced below: without the race a timeout must not be an unhandled rejection.
    deadline.catch(() => {});
    if (limit !== undefined) {
      timer = setTimeout(
        () => reject(new Failure(EXIT.timeout, `${parsed.method}: no answer in ${limit / 1000} s`)),
        limit,
      );
    }
    // The deadline runs from the start: params on a stdin that never ends count against it too.
    const params = await Promise.race([readParams(parsed.params, io), deadline]);
    const result = await callOnce(parsed, params, deadline, resolve, io.env ?? {});
    return print(io, `${JSON.stringify(result ?? null, null, parsed.pretty ? 2 : undefined)}\n`, "result");
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(EXIT.method, String(error));
    await diagnose(io, failure.message);
    return failure.status;
  } finally {
    clearTimeout(timer);
  }
}
