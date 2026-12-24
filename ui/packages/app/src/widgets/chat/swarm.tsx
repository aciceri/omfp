/** A run starts from a copy of the draft. No turn is sent through the ordinary composer (UI-1732). */
import type { HarnessOption, SwarmPlan, SwarmView } from "@omfp/protocol";
import { Button, Checkbox, Dialog, Radio, RadioGroup, Select, TextArea, TextField } from "omfp/kit";
import {
  DRAFT_MESSAGE,
  type DraftThread,
  decodeHarnesses,
  errorMessage,
  expandPastes,
  readPlan,
  readStartedSwarm,
  readSwarmAmount,
  readTargets,
  strings,
  swarmRequestId,
  swarmStartRefused,
  useCall,
  useHost,
  useSupports,
  useWindowState,
  windowKey,
} from "omfp/sdk";
import { useMemo, useState } from "react";

import { Recent, Run } from "./run.tsx";

const text = strings.swarm;
const head = strings.shell.header;
type Work = Readonly<{ goal: string; pin?: string; reviewer?: string }>;

type Launch = Readonly<{ plan: string; requestId: string; phase: "sending" | "uncertain" | "refused" }>;

function choices(
  profiles: readonly HarnessOption[],
  peers: readonly HarnessOption[],
  access: SwarmPlan["access"],
  delivery: boolean,
  pi: boolean,
) {
  const names = new Set(["pi"]);
  const imported = new Set(peers);
  let alias = 0;
  const accounts = pi
    ? [{ offer: "pi", name: "pi", label: text.local, meta: text.localInfo, enabled: true, pure: false, remote: false }]
    : [];
  for (const profile of [...profiles, ...peers]) {
    const { identity, offer } = profile;
    const remote = imported.has(profile);
    if (
      remote &&
      (identity.access !== "full" || identity.tools !== "native" || !identity.checksLogin || profile.busy === undefined)
    )
      continue;
    let name = identity.id;
    while (names.has(name)) name = `seat-${++alias}`;
    names.add(name);
    accounts.push({
      offer,
      name,
      label: head.profileName(identity),
      meta: remote
        ? text.remote(head.profileInfo(identity), profile.busy === true, delivery && !profile.staging)
        : head.profileInfo(identity),
      enabled: access === identity.access && (!remote || !delivery || profile.staging === true),
      pure: identity.tools === "native",
      remote,
    });
  }
  return accounts;
}

