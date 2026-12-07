/** Loopback feasibility probe: a warm WebRTC peer, omfp's real live transport, and a synthetic microphone. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import {
	LiveTransport,
	type LiveTransportOptions,
} from "../../../ui/packages/flavor/src/live/transport.ts";

interface Call {
	answer: string;
	transport?: LiveTransport;
	socket?: ServerWebSocket<Call>;
	readonly closed: PromiseWithResolvers<void>;
}

const calls = new Map<string, Call>();
const result = Promise.withResolvers<string>();
const server = Bun.serve<Call>({
	hostname: "127.0.0.1",
	port: 0,
	websocket: {
		open(socket) {
			socket.data.socket = socket;
		},
		message() {},
	},
	async fetch(request, server) {
		const url = new URL(request.url);
		const id =
			url.searchParams.get("id") ?? url.searchParams.get("call_id") ?? "";
		const call = calls.get(id);
		switch (url.pathname) {
			case "/":
				return new Response(Bun.file(new URL("probe.html", import.meta.url)), {
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			case "/result":
				result.resolve(await request.text());
				return new Response(null, { status: 204 });
			case "/open": {
				const body = (await request.json()) as {
					offer: string;
					answer: string;
				};
				const pending: Call = {
					answer: body.answer,
					closed: Promise.withResolvers(),
				};
				calls.set(id, pending);
				pending.transport = await LiveTransport.open({
					sdpOffer: body.offer,
					instructions: "Loopback probe; no model",
					voice: "sol",
					sessionId: id,
					endpoint: { baseUrl: `${url.origin}/${id}` },
					codexAccess: () =>
						Promise.reject(new Error("the probe must not read credentials")),
					timeouts: { signalingMs: 2000, sidebandMs: 2000 },
					signal: request.signal,
					onEvent() {},
					onFailure: () => pending.closed.resolve(),
				} satisfies LiveTransportOptions);
				return new Response(pending.transport.sdpAnswer);
			}
			case "/expire":
				if (call?.socket === undefined) break;
				call.socket.close(1000, "simulated provider expiry");
				await call.closed.promise;
				return new Response(null, { status: 204 });
			case "/close":
				call?.transport?.close();
				calls.delete(id);
				return new Response(null, { status: 204 });
			default: {
				const [, id, endpoint] = url.pathname.split("/");
				const signalingCall = id === undefined ? undefined : calls.get(id);
				if (signalingCall !== undefined && endpoint === "realtime") {
					if (url.pathname.endsWith("/calls")) {
						if (!(await request.text()).includes("m=audio"))
							return new Response("no audio offer", { status: 400 });
						return new Response(signalingCall.answer, {
							status: 201,
							headers: { location: `/calls/${id}` },
						});
					}
					if (server.upgrade(request, { data: signalingCall }))
						return undefined;
				}
			}
		}
		return new Response("not found", { status: 404 });
	},
});

const profile = mkdtempSync(join(tmpdir(), "omfp-prewarm-"));
const browser = Bun.spawn(
	[
		process.env.BROWSER ?? "chromium",
		"--headless=new",
		"--disable-background-networking",
		"--mute-audio",
		"--autoplay-policy=no-user-gesture-required",
		`--user-data-dir=${profile}`,
		server.url.href,
	],
	{ stdout: "ignore", stderr: "ignore" },
);
try {
	const output = await Promise.race([
		result.promise,
		browser.exited.then((code) => {
			throw new Error(`Chromium exited before reporting (${code})`);
		}),
		new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error("probe timed out")), 45_000).unref();
		}),
	]);
	console.log(output);
	if ((JSON.parse(output) as { error?: string }).error !== undefined)
		process.exitCode = 1;
} finally {
	for (const call of calls.values()) call.transport?.close();
	server.stop(true);
	browser.kill();
	await browser.exited;
	rmSync(profile, { force: true, recursive: true });
}
