// The views manifest's JSON Schema served at omfp://schemas/views.json, checked against the default manifests the
// daemon and the app show.

import { expect, test } from "bun:test";
import { Value } from "typebox/value";
import { DEFAULT_MANIFEST } from "../../../app/src/view/views.ts";
import { DOCS_URL, docTopics, readUri, VIEWS_SCHEMA_URL } from "../../src/features/agents/uris.ts";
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

// spec: DMN-1021
test("omfp://docs lists every topic file exactly, and each topic is served; other names are not", () => {
  const index = readUri(DOCS_URL, host).text;
  const listed = [...index.matchAll(/^- omfp:\/\/docs\/([a-z0-9-]+) — /gm)].map((match) => match[1]);
  expect(listed.toSorted()).toEqual(docTopics());
  for (const topic of docTopics()) expect(readUri(`${DOCS_URL}/${topic}`, host).text).toStartWith("# ");
  for (const name of ["index", "../package.json", "keymap-defaults", "nope"]) {
    expect(() => readUri(`${DOCS_URL}/${name}`, host)).toThrow("unknown docs topic");
  }
});
