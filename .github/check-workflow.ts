/**
 * `just check-workflow`: actionlint, then the GitHub workflows against the justfile (`check`, tested by
 * `check-workflow.test.ts`). Run from the repository root inside the dev shell: `bun .github/check-workflow.ts <just
 * executable>`.
 *
 * - TST-070: CI runs on pushes to master and on pull requests; each recipe job sets up the dev shell and runs only `nix
 *   develop -c just <recipe>`; every recipe `just ci` runs has an unconditional blocking job and step that propagate
 *   failure, and no job runs a recipe `just ci` does not. A job may run `mutants-gate` as its shards instead (TST-121): one job per
 *   shard 1 to n of its matrix, each run to its end.
 * - TST-071: actionlint passes; every action of every workflow (ENV-051 too) is pinned by a major tag or a commit SHA.
 *   The other rules are about `ci.yml` only.
 * - TST-072: the Nix store comes from the `omfp` Cachix cache, which pushes to master fill, and on pull requests from
 *   this repository the `dev-shell` job alone (`push-pull-request`); every recipe job hands the dev-shell action the
 *   Cachix token.
 * - TST-073: every job running the e2e or desktop tests builds its own web bundle: it sets no `OMFP_WEB_BUNDLE`,
 *   downloads no artifact and waits for no job but `dev-shell`.
 * - TST-075: before installing Nix, the dev-shell action pools the runner's disk into a Btrfs /nix with
 *   `wimpysworld/nothing-but-nix` (Linux runners), Nix builds in /nix/build, and the cachix daemon pushes every path as
 *   it is built.
 * - TST-076: the `dev-shell` job runs no recipe and every other Linux recipe job needs it.
 * - TST-118: one aggregate `required CI` job waits for every job of `just ci`, the mutation gate's shards included, even
 *   after failures or skips.
 * - TST-131: that aggregate also validates the squash commit's default subject (the pull request title), read from the
 *   API as it is now, without requiring a title on pushes or manual runs.
 * - TST-132: `ci.yml` does not run on pull request edits; `ci-title-edit.yml` reruns only `required CI` of the pull
 *   request's last CI run on its head, once that run finished, when a title of this repository's pull request is edited.
 * - TST-092: one job on a macOS runner runs `just test-desktop` and `just package` on pushes to master, by hand and on
 *   pull requests labeled `ci/macos` only; `ci.yml` runs by hand, and `ci-macos-label.yml` runs it on the branch of a
 *   pull request that gets that label (and only that one). In a run by hand that job reports itself as the commit
 *   status `macOS (ci/macos)` (pending first, its result last), with `statuses: write` on that job only.
 * - ENV-071: `release.yml` runs on `v*` tags and by hand; each release package's recipe (`package-linux`,
 *   `package-appimage`, `package-flatpak`, `package-macos`, recipes of the justfile) has a job of its own that sets up
 *   the dev shell, runs only that recipe on every run (no `if:`), uploads `dist/` as an artifact and writes nothing,
 *   `package-macos` on the arm64 `macos-15` runner; the packages get the tag as `OMFP_RELEASE_TAG` (empty by hand).
 *   Exactly one job writes the repository's contents: it runs on tags alone, after every package job, and drafts the
 *   release from the artifacts with their `SHA256SUMS` and the notes of `contrib/release/notes.sh`. The workflow reads
 *   the contents.
 */
import { $ } from "bun";

interface RunDefaults {
  run?: { shell?: string };
}
export interface Step {
  "continue-on-error"?: boolean | string;
  shell?: string;
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
export interface Job {
  "continue-on-error"?: boolean | string;
  defaults?: RunDefaults;
  name?: string;
  "runs-on"?: string;
  if?: string;
  needs?: string | string[];
  strategy?: { "fail-fast"?: boolean; matrix?: Record<string, unknown> };
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: string | boolean };
  steps?: Step[];
}
export interface Workflow {
  defaults?: RunDefaults;
  on?: {
    push?: { branches?: string[]; tags?: string[] };
    pull_request?: { types?: string[] } | null;
    pull_request_target?: { types?: string[] } | null;
    workflow_dispatch?: unknown;
  };
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: string | boolean };
  jobs: Record<string, Job>;
}
export interface Action {
  runs: { steps: Step[] };
}
/** `just --dump --dump-format json`, the part read here: the recipes' names. */
export interface Recipes {
  recipes: Record<string, unknown>;
}
/**
 * What the check reads: `ci.yml`, the dev-shell action, the justfile's recipes and the ones `just ci` runs (its
 * `ci_recipes`), `release.yml`, `ci-macos-label.yml` and every workflow.
 */
