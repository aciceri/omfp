/** One transcript row: a message with its blocks (text, thinking, images, tool cards, records) or a notice row. */

import {
  Badge,
  Button,
  Code,
  Disclosure,
  ExitCode,
  Icon,
  Markdown,
  type MarkdownImageProps,
  Message,
  StreamCaret,
  Thinking,
  ToolCard,
  type ToolStatus,
} from "omfp/kit";
import type {
  MessageBlock as Block,
  MessageView,
  NoticeRow,
  MessageRole as Role,
  TranscriptStep as Step,
  SystemRow,
  Turn,
} from "omfp/sdk";
import {
  type ToolCard as Card,
  expandedByDefault,
  formatDuration,
  jobProgressLabel,
  lastOutputLine,
  loopbackCallback,
  markdownChunks,
  runningJobProgress,
  strings,
  ThreadLink,
  useFileUrl,
  useOpenFile,
  useThreadSummary,
  useTickingClock,
  useUrlActions,
} from "omfp/sdk";
import { memo, type ReactNode, useCallback } from "react";
import { ActivityStrip, outcomeOf, thinkingLabel } from "./activity.tsx";
import { useImageViewer } from "./image-viewer.tsx";
import { useExpanded, useObserved, useObservedElapsed, useOpenCards } from "./state.ts";
import { fileTarget, ToolBody, ToolImages, ToolSubject } from "./tool-cards.tsx";

const text = strings.chat;

/** One message of thread `threadId`: name line, blocks, error (UI-171). One that `continues` its turn has no name line
 * (UI-470). `cardKey` prefixes the keys of its collapsible blocks. While it streams, a block caret follows the last
 * character (UI-147). `actions` act on the message (fork from here, UI-660). `turn`: where the message stands in its
 * thread's conversation, which decides whether its cards stay open (UI-922). */
export function MessageRow({
  threadId,
  cardKey,
  view,
  streaming,
  continues,
  turn = "past",
  sending = false,
  actions,
}: {
  threadId: string;
  cardKey: string;
  view: MessageView;
  streaming: boolean;
  continues: boolean;
  turn?: Turn;
  /** Sent from this window and not accepted yet (UI-1979). */
  sending?: boolean;
  actions?: ReactNode;
}) {
  const name = (
    <>
      {view.label}
      {view.steering && (
        <span className="omfp-message__tag" data-testid="steering-mark">
          {text.steeringMark}
        </span>
      )}
      {sending && (
        <span className="omfp-message__tag" data-testid="sending-mark">
          {text.composer.sending(1)}
        </span>
      )}
    </>
  );
  const blocks = view.blocks.map((block, index) => (
    <BlockView
      // Blocks only grow at the end while streaming, so the index is a stable key.
      // biome-ignore lint/suspicious/noArrayIndexKey: see above
      key={index}
      threadId={threadId}
      rowKey={cardKey}
      cardKey={blockCardKey(cardKey, block, index)}
      role={view.role}
      block={block}
      streaming={streaming}
      last={index === view.blocks.length - 1}
      turn={turn}
    />
  ));
  const error = view.error === undefined ? undefined : <span data-testid="message-error">{view.error}</span>;
  // Text trails its own caret (UI-147), and a strip's live square stands for one (UI-2130).
  const last = view.blocks.at(-1)?.type;
  const caret = streaming && last !== "text" && last !== "steps" ? <StreamCaret /> : null;
  const common = {
    className: "omfp-message",
    "data-testid": "message",
    "data-role": view.role,
    "data-streaming": streaming,
    "data-continues": continues,
    "aria-busy": streaming,
  };
  if (view.role === "record") {
    return (
      <article {...common}>
        <div className="omfp-msg__name">{name}</div>
        {blocks}
        {error !== undefined && <p className="omfp-msg__error">{error}</p>}
      </article>
    );
  }
  return (
    <Message
      {...common}
      author={view.role}
      name={name}
      continues={continues}
      error={error}
      note={
        view.interrupted === true ? (
          <span data-testid="message-interrupted">{text.interruptedReply}</span>
        ) : view.recovered === true ? (
          <span data-testid="message-recovered">{text.overflowRecovered}</span>
        ) : undefined
      }
      {...(actions === undefined ? {} : { actions })}
    >
      {blocks}
      {caret}
    </Message>
  );
}

