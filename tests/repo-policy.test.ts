/**
 * Guards the repository policy in `.github/rulesets/default-branch.json` (issue #132):
 * `main` takes changes only through a pull request with the required checks, and the
 * release flow approves the `pull_request` workflow runs for every required check context.
 *
 * The ruleset file only works while the release flow approves the workflows that produce
 * the contexts it requires: a required check from a workflow outside `REQUIRED_WORKFLOWS`
 * would stay `action_required` and leave every release PR pending forever. These
 * assertions keep the two in step without needing GitHub access.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { stripJsonComments } from "../src/jsonc.js";
import { REQUIRED_WORKFLOWS } from "../scripts/release.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function readRuleset(): unknown {
  // WHY: parse the ruleset through the same JSONC tolerator the runtime uses
  // for `mcp.json`, so a future maintainer can add `// WHY: …` style comments to
  // `.github/rulesets/default-branch.json` (mirroring the convention used
  // throughout `src/`) without breaking these tests. The functions below
  // narrow `unknown` into the rule parameters and required contexts.
  const parsed: unknown = JSON.parse(stripJsonComments(readRepoFile(".github/rulesets/default-branch.json")));
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The parameters of a rule (an empty object for rules without parameters). */
function ruleParameters(ruleset: unknown, type: string): Record<string, unknown> {
  assert.ok(isRecord(ruleset), "ruleset must be a JSON object");
  const rules = ruleset["rules"];
  assert.ok(Array.isArray(rules), "ruleset must have a rules array");
  const rule = rules.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry["type"] === type);
  assert.ok(rule !== undefined, `ruleset is missing the ${type} rule`);
  const parameters = rule["parameters"];
  if (parameters === undefined) return {};
  assert.ok(isRecord(parameters), `${type} parameters must be an object`);
  return parameters;
}

/** The required check contexts, in file order. */
function requiredContexts(ruleset: unknown): string[] {
  const parameters = ruleParameters(ruleset, "required_status_checks");
  const checks = parameters["required_status_checks"];
  assert.ok(Array.isArray(checks), "required_status_checks.required_status_checks must be an array");
  return checks.map((check) => {
    assert.ok(isRecord(check), "each required status check must be an object");
    const context = check["context"];
    assert.ok(typeof context === "string", "each required status check needs a string context");
    return context;
  });
}

/**
 * Which workflow produces each required check context. `ci.yml` produces several
 * contexts, so the mapping is per context rather than per workflow.
 */
const CONTEXT_WORKFLOWS: Readonly<Record<string, string>> = {
  "check (22)": "ci.yml",
  "check (24)": "ci.yml",
  "test (macos-latest)": "ci.yml",
  "test (windows-latest)": "ci.yml",
  "workflow-lint": "workflow-lint.yml",
  "pr-title": "pr-title.yml",
  "gitleaks": "secret-scan.yml",
  "semgrep": "semgrep.yml",
  "dependency-review": "dependency-review.yml",
};

const EXPECTED_REQUIRED_CONTEXTS: readonly string[] = Object.keys(CONTEXT_WORKFLOWS).sort();

describe("default-branch ruleset policy", () => {
  it("protects main against deletion, force pushes, and non-linear history", () => {
    const ruleset = readRuleset();
    ruleParameters(ruleset, "deletion");
    ruleParameters(ruleset, "non_fast_forward");
    ruleParameters(ruleset, "required_linear_history");
    assert.ok(isRecord(ruleset));
    assert.equal(ruleset["enforcement"], "active");
  });

  it("requires a pull request but no approval, so a solo maintainer can merge", () => {
    const parameters = ruleParameters(readRuleset(), "pull_request");
    assert.equal(parameters["required_approving_review_count"], 0);
    assert.equal(parameters["require_code_owner_review"], false);
    assert.equal(parameters["dismiss_stale_reviews_on_push"], false);
    assert.equal(parameters["require_last_push_approval"], false);
    assert.equal(parameters["required_review_thread_resolution"], false);
    // WHY: the release flow merges with `gh pr merge --squash`, and linear history
    // already rejects merge commits; rebase stays available for stacked PRs.
    const mergeMethods = parameters["allowed_merge_methods"];
    assert.ok(Array.isArray(mergeMethods), "allowed_merge_methods must be an array");
    assert.ok(mergeMethods.includes("squash"), "squash merge must stay allowed for the release flow");
  });

  it("requires branches to be up to date and the full set of PR checks", () => {
    const parameters = ruleParameters(readRuleset(), "required_status_checks");
    assert.equal(parameters["strict_required_status_checks_policy"], true);
    assert.deepEqual(requiredContexts(readRuleset()).sort(), [...EXPECTED_REQUIRED_CONTEXTS]);
  });

  it("requires the windows test now that it is blocking", () => {
    assert.ok(requiredContexts(readRuleset()).includes("test (windows-latest)"));
    // WHY: a job-level `continue-on-error` would make the required check pass while
    // the Windows leg is actually failing, silently restoring the issue #54 exemption.
    assert.ok(!readRepoFile(".github/workflows/ci.yml").includes("continue-on-error"));
  });

  it("has no bypass actors", () => {
    const ruleset = readRuleset();
    assert.ok(isRecord(ruleset));
    assert.deepEqual(ruleset["bypass_actors"], []);
  });
});

