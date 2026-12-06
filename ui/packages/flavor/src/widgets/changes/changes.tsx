/**
 * `omfp:changes` (UI-080): the git repositories of the current workspace, each with its branch, ahead/behind and
 * changed files with +/− counts; a file expands to its diff. It discovers roots with the flavor's `git.roots` method unless
 * given a repository path (UI-1263), then runs Git through `useJob` (`git.ts`): one job per root for its status and one
 * per expanded file for its patch. The clean repositories other than the workspace folder's (UI-341) are one
 * collapsed group at the bottom (UI-342); a repository's head is one line (UI-343). A mount shows the stored jobs'
 * last output; the refresh button and the end of each `edit`, `write` or `bash` run of the selected thread run the
 * status jobs again, and an expanded file's diff is read again once its repository's status is newer than it.
 */

import type { FileContent } from "@omfp/protocol";
import { Badge, CodeDiff, Diff, DiffStat, Disclosure, EmptyState, Icon, IconButton, languageOfPath } from "omfp/kit";
import {
  errorCode,
  originalFromPatch,
  strings,
  useCall,
  useChangeRuns,
  useCurrentWorkspaceId,
  useJob,
  useOpenFile,
  useReportError,
  useStored,
  useWorkspace,
  type WidgetProps,
} from "omfp/sdk";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ChangedFile, diffCommand, patchOf, statusCommand } from "./git.ts";
import {
  type ChangesRepo,
  changesSections,
  type RepoCandidate,
  repoCandidates,
  repoView,
  workspacePath,
} from "./view.ts";

const text = strings.shell.changes;

/** `{ repo? }`: only that workspace-relative repository path; discover working trees without it. */
export function ChangesWidget({ repo }: WidgetProps): ReactNode {
  const workspaceId = useCurrentWorkspaceId();
  if (workspaceId === undefined) {
    return (
      <EmptyState icon="folder-open" title={text.none} className="omfp-changes__none" data-testid="changes-none" />
    );
  }
  // Another workspace is another set of folders and jobs.
  return <Changes key={workspaceId} workspaceId={workspaceId} only={typeof repo === "string" ? repo : undefined} />;
}

/** What each folder's status job found: a repository, `null` for none; absent while not known. */
type Found = ReadonlyMap<string, ChangesRepo | null>;

function Changes({ workspaceId, only }: { workspaceId: string; only: string | undefined }): ReactNode {
  const { workspace } = useWorkspace(workspaceId);
  const {
    data: roots,
    error,
    refreshing,
    refresh: discover,
  } = useCall("workspace.call", only === undefined ? { workspaceId, method: "git.roots" } : null);
  const runs = useChangeRuns();
  const [refreshes, setRefreshes] = useState(0);
  const refresh = useCallback(() => {
    if (only === undefined) discover();
    setRefreshes((count) => count + 1);
  }, [discover, only]);

  const seenRuns = useRef(runs);
  useEffect(() => {
    if (runs !== seenRuns.current) {
      seenRuns.current = runs;
      refresh();
    }
  }, [runs, refresh]);

  const path = workspace?.path;
  const candidates = useMemo(
    () => {
      const paths = (roots as { paths: string[] } | undefined)?.paths ?? [];
      return path === undefined ? [] : repoCandidates(path, paths, only);
    },
    [path, roots, only],
  );
  const [found, setFound] = useState<Found>(() => new Map());
  const report = useCallback((folder: string, repo: ChangesRepo | null | undefined) => {
    setFound((previous) => {
      if (repo === undefined ? !previous.has(folder) : previous.get(folder) === repo) {
        return previous;
      }
      const next = new Map(previous);
      if (repo === undefined) {
        next.delete(folder);
      } else {
        next.set(folder, repo);
      }
      return next;
    });
  }, []);
  const sections = useMemo(
    () =>
      changesSections(
        candidates.flatMap((candidate) => found.get(candidate.folder) ?? []),
        only,
      ),
    [candidates, found, only],
  );
  const searching = refreshing || candidates.some((candidate) => !found.has(candidate.folder));

  return (
    <section className="omfp-changes" data-testid="changes" aria-label={text.label}>
      <div className="omfp-changes__bar">
        <IconButton
          label={text.refresh}
          icon={<Icon name="refresh-cw" />}
          onPress={refresh}
          data-testid="changes-refresh"
        />
      </div>
      {candidates.map((candidate) => (
        <StatusJob key={candidate.folder} candidate={candidate} refreshes={refreshes} report={report} />
      ))}
      {error !== undefined && (
        <p className="omfp-changes__empty" role="alert">
          {text.discoveryFailed(error instanceof Error ? error.message : String(error))}
        </p>
      )}
      {sections.listed.length === 0 && sections.clean.length === 0 ? (
        searching ? (
          <p className="omfp-changes__empty">{text.searching}</p>
        ) : (
          error === undefined && <EmptyState icon="folder-git-2" title={text.noRepos} data-testid="changes-no-repo" />
        )
      ) : (
        <>
          {sections.listed.map((repo) => (
            <RepoChanges key={repo.folder} workspaceId={workspaceId} repo={repo} />
          ))}
          {sections.clean.length > 0 && <CleanRepos repos={sections.clean} />}
        </>
      )}
    </section>
  );
}

