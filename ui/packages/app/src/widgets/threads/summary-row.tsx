/**
 * One thread of a workspace section (UI-020): the kit's thread row (UI-169, UI-442) for a thread summary, with its
 * unarchive action, the spawned-by filter (UI-240), a fork's mark naming its source (UI-665) and the tools mark of a
 * thread created with a tool list (UI-1240, UI-1242); a row that drags
 * carries its place in a drag (UI-621, UI-627); a child thread is indented by its depth, and a parent's toggle shows
 * or hides its children and its background commands (UI-1063, UI-1064, UI-1073).
 */
import { Badge, Button, Icon, IconButton, ThreadRow } from "@omfp/kit";
import type { ThreadSummary } from "@omfp/protocol";
import type { MouseEvent, PointerEventHandler, ReactNode } from "react";
import { useClock, useThreadActions, useThreads, useWindowState } from "../../sdk/index.ts";
import { strings } from "../../strings/index.ts";
import { threadJob } from "../../vm/jobs.ts";
import { formatQueueWait, queueBreakdown, queueDepth } from "../../vm/queue.ts";
import { displayTitle, forkLineage, statusLabel, threadMark, threadStatus, threadTools } from "../../vm/threads.ts";
import { relativeAge } from "./age.ts";
import { SPAWNED_BY } from "./keys.ts";
import { useFresh } from "./marks.ts";

const text = strings.shell.threads;

/** A row that drags (UI-621): the press that may start the drag, and its part in the drag in progress. */
export interface RowReorder {
  readonly onPointerDown: PointerEventHandler;
  /** It is the dragged row: dimmed. */
  readonly dragging: boolean;
  /** The dragged thread lands just before it: the drop line on its top. */
  readonly dropBefore: boolean;
}

/** A parent's children and background commands in the column (UI-1064, UI-1073): how many of each, whether they
 * show, and the toggle. */
export interface RowChildren {
  readonly count: number;
  readonly jobs: number;
  readonly expanded: boolean;
  readonly toggle: () => void;
}

