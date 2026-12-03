// Run by `just check-workflow` from the repository root (`bun test ./.github`).
import { describe, expect, test } from "bun:test";
import { type Action, check, type Inputs, MACOS_LABEL, read, WORKFLOW, type Workflow } from "./check-workflow.ts";

const repository = await read(process.env.JUST ?? "just");

/** The repository's inputs with `ci.yml` changed by `edit` (on a copy). */
function withWorkflow(edit: (workflow: Workflow) => void): Inputs {
  const workflow = structuredClone(repository.workflow);
  edit(workflow);
  return { ...repository, workflow };
}

/** The repository's inputs with `ci-macos-label.yml` changed by `edit` (on a copy). */
function withMacosLabel(edit: (workflow: Workflow) => void): Inputs {
  const macosLabel = structuredClone(repository.macosLabel);
  edit(macosLabel);
  return { ...repository, macosLabel };
}

/** The repository's inputs with the dev-shell action changed by `edit` (on a copy). */
function withSetup(edit: (setup: Action) => void): Inputs {
  const setup = structuredClone(repository.setup);
  edit(setup);
  return { ...repository, setup };
}

describe("check-workflow", () => {
  // spec: TST-112
  test("the repository's workflows pass", () => {
    expect(check(repository)).toEqual([]);
  });

  // spec: TST-112
  test("removing the Linux desktop job fails, though the macOS job runs the recipe on pushes", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.jobs["test-desktop"];
      }),
    );
    expect(problems).toContain(
      "`just ci` runs test-desktop, no job of .github/workflows/ci.yml does on every run (pull requests too)",
    );
  });

  // spec: TST-112
  test("removing the Linux package job fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.jobs.package;
      }),
    );
    expect(problems).toContain(
      "`just ci` runs package, no job of .github/workflows/ci.yml does on every run (pull requests too)",
    );
  });

  // spec: TST-112
  test("a job running a recipe `just ci` does not fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        workflow.jobs.check?.steps?.push({ run: "nix develop -c just serve-next" });
      }),
    );
    expect(problems).toContain("job check runs `just serve-next`, which `just ci` does not");
  });

  // spec: TST-112
  test("a desktop job waiting for another job's web bundle fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const job = workflow.jobs["test-desktop"];
        if (job !== undefined) job.env = { OMFP_WEB_BUNDLE: "../web-bundle" };
      }),
    );
    expect(problems).toContain("job test-desktop must build its own web bundle, waiting for no job but dev-shell");
  });

  // spec: TST-072
  test("a job other than dev-shell pushing to Cachix on pull requests fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const setup = workflow.jobs.check?.steps?.find((step) => step.uses === "./.github/actions/dev-shell");
        if (setup?.with !== undefined) setup.with["push-pull-request"] = "true";
      }),
    );
    expect(problems).toContain("job check must not push to Cachix on pull requests: only dev-shell does");
  });

  // spec: TST-072
  test("a dev-shell action without the cargo cache report fails", () => {
    const problems = check(
      withSetup((setup) => {
        setup.runs.steps = setup.runs.steps.filter((step) => !step.uses?.startsWith("srz-zumix/post-run-action@"));
      }),
    );
    expect(problems).toContain(
      ".github/actions/dev-shell/action.yml must report the cargo cache's hit and sizes in the job summary",
    );
  });

  // spec: TST-072
  test("saving the cargo cache off master or restoring it in every job fails", () => {
    const problem =
      ".github/actions/dev-shell/action.yml must restore the cargo cache in Rust jobs only and save it on master only";
    const rustCache = (setup: Action) => setup.runs.steps.find((step) => step.uses?.startsWith("Swatinem/rust-cache@"));
    const everyRef = check(
      withSetup((setup) => {
        const step = rustCache(setup);
        if (step?.with !== undefined) step.with["save-if"] = "true";
      }),
    );
    const everyJob = check(
      withSetup((setup) => {
        const step = rustCache(setup);
        if (step !== undefined) delete step.if;
      }),
    );
    expect(everyRef).toContain(problem);
    expect(everyJob).toContain(problem);
  });

  // spec: TST-072
  test("a cargo cache in a job that builds no Rust, or none in one that does, fails", () => {
    const setupOf = (workflow: Workflow, id: string) =>
      workflow.jobs[id]?.steps?.find((step) => step.uses === "./.github/actions/dev-shell");
    const typescript = check(
      withWorkflow((workflow) => {
        const setup = setupOf(workflow, "test-ts");
        if (setup?.with !== undefined) setup.with.rust = "true";
      }),
    );
    const desktop = check(
      withWorkflow((workflow) => {
        const setup = setupOf(workflow, "test-desktop");
        if (setup?.with !== undefined) delete setup.with.rust;
      }),
    );
    expect(typescript).toContain(
      'job test-ts must restore the cargo cache (rust: "true") exactly when it builds the desktop shell (check, test-desktop)',
    );
    expect(desktop).toContain(
      'job test-desktop must restore the cargo cache (rust: "true") exactly when it builds the desktop shell (check, test-desktop)',
    );
  });

  // spec: TST-118
  test("removing the required aggregate gate fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.jobs.required;
      }),
    );
    expect(problems).toContain("job required must aggregate the blocking CI jobs");
  });

  // spec: TST-118
  test("the required gate waits for every job of `just ci`, mutation testing included", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const required = workflow.jobs.required;
        if (required !== undefined)
          required.needs = ["check", "test-ts", "test-contract", "test-e2e", "test-desktop", "package"];
      }),
    );
    expect(problems).toContain(
      "job required must need exactly check, test-ts, test-contract, test-e2e, test-desktop, package, mutants",
    );
  });

  // spec: TST-121
  test("a mutation gate skipping a shard, or cancelling the others when one fails, fails", () => {
    const problem =
      "job mutants must run every shard of mutants-gate to its end: matrix shard 1 to n alone, fail-fast false";
    const skipped = check(
      withWorkflow((workflow) => {
        const matrix = workflow.jobs.mutants?.strategy?.matrix;
        if (matrix !== undefined) matrix.shard = [1, 3];
      }),
    );
    const cancelling = check(
      withWorkflow((workflow) => {
        const strategy = workflow.jobs.mutants?.strategy;
        if (strategy !== undefined) delete strategy["fail-fast"];
      }),
    );
    expect(skipped).toContain(problem);
    expect(cancelling).toContain(problem);
  });

  // spec: TST-118
  test("the required gate runs after failed or skipped dependencies", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const required = workflow.jobs.required;
        if (required !== undefined) delete required.if;
      }),
    );
    expect(problems).toContain("job required must run with `always()`");
  });

  // spec: TST-118
  test("the required gate fails unless every dependency succeeded", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const required = workflow.jobs.required;
        const step = required?.steps?.[0];
        if (step !== undefined) step.run = "true";
      }),
    );
    expect(problems).toContain("job required must fail unless every blocking job succeeded");
  });

  // spec: TST-118
  test("the required gate keeps the status name configured in the ruleset", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const required = workflow.jobs.required as (typeof workflow.jobs)[string] & { name?: string };
        required.name = "renamed";
      }),
    );
    expect(problems).toContain("job required must be named `required CI`");
  });

  // spec: TST-092
  test("the macOS job runs on pull requests only with the ci/macos label", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const macos = workflow.jobs.macos;
        if (macos !== undefined) delete macos.if;
      }),
    );
    expect(problems).toContain(
      "one job on a macOS runner must run test-desktop and package on pushes to master, by hand and on pull requests labeled ci/macos only",
    );
  });

  // spec: TST-092
  test("CI runs by hand, as the ci/macos label starts it", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.on?.workflow_dispatch;
      }),
    );
    expect(problems).toContain(`${WORKFLOW} must run by hand (workflow_dispatch) for the ci/macos label`);
  });

  // spec: TST-092
  test("only the ci/macos label starts CI on a pull request's branch", () => {
    const message = `${MACOS_LABEL} must run ${WORKFLOW} on the branch of a pull request labeled ci/macos, and only then`;
    const anyLabel = check(
      withMacosLabel((workflow) => {
        for (const job of Object.values(workflow.jobs)) delete job.if;
      }),
    );
    expect(anyLabel).toContain(message);
    const everyPush = check(
      withMacosLabel((workflow) => {
        workflow.on = { pull_request: null };
      }),
    );
    expect(everyPush).toContain(message);
  });

  // spec: TST-092
  test("a run by hand reports the macOS job as a commit status of the pull request's head", () => {
    const message =
      'the macOS job must report a run by hand as the commit status "macOS (ci/macos)" of its commit, pending first and its result last, with statuses: write on that job only';
    const noResult = check(
      withWorkflow((workflow) => {
        workflow.jobs.macos?.steps?.pop();
      }),
    );
    expect(noResult).toContain(message);
    const noPending = check(
      withWorkflow((workflow) => {
        workflow.jobs.macos?.steps?.shift();
      }),
    );
    expect(noPending).toContain(message);
    const noPermission = check(
      withWorkflow((workflow) => {
        const macos = workflow.jobs.macos;
        if (macos !== undefined) delete macos.permissions;
      }),
    );
    expect(noPermission).toContain(message);
    const everyJob = check(
      withWorkflow((workflow) => {
        workflow.permissions = { contents: "read", statuses: "write" };
      }),
    );
    expect(everyJob).toContain(message);
  });
});
