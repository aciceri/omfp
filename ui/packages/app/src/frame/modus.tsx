/**
 * Switching the window's modus (UI-1880, UI-1881): one command per declared modus and one back to the general window,
 * `modus.<id>` (`:modus-<id>`), in the command palette and for agents, scripts and jobs through `windows.run`. Nothing
 * else of the window mentions them, and without a declared modus there is no command at all.
 */

import type { Modus } from "@omfp/protocol";
import type { ReactNode } from "react";
import { useAnnounce, useCommand, useWindowState } from "../sdk/index.ts";
import { GENERAL, MODUS } from "../sdk/modus.ts";
import { strings } from "../strings/index.ts";

const text = strings.shell.modus;

export function ModusCommands({ modi, active }: { modi: readonly Modus[]; active: string }): ReactNode {
  if (modi.length === 0) return null;
  return (
    <>
      {[{ id: GENERAL, title: text.general, description: text.generalDescription }, ...modi].map((modus) => (
        <ModusCommand
          key={modus.id}
          id={modus.id}
          title={modus.title}
          description={modus.description ?? text.description}
          current={modus.id === active}
        />
      ))}
    </>
  );
}

function ModusCommand({
  id,
  title,
  description,
  current,
}: {
  id: string;
  title: string;
  description: string;
  current: boolean;
}): ReactNode {
  const [, setModus] = useWindowState(MODUS);
  const announce = useAnnounce();
  useCommand({
    id: `modus.${id}`,
    title: current ? text.current(title) : text.switchTo(title),
    description,
    aliases: [`modus-${id}`],
    run: () => {
      setModus(id);
      announce(text.current(title));
    },
  });
  return null;
}
