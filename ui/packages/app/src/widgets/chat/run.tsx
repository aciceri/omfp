/** Inspect a recent run or the one that owns the current thread (UI-1733). */
import type { SwarmControl, SwarmView } from "@omfp/protocol";
import { Button, Dialog, TextArea, TextField } from "omfp/kit";
import {
  errorMessage,
  isSwarmSuspended,
  readSwarm,
  readSwarmAmount,
  readSwarmList,
  strings,
  swarmSpend,
  swarmStatus,
  useCall,
  useIndex,
  useThreadActions,
} from "omfp/sdk";
import { useEffect, useMemo, useState } from "react";
import { Report } from "./report.tsx";

const text = strings.swarm;
export function Recent({ workspaceId, open }: { workspaceId: string; open: (id: string) => void }) {
  const { data, error, refresh } = useCall("swarms.list", { workspaceId });
  const history = readSwarmList(data);
  if (error || (data && !history))
    return (
      <div role="alert">
        {text.failedHistory}
        <Button onPress={refresh}>{text.refreshRun}</Button>
      </div>
    );
  if (!history?.length) return null;
  return (
    <section className="omfp-swarm__stack">
      <strong>{text.recent}</strong>
      <div className="omfp-swarm__recent">
        {history.map((item) => (
          <Button variant="quiet" key={item.runId} onPress={() => open(item.runId)}>
            {item.coordinator} · {item.runId} · {text.state[item.status]}
          </Button>
        ))}
      </div>
    </section>
  );
}

