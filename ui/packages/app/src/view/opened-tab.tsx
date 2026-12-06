/** The shared tab and kept widget pane for files and revealed widgets (UI-115, UI-365, UI-366, UI-373, UI-377,
 * UI-400, UI-401). The main slot and floating panel still own their tab lists, focus, selection and close handlers. */

import { Tab, TabPanel } from "@omfp/kit";
import type { ViewsState } from "@omfp/protocol";
import { type FileTab, fileName, fileTabId } from "../vm/files.ts";
import { ClosableTabLabel } from "./closable-tab.tsx";
import { FILE_WIDGET, fileProps } from "./layout.ts";
import type { WidgetRegistry } from "./resolve.ts";
import { WidgetSlot } from "./slot.tsx";

export interface OpenedTab {
  readonly id: string;
  readonly kind: "file" | "widget";
  readonly title: string;
  readonly tooltip: string;
  readonly reference: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly file: string | undefined;
}

export function openedFileTab(tab: FileTab): OpenedTab {
  return {
    id: fileTabId(tab.path),
    kind: "file",
    title: fileName(tab.path),
    tooltip: tab.path,
    reference: FILE_WIDGET,
    props: fileProps(tab),
    file: tab.path,
  };
}

/** A keyed collection item, rendered directly in the caller's `TabList`. */
export function renderOpenedTab(tab: OpenedTab, onClose: (id: string) => void, testId = `${tab.kind}-tab`) {
  return (
    <Tab key={tab.id} id={tab.id} data-testid={testId} data-tab={tab.id} data-file={tab.file}>
      <ClosableTabLabel id={tab.id} title={tab.title} tooltip={tab.tooltip} kind={tab.kind} onClose={onClose} />
    </Tab>
  );
}

interface OpenedTabScope {
  readonly workspaceId: string | undefined;
  readonly views: ViewsState | undefined;
  readonly registry: WidgetRegistry;
}

export function renderOpenedPanel(tab: OpenedTab, scope: OpenedTabScope, className: string, hidden = false) {
  return (
    <TabPanel key={tab.id} id={tab.id} className={className} keepMounted hidden={hidden}>
      {/* A pane of View mode (UI-095), like the view's laid-out widgets. */}
      <div className="omfp-view__item omfp-focus-inset" tabIndex={-1}>
        <WidgetSlot
          reference={tab.reference}
          props={tab.props}
          path={tab.id}
          workspaceId={scope.workspaceId}
          views={scope.views}
          registry={scope.registry}
        />
      </div>
    </TabPanel>
  );
}
