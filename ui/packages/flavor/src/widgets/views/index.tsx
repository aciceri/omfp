/** The flavor's view switcher (UI-301, UI-1003, UI-1133): tabs on wide windows, the picker on phones. */

import { ModeViewPick, ModeViews } from "omfp/kit";
import { strings, useShellViews } from "omfp/sdk";
import type { ReactNode } from "react";

const text = strings.shell.frame;

export default function ViewsWidget(): ReactNode {
  const controls = useShellViews();
  if (controls === undefined || !controls.visible || controls.views.length === 0) return null;
  const { views, current, onSelect, phone, openPicker } = controls;
  if (!phone) {
    return (
      <ModeViews label={text.viewTabs} data-testid="mode-views" views={views} current={current} onSelect={onSelect} />
    );
  }
  const view = views.find(({ id }) => id === current);
  const title = view?.title ?? current ?? "";
  return (
    <ModeViewPick
      title={title}
      live={view?.live}
      label={text.pickViewLabel(title)}
      data-testid="mode-view-pick"
      onPress={openPicker}
    />
  );
}
