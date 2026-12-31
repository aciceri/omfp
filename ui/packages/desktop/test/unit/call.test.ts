// `omfp call` (`src/cli.ts`, `src/call.ts`) as a script runs it: a child process against an in-process daemon on port 0
// with a temporary data directory, its stdout, stderr and exit status; a stand-in daemon that never answers for the
// timeout.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir, type TestDaemon, testDaemon } from "../../../daemon/test/kernel/support.ts";
import { call } from "../../src/call.ts";
import { Connection } from "../../src/remote.ts";

const CLI = resolve(import.meta.dir, "../../src/cli.ts");
const dir = mkdtempSync(join(tmpdir(), "omfp-call-test-"));
let daemon: TestDaemon;

beforeAll(async () => {
  daemon = await testDaemon();
});

afterAll(async () => {
  await daemon.stop();
  removeDir(daemon);
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `omfp <args>` with `stdin` on its standard input, HOME in the temporary directory and `env` added. */
async function omfp(args: string[], stdin = "", env: Record<string, string> = {}): Promise<Run> {
  const {
    XDG_DATA_HOME: _data,
    XDG_CONFIG_HOME: _config,
    OMFP_URL: _url,
    OMFP_TOKEN: _token,
    ...inherited
  } = process.env;
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...inherited, HOME: join(dir, "home"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(stdin);
  const status = await new Promise<number | null>((done) => child.once("close", (code) => done(code)));
  return { status, stdout, stderr };
}

const target = () => ["--connect", daemon.daemon.url, "--token", daemon.daemon.token];

/** The method's result as the shell's own client gets it. */
async function direct(method: string, params: unknown): Promise<unknown> {
  const connection = await Connection.open({ url: daemon.daemon.url, token: daemon.daemon.token });
  try {
    return await connection.call(method, params);
  } finally {
    connection.close();
  }
}

// spec: DMN-1300
test("omfp call prints the method's result as one line of JSON, indented with --pretty", async () => {
  const expected = await direct("workspaces.list", {});
  const compact = await omfp(["call", "workspaces.list", ...target()]);
  expect(compact.stderr).toBe("");
  expect(compact.status).toBe(0);
  expect(compact.stdout).toBe(`${JSON.stringify(expected)}\n`);

  const pretty = await omfp(["call", "--pretty", "workspaces.list", "{}", ...target()]);
  expect(pretty.status).toBe(0);
  expect(pretty.stdout).toBe(`${JSON.stringify(expected, null, 2)}\n`);
});

// spec: DMN-1300
test("omfp call drains a large Unicode JSON result to a pipe before exiting", async () => {
  const css = `/*${"𐐷é✓".repeat(100_000)}*/`;
  await direct("theme.set", { css });
  try {
    const expected = `${JSON.stringify(await direct("theme.get", {}))}\n`;
    const result = await omfp(["call", "theme.get", ...target()]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.length).toBe(expected.length);
    expect(result.stdout).toBe(expected);
  } finally {
    await direct("theme.set", { css: null });
  }
});

// spec: DMN-1812
test("omfp call distinguishes lost output from a failed request, without retrying the mutation", async () => {
  const { workspaces } = (await direct("workspaces.list", {})) as { workspaces: { id: string }[] };
  const workspace = workspaces[0];
  if (!workspace) throw new Error("the test daemon must offer a workspace to check a single creation");
  const title = "single result, broken pipe";
  let diagnostics = "";
  const status = await call(
    ["threads.create", JSON.stringify({ workspace: { id: workspace.id }, title }), ...target()],
    {
      stdin: async () => "",
      stdout: () => {
        throw Object.assign(new Error("private output"), { code: "EPIPE" });
      },
      stderr: async (text) => {
        await Promise.resolve();
        diagnostics += text;
      },
    },
  );
  expect(status).toBe(5);
  expect(diagnostics).toContain("EPIPE");
  expect(diagnostics).toContain("before retrying");
  expect(diagnostics).not.toContain("private output");
  expect(JSON.stringify(await direct("threads.list", {})).split(title)).toHaveLength(2);
});

// spec: DMN-1812
test("omfp call waits on help output and keeps the original exit status if diagnostics fail", async () => {
  const written = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  let finished = false;
  const result = call(["--help"], {
    stdin: async () => "",
    stdout: () => {
      writing.resolve();
      return written.promise;
    },
    stderr: () => {
      throw new Error("closed");
    },
  }).then((status) => {
    finished = true;
    return status;
  });
  await writing.promise;
  expect(finished).toBe(false);
  written.resolve();
  expect(await result).toBe(0);
  expect(
    await call(["--help"], {
      stdin: async () => "",
      stdout: async () => {
        throw new Error("failed");
      },
      stderr: () => {
        throw new Error("closed");
      },
    }),
  ).toBe(5);
  expect(
    await call([], {
      stdin: async () => "",
      stdout: () => {},
      stderr: async () => {
        throw new Error("closed");
      },
    }),
  ).toBe(2);
});

// spec: DMN-1812
test("omfp call reports a real broken output pipe, leaving stderr open for the operator", async () => {
  const child = spawn(process.execPath, [CLI, "call", "workspaces.list", "-", ...target()], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const status = new Promise<number | null>((done) => child.once("close", done));
  child.stdout.destroy();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });
  child.stdin.end("{}");
  expect(await status).toBe(5);
  expect(diagnostics).toContain("before retrying");
});

// spec: DMN-1301
test("omfp call takes its params as one JSON argument or, with -, from stdin", async () => {
  const workspaces = (await direct("workspaces.list", {})) as { workspaces: { id: string }[] };
  const workspace = workspaces.workspaces[0];
  if (workspace === undefined) throw new Error("no workspace");
  const made = await omfp([
    "call",
    "threads.create",
    JSON.stringify({ workspace: { id: workspace.id }, title: "from the argument" }),
    ...target(),
  ]);
  expect(made.stderr).toBe("");
  expect(made.status).toBe(0);
  const piped = await omfp(
    ["call", "threads.create", "-", ...target()],
    JSON.stringify({ workspace: { id: workspace.id }, title: "from stdin" }),
  );
  expect(piped.stderr).toBe("");
  expect(piped.status).toBe(0);
  const listed = JSON.stringify(await direct("threads.list", {}));
  expect(listed).toContain("from the argument");
  expect(listed).toContain("from stdin");
});

// spec: DMN-1412
test("omfp call reads the token from the data directory's token file without --token", async () => {
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "token"), `${daemon.daemon.token}\n`);
  const run = await omfp(["call", "workspaces.list", "--connect", daemon.daemon.url, "--data-dir", dataDir]);
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);

  // The default data directory is ~/.local/share/omfp.
  const home = join(dir, "home", ".local", "share", "omfp");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "token"), daemon.daemon.token);
  const byHome = await omfp(["call", "workspaces.list", `--connect=${daemon.daemon.url}`]);
  expect(byHome.stderr).toBe("");
  expect(byHome.status).toBe(0);
});

