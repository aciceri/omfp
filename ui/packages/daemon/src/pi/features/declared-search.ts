/**
 * Declared web search providers (DMN-1460), thread side: `web_search` asks the kernel to try the workspace's
 * providers after hosted search. Cancelling the turn ends the tool call and cancels that work in the workspace.
 */

import type { SearchProviderOutcome } from "../../contracts.ts";
import { DeclaredSearchMethods } from "../../features/declared-search.ts";
import { RpcFailure } from "../../rpc.ts";
import type { ThreadHostContext } from "../feature.ts";

export async function searchDeclared(
  host: ThreadHostContext,
  toolCallId: string,
  query: string,
  signal?: AbortSignal,
): Promise<SearchProviderOutcome> {
  const aborted = () => new RpcFailure("aborted", "web search cancelled");
  if (signal?.aborted) throw aborted();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    stopped.reject(aborted());
    void host.callKernel(DeclaredSearchMethods.cancel, { toolCallId }).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const search = host.callKernel(DeclaredSearchMethods.run, {
      toolCallId,
      query,
    }) as Promise<SearchProviderOutcome | null>;
    return (await Promise.race([search, stopped.promise])) ?? { notes: [] };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    if (error instanceof RpcFailure && error.code === "aborted") throw error;
    return { notes: ["workspace search providers unavailable"] };
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