/** The key of the collapsible block at `index` of the message `cardKey`: a thinking block's own key when it has one
 * (UI-694), a tool card's by its call, a read group's by its first call (UI-765), else its position. */
export function blockCardKey(cardKey: string, block: Block, index: number): string {
  switch (block.type) {
    case "thinking":
      return block.key ?? `${cardKey}/${index}`;
    case "tool":
      return toolCardKey(cardKey, block.card.toolCallId, `${cardKey}/${index}`);
    case "readGroup":
      return `${cardKey}/reads/${block.cards[0]?.toolCallId ?? index}`;
    case "omfpGroup":
      return `${cardKey}/omfp/${block.cards[0]?.toolCallId ?? index}`;
    default:
      return `${cardKey}/${index}`;
  }
}

/**
 * The key of what the square at `index` of a strip opens (UI-2131), the strip's block being `blockKey`: by its call or
 * its thinking, so it stays open when the strip joins the one before it. Apart from the key of the same card with the
 * I/O shown, whose disclosure starts from other defaults (UI-052).
 */
export function stepKey(threadId: string, blockKey: string, step: Step, index: number): string {
  const own = step.type === "tool" ? step.card.toolCallId : (step.key ?? "");
  return own === "" ? `${blockKey}/step/${index}` : `${threadId}/step/${own}`;
}

/**
 * The key of the card of call `toolCallId` in the message `rowKey`, `fallback` for a call without an id: the same
 * whether the card stands alone or a read group shows it (UI-765), so a read keeps its disclosure when it joins one.
 */
function toolCardKey(rowKey: string, toolCallId: string, fallback: string): string {
  return toolCallId === "" ? fallback : `${rowKey}/call/${toolCallId}`;
}

/** One block; renders again only when the block changes (the view model keeps unchanged blocks, UI-191), so a
 * streaming delta renders the growing block only. */
const BlockView = memo(function BlockView({
  threadId,
  rowKey,
  cardKey,
  role,
  block,
  streaming,
  last,
  turn,
}: {
  threadId: string;
  /** The message's key, which its tool cards' keys start with. */
  rowKey: string;
  cardKey: string;
  role: Role;
  block: Block;
  streaming: boolean;
  /** The message's last block: a streaming text then trails the caret (UI-147). */
  last: boolean;
  turn: Turn;
}) {
  const openFile = useOpenFile();
  // Paths in the assistant's text open the file (UI-116); links to a thread select it (UI-045).
  const openPath = useCallback(
    (reference: { path: string; line: number | undefined }) => openFile(reference.path, { line: reference.line }),
    [openFile],
  );
  switch (block.type) {
    case "text":
      if (role !== "assistant") {
        return (
          <div className="omfp-message__plain omfp-prose" data-testid="plain-text">
            {block.text}
          </div>
        );
      }
      return streaming ? (
        <StreamingMarkdown text={block.text} trail={last} onOpenPath={openPath} />
      ) : (
        <Markdown
          text={block.text}
          data-testid="markdown"
          onOpenPath={openPath}
          image={FileImage}
          absoluteImages
          threadLink={ThreadLink}
        />
      );
    case "thinking":
      return <ThinkingBlock cardKey={cardKey} text={block.text} live={streaming && last} />;
    case "image":
      return <MessageImage src={block.src} />;
    case "tool":
      return <ToolCardView threadId={threadId} cardKey={cardKey} card={block.card} turn={turn} />;
    case "readGroup":
      return <ReadGroupView threadId={threadId} rowKey={rowKey} cardKey={cardKey} group={block} />;
    case "omfpGroup":
      return <OmfpCalls threadId={threadId} rowKey={rowKey} cardKey={cardKey} group={block} />;
    case "activity":
      return <Receipts key={block.cards[0]?.toolCallId} cards={block.cards} />;
    case "steps":
      return <Steps threadId={threadId} cardKey={cardKey} steps={block.steps} live={streaming && last} />;
    case "record":
      return <RecordBlock cardKey={cardKey} summary={block.summary} json={block.json} />;
  }
});

