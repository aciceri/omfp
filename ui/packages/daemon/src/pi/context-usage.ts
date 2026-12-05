/**
 * A live thread's context meter (DMN-1449): pi estimates the branch usage and supplies the effective compaction
 * settings for the selected model. The same snapshot feeds `thread.state` and `thread.session`.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ContextUsage } from "@omfp/protocol";

export function contextUsage(session: AgentSession): ContextUsage | undefined {
  const usage = session.getContextUsage();
  if (usage === undefined || usage.tokens === null || usage.percent === null) return undefined;
  const { tokens, percent, contextWindow } = usage;
  const threshold = compactionThreshold(session, contextWindow);
  return {
    tokens,
    percent,
    contextWindow,
    ...(threshold === undefined ? {} : { compactionThresholdTokens: threshold }),
  };
}

function compactionThreshold(session: AgentSession, contextWindow: number): number | undefined {
  const model = session.model;
  // A virtual model's next request can route to a different window than the one in the meter.
  if (model === undefined || model.api === "pi-virtual") return undefined;
  try {
    const { enabled, reserveTokens } = session.settingsManager.getCompactionSettings(model);
    // pi's docs/compaction.md: the normal trigger is usage > window − reserve, independent of overflow recovery.
    const threshold = contextWindow - reserveTokens;
    return enabled && Number.isFinite(threshold) && threshold >= 0 ? threshold : undefined;
  } catch {
    // pi rejects invalid token settings at read time. Keep reporting usage without a marker.
    return undefined;
  }
}
