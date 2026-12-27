/**
 * The flavor's view switcher (UI-301, UI-1003, UI-1133, UI-1985): tabs on wide windows only when more than one view
 * exists; single views and phones tuck view switching into the command palette (`view.pick`, `#views`).
 */

import { ModeViews } from "omfp/kit";
import { strings, useShellViews } from "omfp/sdk";
import type { ReactNode } from "react";

const text = strings.shell.frame;

export default function ViewsWidget(): ReactNode {
  const controls = useShellViews();
  if (controls === undefined || !controls.visible || controls.views.length <= 1) return null;
  const { views, current, onSelect, phone } = controls;
  if (phone) return null;
  return (
    <ModeViews label={text.viewTabs} data-testid="mode-views" views={views} current={current} onSelect={onSelect} />
  );
}