/** A message's image (UI-475), a button opening it at full size, zoomable (UI-476). */
function MessageImage({ src }: { src: string }): ReactNode {
  const viewer = useImageViewer();
  return (
    <>
      <Button
        variant="quiet"
        className="omfp-message__open"
        aria-label={text.openAttachedImage}
        onPress={() =>
          viewer.open({ src, alt: text.attachedImage, title: text.attachedImage, testId: "message-image-dialog" })
        }
        data-testid="message-image-open"
      >
        <img className="omfp-message__image" data-testid="message-image" src={src} alt={text.attachedImage} />
      </Button>
      {viewer.dialog}
    </>
  );
}

/** An image of the reply's Markdown whose source is a file path (UI-572): loaded from the raw-file URL of the window's
 * workspace, its alt text until that URL is known. */
function FileImage({ path, alt, title }: MarkdownImageProps): ReactNode {
  const url = useFileUrl(path);
  return url === undefined ? (
    <span data-testid="markdown-image-alt">{alt}</span>
  ) : (
    <img src={url} alt={alt} title={title} />
  );
}

/** A Markdown chunk, parsed again only when its text changes. */
const MarkdownChunk = memo(Markdown);

/** Streaming Markdown in top-level chunks (UI-191): a delta parses the chunk it grows, not the whole reply. With
 * `trail`, the stream caret follows its last character (UI-147). Links to a thread select it (UI-045). */
function StreamingMarkdown({
  text: markdown,
  trail,
  onOpenPath,
}: {
  text: string;
  trail: boolean;
  onOpenPath: (reference: { path: string; line: number | undefined }) => void;
}) {
  // What every chunk renders with: the same values each time, so an unchanged chunk keeps its render (memo).
  const props = { onOpenPath, image: FileImage, absoluteImages: true, threadLink: ThreadLink };
  return (
    <div className={trail ? "omfp-markdown-stream omfp-caret-trail" : "omfp-markdown-stream"} data-testid="markdown">
      {markdownChunks(markdown).map((chunk, index) => (
        // Chunks only change or grow at the end while streaming, so the index is a stable key.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <MarkdownChunk key={index} text={chunk} {...props} />
      ))}
    </div>
  );
}

/** Native calls recorded with their outcome alone (UI-1989). */
function Receipts({ cards }: { cards: readonly Card[] }) {
  const failed = cards.filter((card) => card.status === "failed").length;
  return (
    <ActivityStrip
      steps={cards.map((card) => ({ type: "tool", card }))}
      label={text.tool.activityTools(cards.length, failed)}
    />
  );
}

/** An agent's work as one strip of squares (UI-2130), and under it the steps the user opened from it (UI-2131), each
 * closing from its own head or its square. */
function Steps({
  threadId,
  cardKey,
  steps,
  live,
}: {
  threadId: string;
  cardKey: string;
  steps: readonly Step[];
  live: boolean;
}) {
  const [isOpen, toggle] = useOpenCards();
  const outcomes = steps.map((step) => (step.type === "tool" ? outcomeOf(step.card.status) : "completed"));
  const running = outcomes.filter((outcome) => outcome === "running").length;
  const thinking = live && steps.at(-1)?.type === "thinking" ? 1 : 0;
  // An opened card counts its elapsed time from when its square first showed (UI-695).
  useObserved(
    steps.flatMap((step, index) =>
      step.type === "tool" && outcomes[index] === "running" ? [`tool/${step.card.toolCallId}`] : [],
    ),
  );
  return (
    <div className="omfp-steps" data-testid="steps">
      <ActivityStrip
        steps={steps}
        label={text.tool.steps(
          steps.length,
          outcomes.filter((outcome) => outcome === "failed").length,
          running + thinking,
        )}
        live={live}
        onOpen={(index) => {
          const step = steps[index];
          if (step !== undefined) toggle(stepKey(threadId, cardKey, step, index));
        }}
      />
      {steps.map((step, index) => {
        const key = stepKey(threadId, cardKey, step, index);
        if (!isOpen(key)) return null;
        return step.type === "tool" ? (
          <ToolCardView key={key} threadId={threadId} cardKey={key} card={step.card} />
        ) : (
          <ThinkingBlock key={key} cardKey={key} text={step.text} live={live && index === steps.length - 1} />
        );
      })}
    </div>
  );
}