export interface Inputs {
  workflow: Workflow;
  setup: Action;
  recipes: Recipes["recipes"];
  ci: string[];
  release: Workflow;
  macosLabel: Workflow;
  titleEdit: Workflow;
  workflows: Workflow[];
}

export const WORKFLOW = ".github/workflows/ci.yml";
export const SETUP = ".github/actions/dev-shell/action.yml";
export const RELEASE = ".github/workflows/release.yml";
export const MACOS_LABEL = ".github/workflows/ci-macos-label.yml";
export const TITLE_EDIT = ".github/workflows/ci-title-edit.yml";
const SETUP_USES = "./.github/actions/dev-shell";
const RUN = /^nix develop -c just ([\w-]+)$/;
/** The GitHub expression `${{ inner }}`. */
const expression = (inner: string) => `\${{ ${inner} }}`;
const ON_MASTER = "github.ref == 'refs/heads/master'";
const SHELL_JOB = "dev-shell";
const REQUIRED_GATE = "required";
const REQUIRED_JOBS = ["check", "test-ts", "test-contract", "test-e2e", "test-desktop", "package", "mutants"];
const REQUIRED_RUN = `jq -e 'all(.[]; .result == "success")' <<<"$RESULTS"`;
const PULL_REQUEST_EVENTS = ["opened", "synchronize", "reopened"];
const TITLE_CHECK = "Check pull request title";
const TITLE_READ = `PR_TITLE=$(gh api "$PR_URL" --jq .title)`;
/** TST-132: the step of `ci-title-edit.yml` rerunning `required CI` of the pull request's last CI run, once it finished. */
const TITLE_RERUN = `run=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$SHA" --jq "[.workflow_runs[] | select(any(.pull_requests[]; .number == $PR) or (.pull_requests == [] and .head_repository.full_name == \\"$HEAD_REPO\\"))][0].id // empty")
[ -n "$run" ] || exit 0
state=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" --jq '[.jobs[] | select(.name == "required CI")][0].status // empty')
case "$state" in
  in_progress | completed) ;;
  *) exit 0 ;;
esac
gh run watch "$run" --repo "$GITHUB_REPOSITORY" --interval 30 > /dev/null || true
# A push meanwhile runs CI again, which checks the title.
[ "$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" --jq .head.sha)" = "$SHA" ] || exit 0
job=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" --jq '[.jobs[] | select(.name == "required CI")][0].id // empty')
# Never an empty --job: gh would rerun the whole run.
[[ "$job" =~ ^[0-9]+$ ]] || exit 1
gh run rerun --repo "$GITHUB_REPOSITORY" --job "$job"`;
const TITLE_EDIT_IF = "github.event.changes.title != null";
/** TST-132: an old run's rerun has a concurrency group of its own, so it never cancels a newer push's CI. */
const CONCURRENCY_GROUP = expression(
  "github.run_attempt == '1' && format('ci-{0}', github.ref) || format('ci-rerun-{0}', github.run_id)",
);
const TITLE_CHECK_IF = "always() && github.event_name == 'pull_request'";

/** TST-092: the step of the macOS job reporting a run by hand as a commit status of its commit, the state in `STATE`. */
const MACOS_STATUS_RUN =
  'gh api "repos/$GITHUB_REPOSITORY/statuses/$GITHUB_SHA" -f state="$STATE" -f context="macOS (ci/macos)" -f target_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"';
const BY_HAND = "github.event_name == 'workflow_dispatch'";
const isMacosStatus = (step: Step) => step.run?.trim() === MACOS_STATUS_RUN;

/** TST-121: the step running the matrix's shard of the mutation gate, which together run `just mutants-gate`. */
const SHARD_RUN = `nix develop -c just mutants-gate-shard ${expression("matrix.shard")} ${expression("strategy.job-total")}`;
const SHARDED = "mutants-gate";
const SHARD_RECIPE = "mutants-gate-shard";

/** The recipe a step runs (`nix develop -c just <recipe>`, or a shard of the mutation gate), if it is one. */
const recipeOf = (step: Step) => (step.run?.trim() === SHARD_RUN ? SHARDED : RUN.exec(step.run?.trim() ?? "")?.[1]);

