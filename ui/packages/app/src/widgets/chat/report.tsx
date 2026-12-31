/** UI-1740. Build the report from the same parsed revision the owner sees. Agent text is quoted separately. */
import type { SwarmView } from "@omfp/protocol";
import { Button, TextArea } from "omfp/kit";
import { strings, swarmSpend, swarmStatus } from "omfp/sdk";
import { useState } from "react";

const text = strings.swarm;

/** Run-local aliases can turn a second profile called Home into seat-1. Always use the recorded identity (UI-1751). */
export function accountNames({ pool }: SwarmView) {
  const names = new Map(
    pool.map((p) => [p.name, p.kind === "pi" ? text.local : strings.shell.header.profileName(p.identity)]),
  );
  return (key: string | undefined) => (key === undefined ? text.auto : (names.get(key) ?? text.unreadable));
}

function describe(run: SwarmView) {
  const account = accountNames(run);
  const { runId, revision, access, budget, target, publication, jobs } = run;
  const lines = [
    text.revision(runId, revision),
    [text.state[swarmStatus(run)], access === "full" ? text.full : text.supervised].join(" · "),
    text.managed,
  ];
  if (budget)
    lines.push(
      budget.unit === "turns" ? text.used(swarmSpend(run), budget.limit) : text.cost(swarmSpend(run), budget.limit),
    );
  if (target) {
    lines.push("", text.targetLabel(target.name, target.branch, target.suite), `${text.base} · ${target.base}`);
    if (run.repairOn) lines.push(`${text.repairOn} · ${account(run.repairOn)}`);
    if (publication) {
      lines.push(publication.kind === "failed" ? text.failure[publication.reason] : text.phase[publication.kind]);
      if ("commit" in publication)
        lines.push(`${text.expected} · ${publication.from}`, text.passed(target.suite, publication.commit));
    }
  }
  for (const { task, step, attempt, commit, repair } of jobs) {
    lines.push(
      "",
      [task.id, ...(task.role ? [text[task.role]] : []), text.state[step.kind], text.turn(attempt)].join(" · "),
    );
    if (task.parent) lines.push(text.parent(task.parent));
    if (repair)
      lines.push(
        repair.kind === "checks" ? `${text.failedCandidate} · ${repair.candidate}` : text.mergeConflict,
        `${text.expected} · ${repair.from}`,
        `${text.repairInputs} · ${repair.patches.join(" ")}`,
      );
    if (step.at) lines.push(account(step.at.member));
    else if (task.on) lines.push(`${text.destination} · ${account(task.on)}`);
    if (commit) lines.push(`${text.observed} · ${commit}`);
    if ("reason" in step) lines.push(text.reason[step.reason]);
    if (step.kind === "done") lines.push(step.text.replace(/^/gm, "> "));
  }
  return lines.join("\n");
}

export function Report({ run }: { run: SwarmView }) {
  const [shown, show] = useState(false);
  const [copied, setCopied] = useState<{ revision: number; ok: boolean }>();
  if (!shown)
    return (
      <Button size="sm" variant="quiet" onPress={() => show(true)}>
        {text.showReport}
      </Button>
    );
  const value = describe(run);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied({ revision: run.revision, ok: true });
    } catch {
      setCopied({ revision: run.revision, ok: false });
    }
  }
  return (
    <section className="omfp-swarm__task">
      <TextArea
        label={text.report}
        description={text.includes}
        value={value}
        isReadOnly
        rows={9}
        className="omfp-swarm__report"
      />
      <div className="omfp-swarm__row">
        <Button size="sm" onPress={() => void copy()}>
          {text.copyReport}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          onPress={() => {
            show(false);
            setCopied(undefined);
          }}
        >
          {text.hideReport}
        </Button>
        {copied?.revision === run.revision && <span role="status">{copied.ok ? text.copied : text.copyFailed}</span>}
      </div>
    </section>
  );
}