describe("release workflow approval coverage", () => {
  it("maps every required context to a workflow", () => {
    for (const context of requiredContexts(readRuleset())) {
      assert.ok(
        Object.hasOwn(CONTEXT_WORKFLOWS, context),
        `required check "${context}" has no entry in CONTEXT_WORKFLOWS — add the workflow that produces it`,
      );
    }
  });

  it("approves every workflow that produces a required context", () => {
    for (const [context, workflow] of Object.entries(CONTEXT_WORKFLOWS)) {
      assert.ok(
        REQUIRED_WORKFLOWS.includes(workflow),
        `"${context}" comes from ${workflow}, which REQUIRED_WORKFLOWS does not approve`,
      );
    }
  });

  it("approves only workflows that record pull_request runs", () => {
    // WHY: only pull_request runs attach their check runs to the release PR, so the
    // approve step is meaningless for a workflow without a pull_request trigger — and
    // workflow_dispatch runs never satisfy required PR status checks (#150).
    for (const workflow of REQUIRED_WORKFLOWS) {
      const contents = readRepoFile(`.github/workflows/${workflow}`);
      assert.match(contents, /^ {2}pull_request:/m, `${workflow} must declare pull_request`);
      assert.ok(
        !contents.includes("dispatches this workflow") && !contents.includes("dispatched by publish.yml"),
        `${workflow} must not claim publish.yml dispatches it (publish.yml approves pull_request runs instead)`,
      );
    }
    const release = readRepoFile("scripts/release.ts");
    for (const forbidden of ['"workflow", "run"', "/dispatches"]) {
      assert.ok(
        !release.includes(forbidden),
        `scripts/release.ts must approve pull_request runs rather than dispatching workflows (found ${forbidden})`,
      );
    }
  });

  it("declares merge_group and merge-queue-safe concurrency on every required workflow", () => {
    // WHY: when a merge queue is enabled (e.g. if the repo moves to an organization,
    // issue #138; omitted from default-branch.json while under a personal User account
    // because the GitHub rulesets API rejects merge_queue with HTTP 422 there), every
    // required status check must report on merge_group, key concurrency with github.ref
    // so non-PR events do not collapse to an empty group, and only cancel-in-progress
    // on pull_request so queued merge_group runs are not cancelled mid-flight.
    for (const workflow of REQUIRED_WORKFLOWS) {
      const contents = readRepoFile(`.github/workflows/${workflow}`);
      assert.match(contents, /^ {2}merge_group:/m, `${workflow} must declare merge_group`);
      assert.match(
        contents,
        /^concurrency:\n(?: {2}#.*\n)* {2}group: .*github\.ref.*\n(?: {2}#.*\n)* {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/m,
        `${workflow} concurrency must include github.ref in group and gate cancel-in-progress on pull_request`,
      );
    }
  });

  it("documents every required context in AGENTS.md", () => {
    const agents = readRepoFile("AGENTS.md");
    for (const context of requiredContexts(readRuleset())) {
      assert.ok(agents.includes(`\`${context}\``), `AGENTS.md does not mention the required check "${context}"`);
    }
  });
});

describe("release flow never writes main directly", () => {
  it("has no command that pushes a commit or branch to main", () => {
    // WHY: the ruleset requires a pull request, so the only accepted path onto `main`
    // is the release PR merge (issue #131). A direct push would also fail at runtime.
    const release = readRepoFile("scripts/release.ts");
    for (const forbidden of [":main", "refs/heads/main", "origin main"]) {
      assert.ok(
        !release.includes(forbidden),
        `scripts/release.ts must not push to main (found "${forbidden}"); land the release through the release PR`,
      );
    }
  });
});

describe("coverage and Qlty maintainability policy", () => {
  it("configures test:coverage in package.json to emit both spec to stdout and lcov to lcov.info", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string> };
    const coverageScript = pkg.scripts["test:coverage"];
    assert.ok(coverageScript !== undefined, "package.json must declare a test:coverage script");
    assert.ok(coverageScript.includes("--test-reporter=spec"), "test:coverage must declare spec reporter");
    assert.ok(coverageScript.includes("--test-reporter-destination=stdout"), "spec reporter must output to stdout");
    assert.ok(coverageScript.includes("--test-reporter=lcov"), "test:coverage must declare lcov reporter");
    assert.ok(coverageScript.includes("--test-reporter-destination=lcov.info"), "lcov reporter must output to lcov.info");
    assert.ok(coverageScript.includes("--test-coverage-lines=95"), "coverage lines floor must stay 95%");
    assert.ok(coverageScript.includes("--test-coverage-branches=85"), "coverage branches floor must stay 85%");
    assert.ok(coverageScript.includes("--test-coverage-functions=83"), "coverage functions floor must stay 83%");
  });

  it("ignores lcov.info and Qlty cache directories in .gitignore", () => {
    const gitignore = readRepoFile(".gitignore");
    assert.match(gitignore, /^lcov\.info$/m, ".gitignore must ignore lcov.info");
    assert.match(gitignore, /^\.qlty\/\*$/m, ".gitignore must ignore .qlty/*");
    assert.match(gitignore, /^!\.qlty\/qlty\.toml$/m, ".gitignore must preserve .qlty/qlty.toml");
  });

  it("uploads lcov.info in ci.yml via SHA-pinned qltysh/qlty-action/coverage over OIDC with skip-errors enabled", () => {
    const ci = readRepoFile(".github/workflows/ci.yml");
    assert.match(
      ci,
      /uses: qltysh\/qlty-action\/coverage@[0-9a-f]{40} # v\d+\.\d+\.\d+/,
      "ci.yml must pin qltysh/qlty-action/coverage with a 40-char SHA and version comment",
    );
    assert.match(ci, /id-token: write/, "check job must grant id-token: write for OIDC coverage upload");
    assert.match(ci, /oidc: true/, "coverage upload must authenticate via OIDC");
    assert.match(ci, /files: lcov\.info/, "coverage upload must specify lcov.info");
    assert.match(ci, /format: lcov/, "coverage upload must specify lcov format");
    assert.match(ci, /strip-prefix: \$\{\{ github\.workspace \}\}/, "coverage upload must strip github.workspace prefix");
    assert.match(ci, /skip-errors: true/, "coverage upload must set skip-errors: true");
  });

  it("declares the default plugin source and keeps third-party linters disabled in .qlty/qlty.toml", () => {
    const qltyToml = readRepoFile(".qlty/qlty.toml");
    assert.ok(
      qltyToml.includes('[[source]]\nname = "default"\ndefault = true'),
      '.qlty/qlty.toml must declare [[source]] name = "default" default = true so plugin definitions resolve',
    );
    assert.ok(
      qltyToml.includes("[smells.file_complexity]"),
      ".qlty/qlty.toml must configure [smells.file_complexity] rather than unsupported [rules]",
    );
    assert.ok(!qltyToml.includes("[rules]"), ".qlty/qlty.toml must not contain unsupported [rules] table");
    for (const linter of ["eslint", "semgrep", "gitleaks", "actionlint", "trufflehog", "osv-scanner"]) {
      assert.ok(
        qltyToml.includes(`name = "${linter}"\nmode = "disabled"`),
        `.qlty/qlty.toml must disable ${linter} to avoid duplicate linter runs`,
      );
    }
  });

  it("configures [smells.file_complexity] with threshold 100 in .qlty/qlty.toml", () => {
    // WHY: strip `#` comment lines before matching. The section's own WHY block quotes
    // `threshold = 100`, so a raw text match would keep passing after the real key was deleted or
    // changed to any 3-digit value — the guard has to read the config, not the prose.
    const qltyToml = readRepoFile(".qlty/qlty.toml")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    // WHY: Qlty reports `count >= threshold`, so 100 is the ceiling: it sits above the largest
    // analysed `src/` module (server-manager.ts, 90) so a fix/feat PR never needs an opportunistic
    // split, while the previous 1,000 let multi-concern modules accumulate unchecked.
    assert.match(
      qltyToml,
      /\[smells\.file_complexity\]\s*\nenabled\s*=\s*true\s*\nthreshold\s*=\s*100(?!\d)/,
      ".qlty/qlty.toml must configure [smells.file_complexity] with enabled = true and threshold = 100",
    );
  });

  it("includes CI, Qlty Maintainability, and Code Coverage badges in README.md", () => {
    const readme = readRepoFile("README.md");
    assert.ok(readme.includes("actions/workflows/ci.yml/badge.svg?branch=main"), "README.md must include CI status badge");
    assert.ok(readme.includes("https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension/maintainability.svg"));
    assert.ok(readme.includes("https://qlty.sh/gh/irahardianto/projects/pi-mcp-extension/coverage.svg"));
  });

  it("configures pi-mcp/max-return-statements with max 4 on src/**/*.ts in eslint.config.mjs", () => {
    const eslintConfig = readRepoFile("eslint.config.mjs");
    assert.match(
      eslintConfig,
      /"pi-mcp\/max-return-statements":\s*\[\s*"error",\s*\{\s*max:\s*4\s*\}\s*\]/,
      "eslint.config.mjs must configure pi-mcp/max-return-statements with max: 4 as error",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts"\],[\s\S]*?"pi-mcp\/max-return-statements"/,
      "eslint.config.mjs must scope pi-mcp/max-return-statements to src/**/*.ts",
    );
  });

  it("configures @typescript-eslint/max-params with max 5 in eslint.config.mjs", () => {
    const eslintConfig = readRepoFile("eslint.config.mjs");
    assert.match(
      eslintConfig,
      /"@typescript-eslint\/max-params":\s*\[\s*"error",\s*\{\s*max:\s*5\s*\}\s*\]/,
      "eslint.config.mjs must enforce @typescript-eslint/max-params with max: 5 (Qlty's function-parameters threshold, and the limit that keeps the 5-argument ToolDefinition.execute callback legal) so npm run lint catches a 6-parameter function before Qlty does",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["tests\/\*\*\/\*\.ts"\][\s\S]*?"@typescript-eslint\/max-params":\s*"off"/,
      "eslint.config.mjs must turn @typescript-eslint/max-params off for tests/**/*.ts (fast-check fc.property combinators pass one callback parameter per arbitrary)",
    );
  });

  it("enforces max-return-statements AST policy on direct returns and nested callbacks", async () => {
    const { RuleTester } = await import("eslint");
    // @ts-expect-error -- WHY: eslint.config.mjs is a pure JS flat config module without ambient type declarations.
    const { maxReturnStatementsRule } = (await import("../eslint.config.mjs")) as {
      maxReturnStatementsRule: import("eslint").Rule.RuleModule;
    };
    const ruleTester = new RuleTester();
    ruleTester.run("pi-mcp/max-return-statements", maxReturnStatementsRule, {
      valid: [
        {
          code: "function ok() { if (a) return 1; if (b) return 2; if (c) return 3; return 4; }",
          options: [{ max: 4 }],
        },
        {
          code: "const okArrow = () => { if (a) return 1; return 2; };",
          options: [{ max: 4 }],
        },
        {
          code: "class Service { run() { if (a) return 1; if (b) return 2; return 3; } }",
          options: [{ max: 4 }],
        },
        {
          code: "function okWithCallbacks() { [].map(() => { return 1; return 2; }); return 3; return 4; }",
          options: [{ max: 4 }],
        },
      ],
      invalid: [
        {
          code: "function tooManyDirect() { if (a) return 1; if (b) return 2; if (c) return 3; if (d) return 4; return 5; }",
          options: [{ max: 4 }],
          errors: [
            {
              message:
                "Function 'tooManyDirect' has too many return statements (5). Maximum allowed is 4. Extract cohesive helper functions or named handlers instead of accumulating branches or inline callbacks.",
            },
          ],
        },
        {
          code: "function outerWithCallbacks() { [].map(() => { return 1; }); [].map(() => { return 2; }); [].map(() => { return 3; }); [].map(() => { return 4; }); [].map(() => { return 5; }); }",
          options: [{ max: 4 }],
          errors: [
            {
              message:
                "Function 'outerWithCallbacks' has too many return statements (5). Maximum allowed is 4. Extract cohesive helper functions or named handlers instead of accumulating branches or inline callbacks.",
            },
          ],
        },
        {
          code: "class C { method() { if (a) return 1; if (b) return 2; if (c) return 3; if (d) return 4; return 5; } }",
          options: [{ max: 4 }],
          errors: [
            {
              message:
                "Function 'method' has too many return statements (5). Maximum allowed is 4. Extract cohesive helper functions or named handlers instead of accumulating branches or inline callbacks.",
            },
          ],
        },
        {
          code: "const arrowTooMany = () => { if (a) return 1; if (b) return 2; if (c) return 3; if (d) return 4; return 5; };",
          options: [{ max: 4 }],
          errors: [
            {
              message:
                "Function 'arrowTooMany' has too many return statements (5). Maximum allowed is 4. Extract cohesive helper functions or named handlers instead of accumulating branches or inline callbacks.",
            },
          ],
        },
      ],
    });
  });

  it("configures [smells.nested_control_flow] with threshold 5 in .qlty/qlty.toml", () => {
    const qltyToml = readRepoFile(".qlty/qlty.toml");
    assert.match(
      qltyToml,
      /\[smells\.nested_control_flow\]\s*\nenabled\s*=\s*true\s*\nthreshold\s*=\s*5/,
      ".qlty/qlty.toml must configure [smells.nested_control_flow] with enabled = true and threshold = 5",
    );
  });

  it("configures max-depth and 5-level control-flow AST guard on src and scripts in eslint.config.mjs", () => {
    const eslintConfig = readRepoFile("eslint.config.mjs");
    assert.match(
      eslintConfig,
      /"max-depth":\s*\[\s*"error",\s*4\s*\]/,
      "eslint.config.mjs must configure max-depth with 4 as error",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts",\s*"scripts\/\*\*\/\*\.ts"\][\s\S]*?"max-depth"/,
      "eslint.config.mjs must scope max-depth to src/**/*.ts and scripts/**/*.ts",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts",\s*"scripts\/\*\*\/\*\.ts"\][\s\S]*?"no-restricted-syntax"/,
      "eslint.config.mjs must scope no-restricted-syntax to src/**/*.ts and scripts/**/*.ts",
    );
    assert.match(
      eslintConfig,
      /MAX_CONTROL_FLOW_DEPTH_SELECTOR/,
      "eslint.config.mjs must reference MAX_CONTROL_FLOW_DEPTH_SELECTOR in no-restricted-syntax rule",
    );
  });

  it("enforces 5-level control-flow depth policy on blocks and chained ternaries via Linter", async () => {
    const { Linter } = await import("eslint");
    // @ts-expect-error -- WHY: eslint.config.mjs is a pure JS flat config module without ambient type declarations.
    const { MAX_CONTROL_FLOW_DEPTH_SELECTOR } = (await import("../eslint.config.mjs")) as {
      MAX_CONTROL_FLOW_DEPTH_SELECTOR: string;
    };
    const linter = new Linter({ configType: "flat" });
    const config = [
      {
        rules: {
          "max-depth": ["error", 4] as ["error", number],
          "no-restricted-syntax": [
            "error",
            { selector: MAX_CONTROL_FLOW_DEPTH_SELECTOR, message: "too deep" },
          ] as ["error", unknown],
        },
      },
    ];

    // Valid: 4 levels of blocks
    const validBlocks = linter.verify("if (a) { if (b) { if (c) { if (d) { x(); } } } }", config);
    assert.equal(validBlocks.length, 0);

    // Valid: 4 levels of chained ternaries
    const validTernary = linter.verify("const x = a ? (b ? (c ? (d ? 1 : 2) : 3) : 4) : 5;", config);
    assert.equal(validTernary.length, 0);

    // Invalid: 5 levels of blocks
    const invalidBlocks = linter.verify("if (a) { if (b) { if (c) { if (d) { if (e) { x(); } } } } }", config);
    assert.ok(invalidBlocks.length > 0);
    assert.ok(invalidBlocks.some((m) => m.ruleId === "max-depth" || m.ruleId === "no-restricted-syntax"));

    // Invalid: 5 levels of chained ternaries (reaches level 5 control flow)
    const invalidTernary = linter.verify("const x = a ? (b ? (c ? (d ? (e ? 1 : 2) : 3) : 4) : 5) : 6;", config);
    assert.ok(invalidTernary.length > 0);
    assert.ok(invalidTernary.some((m) => m.ruleId === "no-restricted-syntax" && m.message === "too deep"));
  });

  it("configures Qlty-aligned function complexity limits in eslint.config.mjs and .qlty/qlty.toml", () => {
    const eslintConfig = readRepoFile("eslint.config.mjs");
    assert.match(
      eslintConfig,
      /complexity:\s*\[\s*"error",\s*\{\s*max:\s*15\s*\}\s*\]/,
      "eslint.config.mjs must enable the built-in complexity rule with max: 15",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts"\],[^\n]*\n(?:.*\n)*?\s*complexity:\s*\[\s*"error",\s*\{\s*max:\s*15\s*\}\s*\]/,
      "eslint.config.mjs must scope the complexity rule to src/**/*.ts",
    );
    assert.match(
      eslintConfig,
      /"pi-mcp\/max-cognitive-complexity":\s*\[\s*"error",\s*\{\s*max:\s*15\s*\}\s*\]/,
      "eslint.config.mjs must configure pi-mcp/max-cognitive-complexity with max: 15 as error",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts"\],[^\n]*\n(?:.*\n)*?\s*"pi-mcp\/max-cognitive-complexity"/,
      "eslint.config.mjs must scope pi-mcp/max-cognitive-complexity to src/**/*.ts",
    );
    assert.match(
      eslintConfig,
      /"pi-mcp\/max-file-complexity":\s*\[\s*"error",\s*\{\s*max:\s*99\s*\}\s*\]/,
      "eslint.config.mjs must configure pi-mcp/max-file-complexity with max: 99 as error",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts"\],[^\n]*\n(?:.*\n)*?\s*"pi-mcp\/max-file-complexity"/,
      "eslint.config.mjs must scope pi-mcp/max-file-complexity to src/**/*.ts",
    );

    const qltyToml = readRepoFile(".qlty/qlty.toml");
    const strippedQltyToml = qltyToml
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    assert.match(
      strippedQltyToml,
      /\[smells\.function_complexity\]\s*\nenabled\s*=\s*true\s*\nthreshold\s*=\s*16(?!\d)/,
      ".qlty/qlty.toml must configure [smells.function_complexity] with enabled = true and threshold = 16",
    );
    const excludes = /exclude_patterns\s*=\s*\[([\s\S]*?)\]/.exec(qltyToml)?.[1] ?? "";
    assert.match(excludes, /"\.semgrep\/\*\*"/, ".qlty/qlty.toml must exclude .semgrep/** fixtures from analysis");
    assert.match(excludes, /"\*\.mjs"/, ".qlty/qlty.toml must exclude *.mjs build-time config from analysis");
    // WHY: the calibrated ceilings and the docs' "src/ only" scope depend on this exclusion.
    // Dropping `scripts/**` would pull `scripts/release.ts` (~1,030 lines, complexity 203) into the
    // analysed set, where `[smells.file_complexity]` would report it immediately.
    assert.match(
      excludes,
      /"scripts\/\*\*"/,
      ".qlty/qlty.toml must keep excluding scripts/** so the file/function ceilings stay scoped to src/",
    );
    assert.match(
      excludes,
      /"tests\/\*\*"/,
      ".qlty/qlty.toml must keep excluding tests/** so test fixtures do not drive the src/ ceilings",
    );
  });

  it("enforces Qlty-aligned cognitive complexity on branches, nesting, closures, recursion, and top-level anonymous callbacks", async () => {
    const { RuleTester } = await import("eslint");
    // @ts-expect-error -- WHY: eslint.config.mjs is a pure JS flat config module without ambient type declarations.
    const { maxCognitiveComplexityRule } = (await import("../eslint.config.mjs")) as {
      maxCognitiveComplexityRule: import("eslint").Rule.RuleModule;
    };
    const ruleTester = new RuleTester();
    ruleTester.run("pi-mcp/max-cognitive-complexity", maxCognitiveComplexityRule, {
      valid: [
        {
          code: "function flat(a, b, c) { if (a) return 1; if (b) return 2; if (c) return 3; return 0; }",
          options: [{ max: 15 }],
        },
        {
          code: "function fallbackChain(a) { if (a === 1) return 1; else if (a === 2) return 2; else if (a === 3) return 3; return 0; }",
          options: [{ max: 3 }],
        },
        {
          code: "function pick(cfg) { return cfg.a && cfg.b && cfg.c; }",
          options: [{ max: 1 }],
        },
        {
          code: "function walk(n) { if (n > 0) return 1; return 0; }",
          options: [{ max: 1 }],
        },
        {
          code: "export default function () { if (a) {} if (b) {} if (c) {} if (d) {} }",
          options: [{ max: 1 }],
        },
        {
          // WHY: a top-level anonymous callback has no enclosing named function frame, so it is
          // reported on its own frame only when it actually exceeds the limit.
          code: "const schema = wrap((a) => { if (a) {} });",
          options: [{ max: 1 }],
        },
        {
          // WHY: object-literal adapter methods (`open: (p) => open(p)`) and non-`this` member
          // calls (`now: () => Date.now()`) delegate rather than recurse (Qlty scores 0).
          code: "function makeDeps(open) { return { open: (p) => open(p), now: () => Date.now() }; }",
          options: [{ max: 1 }],
        },
        {
          // WHY: a non-arrow `function` callback rebinds `this`, so `this.run(...)` inside it is
          // not direct recursion of outer method `run` (Qlty scores 2 for `if` at depth 1).
          code: "class Service { run(xs) { xs.forEach(function (x) { if (x) this.run([]); }); } }",
          options: [{ max: 2 }],
        },
      ],
      invalid: [
        {
          // WHY: top-level anonymous callbacks (`z.preprocess((raw) => ...)`,
          // `.superRefine((cfg, ctx) => ...)`) have no enclosing named function, so they used to
          // be dropped entirely by the `<anonymous>` skip.
          code: "const schema = wrap((a) => { if (a === 1) {} if (a === 2) {} if (a === 3) {} if (a === 4) {} });",
          options: [{ max: 3 }],
          errors: [
            {
              message:
                "Function '<anonymous>' has cognitive complexity 4, above the maximum of 3. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code:
            "function tooComplex(a) {" +
            " if (a === 1) {} if (a === 2) {} if (a === 3) {} if (a === 4) {} if (a === 5) {}" +
            " if (a === 6) {} if (a === 7) {} if (a === 8) {} if (a === 9) {} if (a === 10) {}" +
            " if (a === 11) {} if (a === 12) {} if (a === 13) {} if (a === 14) {} if (a === 15) {}" +
            " if (a === 16) {} }",
          options: [{ max: 15 }],
          errors: [
            {
              message:
                "Function 'tooComplex' has cognitive complexity 16, above the maximum of 15. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function nested(a, b) { for (const x of a) { if (x) { if (b) { if (a) { if (b) { if (a) {} } } } } } }",
          options: [{ max: 15 }],
          errors: [
            {
              message:
                "Function 'nested' has cognitive complexity 21, above the maximum of 15. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function outer(a) { const run = () => { if (a) { return 1; } return 0; }; return run(); }",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'outer' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function sequences(a, b, c, d) { return (a && b) || (c ?? d); }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'sequences' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function walk(n) { if (n > 0) { return walk(n - 1); } return 0; }",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'walk' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "const walkArrow = (n) => { if (n > 0) { return walkArrow(n - 1); } return 0; };",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'walkArrow' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "class Service { recur(n) { if (n > 0) { return this.recur(n - 1); } return 0; } }",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'recur' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function walkClosure(xs) { xs.forEach((x) => { if (Array.isArray(x)) walkClosure(x); }); }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'walkClosure' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "class Service { recurClosure(xs) { xs.forEach((x) => { if (x) this.recurClosure([]); }); } }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'recurClosure' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "class Service { run(a) { if (a) {} else { if (a) {} } } }",
          options: [{ max: 3 }],
          errors: [
            {
              message:
                "Function 'run' has cognitive complexity 4, above the maximum of 3. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function elseIfElse(a, b) { if (a) {} else if (b) {} else {} }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'elseIfElse' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function withAugmented(a) { let x = 0; x += 1; x -= a; return x; }",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'withAugmented' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function withContinue(items) { for (const item of items) { if (!item) continue; } }",
          options: [{ max: 3 }],
          errors: [
            {
              message:
                "Function 'withContinue' has cognitive complexity 4, above the maximum of 3. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function withBreak() { for (;;) { break; } }",
          options: [{ max: 1 }],
          errors: [
            {
              message:
                "Function 'withBreak' has cognitive complexity 2, above the maximum of 1. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function withWhile(n) { let i = 0; while (i < n) { i += 1; break; } }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'withWhile' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
        {
          code: "function withDoWhile(n) { let i = 0; do { i += 1; break; } while (i < n); }",
          options: [{ max: 2 }],
          errors: [
            {
              message:
                "Function 'withDoWhile' has cognitive complexity 3, above the maximum of 2. Extract nested branches, loops, and inline callbacks into named helper functions.",
            },
          ],
        },
      ],
    });
  });

  it("configures [smells.boolean_logic] with threshold 4 in .qlty/qlty.toml", () => {
    const qltyToml = readRepoFile(".qlty/qlty.toml");
    assert.match(
      qltyToml,
      /\[smells\.boolean_logic\]\s*\nenabled\s*=\s*true\s*\nthreshold\s*=\s*4/,
      ".qlty/qlty.toml must configure [smells.boolean_logic] with enabled = true and threshold = 4",
    );
  });

  it("configures pi-mcp/max-boolean-operators with max 3 on src and scripts in eslint.config.mjs", () => {
    const eslintConfig = readRepoFile("eslint.config.mjs");
    assert.match(
      eslintConfig,
      /"pi-mcp\/max-boolean-operators":\s*\[\s*"error",\s*\{\s*max:\s*3\s*\}\s*\]/,
      "eslint.config.mjs must configure pi-mcp/max-boolean-operators with max: 3 as error",
    );
    assert.match(
      eslintConfig,
      /files:\s*\["src\/\*\*\/\*\.ts",\s*"scripts\/\*\*\/\*\.ts"\][\s\S]*?"pi-mcp\/max-boolean-operators"/,
      "eslint.config.mjs must scope pi-mcp/max-boolean-operators to src/**/*.ts and scripts/**/*.ts",
    );
  });

  it("enforces the boolean-operator cap on the whole expression, not per nested group", async () => {
    const { RuleTester } = await import("eslint");
    // @ts-expect-error -- WHY: eslint.config.mjs is a pure JS flat config module without ambient type declarations.
    const { maxBooleanOperatorsRule } = (await import("../eslint.config.mjs")) as {
      maxBooleanOperatorsRule: import("eslint").Rule.RuleModule;
    };
    const message = (count: number): string =>
      `Boolean expression has ${String(count)} logical operators (&& / ||), above the maximum of 3. Extract a named predicate or a constant lookup table instead of a long inline chain.`;
    const ruleTester = new RuleTester();
    ruleTester.run("pi-mcp/max-boolean-operators", maxBooleanOperatorsRule, {
      valid: [
        { code: "const ok = a && b && c && d;", options: [{ max: 3 }] },
        { code: "const ok = (a && b) || (c && d);", options: [{ max: 3 }] },
        { code: "const ok = a && (b || c) && d;", options: [{ max: 3 }] },
        { code: "if (a && b) { x(); } else if (c || d) { y(); }", options: [{ max: 3 }] },
        // WHY: `??` is a nullish fallback, not a multi-branch predicate; cognitive complexity governs it.
        { code: "const ok = a ?? b ?? c ?? d ?? e;", options: [{ max: 3 }] },
        { code: "const ok = messages.some((m) => /401/.test(m)) && ready;", options: [{ max: 3 }] },
      ],
      invalid: [
        {
          code: "const tooLong = a && b && c && d && e;",
          options: [{ max: 3 }],
          errors: [{ message: message(4) }],
        },
        {
          code: "const splitAcrossGroups = (a && b) || (c && d) || (e && f);",
          options: [{ max: 3 }],
          errors: [{ message: message(5) }],
        },
        {
          code: "if (a && b || c && d || e) { x(); }",
          options: [{ max: 3 }],
          errors: [{ message: message(4) }],
        },
        {
          code: "function guard(a) { return a.one || a.two || a.three || a.four || a.five; }",
          options: [{ max: 3 }],
          errors: [{ message: message(4) }],
        },
      ],
    });
  });

  it("documents the boolean-operator limit in AGENTS.md and CONTRIBUTING.md", () => {
    const agents = readRepoFile("AGENTS.md");
    assert.match(
      agents,
      /^[- ]+.*pi-mcp\/max-boolean-operators/m,
      "AGENTS.md must name the pi-mcp/max-boolean-operators rule",
    );
    assert.match(
      agents,
      /at `<= 3` logical operators/,
      "AGENTS.md must document the <= 3 logical-operator limit",
    );
    const contributing = readRepoFile("CONTRIBUTING.md");
    assert.match(
      contributing,
      /pi-mcp\/max-boolean-operators/,
      "CONTRIBUTING.md must name the pi-mcp/max-boolean-operators rule",
    );
  });

  it("documents the function-complexity standard in AGENTS.md and CONTRIBUTING.md", () => {
    const agents = readRepoFile("AGENTS.md");
    assert.match(
      agents,
      /cognitive and cyclomatic complexity `<= 15`/,
      "AGENTS.md must document the <= 15 cognitive and cyclomatic complexity limit",
    );
    assert.match(
      agents,
      /pi-mcp\/max-cognitive-complexity/,
      "AGENTS.md must name the pi-mcp/max-cognitive-complexity rule",
    );
    // WHY: assert the affirmative claim (rule name + `<default export>` exemption in the same
    // sentence), not a bare phrase that a negated sentence would also satisfy.
    assert.match(
      agents,
      /`pi-mcp\/max-cognitive-complexity` still reports a \*\*top-level\*\* anonymous callback[\s\S]{0,500}?only `<default export>` stays exempt/,
      "AGENTS.md must state that pi-mcp/max-cognitive-complexity reports top-level anonymous callbacks and exempts only <default export>",
    );
    assert.match(
      agents,
      /pi-mcp\/max-file-complexity/,
      "AGENTS.md must name the pi-mcp/max-file-complexity rule",
    );
    assert.match(
      agents,
      /augmented assignment \(`\+=`, `-=`, `\|\|=`, `&&=`, `\?\?=`/,
      "AGENTS.md must document augmented assignment scoring in cognitive complexity",
    );
    assert.doesNotMatch(
      agents,
      /extra 1 for `while` \/ `do-while` loop conditions/,
      "AGENTS.md must not retain the stale while/do-while loop-condition point claim",
    );
    const contributing = readRepoFile("CONTRIBUTING.md");
    assert.match(
      contributing,
      /npm run lint` enforces Qlty-aligned structural complexity limits on\s+`src\/\*\*\/\*\.ts`/,
      "CONTRIBUTING.md must note that npm run lint enforces structural complexity limits on src/**/*.ts",
    );
    assert.match(
      contributing,
      /Top-level anonymous\s+callbacks are covered too: only a `<default export>` is exempt\./,
      "CONTRIBUTING.md must state that top-level anonymous callbacks are covered and only <default export> is exempt",
    );
    assert.match(
      contributing,
      /pi-mcp\/max-file-complexity/,
      "CONTRIBUTING.md must name the pi-mcp/max-file-complexity rule",
    );
  });

  it("enforces Qlty-aligned aggregate per-file complexity via pi-mcp/max-file-complexity", async () => {
    const { RuleTester } = await import("eslint");
    // @ts-expect-error -- WHY: eslint.config.mjs is a pure JS flat config module without ambient type declarations.
    const { maxFileComplexityRule } = (await import("../eslint.config.mjs")) as {
      maxFileComplexityRule: import("eslint").Rule.RuleModule;
    };
    const message = (count: number, max: number): string =>
      `File has aggregate cognitive complexity ${String(count)}, above the maximum of ${String(max)} (matching Qlty [smells.file_complexity] threshold = 100). Extract cohesive pure policy or helper modules in a planned refactor instead of growing a multi-concern file.`;
    const ruleTester = new RuleTester();
    ruleTester.run("pi-mcp/max-file-complexity", maxFileComplexityRule, {
      valid: [
        {
          // Two functions scoring 2 each = 4 <= 4; nullish `??` chains do not inflate file complexity.
          code:
            "function f1(a, b, c) { if (a) return b ?? c ?? 0; if (b) return 1; return 2; }" +
            " function f2(d, e) { if (d) return 1; if (e) return 2; return 0; }",
          options: [{ max: 4 }],
        },
        {
          code: "export default function (a) { if (a) return 1; return 0; }",
          options: [{ max: 1 }],
        },
        {
          // Object-literal adapter methods delegating to imports/globals do not add fake recursion.
          code:
            "function makeDeps(open) { return { open: (p) => open(p), now: () => Date.now(), kill: (p) => process.kill(p) }; }" +
            " function check(a) { if (a) return 1; return 0; }",
          options: [{ max: 1 }],
        },
      ],
      invalid: [
        {
          // Each function individually is tiny (score 2 <= 15), but aggregate file score is 4 > 3.
          code:
            "function f1(a, b) { if (a) {} if (b) {} }" +
            " function f2(c, d) { if (c) {} if (d) {} }",
          options: [{ max: 3 }],
          errors: [{ message: message(4, 3) }],
        },
        {
          // Unlike per-function cognitive complexity, Qlty's file_complexity includes <default export>.
          code: "export default function (a, b) { if (a) {} if (b) {} }",
          options: [{ max: 1 }],
          errors: [{ message: message(2, 1) }],
        },
        {
          // Top-level anonymous callbacks and nested closures roll into the file total.
          code: "const schema = wrap((a, b) => { if (a) { if (b) {} } });",
          options: [{ max: 2 }],
          errors: [{ message: message(3, 2) }],
        },
        {
          // Logical `&&` / `||` runs, recursion, augmented assignments, and while/break loops count toward file total.
          code: "function walk(n, a, b) { while (a && b) { if (n > 0) return walk(n - 1); n -= 1; break; } return 0; }",
          options: [{ max: 6 }],
          errors: [{ message: message(7, 6) }],
        },
        {
          // Closure-wrapped recursion rolls into the file total just like Qlty (`if` at depth 1 = 2 + recursion = 3).
          code: "function walkTree(xs) { xs.forEach((x) => { if (Array.isArray(x)) walkTree(x); }); }",
          options: [{ max: 2 }],
          errors: [{ message: message(3, 2) }],
        },
        {
          // `if ... else if ... else` and `+=` / `-=` match Qlty's cognitive complexity (`readStructuredValue` / `authorize`).
          code: "function scan(a, b) { let depth = 0; if (a) { depth += 1; } else if (b) { depth -= 1; } else { return 0; } return depth; }",
          options: [{ max: 4 }],
          errors: [{ message: message(5, 4) }],
        },
      ],
    });
  });

  it("keeps typescript within typescript-eslint's supported peer range and ignores >= 7.0.0 in dependabot.yml", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      devDependencies: Record<string, string>;
    };
    const tsRange = pkg.devDependencies["typescript"];
    assert.ok(tsRange !== undefined, "package.json must declare typescript in devDependencies");
    assert.match(
      tsRange,
      /^[~^]?6\.0\./,
      "devDependencies.typescript must stay on 6.0.x while typescript-eslint requires >=4.8.4 <6.1.0",
    );

    const dependabot = readRepoFile(".github/dependabot.yml");
    assert.match(
      dependabot,
      /ignore:\s*\n(?:\s*#.*\n)*\s*-\s*dependency-name:\s*"typescript"\s*\n\s*versions:\s*\n\s*-\s*">= 7\.0\.0"/m,
      ".github/dependabot.yml must ignore typescript >= 7.0.0 until typescript-eslint supports TypeScript >=7.1",
    );
  });

  it("declares a valid Pi package gallery manifest with an existing preview image outside the npm tarball", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      description?: string;
      keywords?: string[];
      files?: string[];
      pi?: {
        image?: string;
        extensions?: string[];
        changelogPath?: string;
      };
    };
    assert.ok(
      typeof pkg.description === "string" && pkg.description.length > 0,
      "package.json must declare a non-empty description for the Pi package gallery",
    );
    assert.ok(
      Array.isArray(pkg.keywords) && pkg.keywords.includes("pi-package"),
      "package.json keywords must include 'pi-package' for pi.dev/packages discovery",
    );
    assert.deepEqual(
      pkg.files,
      ["src/", "README.md", "CHANGELOG.md", "LICENSE"],
      "package.json files must only ship src/, README.md, CHANGELOG.md, and LICENSE",
    );
    assert.equal(
      pkg.pi?.changelogPath,
      undefined,
      "package.json pi.changelogPath should stay unset so Pi 1.8+ reads the root CHANGELOG.md by default",
    );
    assert.deepEqual(
      pkg.pi?.extensions,
      ["./src/index.ts"],
      "package.json pi.extensions must point to ./src/index.ts",
    );
    const rawPrefix = "https://raw.githubusercontent.com/irahardianto/pi-mcp-extension/main/";
    assert.ok(
      typeof pkg.pi?.image === "string" && pkg.pi.image.startsWith(rawPrefix),
      "package.json pi.image must point to a raw.githubusercontent.com asset on main",
    );
    const relativeAssetPath = pkg.pi.image.slice(rawPrefix.length);
    assert.ok(
      existsSync(path.join(repoRoot, relativeAssetPath)),
      `pi.image target ${relativeAssetPath} must exist in the repository`,
    );
    assert.ok(
      !pkg.files.some((entry) => relativeAssetPath === entry || relativeAssetPath.startsWith(entry)),
      `pi.image target ${relativeAssetPath} must stay outside package.json files (${pkg.files.join(", ")})`,
    );
  });
});

const CHANGELOG_RELEASE_HEADING_RE =
  /^## \[(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\] - (\d{4})-(\d{2})-(\d{2})$/;

function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateChangelogFormat(changelog: string, packageVersion: string): void {
  assert.ok(!changelog.startsWith("\uFEFF"), "CHANGELOG.md must not start with a UTF-8 BOM");

  const unreleasedMarker = "## [Unreleased]";
  const firstMarkerIndex = changelog.indexOf(unreleasedMarker);
  assert.notEqual(
    firstMarkerIndex,
    -1,
    "CHANGELOG.md must contain a '## [Unreleased]' heading for scripts/release.ts",
  );
  assert.equal(
    changelog.lastIndexOf(unreleasedMarker),
    firstMarkerIndex,
    "CHANGELOG.md must contain '## [Unreleased]' only once so scripts/release.ts stamps the right section",
  );
  assert.ok(
    firstMarkerIndex === 0 || changelog[firstMarkerIndex - 1] === "\n",
    "CHANGELOG.md '## [Unreleased]' marker must start at column 0 of its own line for scripts/release.ts",
  );

  // WHY: match any `##` heading (even without an ASCII space, e.g. `##[1.2.3]` or `##\t[1.2.3]`)
  // because Pi's parseChangelog checks `line.startsWith("## ")` and would silently ignore malformed ones.
  const headings = changelog.split(/\r?\n/).filter((line) => /^##(?!#)/.test(line));
  assert.ok(headings.length >= 2, "CHANGELOG.md must have ## [Unreleased] and at least one released version");
  assert.equal(
    headings[0],
    unreleasedMarker,
    "CHANGELOG.md must start its level-2 headings with ## [Unreleased] for scripts/release.ts",
  );

  const releaseHeadings = headings.slice(1);
  const parsedVersions: Array<{ version: string; tuple: readonly [number, number, number] }> = [];
  for (const heading of releaseHeadings) {
    const match = CHANGELOG_RELEASE_HEADING_RE.exec(heading);
    assert.ok(
      match !== null,
      `CHANGELOG.md heading ${JSON.stringify(heading)} must match '## [X.Y.Z] - YYYY-MM-DD' (strict SemVer, no leading zeros) for Pi 1.8+ Extension Updates`,
    );
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    const year = Number(match[4]);
    const month = Number(match[5]);
    const day = Number(match[6]);
    assert.ok(
      isValidCalendarDate(year, month, day),
      `CHANGELOG.md heading ${JSON.stringify(heading)} must use a valid calendar date`,
    );
    parsedVersions.push({
      version: `${String(major)}.${String(minor)}.${String(patch)}`,
      tuple: [major, minor, patch],
    });
  }

  for (let index = 1; index < parsedVersions.length; index += 1) {
    const newer = parsedVersions[index - 1];
    const older = parsedVersions[index];
    assert.ok(newer !== undefined && older !== undefined);
    assert.ok(
      compareSemver(newer.tuple, older.tuple) > 0,
      `CHANGELOG.md versions must be unique and strictly descending (${newer.version} must be greater than ${older.version})`,
    );
  }

  assert.equal(
    parsedVersions[0]?.version,
    packageVersion,
    `CHANGELOG.md latest release heading (${parsedVersions[0]?.version ?? "none"}) must match package.json version (${packageVersion})`,
  );
}

function listPackedTarballFiles(): string[] {
  // WHY: invoking npm-cli.js directly via process.execPath avoids shell: true
  // and Windows Node 22+ EINVAL when spawning npm.cmd without a shell.
  const npmExecPath = process.env["npm_execpath"];
  const winNpmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const npmCli =
    typeof npmExecPath === "string" && /\.[cm]?js$/i.test(npmExecPath) && existsSync(npmExecPath)
      ? npmExecPath
      : process.platform === "win32" && existsSync(winNpmCli)
        ? winNpmCli
        : undefined;

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv["NODE_V8_COVERAGE"];

  const stdout =
    npmCli !== undefined
      ? execFileSync(process.execPath, [npmCli, "pack", "--dry-run", "--json"], {
          cwd: repoRoot,
          encoding: "utf8",
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : execFileSync("npm", ["pack", "--dry-run", "--json"], {
          cwd: repoRoot,
          encoding: "utf8",
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });

  const parsed: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(parsed) && parsed.length === 1, "npm pack --dry-run --json must return one package entry");
  const entry = parsed[0];
  assert.ok(isRecord(entry) && Array.isArray(entry["files"]), "npm pack entry must include a files array");
  return entry["files"].map((file) => {
    assert.ok(isRecord(file) && typeof file["path"] === "string", "each packed file entry must have a string path");
    return file["path"];
  });
}

describe("packaged changelog policy", () => {
  const TARBALL_LIST_RE = /npm pack --dry-run[^\n]*src\/, README\.md, CHANGELOG\.md, LICENSE, package\.json/;

  it("ships CHANGELOG.md at the package root with no extraneous files and keeps tarball docs in sync", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { files?: string[] };
    assert.ok(existsSync(path.join(repoRoot, "CHANGELOG.md")), "CHANGELOG.md must exist at the repository root");
    assert.ok(
      Array.isArray(pkg.files) && pkg.files.includes("CHANGELOG.md"),
      "package.json files must include CHANGELOG.md",
    );

    const packedFiles = listPackedTarballFiles();
    const expectedRootFiles = new Set(["CHANGELOG.md", "LICENSE", "README.md", "package.json"]);
    for (const rootFile of expectedRootFiles) {
      assert.ok(
        packedFiles.includes(rootFile),
        `npm pack --dry-run tarball must include ${rootFile} at the package root`,
      );
    }
    assert.ok(packedFiles.includes("src/index.ts"), "npm pack --dry-run tarball must include src/index.ts");
    for (const filePath of packedFiles) {
      if (expectedRootFiles.has(filePath)) continue;
      assert.match(
        filePath,
        /^src\/.+\.ts$/,
        `unexpected non-source file ${JSON.stringify(filePath)} in npm pack tarball`,
      );
      assert.doesNotMatch(
        filePath,
        /\.test\.ts$/,
        `test file ${JSON.stringify(filePath)} must not ship in npm pack tarball`,
      );
    }

    assert.match(
      readRepoFile("AGENTS.md"),
      TARBALL_LIST_RE,
      "AGENTS.md npm pack --dry-run note must match package.json files (src/, README.md, CHANGELOG.md, LICENSE, package.json)",
    );
    assert.match(
      readRepoFile("README.md"),
      TARBALL_LIST_RE,
      "README.md npm pack --dry-run note must match package.json files (src/, README.md, CHANGELOG.md, LICENSE, package.json)",
    );
  });

  it("keeps CHANGELOG.md compatible with Pi 1.8+ Extension Updates and the release workflow", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { version?: string };
    assert.ok(typeof pkg.version === "string" && pkg.version.length > 0, "package.json must declare version");
    validateChangelogFormat(readRepoFile("CHANGELOG.md"), pkg.version);
  });

  it("rejects malformed headings, leading-zero versions, bad dates, and misplaced Unreleased markers", () => {
    assert.throws(
      () => validateChangelogFormat("## [Unreleased]\n\n## [01.2.3] - 2026-12-29\n", "1.2.3"),
      /strict SemVer, no leading zeros/,
    );
    assert.throws(
      () => validateChangelogFormat("## [Unreleased]\n\n##[1.2.3] - 2026-12-29\n\n## [1.2.2] - 2026-12-28\n", "1.2.2"),
      /must match '## \[X\.Y\.Z\] - YYYY-MM-DD'/,
    );
    assert.throws(
      () => validateChangelogFormat("## [Unreleased]\n\n## [1.2.3] - 2026-02-30\n", "1.2.3"),
      /valid calendar date/,
    );
    assert.throws(
      () => validateChangelogFormat("## [Unreleased]\n\n## [1.2.2] - 2026-12-28\n\n## [1.2.3] - 2026-12-29\n", "1.2.2"),
      /strictly descending/,
    );
    assert.throws(
      () => validateChangelogFormat("Intro mentions ## [Unreleased]\n\n## [Unreleased]\n\n## [1.2.3] - 2026-12-29\n", "1.2.3"),
      /only once/,
    );
    assert.throws(
      () => validateChangelogFormat("\uFEFF## [Unreleased]\n\n## [1.2.3] - 2026-12-29\n", "1.2.3"),
      /UTF-8 BOM/,
    );
  });
});

describe("pre-merge smoke test policy", () => {
  /** The `## Pre-merge smoke test` section of CONTRIBUTING.md, up to the next top-level heading. */
  function smokeSection(): string {
    const contributing = readRepoFile("CONTRIBUTING.md");
    const start = contributing.indexOf("## Pre-merge smoke test");
    assert.notEqual(start, -1, "CONTRIBUTING.md must keep the '## Pre-merge smoke test' section");
    const rest = contributing.slice(start);
    const next = rest.indexOf("\n## ", 1);
    return next === -1 ? rest : rest.slice(0, next);
  }

  it("documents the headless RPC smoke recipe in CONTRIBUTING.md", () => {
    const section = smokeSection();
    assert.match(
      section,
      /node_modules\/\.bin\/pi/,
      "the smoke test must run the repository's vendored Pi (./node_modules/.bin/pi)",
    );
    assert.match(section, /--mode rpc/, "the smoke test must document the headless RPC recipe");
    assert.match(section, /PI_CODING_AGENT_DIR/, "the smoke test must isolate the agent directory");
    assert.match(
      section,
      /SMOKE_CWD/,
      "smoke.mjs must support SMOKE_CWD so project-trust checks run in a throwaway directory while resolving the repo's Pi binary",
    );
    assert.match(
      section,
      /SMOKE_ENTRY/,
      "smoke.mjs must support SMOKE_ENTRY so the packaged tarball can be driven by the same harness",
    );
  });

  it("extracts the npm pack tarball into /tmp/pi-mcp-smoke without double-nesting or losing ./node_modules/.bin/pi", () => {
    const section = smokeSection();
    assert.match(
      section,
      /tar -xzf pi-mcp-extension-\*\.tgz -C \/tmp\/pi-mcp-smoke(?:\s|$)/m,
      "npm pack archives already carry a top-level package/ prefix, so tar must extract to -C /tmp/pi-mcp-smoke",
    );
    assert.doesNotMatch(
      section,
      /tar -xzf pi-mcp-extension-\*\.tgz -C \/tmp\/pi-mcp-smoke\/package\b/,
      "extracting to -C /tmp/pi-mcp-smoke/package double-nests package/package/package.json",
    );
    assert.match(
      section,
      /npm --prefix \/tmp\/pi-mcp-smoke\/package install --omit=dev --omit=peer --ignore-scripts/,
      "the packaged artifact recipe must install runtime deps with npm --prefix from the repo root so ./node_modules/.bin/pi stays available",
    );
  });

  it("never routes the smoke test through a bare pi launcher", () => {
    const section = smokeSection();
    assert.doesNotMatch(
      section,
      /(?:^|[\s`|])pi\s(?:-e|install|--approve|--no-approve|--mode|--print)/m,
      "the smoke test must not tell contributors to run a bare `pi`: it may be a different version, and without a TTY its launcher can die before any UI starts",
    );
  });

  it("makes the smoke test part of the definition of done in AGENTS.md", () => {
    const agents = readRepoFile("AGENTS.md");
    assert.match(
      agents,
      /pre-merge smoke test/i,
      "AGENTS.md must name the pre-merge smoke test in its definition of done",
    );
    assert.match(
      agents,
      /node_modules\/\.bin\/pi/,
      "AGENTS.md must run the smoke test through ./node_modules/.bin/pi",
    );
    assert.match(agents, /--mode rpc/, "AGENTS.md must name the headless RPC recipe");
    assert.match(
      agents,
      /not an exemption/i,
      "AGENTS.md must state that a missing interactive TUI is not an exemption",
    );
  });
});