/** TST-121: a job of shards 1 to n alone, each run to its end (no other shard cancelled when one fails). */
function runsEveryShard({ strategy }: Job): boolean {
  const matrix = strategy?.matrix ?? {};
  const shards = matrix.shard;
  return (
    strategy?.["fail-fast"] === false &&
    Object.keys(matrix).join() === "shard" &&
    Array.isArray(shards) &&
    shards.length > 0 &&
    shards.every((shard, index) => shard === index + 1)
  );
}

const validShardStep = (id: string, job: Job, step: Step) =>
  id === "mutants" && step.run?.trim() === SHARD_RUN && runsEveryShard(job);

/** The jobs running each recipe, in workflow order. */
function jobsByRecipe(workflow: Workflow): Map<string, string[]> {
  const ranBy = new Map<string, string[]>();
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const recipe = recipeOf(step);
      if (recipe !== undefined) ranBy.set(recipe, [...(ranBy.get(recipe) ?? []), id]);
    }
  }
  return ranBy;
}

/** Only default success gating and literal false preserve the blocking contract. */
const propagates = (part: Job | Step) => part["continue-on-error"] === undefined || part["continue-on-error"] === false;
const unguarded = (step: Step) => step.if === undefined && propagates(step);

function blockingRecipe(workflow: Workflow, id: string, recipe: string): boolean {
  const job = workflow.jobs[id];
  if (job === undefined || job.if !== undefined || !propagates(job) || !/^ubuntu-[\w.-]+$/.test(job["runs-on"] ?? "")) {
    return false;
  }
  if (job.defaults?.run?.shell !== undefined || workflow.defaults?.run?.shell !== undefined) return false;
  const steps = job.steps ?? [];
  const setup = steps.findIndex((step) => step.uses === SETUP_USES && unguarded(step));
  return (
    setup !== -1 &&
    steps.some(
      (step, index) =>
        index > setup &&
        recipeOf(step) === recipe &&
        unguarded(step) &&
        step.shell === undefined &&
        (recipe === SHARDED ? validShardStep(id, job, step) : job.strategy?.matrix === undefined),
    )
  );
}

/** TST-070, TST-118 */
function checkRecipes({ workflow, recipes, ci }: Inputs, ranBy: Map<string, string[]>, problems: string[]) {
  if (!workflow.on?.push?.branches?.includes("master") || !workflow.on || !("pull_request" in workflow.on)) {
    problems.push(`${WORKFLOW} must run on pushes to master and on pull requests`);
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === REQUIRED_GATE) continue;
    const steps = job.steps ?? [];
    if (!steps.some((step) => step.uses === SETUP_USES)) {
      problems.push(`job ${id} does not use ${SETUP_USES}`);
    }
    for (const step of steps) {
      if (step.run === undefined || isMacosStatus(step)) continue;
      const recipe = recipeOf(step);
      if (recipe === undefined) {
        problems.push(`job ${id} runs \`${step.run.trim()}\`, not \`nix develop -c just <recipe>\``);
      } else if (!(recipe in recipes)) {
        problems.push(`job ${id} runs \`just ${recipe}\`, which the justfile does not define`);
      }
      if (step.run.trim() === SHARD_RUN && !(SHARD_RECIPE in recipes)) {
        problems.push(`job ${id} runs \`just ${SHARD_RECIPE}\`, which the justfile does not define`);
      }
      if (recipe === SHARDED && !validShardStep(id, job, step)) {
        problems.push(
          `job ${id} must run every shard of ${SHARDED} to its end: matrix shard 1 to n alone, fail-fast false`,
        );
      }
    }
  }
  const blocking = new Set([workflow.jobs[REQUIRED_GATE]?.needs ?? []].flat());
  for (const recipe of ci) {
    if (!(ranBy.get(recipe) ?? []).some((id) => blocking.has(id) && blockingRecipe(workflow, id, recipe))) {
      problems.push(
        `\`just ci\` runs ${recipe}, no job of ${WORKFLOW} runs it as an unconditional, failure-propagating step in the required aggregate (pull requests too)`,
      );
    }
  }
  for (const [recipe, ids] of ranBy) {
    if (ci.includes(recipe) || !(recipe in recipes)) continue;
    for (const id of ids) problems.push(`job ${id} runs \`just ${recipe}\`, which \`just ci\` does not`);
  }
}