export function SwarmLaunch({ draft, close }: { draft: DraftThread; close: () => void }) {
  const [message] = useWindowState(DRAFT_MESSAGE);
  const [goal, setGoal] = useState(() => expandPastes(message.text, message.pastes));
  const catalog = useCall("harnesses.list", { workspaceId: draft.workspaceId });
  const profiles = catalog.refreshing || catalog.error ? undefined : decodeHarnesses(catalog.data);
  const [selectedAccess, setAccess] = useState<SwarmPlan["access"]>();
  const access = selectedAccess ?? profiles?.defaultSwarmAccess ?? "supervised";
  const preset = profiles?.defaultSwarmAccess === "full" && access === "full";
  const [coordinator, setCoordinator] = useState<string>();
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [tasks, setTasks] = useState<readonly Work[]>([]);
  const [limits, setLimits] = useState({ slots: "2", depth: "2", retries: "1" });
  const [capped, setCapped] = useState(false);
  const [estimated, setEstimated] = useState(false);
  const [limit, setLimit] = useState("");
  const [prices, setPrices] = useState<Readonly<Record<string, string>>>({});
  // One launch per workspace in this window. Never persist the plan or restore account selections from it.
  const key = useMemo(
    () => windowKey<Launch | undefined>(`swarm/launch/${draft.workspaceId}`, undefined),
    [draft.workspaceId],
  );
  const { window } = useHost();
  const [last, remember] = useWindowState(key);
  const sending = last?.phase === "sending";
  const uncertain = last?.phase === "uncertain";
  const [error, setError] = useState<string>();
  const [run, setRun] = useState<{ runId: string; initial?: SwarmView }>();
  const call = useCall();
  const canPush = useSupports("swarms.targets");
  const [delivery, setDelivery] = useState(false);
  const [branch, setBranch] = useState("");
  const [repair, setRepair] = useState("");
  const branches = useCall(
    "swarms.targets",
    delivery && canPush && access === "full" ? { workspaceId: draft.workspaceId } : null,
  );
  const targets = readTargets(branches.data);
  const target =
    delivery && !branches.refreshing && !branches.error && access === "full"
      ? targets?.find((t) => t.offer === branch)
      : undefined;
  const supportsPeers = useSupports("swarms.offers");
  const checkPeers = supportsPeers && access === "full";
  const remote = useCall("swarms.offers", checkPeers ? { workspaceId: draft.workspaceId } : null);
  const peers = checkPeers && !remote.error && !remote.refreshing ? decodeHarnesses(remote.data) : undefined;
  const accounts = choices(
    profiles?.profiles ?? [],
    peers?.profiles ?? [],
    access,
    delivery,
    useSupports("threads.create"),
  );
  const pool = picked.flatMap((id) => accounts.filter((p) => p.offer === id && p.enabled));
  const menu = [{ id: "", label: text.auto }, ...pool.map((p) => ({ id: p.name, label: p.label }))];
  const automatic = coordinator === "";
  const lead = coordinator ? pool.find((p) => p.offer === coordinator) : pool[0];
  const local = pool.filter((p) => !p.remote);
  const writer = local.find((p) => p.offer === repair);
  const stale = pool.length !== picked.length || (!!coordinator && !lead) || (!!repair && !writer);
  const destination = (pin?: string) => pool.find((p) => p.offer === pin)?.name;
  const missing = (t: Work) =>
    (t.pin !== undefined && !destination(t.pin)) || (delivery && t.reviewer !== undefined && !destination(t.reviewer));
  const ready =
    !delivery || (!!target && tasks.length > 0 && tasks.length <= (repair ? 30 : 31) && Number(limits.depth) >= 2);
  const valid = Object.values(limits).every((v) => /^\d{1,2}$/.test(v));
  const budget = estimated
    ? {
        unit: "estimatedUsdCents",
        limit: readSwarmAmount(limit),
        prices: pool.map(({ name, offer }) => ({ member: name, perTurn: readSwarmAmount(prices[offer] ?? "") })),
      }
    : { unit: "turns", limit: readSwarmAmount(limit) };
  const candidate =
    lead && !stale && !tasks.some(missing) && valid && ready
      ? readPlan({
          version: 1,
          requestId: "pending",
          workspaceId: draft.workspaceId,
          access,
          ...(capped && { budget }),
          slots: Number(limits.slots),
          depth: Number(limits.depth),
          retries: Number(limits.retries),
          pool: pool.map(({ name, offer }) => ({ name, offer })),
          ...(target && { target }),
          ...(target && writer && { repairOn: writer.name }),
          tasks: [
            { id: "lead", ...(!automatic && { on: lead.name }), goal },
            ...tasks.flatMap((item, i) => {
              const id = `task-${i + 1}`;
              const task = { id, parent: "lead", goal: item.goal, ...(item.pin && { on: destination(item.pin) }) };
              return target
                ? [
                    { ...task, role: "writer" },
                    {
                      id: `review-${i + 1}`,
                      role: "reviewer",
                      parent: id,
                      goal: text.review(i + 1),
                      ...(item.reviewer && { on: destination(item.reviewer) }),
                    },
                  ]
                : [task];
            }),
          ],
        })
      : undefined;

  const blocked = sending || (uncertain && last.plan !== JSON.stringify(candidate));

  async function submit(plan: SwarmPlan) {
    if (blocked || window.get(key) !== last) return;
    const encoded = JSON.stringify(plan);
    const requestId = last?.plan === encoded ? last.requestId : swarmRequestId();
    const launch = { plan: encoded, requestId };
    const request = Object.freeze({ ...plan, requestId });
    remember(Object.freeze({ ...launch, phase: "sending" }));
    setError(undefined);
    try {
      const offered = [...(profiles?.profiles ?? []), ...(peers?.profiles ?? [])];
      const response = readStartedSwarm(await call("swarms.start", request), request, offered);
      if (!response) {
        remember(Object.freeze({ ...launch, phase: "uncertain" }));
        return;
      }
      remember(undefined);
      setRun({ runId: response.runId, initial: response });
    } catch (cause) {
      // A refused retry says nothing about an earlier unanswered attempt.
      const phase = !uncertain && swarmStartRefused(cause) ? "refused" : "uncertain";
      remember(Object.freeze({ ...launch, phase }));
      setError(errorMessage(cause));
    }
  }
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={run ? text.board : text.title}
      className="omfp-swarm"
      data-testid="swarm-dialog"
    >
      {run ? (
        <Run key={run.runId} workspaceId={draft.workspaceId} {...run} close={close} />
      ) : (
        <>
          {sending ? (
            <p role="status">{text.sending}</p>
          ) : (
            <Recent workspaceId={draft.workspaceId} open={(runId) => setRun({ runId })} />
          )}
          {(uncertain || error) && (
            <div role="alert">
              {error && <p>{error}</p>}
              {uncertain && (
                <>
                  <p>{text.failed}</p>
                  <Button
                    size="sm"
                    onPress={() => {
                      if (window.get(key) !== last) return;
                      remember(undefined);
                      setError(undefined);
                    }}
                  >
                    {text.separate}
                  </Button>
                </>
              )}
            </div>
          )}
          <TextArea label={text.goal} rows={3} value={goal} onChange={setGoal} isReadOnly={sending} />
          {message.images.length > 0 && <p>{text.images}</p>}
          <RadioGroup
            label={text.access}
            className="omfp-swarm__access"
            value={access}
            isDisabled={sending}
            onChange={(mode) => {
              if (mode !== "supervised" && mode !== "full") return;
              setAccess(mode);
              setCoordinator(undefined);
              setRepair("");
              setPicked([]);
            }}
          >
            <Radio value="supervised">{text.supervised}</Radio>
            <Radio value="full">{text.full}</Radio>
          </RadioGroup>
          <p className={access === "full" ? "omfp-swarm__warning" : undefined}>
            {preset && <strong>{text.preset} </strong>}
            {access === "full" ? text.trusted : text.ask}
          </p>
          <section className="omfp-swarm__stack" aria-label={text.accounts}>
            <strong>{text.accounts}</strong>
            {accounts.map((p) => (
              <Checkbox
                key={p.offer}
                isSelected={picked.includes(p.offer)}
                isDisabled={sending || (!p.enabled && !picked.includes(p.offer))}
                onChange={(on) => {
                  // Freeze the displayed mode with the first selection, even if a local catalog arrives late.
                  setAccess(access);
                  setPicked(on ? [...picked, p.offer] : picked.filter((item) => item !== p.offer));
                }}
              >
                <span>
                  {p.label}
                  <small>{p.meta}</small>
                </span>
              </Checkbox>
            ))}
            {checkPeers && remote.refreshing && <p>{text.readPeers}</p>}
            {checkPeers && !remote.refreshing && (!peers || !!peers.unavailable || peers.profiles.length > 0) && (
              <>
                {!peers && <p>{text.failedPeers}</p>}
                {!!peers?.profiles.length && <p>{delivery ? text.staging : text.sharing}</p>}
                {!!peers?.unavailable && <p>{text.unavailable(peers.unavailable)}</p>}
                <Button size="sm" variant="quiet" isDisabled={sending} onPress={remote.refresh}>
                  {text.refreshPeers}
                </Button>
              </>
            )}
            {!picked.length && <p>{text.noAccounts}</p>}
            {stale || catalog.error || (!catalog.refreshing && !profiles) ? (
              <div role="alert">
                {stale ? text.stale : head.profileError}
                <Button
                  size="sm"
                  isDisabled={sending}
                  onPress={() => {
                    setPicked([]);
                    setCoordinator(undefined);
                    setRepair("");
                    catalog.refresh();
                    if (checkPeers) remote.refresh();
                  }}
                >
                  {text.refresh}
                </Button>
              </div>
            ) : null}
            {!!pool.length && (
              <Select
                wrapOptions
                label={text.coordinator}
                items={menu}
                selectedKey={automatic ? "" : (lead?.name ?? null)}
                isDisabled={sending}
                onSelectionChange={(key) => {
                  const account = pool.find((p) => p.name === key);
                  if (key === "" || account) setCoordinator(account?.offer ?? "");
                }}
              />
            )}
            {(automatic ? pool.some((p) => p.pure) : lead?.pure) && <p>{text.manual}</p>}
            {pool.length > 1 && <p>{text.balancing}</p>}
          </section>
          <div className="omfp-swarm__limits">
            {(["slots", "depth", "retries"] as const).map((key) => (
              <TextField
                key={key}
                label={text[key]}
                value={limits[key]}
                isReadOnly={sending}
                inputMode="numeric"
                onChange={(v) => setLimits({ ...limits, [key]: v })}
              />
            ))}
          </div>
          <p>{text.limits}</p>
          <section className="omfp-swarm__stack">
            <Checkbox isSelected={capped} isDisabled={sending} onChange={setCapped}>
              {text.allowance}
            </Checkbox>
            {capped && (
              <>
                <RadioGroup
                  label={text.unit}
                  className="omfp-swarm__access"
                  value={estimated ? "cost" : "turns"}
                  isDisabled={sending}
                  onChange={(key) => {
                    setEstimated(key === "cost");
                    setLimit("");
                  }}
                >
                  <Radio value="turns">{text.turns}</Radio>
                  <Radio value="cost">{text.estimate}</Radio>
                </RadioGroup>
                <p>{text.turnHint}</p>
                <TextField
                  label={estimated ? text.cents : text.cap}
                  inputProps={{ "data-testid": "swarm-allowance" }}
                  value={limit}
                  isReadOnly={sending}
                  inputMode="numeric"
                  onChange={setLimit}
                />
                {estimated && (
                  <>
                    <p>{text.costHint}</p>
                    {pool.map((p) => (
                      <TextField
                        key={p.offer}
                        label={text.price(p.label)}
                        value={prices[p.offer] ?? ""}
                        isReadOnly={sending}
                        inputMode="numeric"
                        onChange={(value) => setPrices({ ...prices, [p.offer]: value })}
                      />
                    ))}
                  </>
                )}
              </>
            )}
          </section>
          {((canPush && access === "full") || delivery) && (
            <section className="omfp-swarm__stack">
              <Checkbox
                isSelected={delivery}
                isDisabled={sending}
                onChange={(on) => {
                  setDelivery(on);
                  setBranch("");
                  setRepair("");
                }}
              >
                {text.ship}
              </Checkbox>
              {delivery && (
                <>
                  <p>{text.deliveryHint}</p>
                  {access === "full" &&
                    (branches.refreshing ? (
                      <p>{text.readBranches}</p>
                    ) : branches.error || !targets || !targets.length ? (
                      <div role="alert">
                        {branches.error || !targets ? text.failedBranches : text.noBranches}
                        <Button size="sm" isDisabled={sending} onPress={branches.refresh}>
                          {text.refreshRun}
                        </Button>
                      </div>
                    ) : (
                      <RadioGroup
                        label={text.finish}
                        value={branch}
                        isDisabled={sending}
                        onChange={(next) => {
                          setRepair("");
                          setBranch(next);
                        }}
                      >
                        {targets.map((t) => (
                          <Radio key={t.offer} value={t.offer}>
                            {text.targetLabel(t.name, t.branch, t.suite)}
                          </Radio>
                        ))}
                      </RadioGroup>
                    ))}
                  {target && (
                    <div>
                      {text.base}
                      <small>{target.base}</small>
                    </div>
                  )}
                  {target && (local.length > 0 || !!repair) && (
                    <>
                      <Select
                        wrapOptions
                        label={text.repairOn}
                        items={[
                          { id: "", label: text.noRepair },
                          ...local.map((p) => ({ id: p.name, label: p.label })),
                        ]}
                        selectedKey={repair ? (writer?.name ?? null) : ""}
                        isDisabled={sending}
                        onSelectionChange={(key) => {
                          const account = local.find((p) => p.name === key);
                          if (key === "" || account) setRepair(account?.offer ?? "");
                        }}
                      />
                      <p>{text.repairHint}</p>
                    </>
                  )}
                  {!ready && <p>{repair && tasks.length > 30 ? text.repairLimit : text.deliveryPlan}</p>}
                </>
              )}
            </section>
          )}
          <section className="omfp-swarm__stack" aria-label={text.tasks}>
            <strong>{text.tasks}</strong>
            <p>{text.hint}</p>
            {tasks.map((item, i) => (
              <div key={text.task(i + 1)} className="omfp-swarm__task">
                <TextArea
                  rows={2}
                  label={text.task(i + 1)}
                  value={item.goal}
                  isReadOnly={sending}
                  onChange={(v) => setTasks(tasks.map((t) => (t === item ? { ...item, goal: v } : t)))}
                />
                {(["pin", "reviewer"] as const).map((key) =>
                  key === "reviewer" && !delivery ? null : (
                    <Select
                      wrapOptions
                      key={key}
                      label={key === "pin" ? text.destination : text.reviewOn}
                      items={menu}
                      selectedKey={item[key] === undefined ? "" : (destination(item[key]) ?? null)}
                      isDisabled={sending}
                      onSelectionChange={(name) => {
                        const profile = pool.find((p) => p.name === name);
                        if (name === "" || profile)
                          setTasks(tasks.map((t) => (t === item ? { ...t, [key]: profile?.offer } : t)));
                      }}
                    />
                  ),
                )}
                {missing(item) && <p role="alert">{text.missing}</p>}
              </div>
            ))}
            <div className="omfp-swarm__row">
              <Button
                size="sm"
                isDisabled={sending || tasks.length >= (delivery ? 31 : 63)}
                onPress={() => setTasks([...tasks, { goal: "" }])}
              >
                {text.add}
              </Button>
              {!!tasks.length && (
                <Button size="sm" variant="quiet" isDisabled={sending} onPress={() => setTasks(tasks.slice(0, -1))}>
                  {text.remove}
                </Button>
              )}
            </div>
          </section>
          {lead && !candidate && ready && !stale && !tasks.some(missing) && <p>{text.invalid}</p>}
        </>
      )}
      <div className="omfp-dialog__actions">
        {run && (
          <Button variant="quiet" onPress={() => setRun(undefined)}>
            {text.back}
          </Button>
        )}
        <Button variant="quiet" onPress={close}>
          {text.close}
        </Button>
        {!run && (
          <Button
            variant={access === "full" ? "danger" : "primary"}
            isDisabled={blocked || !candidate}
            onPress={() => candidate && void submit(candidate)}
          >
            {delivery ? text.confirm : text.start}
            {preset && ` · ${text.full}`}
          </Button>
        )}
      </div>
    </Dialog>
  );
}
