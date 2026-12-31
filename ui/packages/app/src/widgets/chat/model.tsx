/**
 * The model switcher in the message box (UI-2052..UI-2054): one button naming the model and its effort. It opens the
 * accounts (a new chat only), the models of the chosen one with a search, and the efforts the chosen model takes. The
 * choices apply at once and the popover stays, so account, model and effort are one visit.
 */

import type { HarnessIdentity, ThreadSummary } from "@omfp/protocol";
import {
  Autocomplete,
  Button,
  DialogTrigger,
  Icon,
  type Key,
  ListBox,
  PopoverDialog,
  SearchField,
  SelectOption,
} from "omfp/kit";
import {
  DRAFT_CREATING,
  DRAFT_THREAD,
  type DraftThread,
  decodeHarnesses,
  decodeModels,
  defaultDraft,
  draftOn,
  draftPin,
  effortLevels,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  type HeaderView,
  MODEL_CHANGING,
  MODEL_REVISION,
  type ModelChoice,
  type ModelOption,
  modelOption,
  NO_DEFAULT_ACCOUNT,
  rememberChoice,
  requestLogin,
  SELECTED_THREAD,
  SWITCHER_OPEN,
  searchModels,
  splitModel,
  strings,
  undecided,
  useCall,
  useCommand,
  useHeaderView,
  useHost,
  usePiLogin,
  useReportError,
  useSnapshot,
  useSupports,
  useThreadDetails,
  useWindowState,
  withModel,
} from "omfp/sdk";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTouchTyping } from "./touch.ts";

const text = strings.shell.switcher;
const header = strings.shell.header;

/** List entries that are actions; model values hold a `/`. */
const LOGIN_ITEM = "omfp:login";
const OLDER_ITEM = "omfp:older";

/** One account to start a chat on; `pi` for Pi. */
interface Account {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  /** Everything known about it, as its tooltip. */
  readonly info: string;
  readonly access?: HarnessIdentity["access"];
  readonly isDisabled?: boolean;
}

interface SwitcherProps {
  /** What the button says when no model is known. */
  readonly fallback: string;
  /** A compact caption leaves room for Pi login on a phone. The accessible name stays complete. */
  readonly phoneFallback?: string | undefined;
  /** Whose models these are, in the button's tooltip. */
  readonly owner: string | undefined;
  readonly models: readonly ModelOption[];
  /** Why the model list is empty. */
  readonly empty: string;
  /** `provider/id` of the current model. */
  readonly model: string | undefined;
  readonly levels: readonly string[];
  readonly level: string | undefined;
  /** Offers a Pi login at the end of the list. */
  readonly login: boolean;
  readonly disabled: boolean;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onModel: ((model: ModelOption) => void) | undefined;
  readonly onLevel: ((level: string) => void) | undefined;
  /** The accounts to choose from; none once the chat has its own. */
  readonly accounts?: ReactNode;
  /** What stands under the lists. */
  readonly children?: ReactNode;
}