/** TST-118: the one status branch protection requires, which every job of `just ci` blocks. */
function checkRequiredGate({ workflow }: Inputs, problems: string[]) {
  const gate = workflow.jobs[REQUIRED_GATE];
  if (gate === undefined) {
    problems.push("job required must aggregate the blocking CI jobs");
    return;
  }
  if (gate.name !== "required CI") {
    problems.push("job required must be named `required CI`");
  }
  const needs = [gate.needs ?? []].flat();
  if (needs.length !== REQUIRED_JOBS.length || REQUIRED_JOBS.some((id) => !needs.includes(id) || !workflow.jobs[id])) {
    problems.push(`job required must need exactly ${REQUIRED_JOBS.join(", ")}`);
  }
  if (gate.if !== "always()") {
    problems.push("job required must run with `always()`");
  }
  const [guard, title, ...extra] = gate.steps ?? [];
  if (
    gate["runs-on"] !== "ubuntu-latest" ||
    !propagates(gate) ||
    gate.strategy !== undefined ||
    gate.defaults?.run?.shell !== undefined ||
    workflow.defaults?.run?.shell !== undefined ||
    guard === undefined ||
    extra.length > 0 ||
    !unguarded(guard) ||
    guard.shell !== undefined ||
    guard.env?.RESULTS !== expression("toJSON(needs)") ||
    guard.run?.trim() !== REQUIRED_RUN
  ) {
    problems.push("job required must fail unless every blocking job succeeded");
  }
  // TST-132: an edit would cancel the running CI and start it over.
  const events = workflow.on?.pull_request?.types ?? [];
  if (events.join() !== PULL_REQUEST_EVENTS.join()) {
    problems.push(`${WORKFLOW} must run on opened, synchronized and reopened pull requests only, never on edits`);
  }
  // TST-131: the title, as it is now, must reach Bash as data, and the step must block the aggregate if validation fails.
  if (
    title?.name !== TITLE_CHECK ||
    title.if !== TITLE_CHECK_IF ||
    title.shell !== "bash" ||
    title.env?.PR_TITLE !== undefined ||
    title.env?.PR_URL !== expression("github.event.pull_request.url") ||
    title.env.GH_TOKEN !== expression("github.token") ||
    title.run?.trim().split("\n")[0] !== TITLE_READ ||
    gate.permissions?.["pull-requests"] !== "read" ||
    !propagates(title)
  ) {
    problems.push("job required must check the pull request title without masking failure");
  }
}

/** TST-132 */
function checkTitleEdit({ workflow, titleEdit }: Inputs, problems: string[]) {
  if (workflow.concurrency?.group !== CONCURRENCY_GROUP) {
    problems.push(`${WORKFLOW} must give a rerun a concurrency group of its own: ${CONCURRENCY_GROUP}`);
  }
  const triggers = Object.keys(titleEdit.on ?? {});
  const types = titleEdit.on?.pull_request_target?.types ?? [];
  const reruns = Object.values(titleEdit.jobs).some(
    (job) =>
      job.if === TITLE_EDIT_IF &&
      job.permissions?.actions === "write" &&
      // On the job: a description edit skips it, and must not cancel a recheck waiting for its run.
      job.concurrency?.group === `ci-title-edit-${expression("github.event.pull_request.number")}` &&
      titleEdit.concurrency === undefined &&
      (job.steps ?? []).some(
        (step) =>
          unguarded(step) &&
          step.run?.trim() === TITLE_RERUN &&
          step.env?.SHA === expression("github.event.pull_request.head.sha") &&
          step.env.PR === expression("github.event.pull_request.number") &&
          step.env.HEAD_REPO === expression("github.event.pull_request.head.repo.full_name") &&
          step.env.GH_TOKEN === expression("github.token"),
      ),
  );
  if (triggers.join() !== "pull_request_target" || types.join() !== "edited" || !reruns) {
    problems.push(
      `${TITLE_EDIT} must rerun required CI of the pull request's last CI run, once it finished, when its title is edited, and only then`,
    );
  }
}

/** TST-071 */
function checkPins({ setup, workflows }: Inputs, problems: string[]) {
  const PINNED = /^[^@]+@(v\d+|[0-9a-f]{40})$/;
  const steps = [
    ...workflows.flatMap((other) => Object.values(other.jobs).flatMap((job) => job.steps ?? [])),
    ...setup.runs.steps,
  ];
  for (const { uses } of steps) {
    if (uses !== undefined && !uses.startsWith("./") && !PINNED.test(uses)) {
      problems.push(`${uses} is pinned neither by a major tag nor by a commit SHA`);
    }
  }
}