interface StatusJobProps {
  readonly candidate: RepoCandidate;
  readonly refreshes: number;
  readonly report: (folder: string, repo: ChangesRepo | null | undefined) => void;
}

/**
 * The status job of one folder (renders nothing): reports what it found to the list, keeping the last finished
 * reading while the job runs again, and runs again on each refresh.
 */
function StatusJob({ candidate, refreshes, report }: StatusJobProps): null {
  const { folder, name, isWorkspace } = candidate;
  const job = useJob(statusCommand(folder), { key: `status:${folder}` });
  const { restart, status, stdout, stderr, exitCode, signal, startedAt } = job;
  const dropped = job.state?.dropped ?? 0;

  const seenRefreshes = useRef(refreshes);
  useEffect(() => {
    if (refreshes !== seenRefreshes.current) {
      seenRefreshes.current = refreshes;
      restart();
    }
  }, [refreshes, restart]);

  const read = useMemo(
    () => repoView({ folder, name, isWorkspace }, { status, stdout, stderr, exitCode, signal, startedAt, dropped }),
    [folder, name, isWorkspace, status, stdout, stderr, exitCode, signal, startedAt, dropped],
  );
  const finished = status === "succeeded" || status === "failed";
  const kept = useRef<ChangesRepo | null | undefined>(undefined);
  if (finished) {
    kept.current = read;
  }
  const shown = finished || kept.current === undefined ? read : kept.current;
  useEffect(() => report(folder, shown), [report, folder, shown]);
  useEffect(() => () => report(folder, undefined), [report, folder]);
  return null;
}

/**
 * The clean repositories (UI-342): one disclosure, collapsed by default, whose state the widget instance keeps
 * (`useStored`); expanded, one line per repository.
 */
function CleanRepos({ repos }: { repos: readonly ChangesRepo[] }): ReactNode {
  const [expanded, setExpanded] = useStored("cleanExpanded", false);
  return (
    <Disclosure
      className="omfp-changes__clean"
      data-testid="changes-clean"
      level={2}
      toggleTestId="changes-clean-toggle"
      expanded={expanded}
      onExpandedChange={setExpanded}
      title={text.cleanRepos(repos.length)}
    >
      {expanded && (
        <ul className="omfp-changes__clean-list">
          {repos.map((repo) => (
            <li key={repo.folder}>
              <section
                className="omfp-changes__repo"
                data-testid="changes-repo"
                data-repo={repo.name}
                data-clean="true"
                aria-label={repo.name}
              >
                <RepoHead repo={repo} level={3} summary={false} />
              </section>
            </li>
          ))}
        </ul>
      )}
    </Disclosure>
  );
}

/**
 * A repository's changes; the workspace folder's own one (UI-341) has the workspace icon and mark, and a rule below. A
 * clean one is its head alone (UI-342).
 */
