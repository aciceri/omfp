/**
 * The default view's empty side panel (UI-1000, UI-1767). A saved binding takes precedence over a draft.
 * Tool access is independent of permission mode. Reading the index here never starts the thread.
 */

import { EmptyState } from "omfp/kit";
import {
  DRAFT_THREAD,
  SELECTED_THREAD,
  strings,
  useSupports,
  useThreadSummary,
  useWindowState,
  type WidgetProps,
} from "omfp/sdk";
import type { ReactNode } from "react";

const text = strings.shell.canvas;

export function CanvasWidget(_props: WidgetProps): ReactNode {
  const [selected] = useWindowState(SELECTED_THREAD);
  const [draft] = useWindowState(DRAFT_THREAD);
  const summary = useThreadSummary(selected);
  const pi = useSupports("threads.create");
  const profile = selected === undefined ? draft?.harness?.identity : summary?.harness;
  const canEdit = profile ? profile.tools === "omfp" : selected === undefined ? pi : summary !== undefined;
  return (
    <EmptyState icon="panel-right" title={text.title} bare className="omfp-canvas" data-testid="canvas">
      {profile?.tools === "native" && <span className="omfp-canvas__line">{text.native(profile)}</span>}
      <span className="omfp-canvas__line">{canEdit ? text.body : text.install(pi)}</span>
      <span className="omfp-canvas__line">{text.views}</span>
      {canEdit && <span className="omfp-canvas__line">{text.tour}</span>}
    </EmptyState>
  );
}