// spec: DMN-1410
test("omfp call reads the token file of $XDG_DATA_HOME/omfp", async () => {
  const data = join(dir, "xdg-data");
  mkdirSync(join(data, "omfp"), { recursive: true });
  writeFileSync(join(data, "omfp", "token"), daemon.daemon.token);
  const run = await omfp(["call", "workspaces.list", "--connect", daemon.daemon.url], "", { XDG_DATA_HOME: data });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
});

// spec: DMN-1412
test("omfp call reaches OMFP_URL with OMFP_TOKEN without options; --connect takes no OMFP_TOKEN", async () => {
  const url = `http://127.0.0.1:${daemon.daemon.port}`;
  const env = { OMFP_URL: url, OMFP_TOKEN: daemon.daemon.token };
  const run = await omfp(["call", "workspaces.list"], "", env);
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual(await direct("workspaces.list", {}));
  // A daemon named by --connect is not OMFP_URL's: its token comes from --token or the token file.
  const other = await omfp(["call", "workspaces.list", "--connect", url, "--data-dir", join(dir, "none")], "", env);
  expect(other.status).toBe(3);
  expect(other.stderr).toContain("token file");
});

// spec: DMN-1303
test("omfp call fails on stderr with 1 for a method error, 2 for bad arguments, 3 without the daemon", async () => {
  const unknown = await omfp(["call", "no.such_method", ...target()]);
  expect(unknown.status).toBe(1);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toMatch(/^omfp call: no\.such_method: .*\(\w+\)\n$/);

  const badJson = await omfp(["call", "workspaces.list", "{nope", ...target()]);
  expect(badJson.status).toBe(2);
  expect(badJson.stderr).toContain("the params are not JSON");
  const badStdin = await omfp(["call", "workspaces.list", "-", ...target()], "[1,");
  expect(badStdin.status).toBe(2);
  expect(badStdin.stderr).toContain("the params on stdin are not JSON");
  expect((await omfp(["call"])).status).toBe(2);
  expect((await omfp(["call", "workspaces.list", "--bogus"])).status).toBe(2);
  expect((await omfp(["call", "workspaces.list", "--timeout", "soon"])).status).toBe(2);

  const refused = await omfp(["call", "workspaces.list", "--connect", daemon.daemon.url, "--token", "wrong"]);
  expect(refused.status).toBe(3);
  expect(refused.stderr).toContain("system.hello failed: invalid token (unauthorized)");

  // A port nobody listens on: one a server had, closed.
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = closed.port;
  await closed.stop(true);
  const gone = await omfp(["call", "workspaces.list", "--connect", `127.0.0.1:${port}`, "--token", "x"]);
  expect(gone.status).toBe(3);
  expect(gone.stderr).toContain("cannot connect to the daemon");
  expect(gone.stdout).toBe("");

  // A daemon that says hello, then closes the connection instead of answering: no method error, 3.
  const dropping = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("", { status: 400 })),
    websocket: {
      message(socket, message) {
        const frame = JSON.parse(String(message)) as { id: string; method: string };
        if (frame.method === "system.hello") {
          socket.send(JSON.stringify({ type: "response", id: frame.id, ok: true, result: {} }));
        } else socket.close();
      },
    },
  });
  try {
    const lost = await omfp(["call", "workspaces.list", "--connect", `127.0.0.1:${dropping.port}`, "--token", "x"]);
    expect(lost.status).toBe(3);
    expect(lost.stderr).toBe("omfp call: workspaces.list: the daemon closed the connection\n");
    expect(lost.stdout).toBe("");
  } finally {
    await dropping.stop(true);
  }
});

