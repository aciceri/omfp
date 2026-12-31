/** DMN-1752. A machine address is an origin, never a path carrying launch data. */
import { expect, test } from "bun:test";
import { decode } from "@omfp/core";
import { MachineOrigin } from "../src/index.ts";

// spec: DMN-1752
test("only canonical HTTPS or numeric loopback origins can name a machine", () => {
  for (const ok of [
    "https://example.invalid",
    "https://home.invalid:7420",
    "http://127.0.0.1:7420",
    "http://[::1]:7420",
  ]) {
    expect(MachineOrigin(ok)).toBe(ok);
  }
  for (const bad of [
    false,
    "",
    "//host",
    "https:",
    "http://home.invalid",
    "http://localhost:9000",
    "https://a.example/",
    "https://a.example#token=x",
    "https://user:pw@a.example",
    "https://a.example?x=y",
    "file:///test",
    "javascript:alert(0)",
    "https://home.invalid/../x",
    "http://127.0.0.1.bad.invalid",
    `https://${"a".repeat(4097)}`,
  ]) {
    expect(decode.decodeOrUndefined(MachineOrigin, bad)).toBeUndefined();
  }
});
