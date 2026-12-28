# Changelog

Notable user-facing changes are recorded here.

## [Unreleased]

## [0.5.0]

- Default to auto mode; use `--interactive` or `--no-auto` to opt out.
- Add `/kodforge:setup`, `/kodforge:ship`, and read-only `/kodforge:verify-deploy`.
- Allow recorded-content-only commits in every phase and fix false denials for common Git inspection commands and npm install help.
- Recognize Go compiler, vet, and linter diagnostics in failure comparisons.
- Isolate dependency-policy tests from developer registry settings.
- Redact recognized credentials from persisted logs.

## [0.4.0] - 2026-12-23

### Added

- `--auto` uses one explicit plan approval to authorize the workflow through a local commit, pausing for risk, scope changes, the budget cap or repeated failures.
- A frozen plan can approve additional local Git repositories.
- `CHECK test --related` uses developer-configured path mappings and falls back to the full suite when coverage is unknown.
- An Opus planner drafts the implementation and test plan before developer approval.
- Reviews and requirements verification require evidence of the configured model. Run metrics and reports list observed subagent models.

### Changed

- Unchanged checks reuse recorded results; final runs the full suite once for the final inputs.
- Oversized light and bugfix changes automatically move to the standard track for plan approval.

### Removed

- Unused `models.report` and `models.plan` defaults. Reports are written by the main workflow, and planning is pinned to Opus.

### Fixed

- Background (async) subagents: a `SubagentStop` hook saves the final answer and code fingerprint, so a finished requirements-verifier is no longer reported as missing.
- Returning to tests keeps the earlier failing run when no requirements were added or changed; tests edited since that run are listed for reviewers.
- Windows: committed files with CRLF line endings no longer show as forbidden phase-exit changes in final.

## [0.3.0] - 2026-12-21

### Added

- Benchmark harness (`bench/`): runs tasks with and without Kodforge, then scores them with hidden acceptance tests and records pass rate, cost, time and test tampering. Manual `bench` workflow.

### Security

- Red-test gates require new failure lines; newly added skip/only markers and post-freeze test setup changes are refused.
- Approved plans and requirements are frozen; docs requires a current verifier answer, and final additionally requires every requirement done with no unresolved findings.
- Init adds `.kodforge*` to Git's local exclude when needed; generated untracked output can be excluded, refusals give repair guidance, and optional instant warnings report forbidden shell changes.

### Changed

- README rewritten as a short quickstart; reference docs moved to docs/.

## [0.2.0] - 2026-12-18

### Added

- (#8) Small repairs can use a bounded bugfix track, per-run budget, and lower-cost review model.
- (#9) New projects can scaffold a minimal testable base before feature implementation.
- (#10) Local run metrics include timing, cost estimates, test-first evidence, and archived-run totals.
- (#11) Pull requests run the smoke suite on Linux, macOS, and Windows with Node.js 18 and 22.
- (#11) Contributor guidance, issue forms, and a pull request checklist are available in the repository.
- Nightly and release-triggered live checks exercise brownfield and green-field workflows; dependency-free samples and plugin metadata/privacy details are included.

### Changed

- (#6) Community-safe defaults and configurable test and failure patterns support common multi-stack projects.
- (#11) The phase CLI is split into focused modules without changing its commands or behavior.

### Security

- (#5) Guard errors deny unsafe tool calls during active workflows, and only a real human answer can approve a plan.

### Fixed

- (#6) Rust panic thread IDs no longer create distinct failure signatures, and dependency-policy assessment errors fail closed when enforcement applies.
- Plugin metadata declares Atlassian Cloud (`*.atlassian.net`) as the only network host, and PRIVACY.md documents that evidence stays local with no telemetry.

## [0.1.0]

- Initial release.
