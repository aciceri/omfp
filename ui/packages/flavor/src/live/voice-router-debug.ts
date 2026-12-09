/** Local spike diagnostics. Callers pass only stage names and bounded metadata, never conversation content. */
export function voiceDebug(stage: string, facts: Record<string, boolean | string | number> = {}): void {
  if (process.env.OMFP_VOICE_ROUTER_DEBUG === "1") {
    console.info(`[voice-router] ${stage} ${JSON.stringify(facts)}`);
  }
}