/** Thinking stays collapsed unless the user chose otherwise; only the expanded body renders Markdown (UI-041). */
function ThinkingBlock({ cardKey, text: thinking, live }: { cardKey: string; text: string; live: boolean }) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  return (
    <Thinking
      data-testid="thinking"
      data-live={live ? "true" : undefined}
      label={thinkingLabel(thinking, live)}
      expanded={expanded}
      onExpandedChange={setExpanded}
    >
      <Markdown text={thinking} />
    </Thinking>
  );
}

function RecordBlock({ cardKey, summary, json }: { cardKey: string; summary: string; json: string }) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  return (
    <div data-testid="record" data-expanded={expanded}>
      <Disclosure title={summary} expanded={expanded} onExpandedChange={setExpanded} level={2}>
        <Code code={json} block data-testid="record-json" />
      </Disclosure>
    </div>
  );
}

/** The status mark of a call (UI-163): composing, pending and running calls spin. */
function markStatus(status: Card["status"]): ToolStatus {
  switch (status) {
    case "succeeded":
      return "done";
    case "failed":
    case "interrupted":
      return status;
    default:
      return "running";
  }
}

/** A tool card of thread `threadId` (UI-050, UI-163): collapsible, failed cards distinct and expanded by default
 * (UI-052); tools with a recorded shape show their specialized body, others the fallback's arguments and result. The
 * result's images show under it, open or not (UI-473). In a read group (`grouped`) a read's head adds its path's
 * selector (UI-765). An `omfp_card` call's card stays open while `turn` allows it (UI-922). The calls the tool made
 * itself follow its body as cards of their own, collapsed to one row (`nested`) until opened (UI-1162). */
export function ToolCardView({
  threadId,
  cardKey,
  card,
  grouped = false,
  turn = "past",
  nested = false,
}: {
  threadId: string;
  cardKey: string;
  card: Card;
  grouped?: boolean;
  turn?: Turn;
  nested?: boolean;
}) {
  const [expanded, setExpanded] = useExpanded(cardKey, !nested && expandedByDefault(card, turn));
  // `:open` on the focused card opens its file (UI-116).
  const target = fileTarget(card);
  const exitCode = card.view.kind === "bash" ? card.view.exitCode : undefined;
  const selector = grouped && card.view.kind === "read" ? card.view.selector : undefined;
  return (
    <div
      data-omfp-path={target?.path}
      data-omfp-line={target?.open.line}
      data-omfp-diff={target?.open.diff === true ? "" : undefined}
      data-testid="tool-card"
      data-tool={card.name}
      data-call={card.toolCallId}
      data-view={card.view.kind}
      data-status={card.status}
    >
      <ToolCard
        aria-label={text.tool.label(card.name)}
        status={markStatus(card.status)}
        name={card.name}
        headTestId="toggle"
        expanded={expanded}
        onExpandedChange={setExpanded}
        arg={
          <>
            {selector === undefined ? (
              <ToolSubject card={card} />
            ) : (
              <span className="omfp-tool-card__target">
                <ToolSubject card={card} />
                <span className="omfp-tool-card__selector" data-testid="tool-selector">
                  :{selector}
                </span>
              </span>
            )}
            <span className="omfp-tool-card__summary" data-testid="tool-summary">
              {card.summary}
            </span>
          </>
        }
        meta={<ToolMeta threadId={threadId} card={card} exitCode={exitCode} />}
      >
        <ToolBody threadId={threadId} card={card} />
        {card.nested.length > 0 && (
          <ul
            className="omfp-tool-card__nested"
            aria-label={text.tool.nestedCalls(card.nested.length)}
            data-testid="nested-calls"
          >
            {card.nested.map((call) => (
              <li key={call.toolCallId}>
                <ToolCardView threadId={threadId} cardKey={`${cardKey}/${call.toolCallId}`} card={call} nested />
              </li>
            ))}
          </ul>
        )}
      </ToolCard>
      {card.images.length > 0 && <ToolImages card={card} />}
    </div>
  );
}