// spec: DMN-1304
test("omfp call gives up with 4 after --timeout, and --help prints its usage", async () => {
  // A daemon that says hello and never answers anything else.
  const silent = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("", { status: 400 })),
    websocket: {
      message(socket, message) {
        const frame = JSON.parse(String(message)) as { id: string; method: string };
        if (frame.method === "system.hello") {
          socket.send(JSON.stringify({ type: "response", id: frame.id, ok: true, result: {} }));
        }
      },
    },
  });
  try {
    const slow = await omfp([
      "call",
      "threads.list",
      "--connect",
      `127.0.0.1:${silent.port}`,
      "--token",
      "x",
      "--timeout",
      "0.2",
    ]);
    expect(slow.status).toBe(4);
    expect(slow.stderr).toBe("omfp call: threads.list: no answer in 0.2 s\n");
  } finally {
    await silent.stop(true);
  }

  // The deadline also bounds finding the daemon: a probe that never ends still gives up with 4.
  let stderr = "";
  const stalled = await call(
    ["threads.list", "--timeout", "0.1"],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
      stdin: async () => "",
    },
    () => new Promise<never>(() => {}),
  );
  expect(stalled).toBe(4);
  expect(stderr).toBe("omfp call: threads.list: no answer in 0.1 s\n");

  // And reading the params: a stdin that stays open gives up with 4 too.
  stderr = "";
  const waiting = await call(
    ["threads.list", "-", "--timeout", "0.1"],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
      stdin: () => new Promise<never>(() => {}),
    },
    () => new Promise<never>(() => {}),
  );
  expect(waiting).toBe(4);
  expect(stderr).toBe("omfp call: threads.list: no answer in 0.1 s\n");

  const help = await omfp(["call", "--help"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("usage: omfp call <method>");
  expect(help.stdout).toContain("Exit status");
  expect((await omfp(["--help"])).stdout).toContain("omfp call <method>");
});

test("omfp call forwards OMFP_THREAD_ID as spawningThreadId on threads.create", async () => {
  let received: { method: string; params: unknown } | undefined;
  const open = spyOn(Connection, "open").mockResolvedValue({
    call: async (method: string, params: unknown) => {
      received = { method, params };
      return { id: "new-thread" };
    },
    close: () => {},
  } as unknown as Connection);
  try {
    let stdout = "";
    const status = await call(
      ["threads.create", '{"workspace":{"id":"ws1"},"prompt":"hi"}'],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => {},
        stdin: async () => "",
        env: { OMFP_THREAD_ID: "parent-thread-123" },
      },
      async () => ({ url: "ws://127.0.0.1:7420", token: "tok" }),
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ id: "new-thread" });
    expect(received).toEqual({
      method: "threads.create",
      params: { workspace: { id: "ws1" }, prompt: "hi", spawningThreadId: "parent-thread-123" },
    });
  } finally {
    open.mockRestore();
  }
});