export function SummaryRow({
  thread,
  selected,
  unread,
  snippet,
  spawned,
  archived = false,
  depth = 0,
  subthreads,
  reorder,
}: {
  thread: ThreadSummary;
  selected: boolean;
  unread: boolean;
  snippet: string | undefined;
  /** How many threads it spawned, transitively; `undefined` for none (UI-240). */
  spawned: number | undefined;
  archived?: boolean;
  /** How deep it nests under its parents in the column (UI-1063). */
  depth?: number;
  /** Absent: it has no children nor background commands listed. */
  subthreads?: RowChildren;
  /** Absent: the row does not drag (an archived one, a child). */
  reorder?: RowReorder;
}): ReactNode {
  const actions = useThreadActions();
  const clock = useClock();
  const [spawnedBy, setSpawnedBy] = useWindowState(SPAWNED_BY);
  const status = threadStatus(thread);
  const title = displayTitle(thread);
  const fresh = useFresh(status);
  const filtering = spawnedBy === thread.id;
  const lineage = forkLineage(thread, useThreads());
  // A thread created with a tool list carries a small wrench, its tooltip the allowed tools (UI-1240, UI-1242).
  const tools = threadTools(thread);
  // A thread a declared job made says so in its tooltip (UI-746).
  const job = threadJob(thread);
  const queue = thread.queue;
  const queueCount = queue === undefined ? 0 : queueDepth(queue);
  const queueDetail =
    queue !== undefined && queueCount > 0
      ? text.queueDetail(
          queueCount,
          queueBreakdown(queue),
          queue.enqueued,
          queue.processed,
          formatQueueWait(queue.oldestAt, clock.now()),
          queue.lagging,
        )
      : undefined;
  // The row's `×` and a middle click: archive a live thread, delete an archived one (UI-026).
  const close = () => void (archived ? actions.remove(thread.id) : actions.archive(thread.id));
  const middleClick = (event: MouseEvent) => {
    if (event.button === 1) {
      // Prevent autoscroll on press; close only on release, without selecting the thread.
      event.preventDefault();
      if (event.type === "auxclick") {
        close();
      }
    }
  };
  return (
    <ThreadRow
      {...(reorder !== undefined && {
        onPointerDown: reorder.onPointerDown,
        "data-reorder-thread": thread.id,
        "data-dragging": reorder.dragging ? "true" : undefined,
        "data-drop": reorder.dropBefore ? "before" : undefined,
      })}
      state={threadMark(status, unread)}
      stateLabel={statusLabel(status)}
      markProps={{ "data-status": status }}
      title={
        lineage === undefined && tools === undefined && thread.harness === undefined ? (
          title
        ) : (
          <>
            {thread.harness && (
              <span
                className="omfp-threads__account"
                data-testid="thread-account"
                title={strings.shell.header.profileName(thread.harness)}
              >
                {thread.harness.account}
              </span>
            )}
            {lineage !== undefined && (
              <span className="omfp-threads__forked" title={lineage.label} data-testid="thread-forked">
                <Icon name="git-fork" />
                <span className="omfp-visually-hidden">{lineage.label}</span>
              </span>
            )}
            {tools !== undefined && (
              <span
                className="omfp-threads__tools"
                title={tools.tip}
                data-testid="thread-tools"
                data-count={tools.tools.length}
              >
                <Icon name="wrench" />
                <span className="omfp-visually-hidden">{tools.tip}</span>
              </span>
            )}
            {title}
          </>
        )
      }
      placeholder={thread.titleSource === "placeholder"}
      {...(queue !== undefined && queueDetail !== undefined
        ? {
            badge: (
              <Badge
                tone={queue.lagging ? "warning" : "default"}
                className="omfp-threads__queue"
                data-testid="thread-queue"
                data-lagging={queue.lagging ? "true" : undefined}
                title={queueDetail}
                aria-label={queueDetail}
              >
                {text.queueBadge(queueCount, queue.lagging)}
              </Badge>
            ),
          }
        : {})}
      meta={relativeAge(thread.updatedAt, clock.now())}
      selected={selected}
      fresh={fresh}
      unread={unread}
      unreadLabel={text.unread}
      archived={archived}
      snippet={snippet}
      depth={depth}
      {...(subthreads !== undefined && {
        lead: (
          <IconButton
            className="omfp-thread__toggle"
            label={
              subthreads.expanded
                ? text.collapseChildren(subthreads.count, subthreads.jobs, title)
                : text.expandChildren(subthreads.count, subthreads.jobs, title)
            }
            icon={<Icon name={subthreads.expanded ? "chevron-down" : "chevron-right"} />}
            aria-expanded={subthreads.expanded}
            data-testid="thread-children-toggle"
            data-thread-id={thread.id}
            onPress={subthreads.toggle}
          />
        ),
      })}
      onSelect={() => actions.select(thread.id)}
      selectProps={{
        "data-testid": "thread-row",
        "data-thread-id": thread.id,
        // A context menu's thread (UI-314).
        "data-omfp-thread": thread.id,
        "data-status": status,
        "data-title-source": thread.titleSource,
        "data-archived": archived ? "true" : undefined,
        "data-reorder-handle": reorder === undefined ? undefined : "true",
        onMouseDown: middleClick,
        onAuxClick: middleClick,
        ...(job === undefined ? {} : { title: text.madeByJob(title, job), "data-job": job }),
      }}
      actions={
        <>
          {archived && (
            <Button
              size="sm"
              variant="quiet"
              aria-label={text.unarchiveThread(title)}
              data-testid="unarchive-thread"
              data-thread-id={thread.id}
              onPress={() => void actions.unarchive(thread.id)}
            >
              {text.unarchive}
            </Button>
          )}
          {spawned !== undefined && (
            <Button
              size="sm"
              variant="quiet"
              className="omfp-threads__spawned-filter"
              icon={<Icon name="git-fork" />}
              aria-label={text.spawnedFilter(spawned, title)}
              aria-pressed={filtering}
              data-testid="spawned-filter"
              data-thread-id={thread.id}
              onPress={() => setSpawnedBy(filtering ? undefined : thread.id)}
            >
              {spawned}
            </Button>
          )}
        </>
      }
      onDelete={close}
      deleteLabel={archived ? text.deleteThread(title) : text.archiveThread(title)}
      deleteProps={{
        "data-testid": archived ? "row-delete-thread" : "row-archive-thread",
        "data-thread-id": thread.id,
      }}
    />
  );
}