/** Count completed calls, never infer edits or tool arguments from a native receipt (UI-1796). */
function OmfpCalls({
  threadId,
  rowKey,
  cardKey,
  group,
}: {
  readonly threadId: string;
  readonly rowKey: string;
  readonly cardKey: string;
  readonly group: Extract<Block, { type: "omfpGroup" }>;
}) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  const label = text.tool.calls(group.cards.length, text.tool.channels[group.source]);
  return (
    <ToolCard
      name="OMFP"
      arg={label}
      meta={<Icon name={expanded ? "chevron-down" : "chevron-right"} />}
      aria-label={`OMFP · ${label}`}
      status="done"
      expanded={expanded}
      onExpandedChange={setExpanded}
      headTestId="omfp-calls-toggle"
    >
      <ul className="omfp-calls__list">
        {expanded &&
          group.cards.map((card, index) => (
            <li key={card.toolCallId}>
              <ToolCardView
                threadId={threadId}
                cardKey={toolCardKey(rowKey, card.toolCallId, `${cardKey}/${index}`)}
                card={card}
              />
            </li>
          ))}
      </ul>
    </ToolCard>
  );
}

/**
 * Consecutive `read` calls as one card (UI-765): `read N files` with the run's state mark (running while any read
 * runs, else failed when any failed), collapsed by default; open, the reads in call order, each its own read card
 * (status mark, path and selector opening the file at its line, UI-116) that opens to its output, under the key it
 * has alone in the message `rowKey`. A failed read and a read's images stay shown under the collapsed group, and its
 * live reads are observed while it is collapsed (UI-695).
 */