function Switcher({
  fallback,
  phoneFallback,
  owner,
  models,
  empty,
  model,
  levels,
  level,
  login,
  disabled,
  isOpen,
  onOpenChange,
  onModel,
  onLevel,
  accounts,
  children,
}: SwitcherProps) {
  const [, setShared] = useWindowState(SWITCHER_OPEN);
  const [layout] = useWindowState(FRAME_LAYOUT);
  const touch = useTouchTyping();
  const effortsRef = useRef<HTMLDivElement>(null);
  const picked = useRef(false);
  useEffect(() => {
    if (!isOpen) return undefined;
    setShared(true);
    return () => setShared(false);
  }, [isOpen, setShared]);
  // The keyboard goes on to the efforts of the model just picked.
  useEffect(() => {
    if (!picked.current || model === undefined) return;
    picked.current = false;
    const options = effortsRef.current;
    (
      options?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      options?.querySelector<HTMLElement>('[role="option"]')
    )?.focus();
  }, [model]);
  const current = models.find((option) => option.value === model);
  const name = current?.name ?? (current === undefined ? model && splitModel(model)?.modelId : current.label);
  // One effort is no choice (a Pi model that cannot reason has only `off`).
  const efforts = levels.length > 1 ? levels : [];
  const effort = levels.length === 1 || current?.thinkingLevels?.length === 0 ? undefined : level;
  const label = [name ?? fallback, effort].filter((part) => part !== undefined).join(", ");
  return (
    <DialogTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
      <Button
        size="sm"
        variant="quiet"
        className="omfp-switcher__trigger"
        data-testid="model-switcher"
        data-unavailable={current?.unavailable || undefined}
        isDisabled={disabled}
        icon={<Icon name={current?.unavailable ? "circle-alert" : "brain"} />}
        aria-label={`${text.label}: ${label}`}
      >
        <span className="omfp-switcher__name" title={owner === undefined ? label : `${label} · ${owner}`}>
          {name ?? (layout === "mobile" ? (phoneFallback ?? fallback) : fallback)}
        </span>
        {effort !== undefined && <span className="omfp-switcher__effort">{effort}</span>}
        <Icon name="chevron-down" />
      </Button>
      <PopoverDialog
        title={text.label}
        placement="top start"
        className="omfp-switcher"
        data-testid="model-switcher-dialog"
        data-phone={layout === "mobile" || undefined}
      >
        <div className="omfp-switcher__columns">
          {accounts}
          {onModel !== undefined && (
            <Models
              models={models}
              empty={empty}
              model={model}
              login={login}
              autoFocus={!touch}
              onModel={(option) => {
                picked.current = !touch;
                onModel(option);
              }}
              onClose={() => onOpenChange(false)}
            />
          )}
          {onLevel !== undefined && (current !== undefined || levels.length > 0) && (
            <div className="omfp-switcher__efforts" ref={effortsRef}>
              <p className="omfp-switcher__heading">{text.effort}</p>
              {efforts.length === 0 ? (
                <p className="omfp-switcher__note" data-testid="no-efforts">
                  {text.noEffort}
                </p>
              ) : (
                <ListBox
                  aria-label={text.effort}
                  data-testid="model-efforts"
                  selectionMode="single"
                  disallowEmptySelection
                  selectedKeys={level === undefined ? [] : [level]}
                  onSelectionChange={(keys) => {
                    const chosen = efforts.find((one) => one === onlyKey(keys));
                    if (chosen !== undefined && chosen !== level) onLevel(chosen);
                  }}
                >
                  {efforts.map((one) => (
                    <SelectOption
                      key={one}
                      id={one}
                      textValue={one}
                      data-key={one}
                      meta={one === current?.defaultThinkingLevel ? text.isDefault : undefined}
                    >
                      {one}
                    </SelectOption>
                  ))}
                </ListBox>
              )}
            </div>
          )}
        </div>
        {children}
      </PopoverDialog>
    </DialogTrigger>
  );
}

function Models({
  models,
  empty,
  model,
  login,
  autoFocus,
  onModel,
  onClose,
}: Pick<SwitcherProps, "models" | "empty" | "model" | "login"> & {
  /** A touch screen would raise its keyboard over the list. */
  autoFocus: boolean;
  onModel: (model: ModelOption) => void;
  onClose: () => void;
}) {
  const host = useHost();
  const [query, setQuery] = useState("");
  const [older, setOlder] = useState(false);
  const searching = query.trim() !== "";
  const matching = searchModels(models, query);
  const shown =
    searching || older
      ? matching
      : matching.filter((option) => !option.older || option.value === model || option.isDefault);
  const hidden = matching.length - shown.length;
  return (
    <div className="omfp-switcher__models">
      <Autocomplete inputValue={query} onInputChange={setQuery}>
        <SearchField
          label={header.searchModels}
          placeholder={header.searchModels}
          hideLabel
          autoFocus={autoFocus}
          inputProps={{ "data-testid": "model-search" }}
        />
        <ListBox
          aria-label={header.model}
          data-testid="model-list"
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={model === undefined ? [] : [model]}
          renderEmptyState={() => (
            <p className="omfp-switcher__note" data-testid="no-model-rows">
              {searching ? text.noMatch : empty}
            </p>
          )}
          onSelectionChange={(keys) => {
            const key = onlyKey(keys);
            if (key === OLDER_ITEM) {
              setOlder(true);
            } else if (key === LOGIN_ITEM) {
              onClose();
              requestLogin(host);
            } else {
              const chosen = models.find((option) => option.value === key);
              if (chosen !== undefined && !chosen.unavailable) onModel(chosen);
            }
          }}
        >
          {[
            ...shown.map((option) => (
              <SelectOption
                key={option.value}
                id={option.value}
                textValue={option.label}
                isDisabled={option.unavailable === true}
                data-key={option.value}
                meta={option.isDefault ? text.isDefault : option.note}
              >
                <span title={option.description}>{option.label}</span>
              </SelectOption>
            )),
            ...(hidden > 0
              ? [
                  <SelectOption key={OLDER_ITEM} id={OLDER_ITEM} textValue={text.older(hidden)} data-key={OLDER_ITEM}>
                    {text.older(hidden)}
                  </SelectOption>,
                ]
              : []),
            ...(login
              ? [
                  <SelectOption key={LOGIN_ITEM} id={LOGIN_ITEM} textValue={header.logInAnother} data-key={LOGIN_ITEM}>
                    {header.logInAnother}
                  </SelectOption>,
                ]
              : []),
          ]}
        </ListBox>
      </Autocomplete>
    </div>
  );
}

