/** The flavor's phone bar: area navigation and a button opening the window's commands (UI-204, UI-460). */

import { AreaBar, type AreaItem } from "omfp/kit";
import { type ShellArea, strings, usePhoneAreas } from "omfp/sdk";
import type { ReactNode } from "react";

const text = strings.shell.responsive;
const ITEMS: Readonly<Record<ShellArea, AreaItem>> = {
  threads: { id: "threads", label: text.threads, icon: "panel-left" },
  chat: { id: "chat", label: text.chat, icon: "message-square" },
  side: { id: "side", label: text.side, icon: "panel-right" },
};

export default function AreasWidget(): ReactNode {
  const controls = usePhoneAreas();
  if (controls === undefined) return null;
  const { areas, selected, select, openCommands } = controls;
  return (
    <AreaBar
      label={text.areas}
      data-testid="area-bar"
      items={areas.map((area) => ITEMS[area])}
      actions={[{ id: "commands", label: strings.shell.commandsSheet.title, icon: "command", onPress: openCommands }]}
      selected={selected}
      onSelect={(id) => {
        const area = areas.find((area) => area === id);
        if (area !== undefined) select(area);
      }}
    />
  );
}
