/** DMN-943, DMN-1763. Host and daemon share the saved choice without loading a model runtime. */
/** Thread host → kernel: the thread's stored choice, `StoredModelChoice | null`. */
export const STORED_CHOICE_METHOD = "models.thread_choice";

/** Thread host → kernel: keep a removed built-in choice recovered from the session when no model was stored. */
export const RECOVERED_CHOICE_METHOD = "models.recovered_choice";

/** Thread host → kernel: compare and replace the saved choice during host startup; answers whether it committed. */
export const SUCCESSOR_CHOICE_METHOD = "models.successor_choice";

/** Kernel → thread host: an explicit model selection has been saved and may now resume deferred work. */
export const MODEL_APPLIED_NOTICE = "models.applied";

/** What the kernel keeps of a thread's choice; `null` fields were never set. */
export interface StoredModelChoice {
  readonly provider: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
}
