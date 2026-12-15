/** Match stable bundled-model releases without inferring families from arbitrary identifiers (DMN-1704). */

// Pin each grammar to the canonical spelling and tier. No preview, dated snapshots, router aliases or arbitrary
// suffixes. Keeping the optional publisher prefix in the key prevents crossing models on an aggregator.
const GPT = /^((?:openai\/)?gpt)-([1-9]\d?)(?:\.(0|[1-9]\d?))?-(astra|luna|sol|terra)$/;
// Providers use either a hyphen or a dot for Claude minors. Distinct spellings with the same version tie.
const CLAUDE = /^((?:anthropic\/)?claude-(?:fable|haiku|opus|sonnet))-([1-9]\d?)(?:[.-](0|[1-9]\d?))?$/;

function release(id: string): { family: string; version: number } | undefined {
  const match = GPT.exec(id) ?? CLAUDE.exec(id);
  if (match === null) return undefined;
  const [, prefix, major, minor = "0", tier] = match;
  // Each component is at most two digits. This preserves numeric major/minor precedence without floating point.
  return { family: `${prefix}${tier === undefined ? "" : `-${tier}`}`, version: Number(major) * 100 + Number(minor) };
}

/** Candidates must already belong to the same provider as the retired chat model. */
export function newestFamilySuccessor(retiredId: string, candidateIds: readonly string[]): string | undefined {
  const retired = release(retiredId);
  if (retired === undefined) return undefined;
  let version = retired.version;
  const latest = new Set<string>();
  for (const id of candidateIds) {
    const candidate = release(id);
    if (candidate === undefined || candidate.family !== retired.family || candidate.version <= retired.version)
      continue;
    if (candidate.version > version) {
      version = candidate.version;
      latest.clear();
    }
    if (candidate.version === version) latest.add(id);
  }
  return latest.size === 1 ? latest.values().next().value : undefined;
}
