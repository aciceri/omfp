// The Claude native voice transport uses synthetic credentials and only loopback or injected sockets.

import { expect, test } from "bun:test";
import { type NativeVoiceSocketFactory, openNativeVoiceSocket } from "../../src/live/native-socket.ts";

const credentials = { organizationId: "org-1", chatId: "chat_2", cookieHeader: "sessionKey=synthetic" };
const path = "/api/ws/voice/organizations/org-1/chat_conversations/chat_2";
const BunSocket = WebSocket as unknown as new (
  url: string,
  options: { headers: Readonly<Record<string, string>> },
) => WebSocket & { terminate(): void };

// spec: DMN-1614
test("opens the fixed first-party URL and observes bounded JSON without sending app frames", async () => {
  const received = Promise.withResolvers<Readonly<Record<string, unknown>>[]>();
  const peerClosed = Promise.withResolvers<void>();
  const events: Readonly<Record<string, unknown>>[] = [];
  const requests: { path: string; origin: string | null; cookie: string | null }[] = [];
  const sent: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      requests.push({
        path: url.pathname + url.search,
        origin: request.headers.get("origin"),
        cookie: request.headers.get("cookie"),
      });
      if (server.upgrade(request)) return;
      return new Response(null, { status: 400 });
    },
    websocket: {
      open(peer) {
        peer.send("not JSON");
        peer.send("[]");
        peer.send(new Uint8Array([0]));
        peer.send(JSON.stringify({ oversized: "é".repeat(150 * 1024) }));
        peer.send('{"type":"session_server_initialized"}');
        peer.send('{"type":"message_sse"}');
      },
      message(_peer, data) {
        sent.push(data);
      },
      close() {
        peerClosed.resolve();
      },
    },
  });
  try {
    const controller = new AbortController();
    const socket = await openNativeVoiceSocket(
      {
        ...credentials,
        signal: controller.signal,
        onEvent(event) {
          events.push(event);
          if (event.type === "message_sse") received.resolve(events);
        },
      },
      (url, headers) => {
        expect(url).toBe(`wss://claude.ai${path}`);
        return new BunSocket(`ws://127.0.0.1:${server.port}${path}`, { headers });
      },
    );
    expect(await received.promise).toEqual([{ type: "session_server_initialized" }, { type: "message_sse" }]);
    expect(requests).toEqual([{ path, origin: "https://claude.ai", cookie: credentials.cookieHeader }]);
    controller.abort("private reason");
    expect(await socket.closed).toBe("aborted");
    socket.close();
    await peerClosed.promise;
    expect(sent).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

// spec: DMN-1614
test("rejects an upgrade redirect without connecting to its destination", async () => {
  const requests: string[] = [];
  const destination = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      requests.push(request.url);
      return new Response(null, { status: 400 });
    },
  });
  const redirect = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return new Response(null, { status: 307, headers: { Location: new URL("/redirected", destination.url).href } });
    },
  });
  try {
    await expect(
      openNativeVoiceSocket(
        credentials,
        (_url, headers) => new BunSocket(`ws://127.0.0.1:${redirect.port}${path}`, { headers }),
      ),
    ).rejects.toThrow(/^native voice connection failed$/);
    expect(requests).toEqual([]);
  } finally {
    await redirect.stop(true);
    await destination.stop(true);
  }
});

// spec: DMN-1614
test("rejects malformed or oversized connection inputs before creating a socket", async () => {
  let calls = 0;
  const connect = () => {
    calls++;
    throw new Error("must not dial");
  };
  for (const invalid of [
    { organizationId: "../elsewhere" },
    { organizationId: "a".repeat(129) },
    { chatId: "chat\n" },
    { chatId: "chat?credential=secret" },
    { cookieHeader: "" },
    { cookieHeader: "sessionKey=secret\r\nAuthorization: secret" },
    { cookieHeader: `sessionKey=${"x".repeat(8192)}` },
    { timeoutMs: Infinity },
    { timeoutMs: 0 },
    { timeoutMs: 60_001 },
  ]) {
    await expect(openNativeVoiceSocket({ ...credentials, ...invalid }, connect)).rejects.toThrow(
      "invalid native voice",
    );
  }
  expect(calls).toBe(0);
});

class FakeSocket extends EventTarget {
  terminations = 0;
  terminate() {
    this.terminations++;
  }
}

// spec: DMN-1614
test("a stalled upgrade times out and terminates the socket", async () => {
  const socket = new FakeSocket();
  await expect(openNativeVoiceSocket({ ...credentials, timeoutMs: 10 }, () => socket)).rejects.toThrow(
    "native voice connection timed out",
  );
  expect(socket.terminations).toBe(1);
});

// spec: DMN-1614
test("cancels the handshake without leaking an abort reason", async () => {
  const socket = new FakeSocket();
  const controller = new AbortController();
  const connect = (): FakeSocket => socket;
  const opening = openNativeVoiceSocket({ ...credentials, signal: controller.signal }, connect);
  controller.abort("secret abort reason");
  await expect(opening).rejects.toThrow(/^native voice connection aborted$/);
  expect(socket.terminations).toBe(1);
  await expect(openNativeVoiceSocket({ ...credentials, signal: controller.signal }, connect)).rejects.toThrow(
    /^native voice connection aborted$/,
  );
  expect(socket.terminations).toBe(1);
});

// spec: DMN-1614
test("returns sanitized failures for transport exceptions and errors", async () => {
  const throwingConnect: NativeVoiceSocketFactory = () => {
    throw new Error("secret constructor diagnostics");
  };
  await expect(openNativeVoiceSocket(credentials, throwingConnect)).rejects.toThrow(/^native voice connection failed$/);

  const socket = new FakeSocket();
  const opening = openNativeVoiceSocket(credentials, () => socket);
  socket.dispatchEvent(new ErrorEvent("error", { message: "secret handshake diagnostics" }));
  await expect(opening).rejects.toThrow(/^native voice connection failed$/);
  expect(socket.terminations).toBe(1);

  const openedSocket = new FakeSocket();
  const opened = openNativeVoiceSocket(credentials, () => openedSocket);
  openedSocket.dispatchEvent(new Event("open"));
  openedSocket.dispatchEvent(new CloseEvent("close", { reason: "secret close diagnostics" }));
  expect(await (await opened).closed).toBe("closed");
});
