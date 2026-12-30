/** The allowlisted part of a remote index sent to the sidebar (UI-1726). */
export interface RemoteIndex {
  name: string;
  origin: string;
  online: boolean;
  workspaces: { id: string; name: string }[];
  threads: { id: string; workspaceId: string; title: string; needsAttention: boolean; settled: boolean }[];
}
