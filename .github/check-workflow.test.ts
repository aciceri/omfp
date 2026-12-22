// Run by `just check-workflow` from the repository root (`bun test ./.github`).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Action,
  check,
  type Inputs,
  MACOS_LABEL,
  RELEASE,
  read,
  TITLE_EDIT,
  WORKFLOW,
  type Workflow,
} from "./check-workflow.ts";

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

/** The repository's inputs with `ci-title-edit.yml` changed by `edit` (on a copy). */
function withTitleEdit(edit: (workflow: Workflow) => void): Inputs {
  const titleEdit = structuredClone(repository.titleEdit);
  edit(titleEdit);
  return { ...repository, titleEdit };
}

/** The repository's inputs with `release.yml` changed by `edit` (on a copy). */
function withRelease(edit: (workflow: Workflow) => void): Inputs {
  const release = structuredClone(repository.release);
  edit(release);
  return { ...repository, release };
}

/** The job of `release.yml` (a copy's) with the id `id`. */
function job(workflow: Workflow, id: string) {
  const found = workflow.jobs[id];
  if (found === undefined) throw new Error(`no job ${id} in ${RELEASE}`);
  return found;
}

/** The repository's inputs with the dev-shell action changed by `edit` (on a copy). */
function withSetup(edit: (setup: Action) => void): Inputs {
  const setup = structuredClone(repository.setup);
  edit(setup);
  return { ...repository, setup };
}

const nonblocking = (recipe: string) =>
  `\`just ci\` runs ${recipe}, no job of ${WORKFLOW} runs it as an unconditional, failure-propagating step in the required aggregate (pull requests too)`;