/** The one key of a single selection. */
function onlyKey(keys: "all" | Iterable<Key>): Key | undefined {
  return keys === "all" ? undefined : [...keys][0];
}

/** Native models all come from the account itself: only Pi's names need their provider. */
function nativeOption(option: ModelOption): ModelOption {
  return option.name === undefined || option.unavailable ? option : { ...option, label: option.name };
}

/** Log in when Pi has no model it can use (UI-388). */
function PiLogin() {
  const host = useHost();
  return (
    <Button
      size="sm"
      variant="primary"
      aria-description={header.logInHint}
      onPress={() => requestLogin(host)}
      data-testid="models-login"
    >
      {header.logIn}
    </Button>
  );
}

/** `thread.pickModel` (`:model`, omp's `/model`, UI-980) opens the switcher or, for Pi with no models, the login. */
function usePickModel(enabled: boolean, login: boolean, open: () => void): void {
  const host = useHost();
  useCommand({
    id: "thread.pickModel",
    title: strings.shell.commands.pickModel,
    aliases: ["model"],
    enabled: () => enabled,
    run: () => {
      if (login) requestLogin(host);
      else open();
    },
  });
}

/** The switcher of a new chat: every account, and what the first message runs with. */
export function DraftSwitcher({ draft }: { draft: DraftThread }): ReactNode {
  const { workspaceId, harness } = draft;
  const host = useHost();
  const [, setDraft] = useWindowState(DRAFT_THREAD);
  const [creating] = useWindowState(DRAFT_CREATING);
  const [open, setOpen] = useState(false);
  const pi = useSupports("threads.create");
  const native = useSnapshot((s) => s.methods?.has("harnesses.list") === true && s.methods.has("harnesses.create"));
  const canLogIn = usePiLogin();
  const listed = useCall("harnesses.list", native ? { workspaceId } : null);
  const catalog = decodeHarnesses(listed.data);
  const profiles = catalog?.profiles ?? [];
  const loading = listed.refreshing && listed.data === undefined;
  const failed = !loading && (listed.error !== undefined || (listed.data !== undefined && !catalog));

  const [pin, setPin] = useWindowState(useMemo(() => draftPin(workspaceId), [workspaceId]));
  const preset = catalog && defaultDraft(host.window, workspaceId, catalog);
  const [, setNoDefault] = useWindowState(NO_DEFAULT_ACCOUNT);
  const none = catalog !== undefined && !listed.refreshing && !failed && preset === undefined;
  useEffect(() => setNoDefault(none ? workspaceId : undefined), [none, workspaceId, setNoDefault]);
  useEffect(() => {
    if (!preset || preset === "choose" || listed.refreshing || failed || open || creating || !undecided(draft)) return;
    setDraft((current) => (current === draft ? preset : current));
  }, [preset, listed.refreshing, failed, open, creating, draft, setDraft]);

  const offered = useSupports("harnesses.models");
  const answered = useCall("harnesses.models", harness && offered ? { workspaceId, offer: harness.offer } : null);
  // Do not display Pi (e.g. GLM 5.4) on an undecided draft while native accounts are loading, failed, or pending a
  // default/manual choice; Pi only becomes the implicit switcher model once the catalog confirms no default.
  const awaitingAccounts =
    native && undecided(draft) && ((catalog === undefined && !failed) || (preset !== undefined && preset !== "choose"));
  const blocked = native && undecided(draft) && (catalog === undefined || failed || preset !== undefined);
  const piDetails = useThreadDetails(undefined, pi && harness === undefined);
  const models = harness
    ? decodeModels(answered.data).map(modelOption).map(nativeOption)
    : piDetails.models.map(modelOption);
  const current = models.find((option) => option.value === draft.model);
  const effective = current ?? (draft.model === undefined ? models.find((option) => option.isDefault) : undefined);
  const levels = effortLevels(effective, []);

  // A remembered model or effort the account no longer offers gives way to its default.
  const settled = harness ? answered.data !== undefined && !answered.refreshing : piDetails.modelsLoaded;
  const goneModel =
    settled &&
    (models.length > 0 || draft.selection !== undefined) &&
    draft.model !== undefined &&
    current === undefined;
  const goneLevel =
    settled && effective !== undefined && draft.thinkingLevel !== undefined && !levels.includes(draft.thinkingLevel);
  useEffect(() => {
    if (creating || (goneModel && draft.selection) || (!goneModel && !goneLevel)) return;
    setDraft((shown) => {
      if (shown !== draft) return shown;
      const { model, thinkingLevel: _, ...rest } = shown;
      return goneModel || model === undefined ? rest : { ...rest, model };
    });
  }, [goneModel, goneLevel, creating, draft, setDraft]);

  const noModels = !blocked && harness === undefined && pi && piDetails.modelsLoaded && models.length === 0;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next && native && !listed.refreshing) listed.refresh();
    if (next && harness && offered && !answered.refreshing) answered.refresh();
  };
  usePickModel(!creating && (pi || native), noModels && canLogIn && !native, () => changeOpen(true));
  if (!pi && !native && harness === undefined) return null;

  const choose = (choice: ModelChoice) => {
    rememberChoice(host.window, harness?.identity, choice);
    setDraft((shown) =>
      shown?.workspaceId === workspaceId && shown.harness?.offer === harness?.offer
        ? { ...withoutChoice(shown), ...choice }
        : shown,
    );
  };
  const stale = harness !== undefined && catalog !== undefined && !profiles.some((p) => p.offer === harness.offer);
  const unavailable =
    (goneModel && draft.selection !== undefined) ||
    (preset === "choose" && pin !== null) ||
    (stale && !!draft.selection);
  const suggested = catalog?.frontier?.kind === "auto" ? catalog.frontier : undefined;
  const following =
    draft.selection === "auto" &&
    suggested !== undefined &&
    catalog?.defaultOffer === harness?.offer &&
    draft.model === `${harness?.identity.kind}/${suggested.model}`;
  const selectedModel = effective && splitModel(effective.value);
  const pinModel =
    harness && !stale && selectedModel?.provider === harness.identity.kind ? selectedModel.modelId : undefined;
  const pinned = pin && preset !== "choose" && preset?.harness?.offer === harness?.offer && pin.model === pinModel;
  const reset = () => {
    if (!catalog || creating) return;
    setPin(null);
    const next = defaultDraft(host.window, workspaceId, catalog);
    setDraft((shown) => (shown === draft ? (next && next !== "choose" ? next : { workspaceId }) : shown));
    if (next === "choose") listed.refresh();
  };
  const accounts: Account[] = [
    ...(pi ? [{ id: "pi", title: header.pi, detail: text.piDetail, info: header.piSignIn }] : []),
    ...(stale
      ? [
          {
            id: harness.offer,
            title: header.profileTitle(harness.identity),
            detail: header.staleProfile,
            info: header.profileName(harness.identity),
            isDisabled: true,
          },
        ]
      : []),
    ...profiles.map(({ offer, identity }) => ({
      id: offer,
      title: header.profileTitle(identity),
      detail: header.profileLocation(identity),
      info: `${header.profileName(identity)} · ${header.profileInfo(identity)}`,
      access: identity.access,
    })),
  ];
  const note = loading
    ? header.loadingAccounts
    : failed
      ? header.profileError
      : catalog !== undefined && profiles.length === 0
        ? `${header.noProfiles}. ${header.setupProfiles}`
        : undefined;
  const chosen = harness?.offer ?? (pi && !blocked ? "pi" : undefined);
  return (
    <>
      <Switcher
        fallback={
          awaitingAccounts
            ? header.loadingAccounts
            : blocked
              ? header.chooseAccount
              : harness
                ? header.profileTitle(harness.identity)
                : pi
                  ? noModels
                    ? header.noModels
                    : text.piDefault
                  : header.chooseAccount
        }
        owner={harness ? header.profileName(harness.identity) : pi && !blocked ? header.pi : undefined}
        phoneFallback={awaitingAccounts ? header.loadingAccountsShort : undefined}
        models={blocked ? [] : models}
        empty={
          awaitingAccounts
            ? header.loadingAccounts
            : blocked || (harness === undefined && !pi)
              ? header.chooseAccount
              : harness && !offered
                ? text.noList
                : harness && answered.error !== undefined
                  ? text.listFailed
                  : noModels
                    ? header.noModels
                    : settled
                      ? text.noList
                      : text.loading
        }
        model={blocked ? undefined : (draft.model ?? effective?.value)}
        levels={blocked ? [] : levels}
        level={blocked ? undefined : (draft.thinkingLevel ?? effective?.defaultThinkingLevel)}
        login={!blocked && harness === undefined && pi && canLogIn}
        disabled={creating}
        isOpen={open && !creating}
        onOpenChange={changeOpen}
        onModel={(option) => choose(withModel(draft, option))}
        onLevel={(thinkingLevel) => {
          rememberChoice(host.window, harness?.identity, {
            ...(draft.model === undefined ? {} : { model: draft.model }),
            thinkingLevel,
          });
          setDraft((shown) => (shown === draft ? { ...shown, thinkingLevel } : shown));
        }}
        accounts={
          native && (
            <div className="omfp-switcher__accounts">
              <ListBox
                aria-label={header.profile}
                data-testid="model-accounts"
                selectionMode="single"
                disallowEmptySelection
                selectedKeys={chosen === undefined ? [] : [chosen]}
                onSelectionChange={(keys) => {
                  const key = onlyKey(keys);
                  const selected = profiles.find((profile) => profile.offer === key);
                  if (key !== "pi" && selected === undefined) return;
                  setDraft((shown) =>
                    shown?.workspaceId === workspaceId ? draftOn(host.window, workspaceId, selected) : shown,
                  );
                }}
              >
                {accounts.map((account) => (
                  <SelectOption
                    key={account.id}
                    id={account.id}
                    textValue={account.info}
                    data-key={account.id}
                    isDisabled={account.isDisabled === true}
                  >
                    <span className="omfp-switcher__account" title={account.info}>
                      <strong>{account.title}</strong>
                      <span>{account.detail}</span>
                      {account.access !== undefined && (
                        <span data-access={account.access}>{header.accessName(account.access)}</span>
                      )}
                    </span>
                  </SelectOption>
                ))}
              </ListBox>
              {note !== undefined && (
                <p className="omfp-switcher__note" role="status" data-testid="accounts-note">
                  {note}
                </p>
              )}
            </div>
          )
        }
      >
        {native && (catalog?.frontier || pin || pinModel) && (
          <div className="omfp-switcher__bound" data-testid="new-chat-default">
            <span>
              {unavailable
                ? text.unavailable
                : pinned
                  ? text.pinned
                  : suggested
                    ? text.automatic(suggested.remaining, following ? undefined : suggested.model)
                    : catalog?.frontier?.kind === "choose"
                      ? text.noAllowance
                      : text.forWorkspace}
            </span>
            {harness && pinModel && !pinned && (
              <Button
                size="sm"
                variant="quiet"
                isDisabled={creating || failed || listed.refreshing}
                onPress={() => {
                  setPin(Object.freeze({ identity: harness.identity, model: pinModel }));
                  setDraft((shown) =>
                    shown === draft
                      ? {
                          ...shown,
                          harness,
                          model: `${harness.identity.kind}/${pinModel}`,
                          selection: "pinned",
                        }
                      : shown,
                  );
                }}
              >
                {text.pin}
              </Button>
            )}
            {(pin || (suggested && !following)) && (
              <Button
                size="sm"
                variant="quiet"
                isDisabled={!catalog || creating || failed || listed.refreshing}
                onPress={reset}
              >
                {catalog?.frontier ? text.reset : text.unpin}
              </Button>
            )}
          </div>
        )}
      </Switcher>
      {noModels && canLogIn && <PiLogin />}
    </>
  );
}

