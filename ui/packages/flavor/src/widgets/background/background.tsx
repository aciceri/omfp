/**
 * `omfp:background` (UI-271..UI-273, UI-641..UI-643): the selected thread's omp background jobs (`job_start`, and
 * `bash` calls that became jobs) with label, state, duration and last line. What runs comes first; of the finished
 * rows the most recent ones stay in sight (a failed one until it is opened), the others collapse under
 * `Finished (N)`, and Clear finished hides them all from this window. A row scrolls the chat to its card, as an
 * `OPEN_BACKGROUND_JOB` request does once its job shows (the left column's background command rows, UI-1072); running
 * jobs, which the RPC cannot kill, are stopped by a steer asking the agent to (it kills them via `proc://`).
 * Subagents are threads of their own, nested under the thread in the left column (AGT-422).
 */

import { Button, Disclosure, EmptyState, Icon, StateMark } from "omfp/kit";
import {
  type BackgroundRow,
  formatDuration,
  OPEN_BACKGROUND_JOB,
  REVEAL_WIDGET,
  SELECTED_THREAD,
  strings,
  useBackground,
  useWindowState,
  type WidgetProps,
} from "omfp/sdk";
import { type ReactNode, useEffect, useEffectEvent } from "react";

const text = strings.shell.background;

export function BackgroundWidget(_props: WidgetProps): ReactNode {
  const [threadId] = useWindowState(SELECTED_THREAD);
  if (threadId === undefined) {
    return <EmptyState icon="inbox" title={text.noThread} data-testid="background-no-thread" />;
  }
  return <Background key={threadId} threadId={threadId} />;
}

/** The state mark of a row. */
function mark(state: BackgroundRow["state"]) {
  switch (state) {
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "idle";
    default:
      return "running";
  }
}

/**
 * Where the transcript the window shows has call `toolCallId`: its tool card, else its square, whose card this opens
 * (UI-2131). A chat in a tab not selected stays mounted, hidden (UI-400), as does one in a kept view (UI-390).
 */
function showCall(toolCallId: string): HTMLElement | undefined {
  const [card, square] = ['[data-testid="tool-card"]', '[role="option"]'].map((part) =>
    [...document.querySelectorAll<HTMLElement>(`${part}[data-call="${CSS.escape(toolCallId)}"]`)].find((element) =>
      element.checkVisibility(),
    ),
  );
  if (card === undefined) square?.click();
  return card ?? square;
}

function Background({ threadId }: { threadId: string }): ReactNode {
  const { rows, sections, stop, clearFinished, opened } = useBackground(threadId);
  const [, reveal] = useWindowState(REVEAL_WIDGET);
  const [request, setRequest] = useWindowState(OPEN_BACKGROUND_JOB);
  const showJob = (row: BackgroundRow) => {
    const scroll = () => {
      const call = showCall(row.toolCallId);
      call?.scrollIntoView?.({ block: "center" });
      return call !== undefined;
    };
    if (!scroll()) {
      // The chat may sit in a tab not shown: show it, then scroll once it rendered.
      reveal({ reference: "omfp:chat", nonce: Date.now() });
      requestAnimationFrame(scroll);
    }
  };
  const press = (row: BackgroundRow) => {
    opened(row);
    showJob(row);
  };
  // A background command's row of the left column (UI-1072): opened once the thread's transcript holds its job.
  const requested = request?.threadId === threadId ? rows.find((row) => row.id === request.jobId) : undefined;
  const pressRequested = useEffectEvent(() => {
    if (requested !== undefined) {
      setRequest(undefined);
      press(requested);
    }
  });
  const found = requested !== undefined;
  useEffect(() => {
    if (found) {
      pressRequested();
    }
  }, [found]);
  const list = (rows: readonly BackgroundRow[], testId: string) => (
    <ul className="omfp-background__list" data-testid={testId}>
      {rows.map((row) => (
        <Row key={row.id} row={row} onPress={() => press(row)} stop={stop} />
      ))}
    </ul>
  );
  const finished = sections.recent.length + sections.older.length;
  return (
    <section className="omfp-background" data-testid="background" aria-label={text.label}>
      {sections.running.length === 0 && finished === 0 ? (
        <EmptyState icon="inbox" title={text.none} data-testid="background-none">
          {text.noneHint}
        </EmptyState>
      ) : (
        <>
          {sections.running.length > 0 && list(sections.running, "background-running")}
          {finished > 0 && (
            <div className="omfp-background__finished-head">
              <span>{text.finished}</span>
              <Button
                size="sm"
                variant="quiet"
                icon={<Icon name="x" />}
                onPress={clearFinished}
                data-testid="background-clear"
              >
                {text.clearFinished}
              </Button>
            </div>
          )}
          {sections.recent.length > 0 && list(sections.recent, "background-recent")}
          {sections.older.length > 0 && (
            <Disclosure title={text.older(sections.older.length)} level={3} toggleTestId="background-older-toggle">
              {list(sections.older, "background-older")}
            </Disclosure>
          )}
        </>
      )}
    </section>
  );
}

interface RowProps {
  readonly row: BackgroundRow;
  readonly onPress: () => void;
  readonly stop: (jobId: string) => void;
}

function Row({ row, onPress, stop }: RowProps): ReactNode {
  const title = row.progressNote === undefined ? row.label : `${row.label}\n${row.progressNote}`;
  return (
    <li className="omfp-background__item">
      <div className="omfp-background__head">
        <button
          type="button"
          className="omfp-background__row omfp-focus-item"
          data-testid="background-row"
          data-id={row.id}
          data-status={row.state}
          aria-label={text.showJob(row.id)}
          aria-description={row.progressNote}
          title={row.progressNote === undefined ? undefined : title}
          onClick={onPress}
        >
          <StateMark state={mark(row.state)} />
          <span className="omfp-background__name">{row.id}</span>
          <span className="omfp-background__status" data-testid="background-state">
            {row.stopRequested ? text.stopRequested : text.state[row.state]}
          </span>
          <span className="omfp-background__meta omfp-background__timing">
            <span data-testid="background-duration">
              {row.durationMs === undefined ? "" : formatDuration(row.durationMs)}
            </span>
            {row.progressLabel !== undefined && (
              <span className="omfp-job-progress" data-testid="background-progress">
                {row.progressLabel}
              </span>
            )}
          </span>
          <span className="omfp-background__task" data-testid="background-label" title={title}>
            {row.label}
          </span>
          {row.lastLine !== undefined && (
            <span className="omfp-background__activity" data-testid="background-last-line" title={row.lastLine}>
              {row.lastLine}
            </span>
          )}
        </button>
        {row.state === "running" && !row.stopRequested && (
          <Button size="sm" onPress={() => stop(row.id)} data-testid="background-stop">
            {text.stop}
          </Button>
        )}
      </div>
    </li>
  );
}
