# Workflow

[← README](../README.md)

## Why Kodforge

- Gates check real evidence (exit codes, Git snapshots, recorded human approval), not model claims.
- Lower cost: role-based model routing, a cheaper review model for small diffs, a per-run `budget.maxUsd`, and the `--bugfix` track.
- Works on brownfield and green-field projects across JS/TS, .NET, Python, Go, Rust and Java/Kotlin, on macOS, Linux and Windows.
- Measurable DX: every run records time, waiting, cost, test-first compliance and gate events locally.

## Workflow phases

| # | Phase | What happens | Skippable |
| ---: | --- | --- | --- |
| 1 | `explore` | Map requirements and affected consumers; record baseline command results. | No |
| 2 | `clarify` | Resolve open requirements questions with the developer. | Yes |
| 3 | `plan` | Write the implementation and test plan, then stop for developer approval. | No |
| 4 | `approved` | Check recorded approval, the Consumers section, and command baselines. | No |
| 5 | `scaffold` | Create the green-field skeleton, manifests and test runner; auto-skipped otherwise. | Auto-skipped outside green-field |
| 6 | `tests` | Add tests tied to requirement IDs and record a failing run. | No |
| 7 | `implement` | Make the smallest production change with tests frozen. | No |
| 8 | `refactor` | Simplify the changed code and recheck tests. | Yes |
| 9 | `run` | Launch the app and exercise the changed behavior. | Yes |
| 10 | `review` | Review the diff for correctness and run security review when required. | No |
| 11 | `verify` | Trace each requirement and consumer to code and test evidence. | No |
| 12 | `docs` | Update documentation for public behavior changes. | Yes |
| 13 | `final` | Rerun configured checks, write the report, and commit only with permission. | No |
| 14 | `reported` | Close the workflow after the versioned report is saved. | No |

You can always go back to an earlier phase. To skip manually, the phase must be next and you must record a reason. The `--light` fast track can automatically skip `clarify`, `refactor`, and `docs` by default; `run` still needs an explicit skip. A light reopen can also skip `review`.

## Bugfix track

`--bugfix` is for isolated, low-risk fixes: it skips plan approval and moves from tests through implementation, review and final. It requires a configured test command and baseline and cannot touch security paths or delete tracked files. A forward transition automatically promotes an oversized `--bugfix` (over 50 production lines by default) or `--light` (over 120) to standard; both default to at most 10 changed files. Existing tests are kept. Read the actual phase returned by PHASE.

## Auto mode and additional repositories

Auto mode is the default and needs an explicit developer plan approval. That approval covers local commits, not pushes. There is no separate “continue” message or commit question. Deterministic checks still apply, and the workflow pauses for security risk, scope or requirement changes, the configured budget cap, or repeated implementation failures. Passing `--interactive` (or `--no-auto`) restores separate continuation and commit prompts. In auto mode, `--bugfix` starts on standard so approval cannot be skipped.

List writable paths and narrow globs under `## Write scope` in auto plans. For any track with a plan, list additional local Git roots under `## Additional repositories` as Markdown bullets relative to the primary root, e.g. `- ../shared`. List extra-repo scope entries with that same prefix, e.g. `- ../shared/src/client.js`. Kodforge freezes the list on approval, includes those changes in phase and review evidence, and refuses identifiable writes to unlisted repositories. Keep tool cwd at the primary root; use `git -C` for extra repositories. Shell checks aren't a filesystem sandbox.

An auto commit can update an approved submodule pin only when every file changed from the workflow-base pin is in the plan's write scope. List each affected nested submodule as an additional repository; scope can name just the leaf files.

In any phase, a standalone message-only commit can contain explicitly staged Markdown plans under `docs/plans/` and recorded state, requirements, or versioned reports under `.kodforge/`. This does not authorize editing protected files or committing raw logs. Keep workflow artifacts local unless the developer explicitly wants them versioned.

