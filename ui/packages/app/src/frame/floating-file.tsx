/**
 * Files in a view without a `main` slot (UI-115): a panel floating over the view holding the open files as tabs, like
 * the `main` slot's (selected tab, each tab's own `×`, middle click and Delete, closing selects the neighbour,
 * window-local; UI-365, UI-366). The panel moves by its grip and resizes by its corner (pointer or arrow keys),
 * minimises to its bar, and keeps its place and state in this window. Esc closes the selected file (an Esc the file
 * editor kept for itself does not count). Every file stays mounted, hidden with its effects paused while another tab
 * shows or the panel is minimised, so it shows again as it was, unsaved edits included (UI-401).
 */

import { TabList, Tabs } from "@omfp/kit";
import type { ViewsState } from "@omfp/protocol";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { FLOATING_FILES, useFileTabs } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { closableTabBarHandlers } from "../view/closable-tab.tsx";
import { openedFileTab, renderOpenedPanel, renderOpenedTab } from "../view/opened-tab.tsx";
import { useTabSteps } from "../view/render.tsx";
import type { WidgetRegistry } from "../view/resolve.ts";
import { floatingControls, useFloatingBox } from "./floating-box.tsx";

const text = strings.shell.files;

export interface FloatingFileProps {
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
}

export function FloatingFile(scope: FloatingFileProps): ReactNode {
  const files = useFileTabs(scope.workspaceId);
  const opened = files.tabs.map(openedFileTab);
  const box = useFloatingBox(FLOATING_FILES);
  const { panel, root, style } = box;
  const controls = floatingControls(box, "floating-file", text);
  // `g t` / `g T` from a focused file tab (UI-095): the tab bar sits right in the tabs container.
  const anchor = useRef<HTMLDivElement>(null);
  const ids = opened.map(({ id }) => id);
  const active = files.active !== undefined && ids.includes(files.active) ? files.active : ids[0];
  useTabSteps(anchor, ids, active, files.select);
  if (active === undefined) {
    return null;
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      files.closeTab(active);
    }
  };
  const bar = (tabs: ReactNode) => (
    <div ref={anchor} className="omfp-floating-file__bar" {...closableTabBarHandlers(files.closeTab)}>
      {controls.grip}
      {tabs}
      {controls.minimise}
    </div>
  );
  return (
    <section
      ref={root}
      className="omfp-floating-file"
      aria-label={text.panel(files.tabs.length)}
      data-testid="floating-file"
      data-minimised={panel.minimised ? "" : undefined}
      style={style}
      onKeyDown={onKeyDown}
    >
      <Tabs
        className="omfp-floating-file__tabs"
        selectedKey={active}
        onSelectionChange={(key) => files.select(String(key))}
      >
        {bar(
          <>
            {panel.minimised && <span className="omfp-floating-file__title">{text.panel(files.tabs.length)}</span>}
            {/* Minimised, the tab list stays (it holds the tabs the panels belong to), hidden. */}
            <TabList aria-label={text.tabs} className="omfp-floating-file__list" hidden={panel.minimised}>
              {opened.map((tab) => renderOpenedTab(tab, files.closeTab, "floating-file-tab"))}
            </TabList>
          </>,
        )}
        {opened.map((tab) => renderOpenedPanel(tab, scope, "omfp-floating-file__body", panel.minimised))}
      </Tabs>
      {controls.resize}
    </section>
  );
}
