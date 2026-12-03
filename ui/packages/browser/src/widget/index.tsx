/**
 * The `browser` widget of `@omfp/browser`: the tabs of the workspace's browser, live (`browser.tabs`, polled while
 * shown), each with its title, address, the agent's last action and its latest screenshot.
 */

import { Card, EmptyState } from "omfp/kit";
import { useCall, useWidget } from "omfp/sdk";
import { useEffect } from "react";
import type { TabInfo } from "./tab.ts";

/** How often the tabs are read again. */
const POLL_MS = 1_500;

export default function BrowserTabs() {
  const { workspaceId } = useWidget();
  const { data, error, refresh } = useCall(
    "workspace.call",
    workspaceId === undefined ? null : { workspaceId, method: "browser.tabs", params: {} },
  );
  useEffect(() => {
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  const tabs = (data as { tabs: TabInfo[] } | undefined)?.tabs;
  if (tabs === undefined) {
    return error === undefined ? null : <EmptyState icon="circle-alert" title="The browser cannot be read" />;
  }
  if (tabs.length === 0) {
    return (
      <EmptyState icon="globe" title="No browser tab">
        The tabs the agents open with the browser tool show here.
      </EmptyState>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", padding: "0.5rem", overflow: "auto" }}>
      {tabs.map((tab) => (
        <Card key={tab.id} title={`${tab.current ? "● " : ""}${tab.title || "Untitled"}`} data-testid={`tab-${tab.id}`}>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.25rem" }}>
            <a href={tab.url} target="_blank" rel="noreferrer" style={{ overflowWrap: "anywhere" }}>
              {tab.url}
            </a>
            {tab.lastAction === "" ? null : <code style={{ overflowWrap: "anywhere" }}>{tab.lastAction}</code>}
            {tab.screenshot === null ? null : (
              <img src={tab.screenshot} alt={`Latest screenshot of tab ${tab.id}`} style={{ maxWidth: "100%" }} />
            )}
          </div>
        </Card>
      ))}
    </div>
  );
}
