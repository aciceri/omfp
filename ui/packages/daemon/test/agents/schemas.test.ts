// The views manifest's JSON Schema served at omfp://schemas/views.json, checked against the default manifests the
// daemon and the app show.

import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import { DEFAULT_MANIFEST } from "../../../app/src/view/views.ts";
import { readUri, VIEWS_SCHEMA_URL } from "../../src/features/agents/uris.ts";
import { defaultManifest } from "../../src/features/views/manifest.ts";

const host = { defined: () => true, webDir: undefined };

// spec: DMN-1026
test("omfp://schemas/views.json is the views manifest's schema, and the default manifests validate against it", () => {
  const read = readUri(VIEWS_SCHEMA_URL, host);
  expect(read.contentType).toBe("application/json");
  const schema = JSON.parse(read.text);
  expect(schema.$id).toBe(VIEWS_SCHEMA_URL);
  expect(readUri("omfp://docs", host).text).toContain(VIEWS_SCHEMA_URL);
  for (const manifest of [defaultManifest(), DEFAULT_MANIFEST]) {
    expect(manifest.$schema).toBe(VIEWS_SCHEMA_URL);
    expect([...Value.Errors(schema, manifest)]).toEqual([]);
  }
  const broken = { views: { work: { layout: 42 } } };
  expect(Value.Check(schema, broken)).toBe(false);
});