describe("check-workflow", () => {
  // spec: TST-112
  test("the repository's workflows pass", () => {
    expect(check(repository)).toEqual([]);
  });

  // spec: TST-131
  test("required CI validates the PR title using the same types as the commit hook", () => {
    const script = job(repository.workflow, "required").steps?.find(
      (step) => step.name === "Check pull request title",
    )?.run;
    if (script === undefined) throw new Error("Missing pull request title check");
    // The step reads the title with `gh api`: a stand-in prints the one under test.
    const bin = mkdtempSync(join(tmpdir(), "omfp-gh-"));
    writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\n" "$FAKE_TITLE"\n', { mode: 0o755 });
    for (const [title, expected] of [
      ["feat: add a command", 0],
      ["fix(ci): preserve the build", 0],
      ["refactor(api)!: remove a legacy endpoint", 0],
      ["chore!: drop a compatibility shim", 0],
      ["docs: document `omfp` and $(exit 3)", 0],
      ["chore(nix): update flake.lock", 0],
      ["Clean up the repository layout", 1],
      ["unknown: add a command", 1],
      ["fix(): preserve the build", 1],
      ["fix(two words): preserve the build", 1],
      ["fix:missing space", 1],
      ["fix:   ", 1],
      ["fix: valid\nsecond line", 1],
      ["$(exit 0)", 1],
      ["", 1],
    ] as const) {
      const result = Bun.spawnSync(["bash", "-e", "-c", script], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_TITLE: title,
          PR_URL: "https://example.test/pr",
        },
      });
      expect(result.exitCode, JSON.stringify(title)).toBe(expected);
      if (expected !== 0) expect(result.stdout.toString()).toContain("::error::");
    }
    rmSync(bin, { recursive: true, force: true });
  });

  // spec: TST-132
  test("an edit never runs CI; a title edit reruns only required CI, which reads the current title", () => {
    const onEdits = withWorkflow((workflow) => {
      workflow.on = {
        ...workflow.on,
        pull_request: {
          types: ["opened", "synchronize", "reopened", "edited"],
        },
      };
    });
    expect(check(onEdits)).toContain(
      `${WORKFLOW} must run on opened, synchronized and reopened pull requests only, never on edits`,
    );
    const rerun = `${TITLE_EDIT} must rerun required CI of the pull request's last CI run, once it finished, when its title is edited, and only then`;
    for (const change of [
      (workflow: Workflow) => {
        workflow.on = { pull_request_target: { types: ["edited", "synchronize"] } };
      },
      (workflow: Workflow) => {
        workflow.on = { pull_request: { types: ["edited"] } };
      },
      (workflow: Workflow) => {
        for (const step of Object.values(workflow.jobs).flatMap((found) => found.steps ?? [])) step.if = "false";
      },
      (workflow: Workflow) => {
        for (const found of Object.values(workflow.jobs)) delete found.if;
      },
      (workflow: Workflow) => {
        for (const found of Object.values(workflow.jobs)) delete found.permissions;
      },
      (workflow: Workflow) => {
        for (const found of Object.values(workflow.jobs)) {
          workflow.concurrency = found.concurrency;
          delete found.concurrency;
        }
      },
      (workflow: Workflow) => {
        for (const step of Object.values(workflow.jobs).flatMap((found) => found.steps ?? [])) step.run = "true";
      },
    ]) {
      expect(check(withTitleEdit(change))).toContain(rerun);
    }
    const shared = withWorkflow((workflow) => {
      workflow.concurrency = { group: "ci-${{ github.ref }}" };
    });
    expect(check(shared).some((problem) => problem.includes("must give a rerun a concurrency group of its own"))).toBe(
      true,
    );
  });

  // spec: TST-131
  test("the required gate cannot skip or mask the title check, nor take the event's stale title", () => {
    for (const change of [
      { if: "false" },
      { "continue-on-error": true },
      { env: { PR_TITLE: "feat: fake title" } },
      {
        env: {
          GH_TOKEN: "${{ github.token }}",
          PR_URL: "${{ github.event.pull_request.url }}",
          PR_TITLE: "${{ github.event.pull_request.title }}",
        },
      },
      { run: "PR_TITLE=feat\ntrue" },
    ]) {
      const weakened = withWorkflow((workflow) => {
        const step = job(workflow, "required").steps?.find(
          (candidate) => candidate.name === "Check pull request title",
        );
        Object.assign(step ?? {}, change);
      });
      expect(check(weakened)).toContain("job required must check the pull request title without masking failure");
    }
  });

  // spec: TST-112
  test("removing the Linux desktop job fails, though the macOS job runs the recipe on pushes", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.jobs["test-desktop"];
      }),
    );
    expect(problems).toContain(nonblocking("test-desktop"));
  });

  // spec: TST-112
  test("removing the Linux package job fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        delete workflow.jobs.package;
      }),
    );
    expect(problems).toContain(nonblocking("package"));
  });

  // spec: TST-112
  test("a job running a recipe `just ci` does not fails", () => {
    const problems = check(
      withWorkflow((workflow) => {
        workflow.jobs.check?.steps?.push({ run: "nix develop -c just serve" });
      }),
    );
    expect(problems).toContain("job check runs `just serve`, which `just ci` does not");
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

  // spec: TST-070, TST-118
  test("a required recipe cannot move to a job outside the aggregate", () => {
    const problems = check(
      withWorkflow((workflow) => {
        const original = job(workflow, "test-ts");
        workflow.jobs.replacement = structuredClone(original);
        original.steps = original.steps?.filter((step) => step.run === undefined) ?? [];
      }),
    );
    expect(problems).toContain(nonblocking("test-ts"));
  });

  // spec: TST-070, TST-118
  test("a blocking job cannot skip its recipe or allow it to fail", () => {
    for (const edit of [
      (workflow: Workflow) => {
        job(workflow, "test-ts")["continue-on-error"] = "${{ true }}";
      },
      (workflow: Workflow) => {
        job(workflow, "test-ts").if = "false";
      },
      (workflow: Workflow) => {
        job(workflow, "test-ts").strategy = { matrix: { include: [] } };
      },
      (workflow: Workflow) => {
        job(workflow, "test-ts")["runs-on"] = "macos-15";
      },
      (workflow: Workflow) => {
        Object.assign(job(workflow, "test-ts").steps?.at(-1) ?? {}, {
          if: "false",
        });
      },
      (workflow: Workflow) => {
        Object.assign(job(workflow, "test-ts").steps?.at(-1) ?? {}, {
          "continue-on-error": true,
        });
      },
      (workflow: Workflow) => {
        Object.assign(job(workflow, "test-ts").steps?.at(-1) ?? {}, {
          shell: "echo {0}",
        });
      },
      (workflow: Workflow) => {
        Object.assign(job(workflow, "test-ts").steps?.at(-2) ?? {}, {
          if: "false",
        });
      },
    ]) {
      expect(check(withWorkflow(edit))).toContain(nonblocking("test-ts"));
    }
  });

  // spec: TST-118
  test("the aggregate cannot skip its guard or allow it to fail", () => {
    for (const change of [{ if: "false" }, { "continue-on-error": true }, { shell: "echo {0}" }]) {
      const problems = check(
        withWorkflow((workflow) => {
          Object.assign(job(workflow, "required").steps?.[0] ?? {}, change);
        }),
      );
      expect(problems).toContain("job required must fail unless every blocking job succeeded");
    }
    const problems = check(
      withWorkflow((workflow) => {
        job(workflow, "required")["continue-on-error"] = true;
      }),
    );
    expect(problems).toContain("job required must fail unless every blocking job succeeded");
  });

  // spec: TST-070, TST-121
  test("the plain mutation gate cannot replace the shard command", () => {
    const replace = (workflow: Workflow, keepMatrix: boolean) => {
      const mutants = job(workflow, "mutants");
      const step = mutants.steps?.find((step) => step.run?.includes("just mutants-gate-shard"));
      if (step === undefined) throw new Error("no mutants-gate-shard step");
      step.run = "nix develop -c just mutants-gate";
      if (!keepMatrix) delete mutants.strategy;
    };
    for (const keepMatrix of [false, true]) {
      const problems = check(withWorkflow((workflow) => replace(workflow, keepMatrix)));
      expect(problems).toContain(nonblocking("mutants-gate"));
      expect(problems).toContain(
        "job mutants must run every shard of mutants-gate to its end: matrix shard 1 to n alone, fail-fast false",
      );
    }
    expect(
      check(
        withWorkflow((workflow) => {
          job(workflow, "mutants").strategy = { "fail-fast": false, matrix: { shard: [1, 2] } };
        }),
      ),
    ).toEqual([]);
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

  // spec: ENV-071
  test("every release package is built by a job of its own, on every run, without writing", () => {
    expect(
      check(
        withRelease((release) => {
          delete release.jobs.appimage;
        }),
      ),
    ).toContain(`${RELEASE} must run \`just package-appimage\` in one job`);
    expect(
      check(
        withRelease((release) => {
          job(release, "flatpak").if = "github.ref_type == 'tag'";
        }),
      ),
    ).toContain(
      `${RELEASE}: job flatpak must set up the dev shell, then run only \`just package-flatpak\` on every run and upload dist/`,
    );
    expect(
      check(
        withRelease((release) => {
          job(release, "linux").steps?.pop();
        }),
      ),
    ).toContain(
      `${RELEASE}: job linux must set up the dev shell, then run only \`just package-linux\` on every run and upload dist/`,
    );
    expect(
      check(
        withRelease((release) => {
          job(release, "macos")["runs-on"] = "macos-15-intel";
        }),
      ),
    ).toContain(`${RELEASE}: job macos must run on macos-15`);
    const writing = check(
      withRelease((release) => {
        job(release, "linux").permissions = { contents: "write" };
      }),
    );
    expect(writing).toContain(`${RELEASE}: job linux writes the contents, so it must run on tags only`);
    expect(writing).toContain(`${RELEASE} must have one job that writes the contents, the release's`);
  });

  // spec: ENV-071
  test("the release runs on tags and by hand, and only its tag-only job drafts it", () => {
    expect(
      check(
        withRelease((release) => {
          delete release.on?.workflow_dispatch;
        }),
      ),
    ).toContain(`${RELEASE} must run by hand too (workflow_dispatch)`);
    expect(
      check(
        withRelease((release) => {
          if (release.on?.push !== undefined) release.on.push.tags = ["release-*"];
        }),
      ),
    ).toContain(`${RELEASE} must run on pushed v* tags`);
    expect(
      check(
        withRelease((release) => {
          release.permissions = { contents: "write" };
        }),
      ),
    ).toContain(`${RELEASE} must only read the contents by default`);
    expect(
      check(
        withRelease((release) => {
          delete job(release, "release").if;
        }),
      ),
    ).toContain(`${RELEASE}: job release writes the contents, so it must run on tags only`);
    expect(
      check(
        withRelease((release) => {
          job(release, "release").needs = ["linux", "appimage", "macos"];
        }),
      ),
    ).toContain(
      `${RELEASE}: job release must wait for every package job and draft the release with the packages, their SHA256SUMS and contrib/release/notes.sh`,
    );
    expect(
      check(
        withRelease((release) => {
          job(release, "release").steps = job(release, "release").steps?.filter((step) => step.name !== "Checksums");
        }),
      ),
    ).toContain(
      `${RELEASE}: job release must wait for every package job and draft the release with the packages, their SHA256SUMS and contrib/release/notes.sh`,
    );
    expect(
      check(
        withRelease((release) => {
          delete release.env;
        }),
      ),
    ).toContain(
      `${RELEASE} must give the packages the tag as OMFP_RELEASE_TAG: \${{ github.ref_type == 'tag' && github.ref_name || '' }}`,
    );
  });

  // spec: ENV-071
  test("every release package is a recipe of the justfile", () => {
    const recipes = { ...repository.recipes };
    delete recipes["package-macos"];
    expect(check({ ...repository, recipes })).toContain("the justfile has no recipe package-macos");
  });
});
