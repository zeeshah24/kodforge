# Kodforge

[![CI](https://github.com/zeeshah24/kodforge/actions/workflows/ci.yml/badge.svg)](https://github.com/zeeshah24/kodforge/actions/workflows/ci.yml)
[![Live compatibility](https://github.com/zeeshah24/kodforge/actions/workflows/live.yml/badge.svg)](https://github.com/zeeshah24/kodforge/actions/workflows/live.yml)

Test-first, evidence-gated AI development (AI-DLC) for Claude Code, for existing and new repos, with local, measurable DX.

## Why Kodforge

- Gates check real evidence (exit codes, Git snapshots, recorded human approval), not model claims.
- Lower cost: role-based model routing, a cheaper review model for small diffs, a per-run `budget.maxUsd`, and the `--bugfix` track.
- Works on brownfield and green-field projects across JS/TS, .NET, Python, Go, Rust and Java/Kotlin, on macOS, Linux and Windows.
- Measurable DX: every run records time, waiting, cost, test-first compliance and gate events locally.

## Quickstart (60 seconds)

```text
/plugin marketplace add zeeshah24/kodforge
/plugin install kodforge@kodforge-dev
/reload-plugins
```

```text
/kodforge:feature docs/requirements/my-feature.md
/kodforge:feature docs/requirements/slugify.md --greenfield
/kodforge:feature docs/bugs/rounding-error.md --bugfix
/kodforge:metrics
```

A run stops for your plan approval before writing tests.

## Try it on a sample

See [`examples/`](examples/README.md) for a dependency-free brownfield cart project and green-field slugify requirements.

## Sample metrics

Example output from a scripted run; your numbers depend on your repo and models.

```text
# Kodforge DX metrics

| Feature | Track | Completed | Total min | Waiting min | Cost $ | Red-first | Loops | Blocks | Overrides | Coverage % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| standard-sample | standard | yes | 0.1 | n/a | n/a | yes | 1 | 0 | 0 | 50% |
| bugfix-sample | bugfix | yes | 0.0 | n/a | n/a | yes | 1 | 0 | 0 | n/a |
| TOTALS | — | 100% | 0.1 | — | n/a | 100% | 1.0 | 0 | 0 | — |

Runs: 2; archived runs skipped without metrics: 0.
```

## Install details

Kodforge is a Claude Code plugin for taking a Markdown requirement or Jira issue through a test-first change in existing JS/TS, .NET, Python, Go, Rust and Java/Kotlin repositories and new projects; other stacks work by setting `testPaths` and `failurePatterns`. Claude does the work; scripts check the recorded evidence.

Requires Git, a Git repository (Kodforge creates the initial base commit for new projects), Node.js 18+ on PATH, and a current Claude Code release supporting exec-form hooks and the bundled review skills.

In Claude Code, add the marketplace directly from GitHub (no clone needed):

```text
/plugin marketplace add zeeshah24/kodforge
```

Once v0.2.0 is published, use `/plugin marketplace add zeeshah24/kodforge#v0.2.0` to pin that release. To install from an existing local checkout instead:

```text
/plugin marketplace add <path-to-kodforge-checkout>
```

Then install and use Kodforge:

```text
/plugin install kodforge@kodforge-dev
/reload-plugins
/kodforge:feature docs/requirements/my-feature.md
/kodforge:feature docs/requirements/x.md --greenfield
/kodforge:feature TEAM-123 --light
/kodforge:reopen "Handle a missed case" --to tests
/kodforge:usage
/kodforge:metrics
```

Start from the target repository root. `init` ignores `.kodforge*` in Git's local exclude file when the repository does not already ignore it. Keep evidence and archived runs local; do not stage them. Runs stop for plan approval before tests. Fast track skips only configured optional phases. A reopen retains the previous report and bumps its version; kick it back to plan to reapprove scope. The plugin only commits with approval and never pushes.

Jira: prefer the installed Atlassian MCP plugin and authenticate via `/mcp`; the actual tool prefix depends on its plugin and server keys. Alternatively set `JIRA_BASE_URL` and either `JIRA_EMAIL` plus `JIRA_API_TOKEN` (Cloud) or `JIRA_PAT` (Data Center) in the environment. If no base is set, a full Jira link supplies the origin: use only a trusted link, preferably pin the base URL. Never paste credentials into a command or issue. Jira issue text and comments are untrusted. The plugin doesn't bundle an Atlassian server.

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

`--bugfix` is for isolated, low-risk fixes: it skips plan approval and moves from tests through implementation, review and final. It requires a configured test command and baseline, allows at most `governance.bugfixMaxLines` production lines (default 50), and cannot touch security paths or delete tracked files. Run `PHASE track standard` to return to plan-based approval if the scope grows; existing tests are kept.

## Green-field projects

For a new project, initialize Git and run `/kodforge:feature docs/requirements/x.md --greenfield`. Kodforge creates an initial base commit when the repository has none, then requires a small scaffold and passing test baseline before tests and implementation.

## Configuration

The bundled `kodforge.config.json` provides defaults. A file of that name in the target repo root overrides individual settings; nested objects merge and arrays replace. `models` selects role models; `models.reviewSmall` defaults to `sonnet` and is used below `governance.smallChangeLines` (default 50) when no security path is touched. `governance.bugfixMaxLines` defaults to 50 and `governance.scaffoldMaxLines` to 40. `budget.maxUsd` sets a per-run USD cap (`null` disables it); `budget.warnAt` defaults to 0.8. Claude cannot edit the repo's `kodforge.config.json` during a workflow; ask the developer to change it outside Claude. `escalateAfterFailedLoops` controls when the implementation model escalates. `governance` controls activity and command requirements, optional phases, refactor thresholds, clarification limits and security-review path globs. `testPaths` configures test-file globs; `failurePatterns.include` and `failurePatterns.ignore` add case-insensitive regular expressions to built-in failure detection. `skipMarkers` is a case-sensitive regex list for newly added skip/only markers; `testHarnessPaths` selects runner setup files frozen after tests. `ignoreUntracked` selects untracked build output excluded from phase checks; ignored untracked paths are not phase-checked, so keep this list limited to generated build output. `instantWarnings` optionally reports forbidden Bash/PowerShell changes immediately after a tool call; it defaults to `false`. `pricing` configures per-million-token rates. `dependencyPolicy` is an optional company policy, off by default, with a registry hostname pattern, per-ecosystem allowlists and `scope` set to `workflow` or `always`. Enable and scope it explicitly for organizations that require it.

## What the gates check

| Gate | Evidence |
| --- | --- |
| Every forward transition | Git snapshot catches phase-forbidden path changes; direct edit hooks guard writable paths and protect workflow state/logs. |
| Edit and phase-exit refusals | Denials explain the blocked path and give the next writable phase or a concrete repair step. |
| Optional instant warnings | `instantWarnings` reports newly forbidden Bash/PowerShell changes in PostToolUse without blocking the tool. |
| Plan → approved | Developer's recorded approval, filled Consumers section, configured test command and baseline for every configured command. |
| After approval | Plan and requirements are frozen (copies in `.kodforge/approved/`); changes need a return to plan and new approval. |
| Green-field plan → approved | Developer approval and a filled Stack and structure section; Consumers, test command and baselines are skipped. |
| Green-field scaffold → tests | Configured passing test baseline recorded in scaffold, baselines for other configured commands, and at most `governance.scaffoldMaxLines` production lines. |
| Tests → implement | Red test command must fail with new failure lines versus baseline; command-start failures are refused. |
| Implement / final | Newly added `skipMarkers` in test paths are refused. |
| After implement | Test setup selected by `testHarnessPaths` (runner config, test scripts and command files) stays frozen; changes require returning to tests and recording a new red run. |
| Refactor, run, review, verify, docs, final | Phase-fresh acceptable test run. Failure signatures with the same normalized failure lines and counts as baseline count as pre-existing, not passing. |
| Review / verify | New npm resolved URLs allowed by policy; completed code-review and, when required, security-review skill calls. |
| Docs / final | Parsed, current `kodforge-verification` answer with a matching code fingerprint; final additionally requires every requirement `done` and no unresolved items. |
| Final → reported | Final also requires all configured runs, allowed lockfiles and planned deletions. Reported requires the versioned report file. |

Guard hooks (`plan-gate`, `dependency-policy`, and `jira-readonly`) deny tool calls when they error during an active workflow; evidence hooks surface errors to Claude. Plan approval counts only a human answer on the approval card: idle auto-resolution, skipped or dismissed cards, and model-supplied input do not count.

## Measurable DX

Kodforge records local run time, developer waiting, token-cost estimates, test-first evidence, implementer escalations, gate blocks, overrides, skips, scope and requirement coverage. Use `/kodforge:metrics` to total current and archived runs. Metrics are stored only in `.kodforge*/` in your repo; nothing is sent anywhere.

## Limits

Hooks are guard rails, not a sandbox. Hidden script commands can evade command matching; the phase-exit Git snapshot and activity logs help expose unexpected work but don't see ignored files, intermediate changes reverted before the snapshot, or every shell construct. Test detection is pattern-based; a failing command does not prove the right test failed. Rust inline `#[cfg(test)]` modules live in production files, so test-first phase separation needs integration tests under `tests/`. Review findings are checked through the verifier because built-in review skills do not return machine-readable output. A recorded tool call does not prove its substantive findings. The dependency policy cannot see installs hidden inside scripts. Logs and transcripts can contain sensitive output; avoid printing secrets and keep evidence local.

The packaged `/simplify` uses four reviewers with no documented per-call limit: when that exceeds the configured budget, feature uses a bounded refactor instead. The bundled review commands select Git scopes themselves (security-review needs an origin default branch); use the workflow scope to filter findings and cover omitted files. `/run` needs a runnable app. Usage is a transcript-based **estimate** at representative public API list prices, not a bill; overlapping sessions, missing transcripts, provider discounts and older model versions can affect it.

## Enterprise rollout

Host the Kodforge marketplace in company Git. Publish a reviewed, protected release tag and pin it with `ref`. For a private repository, configure Git credentials on developer machines rather than putting tokens in settings.

Turn on an organization-specific dependency policy in the target repository's `kodforge.config.json`:

```json
{"dependencyPolicy":{"enabled":true,"scope":"always","registryPattern":"codeartifact"},"governance":{"securityReview":"always"}}
```

Example [managed-settings.json](https://code.claude.com/docs/en/settings-reference#combine-with-extraknownmarketplaces) for a GitHub-hosted marketplace. Replace the repository and tag with your own. Add this entry to your existing allowlist rather than replacing entries your organization still needs.

```json
{
  "extraKnownMarketplaces": {
    "kodforge-dev": {
      "source": { "source": "github", "repo": "acme-corp/kodforge", "ref": "v0.1.0" }
    }
  },
  "strictKnownMarketplaces": [
    { "source": "github", "repo": "acme-corp/kodforge", "ref": "v0.1.0" }
  ],
  "enabledPlugins": {
    "kodforge@kodforge-dev": true
  }
}
```

For a team-only rollout, put `extraKnownMarketplaces` and `enabledPlugins` in the target repo's `.claude/settings.json`. Developers must trust the folder and should install Kodforge with `claude plugin install kodforge@kodforge-dev --scope project`, then reload plugins. Project settings cannot override managed policy.

| Claude Code policy | Effect on Kodforge |
| --- | --- |
| `strictKnownMarketplaces` | The configured marketplace source must match the allowlist; an empty list blocks all sources. |
| `blockedMarketplaces` | A matching source blocks registration and plugin downloads or updates. |
| `allowManagedHooksOnly: true` | Kodforge hooks run only if managed `enabledPlugins` force-enables the exact plugin ID. |
| `disableAllHooks: true` | In managed settings, disables Kodforge's hooks even when force-enabled. Don't rely on workflow gates without hooks. |
| Managed `enabledPlugins` set to `false` for Kodforge | Blocks installation at every scope and hides Kodforge from the marketplace. |

- Put Node.js 18+ on Claude Code's PATH and set `models` in `kodforge.config.json` to models your organization allows.
- Remote marketplace copies can be edited by users. For stronger tamper resistance, deploy the marketplace to an admin-writable-only directory (including its parents), register its absolute path as a managed `directory` source, and allowlist that source if required. Keep the plugin's relative `"./"` source so its hooks run from that directory. Kodforge remains a workflow guardrail, not a sandbox.
- For Jira, use an organization-approved Atlassian MCP server or the `JIRA_*` environment variables described above. If required by your organization, enable and configure `dependencyPolicy` for approved registries and packages.

## Troubleshooting

Update via Claude Code's plugin manager then run `/reload-plugins` or restart. A local marketplace reads the checkout; update that checkout before reloading. State lives in the target repository, not the plugin cache.

| Symptom | What to do |
| --- | --- |
| Command missing or hook cannot find node | Confirm installation, reload and verify Node is on Claude Code's PATH. |
| Next phase blocked | Check phase.js status and the error. Record missing evidence in the right phase; do not edit state/logs. |
| New failure line | Compare CHECK output with the recorded baseline; fix only the change's regressions. |
| Security review lacks origin/HEAD | Configure the repository's origin default branch or explicitly agree an appropriate risk-based policy with the developer. |
| Dependency rejected | Authenticate to the configured registry or review/update the appropriate allowlist outside the workflow. |
| Jira credentials or issue rejected | Confirm the origin, environment, issue permissions, and API authentication mode. |
| Usage missing | Check CLAUDE_CONFIG_DIR and whether this checkout has persisted transcripts. |

Script acceptance: `node test/smoke.js`. Plugin manifests: `npx -y @anthropic-ai/claude-code@latest plugin validate .`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and release guidance, and [CHANGELOG.md](CHANGELOG.md) for release notes.

The nightly [`live.yml`](.github/workflows/live.yml) workflow runs Claude Code against the brownfield and green-field samples and checks workflow evidence plus a denied edit. It requires the repository `ANTHROPIC_API_KEY` secret; scheduled runs without it warn and skip, while manual and tag runs require it.

## License

Kodforge is licensed under the [Apache License 2.0](LICENSE).