function withoutChoice(draft: DraftThread): DraftThread {
  const { model: _, thinkingLevel: __, selection: ___, ...rest } = draft;
  return rest;
}

/** The switcher of an existing chat: it keeps its account, and changes the model and effort of its next turn. */
export function ThreadSwitcher({ summary }: { summary: ThreadSummary }): ReactNode {
  const threadId = summary.id;
  const { harness } = summary;
  const view: HeaderView = useHeaderView(summary);
  const host = useHost();
  const call = useCall();
  const report = useReportError();
  const touch = useTouchTyping();
  const canLogIn = usePiLogin(threadId);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useWindowState(MODEL_CHANGING);
  const [, setRevision] = useWindowState(MODEL_REVISION);
  const listModels = useSupports("thread.models", threadId);
  const setsModel = useSupports("thread.set_model", threadId) && listModels;
  const listLevels = useSupports("thread.thinking_levels", threadId);
  const setsLevel = useSupports("thread.set_thinking", threadId) && listLevels;
  const handoff = useSupports("harnesses.handoff");
  usePickModel(setsModel && (!view.noModels || canLogIn), view.noModels, () => setOpen(true));
  if (!setsModel && !setsLevel) return null;

  if (view.noModels) {
    return (
      <span className="omfp-switcher__no-models" data-testid="no-models">
        {header.noModels}
        {canLogIn && <PiLogin />}
      </span>
    );
  }
  const models = harness ? view.models.map(nativeOption) : view.models;
  const current = models.find((option) => option.value === view.model);
  const levels = effortLevels(current, view.thinkingLevels);
  const pending = changing.includes(threadId);
  /** Sends a change; what the chat then runs with is read back, as its harness may settle on another effort. */
  const change = (request: Promise<unknown>, choice: ModelChoice) =>
    request
      .then(() => {
        rememberChoice(host.window, harness, choice);
        setRevision((count) => count + 1);
      }, report)
      .finally(() => setChanging((previous) => previous.filter((id) => id !== threadId)));
  const claim = () => {
    if (host.window.get(MODEL_CHANGING).includes(threadId)) return false;
    setChanging((previous) => [...previous, threadId]);
    return true;
  };
  const running: ModelChoice = {
    ...(view.model === undefined ? {} : { model: view.model }),
    ...(view.thinking === undefined ? {} : { thinkingLevel: view.thinking }),
  };
  return (
    <Switcher
      fallback={harness ? header.profileTitle(harness) : header.modelPlaceholder}
      owner={harness ? header.profileName(harness) : header.pi}
      models={models}
      empty={text.noList}
      model={view.model}
      levels={levels}
      level={view.thinking}
      login={canLogIn}
      disabled={false}
      isOpen={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setRevision((count) => count + 1);
        } else if (!touch && host.window.get(SELECTED_THREAD) === threadId) {
          host.window.set(FOCUS_COMPOSER, threadId);
        }
      }}
      onModel={
        setsModel
          ? (option) => {
              const model = splitModel(option.value);
              if (model === undefined || !claim()) return;
              void change(call("thread.set_model", { threadId, ...model }), withModel(running, option));
            }
          : undefined
      }
      onLevel={
        setsLevel
          ? (level) => {
              if (!claim()) return;
              void change(call("thread.set_thinking", { threadId, level }), { ...running, thinkingLevel: level });
            }
          : undefined
      }
    >
      {pending && (
        <p className="omfp-switcher__note" role="status">
          {strings.chat.composer.switching}
        </p>
      )}
      {harness && (
        <div className="omfp-switcher__bound" data-testid="model-account">
          <span>{text.bound(header.profileTitle(harness))}</span>
          {handoff && (
            <Button
              size="sm"
              data-testid="model-other-account"
              onPress={() => {
                setOpen(false);
                host.commands.run("thread.access");
              }}
            >
              {text.otherAccount}
            </Button>
          )}
        </div>
      )}
    </Switcher>
  );
}
