# Contributing

## Prerequisites

- Node.js 18 or later
- Git

There is no install step or external dependency setup.

## Repository map

- `skills/` — user-invoked workflows
- `agents/` — focused workflow agents
- `hooks/` — Claude Code hook configuration
- `scripts/` — hook and workflow scripts; `scripts/phase/` contains the phase CLI modules
- `templates/` — plan and report templates
- `test/` — smoke test suite

## Run the smoke tests

From the repository root, run:

```sh
node test/smoke.js
```

## Hooks

Every hook must pass an explicit `onError` mode to `hook()` in `scripts/shell.js`: use `deny` for guards, `report` for evidence hooks, and `open` for stop checks. Guard hooks deny on errors only during an active workflow; outside one, they report the error without blocking the tool call.

## Add a stack preset

Update `testPaths`, `failurePatterns.include` / `failurePatterns.ignore`, and `governance.securityPaths` in `kodforge.config.json` for the stack's test files, failure output, and sensitive paths. Add a smoke case covering the new test-path and failure-detection behavior.

## Pull requests

- [ ] `node test/smoke.js` passes.
- [ ] `git diff --check` passes.
- [ ] Add a user-facing `CHANGELOG.md` entry under `Unreleased`.
- [ ] Update relevant documentation.

## Releases

Bump `version` in `.claude-plugin/plugin.json` and the `kodforge` entry in `.claude-plugin/marketplace.json`. Move the `Unreleased` changelog entries under the release version, then tag that commit on `main` as `vX.Y.Z`.

The live workflow also runs on `v*` tag pushes. Before tagging, run it with `workflow_dispatch` to verify Claude Code compatibility; it requires the `ANTHROPIC_API_KEY` repository secret.