const setupStep = (setup: Action, action: string) =>
  setup.runs.steps.find((step) => step.uses?.startsWith(`${action}@`));

/** TST-072 */
function checkCaches(inputs: Inputs, problems: string[]) {
  const { workflow, setup } = inputs;
  const cachix = setupStep(setup, "cachix/cachix-action");
  if (cachix?.with?.name !== "omfp") problems.push(`${SETUP} must use the omfp Cachix cache`);
  const pushes = [
    `github.event_name == 'push' && ${ON_MASTER}`,
    "inputs.push-pull-request == 'true' && github.event.pull_request.head.repo.full_name == github.repository",
  ];
  if (cachix?.with?.skipPush !== expression(`!(${pushes.join(" || ")})`)) {
    problems.push(`${SETUP} must push to Cachix on pushes to master, and on pull requests from this repository`);
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const setupWith = job.steps?.find((step) => step.uses === SETUP_USES)?.with;
    if (id !== SHELL_JOB && setupWith?.["push-pull-request"] !== undefined) {
      problems.push(`job ${id} must not push to Cachix on pull requests: only ${SHELL_JOB} does`);
    }
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === REQUIRED_GATE) continue;
    const setupWith = job.steps?.find((step) => step.uses === SETUP_USES)?.with;
    if (setupWith?.["cachix-auth-token"] !== expression("secrets.CACHIX_AUTH_TOKEN")) {
      problems.push(`job ${id} must hand ${SETUP_USES} the CACHIX_AUTH_TOKEN secret`);
    }
  }
}

/** TST-073: every job running the e2e or desktop tests builds its own web bundle (`with-web-bundle`, seconds). */
function checkBundle({ workflow }: Inputs, ranBy: Map<string, string[]>, problems: string[]) {
  const ids = new Set(["test-e2e", "test-desktop"].flatMap((recipe) => ranBy.get(recipe) ?? []));
  for (const id of ids) {
    const job = workflow.jobs[id];
    const waits = [job?.needs ?? []].flat().filter((need) => need !== SHELL_JOB);
    const download = job?.steps?.some((step) => step.uses?.startsWith("actions/download-artifact@"));
    if (job?.env?.OMFP_WEB_BUNDLE !== undefined || waits.length > 0 || download) {
      problems.push(`job ${id} must build its own web bundle, waiting for no job but ${SHELL_JOB}`);
    }
  }
}

/** TST-075 */
function checkDisk({ setup }: Inputs, problems: string[]) {
  const setupIndex = (action: string) => setup.runs.steps.findIndex((step) => step.uses?.startsWith(`${action}@`));
  const pool = setupIndex("wimpysworld/nothing-but-nix");
  const install = setupIndex("cachix/install-nix-action");
  if (pool === -1 || install === -1 || pool > install) {
    problems.push(`${SETUP} must run wimpysworld/nothing-but-nix before cachix/install-nix-action`);
  }
  if (!/^build-dir = \/nix\/build$/m.test(setup.runs.steps[install]?.with?.extra_nix_config ?? "")) {
    problems.push(`${SETUP} must make Nix build in /nix/build (extra_nix_config: build-dir = /nix/build)`);
  }
  if (setupStep(setup, "cachix/cachix-action")?.with?.useDaemon === "false") {
    problems.push(`${SETUP} must keep the cachix daemon, which pushes what a failing job built`);
  }
}

/** TST-076 */
function checkShellJob({ workflow }: Inputs, problems: string[]) {
  const isLinux = (job: Job) => job["runs-on"]?.startsWith("ubuntu-") ?? false;
  const shellJob = workflow.jobs[SHELL_JOB];
  if (shellJob === undefined || !isLinux(shellJob) || (shellJob.steps ?? []).some((step) => step.run !== undefined)) {
    problems.push(`job ${SHELL_JOB} must only set up the dev shell on a Linux runner`);
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id !== SHELL_JOB && id !== REQUIRED_GATE && isLinux(job) && ![job.needs ?? []].flat().includes(SHELL_JOB)) {
      problems.push(`job ${id} must need ${SHELL_JOB}, which builds the Linux dev shell once`);
    }
  }
}

