import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaDevices, mediaOrigin, SiteMediaPermissions } from "../../src/shell/media-permissions.ts";

// spec: UI-1708
test("media prompts address only a secure top-level origin and named devices", () => {
  expect(mediaOrigin("https://example.test/a", "https://example.test/b", true)).toBe("https://example.test");
  expect(mediaOrigin("https://example.test", "https://example.test:8443", true)).toBeUndefined();
  expect(mediaOrigin("https://example.test", "https://example.test", false)).toBeUndefined();
  expect(mediaOrigin("http://example.test", "http://example.test", true)).toBeUndefined();
  expect(mediaOrigin("http://127.0.0.1:8000", "http://127.0.0.1:8000", true)).toBe("http://127.0.0.1:8000");
  expect(mediaOrigin("http://127.0.0.2", "http://127.0.0.2", true)).toBe("http://127.0.0.2");
  expect(mediaOrigin("http://app.localhost", "http://app.localhost", true)).toBe("http://app.localhost");
  expect(mediaOrigin("http://127.example.test", "http://127.example.test", true)).toBeUndefined();
  expect(mediaOrigin("file:///local", "file:///local", true)).toBeUndefined();
  expect(mediaDevices(["audio", "video", "audio"])).toEqual(["microphone", "camera"]);
  expect(mediaDevices(["audio", "unknown"])).toBeUndefined();
  expect(mediaDevices([])).toBeUndefined();
});

// spec: UI-1708
test("remembered grants and blocks survive reopening, scoped to origin and device", () => {
  const dir = mkdtempSync(join(tmpdir(), "omfp-media-"));
  try {
    const path = join(dir, "permissions.json");
    const origin = "https://example.test";
    const first = new SiteMediaPermissions(path);
    expect(first.decision(origin, ["microphone"])).toBeUndefined();
    first.remember(origin, ["microphone"], true);
    const reopened = new SiteMediaPermissions(path);
    expect(reopened.decision(origin, ["microphone"])).toBe(true);
    expect(reopened.decision(origin, ["camera"])).toBeUndefined();
    expect(reopened.decision(origin, ["microphone", "camera"])).toBeUndefined();
    expect(reopened.decision("https://sub.example.test", ["microphone"])).toBeUndefined();
    reopened.remember(origin, ["camera"], false);
    const third = new SiteMediaPermissions(path);
    expect(third.decision(origin, ["microphone", "camera"])).toBe(false);
    expect(third.decision(origin, ["microphone"])).toBe(true);
    writeFileSync(path, '{"https://example.test":{"microphone":"true"}}');
    expect(new SiteMediaPermissions(path).decision(origin, ["microphone"])).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
