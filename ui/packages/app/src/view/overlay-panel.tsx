/** UI-1791. Saved panels display workspace data. Neither links nor markup run here. */
import type { OverlayPanel } from "@omfp/protocol";
import { useId } from "react";

export function SavedPanel({ panel }: { readonly panel: OverlayPanel }) {
  const title = useId();
  const occurrences = new Map<string, number>();
  const nextKey = (name: string) => {
    const position = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, position);
    return `${position}/${name}`;
  };
  return (
    <article className="omfp-saved-panel" aria-labelledby={title}>
      <h3 id={title}>{panel.title}</h3>
      {panel.subtitle && <p>{panel.subtitle}</p>}
      <dl>
        {panel.rows.map(({ label, value, tone }) => (
          <div key={nextKey(label)} data-tone={tone}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
