/** Peer image blocks stay on the owning daemon, including nested tool results (UI-1609). */

import { expect, test } from "bun:test";
import type { Connector, TransportListener } from "@omfp/client";
import { peerConnector } from "../../src/frame/peer-assets.ts";

// spec: UI-1609
test("peer thread snapshots and events route only daemon image blocks through the bridge", () => {
  const method = "remote.index.ab12";
  const received: string[] = [];
  let source: TransportListener | undefined;
  const connect: Connector = (listener) => {
    source = listener;
    return { send() {}, close() {} };
  };
  peerConnector(connect, method)({ opened() {}, closed() {}, failed() {}, received: (text) => received.push(text) });
  const url = `/images/key/thread/${"a".repeat(64)}`;
  const image = { type: "image", mimeType: "image/png", url };
  const peerImage = { ...image, url: `/api/peers/${method}${url}` };
  const others = [
    { type: "text", text: JSON.stringify(image) },
    { type: "link", url },
    { ...image, url: "https://example.test/a" },
    { ...image, url: "/images/logo.svg" },
    { type: "image", data: "abc" },
    peerImage,
  ];
  const snapshot = (part: typeof image) => ({
    id: 2,
    result: { mode: "snapshot", state: { history: [{ content: [part, ...others] }] } },
  });
  const event = (part: typeof image) => ({ topic: "thread/thread", event: { result: { content: [part] } } });
  const emit = (text: string) => source?.received(text);
  emit(JSON.stringify(snapshot(image)));
  emit(JSON.stringify(event(image)));
  emit("not JSON /images/");
  emit("{}");
  expect(received).toEqual([
    JSON.stringify(snapshot(peerImage)),
    JSON.stringify(event(peerImage)),
    "not JSON /images/",
    "{}",
  ]);
});
