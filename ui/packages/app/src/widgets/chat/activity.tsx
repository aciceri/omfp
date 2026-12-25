/** Native tools with a success receipt but no payload. One tab stop per strip (UI-1797..UI-1799). */
import { Tooltip, TooltipTrigger } from "omfp/kit";
import { formatDuration, strings, type ToolCard } from "omfp/sdk";
import { type CSSProperties, type KeyboardEvent, memo, useId, useRef, useState } from "react";

const text = strings.chat.tool;

/** FNV-1a on the recorded name, independent of the call ID, order, app restart and theme. */
function ink(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
  // Fold the high bits into the low bits before indexing the eight fixed palette slots.
  return (hash ^ (hash >>> 16)) & 7;
}

function describe(card: ToolCard, index: number, count: number) {
  const ms = card.durationMs;
  return text.completedTool(
    card.name,
    index + 1,
    count,
    ms !== undefined && Number.isFinite(ms) ? formatDuration(ms) : undefined,
  );
}

/** One element per call, even for an hours-long task. The hit area is taller than the ink. */
const Mark = memo(function Mark({
  id,
  card,
  index,
  count,
  active,
  inspect,
}: {
  readonly id: string;
  readonly card: ToolCard;
  readonly index: number;
  readonly count: number;
  readonly active: boolean;
  readonly inspect: (index: number) => void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const label = describe(card, index, count);
  const ms = card.durationMs ?? 0;
  const seconds = Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : 1;
  const style: CSSProperties & { readonly "--omfp-activity-seconds": number } = { "--omfp-activity-seconds": seconds };
  return (
    <>
      <span
        ref={anchor}
        role="option"
        tabIndex={-1}
        id={id}
        aria-label={label}
        aria-selected={active}
        className="omfp-tool-strip__mark"
        data-ink={ink(card.name)}
        style={style}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") inspect(index);
        }}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.parentElement?.focus({ preventScroll: true });
          inspect(index);
        }}
      />
      {active && (
        <TooltipTrigger isOpen>
          <Tooltip triggerRef={anchor} placement="top" className="omfp-tool-strip__tip">
            {label}
          </Tooltip>
        </TooltipTrigger>
      )}
    </>
  );
});

export function ActivityStrip({ cards }: { readonly cards: readonly ToolCard[] }) {
  const id = useId();
  const [selected, inspect] = useState<number | null>(null);
  const card = selected === null ? undefined : cards[selected];
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const from = selected ?? 0;
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = cards.length - 1;
        break;
      case "ArrowLeft":
        next = Math.max(0, from - 1);
        break;
      case "ArrowRight":
        next = Math.min(cards.length - 1, from + 1);
        break;
      case "Escape":
        if (!card) return;
        next = -1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    inspect(next === -1 ? null : next);
    if (next >= 0) event.currentTarget.children.item(next)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return (
    <div
      role="listbox"
      className="omfp-tool-strip omfp-focus-ring"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={text.completedTools(cards.length)}
      aria-activedescendant={card ? `${id}-${selected}` : undefined}
      onKeyDown={navigate}
      onFocus={() => inspect((previous) => previous ?? 0)}
      onBlur={() => inspect(null)}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") inspect(null);
      }}
    >
      {cards.map((entry, i) => (
        <Mark
          key={entry.toolCallId}
          id={`${id}-${i}`}
          card={entry}
          count={cards.length}
          index={i}
          active={selected === i}
          inspect={inspect}
        />
      ))}
    </div>
  );
}
