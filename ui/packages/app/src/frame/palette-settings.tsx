/** UI-1778. Inspect the active overlay without evaluating an argument or a tool call. */
import { Button, Icon, Kbd } from "@omfp/kit";
import { useState } from "react";
import { keyLabel } from "../keymap/keymap.ts";
import { presetOf } from "../sdk/commands.ts";
import { useCall, useHost, useSupports } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import type { PaletteProps } from "./commands-sheet.tsx";

const text = strings.shell.palette;

export function PaletteSettings({ state, workspaceId }: Pick<PaletteProps, "state" | "workspaceId">) {
  const { commands } = useHost();
  const { palette, blocked, invalid } = state;
  const supported = useSupports("palette.edit");
  const call = useCall();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(false);
  const active = new Set(
    commands
      .list()
      .map(presetOf)
      .map((a) => a?.id),
  );
  const undo = async () => {
    if (!workspaceId || !palette?.canUndo || !supported || waiting) return;
    setWaiting(true);
    setError(false);
    try {
      await call("palette.edit", { workspaceId, expected: palette.revision, change: { kind: "undo" } });
    } catch {
      setError(true);
    } finally {
      setWaiting(false);
    }
  };
  return (
    <div className="omfp-palette__settings">
      <h3>{text.customize}</h3>
      {invalid ? (
        <p role="alert">{text.damaged}</p>
      ) : !workspaceId || !supported ? (
        <p>{text.old}</p>
      ) : (
        <>
          {error && <p role="alert">{text.saveError}</p>}
          {palette?.actions.length ? (
            palette.actions.map((a) => {
              const available = active.has(a.id);
              return (
                <div key={a.id} className="omfp-palette__action">
                  <strong>{a.title}</strong>
                  <code>{[a.command, ...(a.args ?? []).map((v) => JSON.stringify(v))].join(" ")}</code>
                  {!available && <span className="omfp-palette__issue">{text.unavailable}</span>}
                  {a.shortcuts?.map((shortcut) => {
                    const issue = blocked.find((b) => b.action.id === a.id && b.shortcut === shortcut);
                    return (
                      <div key={shortcut.mode + shortcut.keys}>
                        <Kbd>{keyLabel(shortcut.keys)}</Kbd> {shortcut.mode}
                        {issue && (
                          <span className="omfp-palette__issue">
                            {" "}
                            · {text.blocked} · {issue.conflict ? text.occupied(issue.conflict.command) : text.moved}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })
          ) : (
            <p>{text.none}</p>
          )}
          {palette?.canUndo && (
            <Button size="sm" isDisabled={waiting} onPress={() => void undo()} icon={<Icon name="undo-2" />}>
              {text.undo}
            </Button>
          )}
          <section>
            <strong>{text.ask}</strong>
            <blockquote>{text.example}</blockquote>
            <p>{text.instructions}</p>
          </section>
        </>
      )}
      <p>{text.hotkeys}</p>
    </div>
  );
}