export function RunButton({ runId, threadId, workspaceId }: { runId: string; threadId: string; workspaceId: string }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <div className="omfp-swarm__row">
      <Button onPress={() => setOpen(true)} data-testid="swarm-open">
        {text.inspect}
      </Button>
      <span>{text.id(runId)}</span>
      {open && (
        <Dialog isOpen onOpenChange={setOpen} className="omfp-swarm" title={text.board}>
          <Run runId={runId} threadId={threadId} workspaceId={workspaceId} close={close} />
          <div className="omfp-dialog__actions">
            <Button onPress={close}>{text.close}</Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

interface Props {
  runId: string;
  workspaceId: string;
  threadId?: string;
  close: () => void;
  initial?: SwarmView;
}
function newer(current: SwarmView | undefined, reply: SwarmView | undefined) {
  return reply && (!current || reply.revision > current.revision) ? reply : current;
}

export function Run({ runId, threadId, workspaceId, close, initial }: Props) {
  const { data, error, refresh, refreshing } = useCall("swarms.get", { runId });
  const [accepted, setAccepted] = useState(initial);
  const latest = useMemo(() => readSwarm(data, { runId, workspaceId }), [data, runId, workspaceId]);
  const run = newer(accepted, latest);
  const valid = run?.runId === runId && run.workspaceId === workspaceId && (data === undefined || !!latest);
  useEffect(() => {
    if (latest) setAccepted((previous) => newer(previous, latest));
  }, [latest]);
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [note, setNote] = useState("");
  const [increase, setIncrease] = useState("");
  const higher = readSwarmAmount(increase);
  const call = useCall();
  const actions = useThreadActions();
  const index = useIndex();
  const status = run && swarmStatus(run);
  const ended = status === "done" || status === "stopped" || status === "incomplete";
  useEffect(() => {
    if (ended || refreshing || busy || error || !valid) return;
    const timer = setTimeout(refresh, 2000);
    return () => clearTimeout(timer);
  }, [ended, refreshing, busy, error, valid, refresh]);
  const job =
    run?.jobs.find((j) => (selected ? j.task.id === selected : j.step.at?.threadId === threadId && !!threadId)) ??
    run?.jobs[0];
  async function send(command: SwarmControl) {
    setBusy(true);
    setProblem(undefined);
    try {
      const reply = readSwarm(await call("swarms.control", command), { runId, workspaceId });
      if (!reply || reply.revision < (run?.revision ?? 0)) throw new Error(text.unconfirmedChange);
      setAccepted((previous) => newer(previous, reply));
      if (error) refresh();
      if (command.action === "steer") setNote("");
      if (command.action === "extend") setIncrease("");
    } catch (cause) {
      setProblem(errorMessage(cause));
      refresh();
    } finally {
      setBusy(false);
    }
  }
  const stop = (
    <Button size="sm" variant="danger" isDisabled={busy} onPress={() => void send({ runId, action: "stop" })}>
      {text.stop}
    </Button>
  );
  if (!run || !job || !valid || !status || error)
    return (
      <div className="omfp-swarm__row">
        <p role="alert">{error ? errorMessage(error) : refreshing ? text.loaded : text.unreadable}</p>
        {problem && <p role="alert">{problem}</p>}
        {isSwarmSuspended(error, runId) && (
          <>
            <span>{text.id(runId)}</span>
            {stop}
          </>
        )}
        <Button isDisabled={busy || refreshing} onPress={refresh}>
          {text.refreshRun}
        </Button>
      </div>
    );
  const { task, step } = job;
  const { target, publication } = run;
  const destination = run.pool.find((p) => p.name === (step.at?.member ?? task.on));
  const editable =
    !run.received && !ended && !["done", "failed", "stopped", "uncertain", "stopping"].includes(step.kind);
  const { revision, budget } = run;
  const exhausted = run.jobs.some((j) => j.step.kind === "blocked" && j.step.reason === "budget");
  return (
    <>
      <div className="omfp-swarm__row">
        <strong>{text.state[status]}</strong>
        <span>{run.access === "full" ? text.full : text.supervised}</span>
        <span>{text.count(run.jobs.filter((j) => j.step.kind === "done").length, run.jobs.length, run.slots)}</span>
      </div>
      <div className="omfp-swarm__row">
        {budget && (
          <strong>
            {budget.unit === "turns"
              ? text.used(swarmSpend(run), budget.limit)
              : text.cost(swarmSpend(run), budget.limit)}
          </strong>
        )}
        {!ended && run.mode !== "stopped" && (
          <>
            {!run.received && !publication && (
              <Button
                size="sm"
                isDisabled={busy}
                onPress={() => void send({ runId, action: run.mode === "paused" ? "resume" : "pause" })}
              >
                {run.mode === "paused" ? text.resume : text.pause}
              </Button>
            )}
            {!run.received &&
              status === "blocked" &&
              run.mode === "running" &&
              run.jobs.some(
                (j) => j.step.kind === "blocked" && j.step.reason !== "question" && j.step.reason !== "budget",
              ) && (
                <Button size="sm" isDisabled={busy} onPress={() => void send({ runId, action: "resume" })}>
                  {text.resume}
                </Button>
              )}
            {stop}
          </>
        )}
        <Button size="sm" variant="quiet" isDisabled={busy || refreshing} onPress={refresh}>
          {text.refreshRun}
        </Button>
      </div>
      {budget && exhausted && !ended && run.mode !== "stopped" && (
        <section className="omfp-swarm__task">
          <strong>{text.reason.budget}</strong>
          {budget.unit === "estimatedUsdCents" &&
            budget.prices.map((p) => <small key={p.member}>{text.perTurn(p.member, p.perTurn)}</small>)}
          <TextField
            label={budget.unit === "turns" ? text.laterTurns : text.laterCents}
            value={increase}
            isReadOnly={busy}
            onChange={setIncrease}
            inputMode="numeric"
          />
          <p>{text.release}</p>
          <Button
            size="sm"
            isDisabled={busy || !higher || higher <= budget.limit}
            onPress={() => {
              if (higher && higher > budget.limit) void send({ action: "extend", runId, revision, limit: higher });
            }}
          >
            {text.raise}
          </Button>
        </section>
      )}
      {target && (
        <section className="omfp-swarm__task">
          <strong>{text.targetLabel(target.name, target.branch, target.suite)}</strong>
          <div>
            {text.base}
            <small>{target.base}</small>
          </div>
          {publication && (
            <>
              <strong>
                {publication.kind === "failed" ? text.failure[publication.reason] : text.phase[publication.kind]}
              </strong>
              {"commit" in publication && (
                <>
                  <div>
                    {text.expected}
                    <small>{publication.from}</small>
                  </div>
                  <div>
                    {text.checked}
                    <small>{publication.commit}</small>
                  </div>
                </>
              )}
              {publication.kind === "unconfirmed" && (
                <Button size="sm" isDisabled={busy} onPress={() => void send({ action: "inspect", runId })}>
                  {text.inspectBranch}
                </Button>
              )}
            </>
          )}
        </section>
      )}
      <Report key={runId} run={run} />
      <div className="omfp-swarm__recent">
        {run.jobs.map((j) => (
          <Button
            key={j.task.id}
            isDisabled={busy}
            variant={task.id === j.task.id ? "secondary" : "quiet"}
            aria-pressed={task.id === j.task.id}
            onPress={() => {
              if (task.id !== j.task.id) {
                setSelected(j.task.id);
                setNote("");
                setProblem(undefined);
              }
            }}
          >
            {j.task.id} · {text.state[j.step.kind]} · {j.step.at?.member ?? j.task.on ?? text.auto}
          </Button>
        ))}
      </div>
      <section aria-label={task.id} className="omfp-swarm__task">
        <strong>{task.id}</strong>
        <p>{task.goal}</p>
        <span>
          {!destination
            ? text.waiting
            : destination.kind === "pi"
              ? text.local
              : strings.shell.header.profileName(destination.identity)}
        </span>
        {destination?.kind === "native" && <small>{strings.shell.header.profileInfo(destination.identity)}</small>}
        <div className="omfp-swarm__row">
          <small>{text.turn(job.attempt)}</small>
          {task.parent && <small>{text.parent(task.parent)}</small>}
          {!!task.after?.length && <small>{text.needs(task.after)}</small>}
        </div>
        {task.role && <strong>{text[task.role]}</strong>}
        {job.commit && (
          <div>
            {text.observed}
            <small>{job.commit}</small>
          </div>
        )}
        {"reason" in step && <strong>{text.reason[step.reason]}</strong>}
        {step.kind === "done" && <p className="omfp-swarm__result">{step.text}</p>}
        {editable &&
          (job.note ? (
            <p>{text.queued}</p>
          ) : (
            <TextArea label={text.guidance} rows={2} value={note} onChange={setNote} isReadOnly={busy} />
          ))}
        <div className="omfp-swarm__row">
          {editable && !job.note && (
            <Button
              size="sm"
              variant="primary"
              isDisabled={busy || !note.trim() || note.length > 8192}
              onPress={() => void send({ runId, revision, taskId: task.id, action: "steer", text: note })}
            >
              {text.steer}
            </Button>
          )}
          {step.at && index.threads.has(step.at.threadId) && (
            <Button
              size="sm"
              onPress={() => {
                close();
                actions.select(step.at?.threadId);
              }}
            >
              {text.openThread}
            </Button>
          )}
          {task.parent && (editable || step.kind === "uncertain") && (
            <Button
              size="sm"
              variant="danger"
              isDisabled={busy}
              onPress={() => void send({ runId, taskId: task.id, action: "stop_branch" })}
            >
              {text.stopBranch}
            </Button>
          )}
        </div>
        {problem && <p role="alert">{problem}</p>}
      </section>
    </>
  );
}