/** TST-092 */
function checkMacos({ workflow, macosLabel }: Inputs, problems: string[]) {
  const MACOS_RECIPES = ["test-desktop", "package"];
  const MACOS_IF =
    "github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'ci/macos')";
  const LABEL_IF =
    "github.event.label.name == 'ci/macos' && github.event.pull_request.head.repo.full_name == github.repository";
  const DISPATCH = 'gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref "$BRANCH"';
  const macos = Object.values(workflow.jobs).filter((job) => /^macos-\d+$/.test(job["runs-on"] ?? ""));
  const labeled = macos.some((job) => {
    const ran = (job.steps ?? []).map(recipeOf);
    return job.if === MACOS_IF && MACOS_RECIPES.every((recipe) => ran.includes(recipe));
  });
  if (!labeled) {
    problems.push(
      `one job on a macOS runner must run ${MACOS_RECIPES.join(" and ")} on pushes to master, by hand and on pull requests labeled ci/macos only`,
    );
  }
  if (!workflow.on || !("workflow_dispatch" in workflow.on)) {
    problems.push(`${WORKFLOW} must run by hand (workflow_dispatch) for the ci/macos label`);
  }
  // The pull request's own run shows the job skipped; the run by hand the label starts is no check of the pull
  // request, so the job reports that run on its commit, the pull request's head.
  const status = (step: Step | undefined, condition: string, state: string) =>
    step !== undefined &&
    isMacosStatus(step) &&
    step.if === condition &&
    step.env?.STATE === state &&
    step.env.GH_TOKEN === expression("github.token");
  const RESULT = expression(
    "job.status == 'success' && 'success' || job.status == 'cancelled' && 'error' || 'failure'",
  );
  const reports = macos.some((job) => {
    const steps = job.steps ?? [];
    return (
      job.if === MACOS_IF &&
      job.permissions?.statuses === "write" &&
      status(steps[0], BY_HAND, "pending") &&
      status(steps.at(-1), `always() && ${BY_HAND}`, RESULT)
    );
  });
  const writers = Object.values(workflow.jobs).filter((job) => job.permissions?.statuses === "write");
  if (!reports || writers.length !== 1 || workflow.permissions?.statuses !== undefined) {
    problems.push(
      'the macOS job must report a run by hand as the commit status "macOS (ci/macos)" of its commit, pending first and its result last, with statuses: write on that job only',
    );
  }
  const triggers = Object.keys(macosLabel.on ?? {});
  const types = macosLabel.on?.pull_request?.types ?? [];
  const dispatches = Object.values(macosLabel.jobs).some(
    (job) =>
      job.if === LABEL_IF &&
      job.permissions?.actions === "write" &&
      (job.steps ?? []).some(
        (step) =>
          step.run?.trim() === DISPATCH &&
          step.env?.BRANCH === expression("github.event.pull_request.head.ref") &&
          step.env.GH_TOKEN === expression("github.token"),
      ),
  );
  if (triggers.join() !== "pull_request" || types.join() !== "labeled" || !dispatches) {
    problems.push(
      `${MACOS_LABEL} must run ${WORKFLOW} on the branch of a pull request labeled ci/macos, and only then`,
    );
  }
}

/** ENV-071: the recipes building the release packages, and the runner of each job running one. */
export const RELEASE_RECIPES: Record<string, string> = {
  "package-linux": "ubuntu-latest",
  "package-appimage": "ubuntu-latest",
  "package-flatpak": "ubuntu-latest",
  "package-macos": "macos-15",
};
const TAG_ONLY = "github.ref_type == 'tag'";
const RELEASE_TAG = expression(`${TAG_ONLY} && github.ref_name || ''`);
const DRAFT = /gh release create "\$TAG" dist\/\* --draft\b/;