export function ReadGroupView({
  threadId,
  rowKey,
  cardKey,
  group,
}: {
  threadId: string;
  rowKey: string;
  cardKey: string;
  group: Extract<Block, { type: "readGroup" }>;
}) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  const count = group.cards.length;
  const readKey = (card: Card, index: number) => toolCardKey(rowKey, card.toolCallId, `${cardKey}/${index}`);
  const failed = group.cards.flatMap((card, index) => (card.status === "failed" ? [{ card, index }] : []));
  const images = group.cards.filter((card) => card.status !== "failed" && card.images.length > 0);
  // A read's card counts its elapsed time from when it was first observed (`ToolMeta`'s key), even if not shown yet.
  useObserved(
    group.cards.flatMap((card) =>
      card.status === "composing" || card.status === "pending" || card.status === "running"
        ? [`tool/${card.toolCallId}`]
        : [],
    ),
  );
  return (
    <div className="omfp-read-group" data-testid="read-group" data-status={group.status} data-count={count}>
      <ToolCard
        aria-label={text.tool.readGroup(count)}
        status={markStatus(group.status)}
        name="read"
        headTestId="read-group-toggle"
        expanded={expanded}
        onExpandedChange={setExpanded}
        arg={
          <span className="omfp-tool-card__summary" data-testid="read-group-count">
            {text.tool.readGroupFiles(count)}
          </span>
        }
        meta={<ReadGroupMeta cardKey={cardKey} group={group} />}
      >
        <ul className="omfp-read-group__reads" data-testid="read-group-reads">
          {group.cards.map((card, index) => (
            <li key={card.toolCallId}>
              <ToolCardView threadId={threadId} cardKey={readKey(card, index)} card={card} grouped />
            </li>
          ))}
        </ul>
      </ToolCard>
      {!expanded && (failed.length > 0 || images.length > 0) && (
        <div className="omfp-read-group__shown" data-testid="read-group-shown">
          {failed.map(({ card, index }) => (
            <ToolCardView
              key={card.toolCallId}
              threadId={threadId}
              cardKey={readKey(card, index)}
              card={card}
              grouped
            />
          ))}
          {images.map((card) => (
            <ToolImages key={card.toolCallId} card={card} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A read group's head metadata: its state for assistive technology and its live or settled duration (UI-695). */
function ReadGroupMeta({
  cardKey,
  group,
}: {
  cardKey: string;
  group: Extract<Block, { type: "readGroup" }>;
}): ReactNode {
  const observed = useObservedElapsed(`tool/${cardKey}`, group.status === "running");
  const settled = group.cards.map((card) => card.durationMs ?? 0);
  const duration =
    group.status === "running" || group.cards.every((card) => card.durationMs === undefined)
      ? observed
      : Math.max(...settled);
  return (
    <>
      <span className="omfp-visually-hidden" data-testid="read-group-status">
        {text.tool.status[group.status]}
      </span>
      {duration !== undefined && <span data-testid="read-group-duration">{formatDuration(duration)}</span>}
    </>
  );
}

/** Right-aligned metadata of a card's head: status, background job, live or settled duration, and exit code. */
function ToolMeta({
  threadId,
  card,
  exitCode,
}: {
  threadId: string;
  card: Card;
  exitCode: number | undefined;
}): ReactNode {
  const job = card.view.kind === "bash" ? card.view.background : undefined;
  const active = card.status === "composing" || card.status === "pending" || card.status === "running";
  const observedDuration = useObservedElapsed(`tool/${card.toolCallId}`, active);
  const duration = card.durationMs ?? observedDuration;
  const lastLine =
    job?.state === "running" && card.view.kind === "bash" ? lastOutputLine(card.view.output ?? "") : undefined;
  return (
    <>
      {/* An interrupted call says so, as an interrupted reply does (UI-1060); the other states show in the mark. */}
      <span className={card.status === "interrupted" ? undefined : "omfp-visually-hidden"} data-testid="tool-status">
        {text.tool.status[card.status]}
      </span>
      {lastLine !== undefined && lastLine !== "" && (
        <span className="omfp-tool-card__last-line" data-testid="tool-last-line" title={lastLine}>
          {lastLine}
        </span>
      )}
      {job !== undefined && <ToolBackground threadId={threadId} job={job} />}
      {duration !== undefined && <span data-testid="tool-duration">{formatDuration(duration)}</span>}
      {exitCode !== undefined && <ExitCode code={exitCode} data-testid="tool-exit" />}
    </>
  );
}

type ToolBackgroundJob = NonNullable<Extract<Card["view"], { kind: "bash" }>["background"]>;

/** The tool event knows the job id and output; the owning summary carries its progress (UI-1258). */
function ToolBackground({ threadId, job }: { threadId: string; job: ToolBackgroundJob }): ReactNode {
  const summary = useThreadSummary(job.state === "running" ? threadId : undefined);
  const progress = runningJobProgress(summary?.agentJobs, job.jobId);
  const now = useTickingClock(progress?.etaAt);
  const label = jobProgressLabel(progress, now);
  const command = text.tool.backgroundCommand(job.jobId);
  const title = progress?.note === undefined ? command : `${command}\n${progress.note}`;
  return (
    <>
      <Badge
        tone={job.state === "completed" ? "success" : job.state === "running" ? "primary" : "default"}
        data-testid="tool-background"
        data-state={job.state}
        title={title}
      >
        {text.tool.background[job.state]}
      </Badge>
      {label !== undefined && (
        <span className="omfp-job-progress" data-testid="tool-job-progress" title={title}>
          {label}
        </span>
      )}
    </>
  );
}

/** An inline notice row (UI-043); unknown frames expand to their JSON, a compaction to its summary (UI-1244). A
 * command's output and an `open_url` request are cards (UI-345). */
export function NoticeRowView({ cardKey, row }: { cardKey: string; row: NoticeRow }) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  if (row.kind === "command" || row.kind === "open-url") {
    return <CommandOutputCard row={row} />;
  }
  return (
    <div className="omfp-notice" data-testid="notice" data-kind={row.kind} data-level={row.level}>
      <span>{row.text}</span>
      {row.json !== undefined && (
        <Disclosure title={text.details} expanded={expanded} onExpandedChange={setExpanded} level={2}>
          <Code code={row.json} block data-testid="notice-json" />
        </Disclosure>
      )}
      {row.summary !== undefined && (
        <Disclosure title={text.notice.compactionSummary} expanded={expanded} onExpandedChange={setExpanded} level={2}>
          <div data-testid="notice-summary">
            <Markdown text={row.summary} />
          </div>
        </Disclosure>
      )}
    </div>
  );
}

/**
 * The output of a local slash command (`/dirs`, `/mcp reauth …`) or omp's `open_url` request as a compact card
 * (UI-345): the text as omp wrote it, then each URL omp opened on the daemon's host, selectable with Open and Copy,
 * and where an OAuth sign-in returns to (UI-347): for a loopback callback, that its address goes into pi's prompt.
 */
function CommandOutputCard({ row }: { row: NoticeRow }): ReactNode {
  const urls = useUrlActions();
  const loopback = row.urls.some((url) => loopbackCallback(url) !== undefined);
  return (
    <section
      className="omfp-notice omfp-command"
      data-testid="command-output"
      data-kind={row.kind}
      data-level={row.level}
      aria-label={text.notice.commandOutput}
    >
      <pre className="omfp-command__text" data-testid="command-output-text">
        {row.text}
      </pre>
      {row.urls.map((url) => (
        <div key={url} className="omfp-command__url" data-testid="opened-url" data-url={url}>
          <span>{text.notice.openedUrl}</span>
          <code className="omfp-command__url-text">{url}</code>
          <Button
            size="sm"
            variant="quiet"
            icon={<Icon name="link-2" />}
            aria-label={text.notice.openUrlLabel(url)}
            onPress={() => urls.open(url)}
            data-testid="opened-url-open"
          >
            {text.notice.openUrlAction}
          </Button>
          <Button
            size="sm"
            variant="quiet"
            icon={<Icon name="copy" />}
            aria-label={text.notice.copyUrlLabel(url)}
            onPress={() => urls.copy(url)}
            data-testid="opened-url-copy"
          >
            {text.notice.copyUrlAction}
          </Button>
        </div>
      ))}
      {row.urls.length > 0 && (
        <p data-testid="loopback-note">{loopback ? text.notice.pasteNote : text.notice.loopbackNote}</p>
      )}
    </section>
  );
}

/** omp's own bookkeeping (UI-043): one muted `system` row, expandable to the whole text when there is more. */
export function SystemRowView({ cardKey, row }: { cardKey: string; row: SystemRow }) {
  const [expanded, setExpanded] = useExpanded(cardKey, false);
  const summary = (
    <span className="omfp-system__summary" data-testid="system-summary" title={row.summary}>
      {row.summary}
    </span>
  );
  return (
    <div className="omfp-system" data-testid="system-record" data-expanded={expanded}>
      <span className="omfp-system__label" data-testid="system-label">
        {text.system}
      </span>
      {row.text === undefined ? (
        summary
      ) : (
        <Disclosure title={summary} expanded={expanded} onExpandedChange={setExpanded} level={2}>
          <div className="omfp-system__text" data-testid="system-text">
            {row.text}
          </div>
        </Disclosure>
      )}
    </div>
  );
}