During implementation use `CHECK --related`; it selects commands only if developer-configured mappings cover the changed paths. Otherwise it runs the full test suite. Identical checks reuse their recorded result, including failures. Test reuse also requires unchanged ignored/generated inputs and no intervening non-test check. If those inputs are too large to fingerprint or cannot be read, tests run again. Use `CHECK --rerun` to force a new execution. The final check always selects the configured full suite and reuses only a matching run from that final phase.

## Green-field projects

For a new project, initialize Git and run `/kodforge:feature docs/requirements/x.md --greenfield`. Kodforge creates an initial base commit when the repository has none, then requires a small scaffold and passing test baseline before tests and implementation.

## What the gates check

| Gate | Evidence |
| --- | --- |
| Every forward transition | Git snapshot catches phase-forbidden path changes; direct edit hooks guard writable paths and protect workflow state/logs. |
| Edit and phase-exit refusals | Denials explain the blocked path and give the next writable phase or a concrete repair step. |
| Optional instant warnings | `instantWarnings` reports newly forbidden Bash/PowerShell changes in PostToolUse without blocking the tool. |
| Plan → approved | The Opus planner drafts the plan; the gate requires the developer's recorded approval, a filled Consumers section, a configured test command and baselines. |
| After approval | Plan and requirements are frozen (copies in `.kodforge/approved/`); changes need a return to plan and new approval. |
| Green-field plan → approved | Developer approval and a filled Stack and structure section; Consumers, test command and baselines are skipped. |
| Green-field scaffold → tests | Configured passing test baseline recorded in scaffold, baselines for other configured commands, and at most `governance.scaffoldMaxLines` production lines. |
| Tests → implement | Red test command must fail with new failure lines versus baseline; command-start failures are refused. On return to tests, an earlier qualifying red run can be reused if no requirements were added or changed. PHASE scope lists test files changed since that run for review. |
| Implement / final | Newly added `skipMarkers` in test paths are refused. |
| After implement | Test setup selected by `testHarnessPaths` (runner config, test scripts and command files) stays frozen; changes require returning to tests. |
| Refactor, run, review, verify, docs, final | Phase-fresh acceptable test run. Failure signatures with the same normalized failure lines and counts as baseline count as pre-existing, not passing. |
| Review / verify | New npm resolved URLs allowed by policy; a completed verdict from the Kodforge code reviewer and, when required, security reviewer, both on the configured review model. |
| Docs / final | A current `kodforge-verification` answer and matching code fingerprint and model; final also rechecks review models and requires every requirement `done` with no unresolved items. |
| Final → reported | Final also requires all configured runs, allowed lockfiles and planned deletions. Reported requires the versioned report file. |

Guard hooks (`plan-gate`, `dependency-policy`, and `jira-readonly`) deny tool calls when they error during an active workflow; evidence hooks surface errors to Claude. Plan approval counts only a human answer on the approval card: idle auto-resolution, skipped or dismissed cards, and model-supplied input do not count.

## Limits

Hooks are guard rails, not a sandbox. Hidden script commands can evade command matching; the phase-exit Git snapshot and activity logs help expose unexpected work but don't see ignored files, intermediate changes reverted before the snapshot, or every shell construct. Test detection is pattern-based; a failing command does not prove the right test failed. Rust inline `#[cfg(test)]` modules live in production files, so test-first phase separation needs integration tests under `tests/`. Review findings are checked through the verifier because built-in review skills do not return machine-readable output. A recorded tool call does not prove its substantive findings. The dependency policy cannot see installs hidden inside scripts. Logs and transcripts can contain sensitive output; avoid printing secrets and keep evidence local.

The packaged `/simplify` uses four reviewers with no documented per-call limit: when that exceeds the configured budget, feature uses a bounded refactor instead. Kodforge uses its own review agents so model evidence can be tied to each review; built-in review skills do not satisfy the gate. If a model is wrong or unobserved, rerun the named agent with the `reviewModel` shown in `phase.js status`. `/run` needs a runnable app. Usage is a transcript-based **estimate** at representative public API list prices, not a bill; overlapping sessions, missing transcripts, provider discounts and older model versions can affect it. Metrics list observed model IDs by subagent.
