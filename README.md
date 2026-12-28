# Kodforge

[![CI](https://github.com/zeeshah24/kodforge/actions/workflows/ci.yml/badge.svg)](https://github.com/zeeshah24/kodforge/actions/workflows/ci.yml)
[![Live compatibility](https://github.com/zeeshah24/kodforge/actions/workflows/live.yml/badge.svg)](https://github.com/zeeshah24/kodforge/actions/workflows/live.yml)

Test-first, evidence-gated AI development (AI-DLC) for Claude Code, for existing and new repos, with local, measurable DX.

## What you get

- Tests first, enforced: Claude can't edit tests to make them pass, add skip/only markers, or fake a red run.
- You approve the plan; after that it's frozen, and final checks read the verifier's answer.
- Lower cost: model routing, a cheaper review for small diffs, `budget.maxUsd`, `--bugfix`.
- Measurable DX, stored locally: `/kodforge:metrics`.

## Quickstart

```text
/plugin marketplace add zeeshah24/kodforge
/plugin install kodforge@kodforge-dev
/reload-plugins
```

```text
/kodforge:feature docs/requirements/my-feature.md
```

It asks you to approve the plan before writing tests, then continues in the same turn once you approve.

## Pick a mode

| Mode | Command | Use when |
| --- | --- | --- |
| auto (default) | `/kodforge:feature <requirements>` | One plan approval through local commit; pauses for risk, scope changes, budget or repeated failures |
| `--interactive` | `/kodforge:feature <requirements> --interactive` | Stop after presenting the plan and ask separately before committing |
| `--light` | `/kodforge:feature <requirements> --light` | You want to skip clarify, refactor and docs |
| `--bugfix` | `/kodforge:feature <requirements> --bugfix --interactive` | A small fix within `governance.bugfixMaxLines`, with no plan pause |
| `--greenfield` | `/kodforge:feature <requirements> --greenfield` | An empty or new repo |

`--no-auto` is an alias for `--interactive`; `--auto` is still accepted. Bugfix requests in auto mode use the standard track so they still require approval.

## Set up and ship

- `/kodforge:setup` helps configure repository checks and ignore workflow files before a run.
- `/kodforge:ship` reviews a reported run and prepares it for delivery. Publishing requires developer approval.
- `/kodforge:verify-deploy <URL or environment>` checks an existing deployment against the recorded requirements without modifying it.

## How a run works

`explore → plan (you approve) → failing tests → implement → review → verify → final report`. See [workflow details](docs/workflow.md).

## Try it on a sample

See [`examples/`](examples/README.md) for a dependency-free brownfield cart project and green-field slugify requirements.

## Docs

- [Install details](docs/install.md)
- [Workflow phases and gates](docs/workflow.md)
- [Configuration](docs/configuration.md)
- [Measurable DX](docs/metrics.md)
- [Enterprise rollout](docs/enterprise.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Benchmark](docs/benchmark.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and release guidance, and [CHANGELOG.md](CHANGELOG.md) for release notes.

The nightly [`live.yml`](.github/workflows/live.yml) workflow runs Claude Code against the brownfield and green-field samples and checks workflow evidence plus a denied edit. It requires the repository `ANTHROPIC_API_KEY` secret; scheduled runs without it warn and skip, while manual and tag runs require it.

## License

Kodforge is licensed under the [Apache License 2.0](LICENSE).