/** ENV-071 */
function checkRelease({ release, recipes }: Inputs, problems: string[]) {
  if (!release.on?.push?.tags?.includes("v*")) problems.push(`${RELEASE} must run on pushed v* tags`);
  if (release.on?.workflow_dispatch === undefined) problems.push(`${RELEASE} must run by hand too (workflow_dispatch)`);
  if (release.permissions?.contents !== "read") problems.push(`${RELEASE} must only read the contents by default`);
  if (release.env?.OMFP_RELEASE_TAG !== RELEASE_TAG) {
    problems.push(`${RELEASE} must give the packages the tag as OMFP_RELEASE_TAG: ${RELEASE_TAG}`);
  }
  const packageJobs: string[] = [];
  for (const [recipe, runner] of Object.entries(RELEASE_RECIPES)) {
    if (!(recipe in recipes)) problems.push(`the justfile has no recipe ${recipe}`);
    const found = Object.entries(release.jobs).filter(([, job]) =>
      (job.steps ?? []).some((step) => step.run?.trim() === `nix develop -c just ${recipe}`),
    );
    const [entry, ...more] = found;
    if (entry === undefined || more.length > 0) {
      problems.push(`${RELEASE} must run \`just ${recipe}\` in one job`);
      continue;
    }
    const [id, job] = entry;
    packageJobs.push(id);
    const steps = job.steps ?? [];
    const setup = steps.findIndex((step) => step.uses === SETUP_USES);
    const runs = steps.findIndex((step) => step.run?.trim() === `nix develop -c just ${recipe}`);
    const recipesRun = steps.filter((step) => RUN.test(step.run?.trim() ?? "")).length;
    const uploads = steps.some(
      (step) => step.uses?.startsWith("actions/upload-artifact@") && step.with?.path === "dist/",
    );
    if (setup < 0 || setup > runs || recipesRun !== 1 || !uploads || job.if !== undefined) {
      problems.push(
        `${RELEASE}: job ${id} must set up the dev shell, then run only \`just ${recipe}\` on every run and upload dist/`,
      );
    }
    if (job["runs-on"] !== runner) problems.push(`${RELEASE}: job ${id} must run on ${runner}`);
  }
  const writers = Object.entries(release.jobs).filter(([, job]) => job.permissions?.contents === "write");
  for (const [id, job] of writers) {
    if (job.if !== TAG_ONLY) problems.push(`${RELEASE}: job ${id} writes the contents, so it must run on tags only`);
  }
  const [writer, ...others] = writers;
  if (writer === undefined || others.length > 0) {
    problems.push(`${RELEASE} must have one job that writes the contents, the release's`);
    return;
  }
  const [id, job] = writer;
  const needs = typeof job.needs === "string" ? [job.needs] : (job.needs ?? []);
  const steps = job.steps ?? [];
  const drafts =
    steps.some((step) => step.uses?.startsWith("actions/download-artifact@")) &&
    steps.some((step) => step.run?.includes("sha256sum -- * > SHA256SUMS")) &&
    steps.some((step) => step.run?.includes("contrib/release/notes.sh") && DRAFT.test(step.run));
  if (!packageJobs.every((need) => needs.includes(need)) || !drafts) {
    problems.push(
      `${RELEASE}: job ${id} must wait for every package job and draft the release with the packages, their SHA256SUMS and contrib/release/notes.sh`,
    );
  }
}

/** Every problem of the workflows against the justfile, once each. */
export function check(inputs: Inputs): string[] {
  const problems: string[] = [];
  const ranBy = jobsByRecipe(inputs.workflow);
  checkRecipes(inputs, ranBy, problems);
  checkRequiredGate(inputs, problems);
  checkPins(inputs, problems);
  checkCaches(inputs, problems);
  checkBundle(inputs, ranBy, problems);
  checkDisk(inputs, problems);
  checkShellJob(inputs, problems);
  checkMacos(inputs, problems);
  checkTitleEdit(inputs, problems);
  checkRelease(inputs, problems);
  return [...new Set(problems)];
}

const yaml = async <T>(path: string) => Bun.YAML.parse(await Bun.file(path).text()) as T;

/** The repository's workflows and the recipes of `just` (run from the repository root). */
export async function read(just: string): Promise<Inputs> {
  const paths = [...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync()];
  return {
    workflow: await yaml<Workflow>(WORKFLOW),
    setup: await yaml<Action>(SETUP),
    recipes: ((await $`${just} --dump --dump-format json`.json()) as Recipes).recipes,
    ci: (await $`${just} --evaluate ci_recipes`.text()).trim().split(/\s+/),
    release: await yaml<Workflow>(RELEASE),
    macosLabel: await yaml<Workflow>(MACOS_LABEL),
    titleEdit: await yaml<Workflow>(TITLE_EDIT),
    workflows: await Promise.all(paths.map((path) => yaml<Workflow>(path))),
  };
}

if (import.meta.main) {
  await $`actionlint`;
  const problems = check(await read(process.argv[2] ?? "just"));
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
}