function RepoChanges({ workspaceId, repo }: { workspaceId: string; repo: ChangesRepo }): ReactNode {
  return (
    <section
      className="omfp-changes__repo"
      data-testid="changes-repo"
      data-repo={repo.name}
      data-workspace={repo.isWorkspace ? "true" : undefined}
      data-clean={repo.clean ? "true" : undefined}
      aria-label={repo.isWorkspace ? text.workspaceLabel(repo.name) : repo.name}
    >
      <RepoHead repo={repo} level={2} summary={true} />
      {repo.error !== undefined ? (
        <p className="omfp-changes__empty omfp-changes__error" data-testid="changes-error">
          {text.failed(repo.error)}
        </p>
      ) : repo.files === undefined ? (
        <p className="omfp-changes__empty">{text.loading}</p>
      ) : repo.files.length === 0 ? null : (
        <ul className="omfp-changes__files">
          {repo.files.map((file) => (
            <li key={file.path}>
              <ChangedFileRow workspaceId={workspaceId} repo={repo} file={file} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * A repository's head on one line (UI-343): the name, then the branch, each cut with an ellipsis when the line is
 * short (the whole text as their tooltip), then ahead/behind and the summary, never cut nor wrapped.
 */
function RepoHead({ repo, level, summary }: { repo: ChangesRepo; level: 2 | 3; summary: boolean }): ReactNode {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <Heading className="omfp-changes__repo-head">
      {repo.isWorkspace && <Icon name="folder" className="omfp-changes__workspace-icon" />}
      <span className="omfp-changes__repo-name" title={repo.name}>
        {repo.name}
      </span>
      {repo.isWorkspace && <Badge data-testid="changes-workspace-mark">{text.workspace}</Badge>}
      {repo.branch !== undefined && (
        <span className="omfp-changes__branch" title={repo.branch} data-testid="changes-branch">
          <Icon name="git-branch" />
          <span className="omfp-changes__branch-name">{repo.branch}</span>
        </span>
      )}
      {repo.aheadBehind !== undefined && (
        <span className="omfp-changes__meta" data-testid="changes-ahead-behind">
          {repo.aheadBehind}
        </span>
      )}
      {summary && repo.summary !== undefined && (
        <span className="omfp-changes__meta omfp-changes__summary" data-testid="changes-summary">
          {repo.summary}
        </span>
      )}
    </Heading>
  );
}

interface ChangedFileRowProps {
  readonly workspaceId: string;
  readonly repo: ChangesRepo;
  readonly file: ChangedFile;
}

function ChangedFileRow({ workspaceId, repo, file }: ChangedFileRowProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const openFile = useOpenFile();
  // The file's path in the workspace folder (what `workspaces.read_file` and `openFile` take).
  const filePath = workspacePath(repo, file.path);
  return (
    <Disclosure
      className="omfp-changes__file"
      data-testid="changes-file"
      data-path={file.path}
      data-status={file.status}
      // `:open` on the focused file opens it against `HEAD` (UI-116).
      data-omfp-path={filePath}
      data-omfp-diff=""
      level={3}
      toggleTestId="changes-file-toggle"
      expanded={expanded}
      onExpandedChange={setExpanded}
      title={
        <>
          <span className="omfp-changes__status" data-status={file.status} title={text.statusLabel[file.status]}>
            {text.status[file.status]}
          </span>
          {/* Inside the toggle: a pointer click opens without toggling; the keyboard uses `:open` (UI-116). */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: see above */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: see above */}
          <span
            className="omfp-changes__path omfp-path-link"
            title={text.open(filePath)}
            data-testid="changes-open"
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              openFile(filePath, { diff: true });
            }}
          >
            {file.path}
          </span>
          <DiffStat
            added={file.additions}
            removed={file.deletions}
            className="omfp-changes__counts"
            data-testid="changes-counts"
          />
        </>
      }
    >
      {expanded && <PatchView workspaceId={workspaceId} repo={repo} file={file} filePath={filePath} />}
    </Disclosure>
  );
}

/** A file's patch and its text now (`undefined`: the file is gone), read together. */
interface Loaded {
  readonly patch: string;
  readonly truncated: boolean;
  readonly current: FileContent | undefined;
}

/** The text the merge view shows: the whole file now, when it is text the daemon did not cut. */
function currentText(current: FileContent | undefined): string | undefined {
  if (current === undefined) {
    return "";
  }
  return current.kind === "text" && current.truncated !== true && typeof current.content === "string"
    ? current.content
    : undefined;
}

interface PatchViewProps {
  readonly workspaceId: string;
  readonly repo: ChangesRepo;
  readonly file: ChangedFile;
  readonly filePath: string;
}

/**
 * The diff of one file from its own job, run again whenever its repository's status was read after it: the whole
 * file against its text before the change (the patch applied in reverse) in CodeMirror's unified merge view, else the
 * patch itself (UI-080). The last diff stays while the next is read.
 */
function PatchView({ workspaceId, repo, file, filePath }: PatchViewProps): ReactNode {
  const call = useCall();
  const reportError = useReportError();
  const { path } = file;
  const job = useJob(diffCommand(repo.folder, path, file.status === "untracked"), {
    key: `diff:${repo.folder}/${path}`,
  });
  const { restart, status, startedAt, stdout, stderr, exitCode, signal } = job;
  const dropped = job.state?.dropped ?? 0;
  const finished = status === "succeeded" || status === "failed";
  const stale = startedAt !== null && repo.readAt !== null && startedAt < repo.readAt;

  // Once per status reading, so a failing start never loops.
  const restartedFor = useRef<number | null>(null);
  useEffect(() => {
    if (finished && stale && restartedFor.current !== repo.readAt) {
      restartedFor.current = repo.readAt;
      restart();
    }
  }, [finished, stale, repo.readAt, restart]);

  const fresh = useMemo(
    () => (status === "succeeded" && !stale ? { patch: patchOf(stdout), truncated: dropped > 0 } : undefined),
    [status, stale, stdout, dropped],
  );
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
  useEffect(() => {
    if (fresh === undefined) {
      return;
    }
    let live = true;
    call("workspaces.read_file", { workspaceId, path: filePath })
      .catch((error: unknown) => {
        if (errorCode(error) === "not_found") {
          return undefined;
        }
        throw error;
      })
      .then((current) => {
        if (live) {
          setLoaded({ ...fresh, current });
        }
      })
      .catch(reportError);
    return () => {
      live = false;
    };
  }, [call, reportError, workspaceId, filePath, fresh]);

  const merge = useMemo(() => {
    const value = loaded === undefined ? undefined : currentText(loaded.current);
    if (loaded === undefined || value === undefined || loaded.truncated) {
      return undefined;
    }
    const original = originalFromPatch(value, loaded.patch);
    return original === undefined ? undefined : { original, value };
  }, [loaded]);

  if (status === "failed" && !stale) {
    const error = stderr.filter((line) => line.trim() !== "").join("\n");
    return (
      <p className="omfp-changes__empty omfp-changes__error">
        {text.diffFailed(error === "" ? text.exited(exitCode, signal) : error)}
      </p>
    );
  }
  if (loaded === undefined) {
    return <p className="omfp-changes__empty">{text.loadingDiff}</p>;
  }
  if (merge !== undefined) {
    return (
      <CodeDiff
        className="omfp-changes__merge"
        original={merge.original}
        value={merge.value}
        path={path}
        layout="unified"
        aria-label={text.diffLabel(path)}
        data-testid="changes-diff"
        data-view="merge"
        loading={<p className="omfp-changes__empty">{text.loadingDiff}</p>}
      />
    );
  }
  return (
    <>
      <Diff
        patch={loaded.patch}
        language={languageOfPath(path)}
        aria-label={text.diffLabel(path)}
        data-testid="changes-diff"
        data-view="patch"
      />
      {loaded.truncated && <p className="omfp-changes__empty">{text.truncated}</p>}
    </>
  );
}
