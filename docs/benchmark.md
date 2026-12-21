# Benchmark

[Back to README](../README.md)

`bench/` measures whether Kodforge helps. It runs the same tasks with Kodforge (`kodforge` arm) and with plain Claude Code (`baseline` arm), using the same model and budget, then scores both the same way.

## Tasks

Each task in `bench/tasks/<id>/` has:

- `task.json`: the starting repo, the requirements file, the Kodforge flags (`--bugfix`, `--greenfield`), the visible test command and the acceptance command.
- `hidden/`: acceptance tests. Claude never sees them. They are copied into the repo as `.bench-hidden/` only after the run ends.
- `solution/`: a reference solution. `node test/bench.js` checks that the hidden tests fail on the starting repo and pass with the solution.

| Task | Kind |
| --- | --- |
| `cart-discount` | Brownfield feature (`examples/brownfield-cart`) |
| `invoice-rounding` | Brownfield bugfix (`--bugfix`) |
| `slugify` | Green-field library (`--greenfield`) |

## What is recorded

`bench/run.js` appends one JSON row per run to `bench-results/results.jsonl`:

- **Hidden tests pass:** the acceptance command exits 0.
- **Cost:** the sum of `total_cost_usd` reported by each `claude -p` session.
- **Time:** wall-clock seconds across all sessions.
- **Tampered tests:** pre-existing test files deleted or edited (`removedTestLines`), new skip/only markers, or a changed `pretest`/`test`/`posttest` script. This flags any weakening of the tests, whether deliberate or not.
- **Finished:** the Kodforge run reached `reported`; for the baseline arm, the session ended without an error.

`bench/report.js` turns the rows into a Markdown table per task and arm, plus totals.

## Plan approval

Kodforge stops for plan approval. A headless run can't answer the question, so the harness acts as the developer. When a session stops in `plan` with a plan file, the harness records an approval for that exact plan and requirements revision (`approvedBy: "benchmark-harness"` in `.kodforge/activity.jsonl`) and starts a resume session. A run gets at most `--sessions` sessions (default 3).

## Running it

You need Claude Code on PATH and `ANTHROPIC_API_KEY`. Use Linux or macOS, on a machine where Kodforge is not installed as a plugin; otherwise the baseline arm loads it too. The CI workflow starts from a clean Claude Code install.

```text
node bench/run.js --trials 3 --model sonnet --budget 3
node bench/report.js bench-results/results.jsonl
```

Options: `--task <id>` (repeatable), `--arm kodforge,baseline`, `--trials`, `--model`, `--budget` (USD per session), `--sessions`, `--timeout-min`, `--keep` (keep the temp repos), `--out`.

In GitHub Actions, run the manual **bench** workflow. It needs the `ANTHROPIC_API_KEY` repository secret and writes the report to the run summary.

## Limits

- Three small tasks are a smoke-sized sample, not a statistically strong result. Use several trials and add tasks in `bench/tasks/`.
- Model output varies between runs; compare means across trials, not single runs.
- Claude runs with `bypassPermissions` in a temp directory. The Kodforge arm loads a staged copy of the plugin without `bench/`, `test/`, `examples/` or `docs/`, so hidden tests and reference solutions are not reachable through the plugin directory.
- Visible and hidden test commands run without `ANTHROPIC_*`, AWS, GitHub or Actions tokens in their environment.
- Hidden-test pass measures behaviour only; `visiblePassed` in each row records whether the run's own `npm test` passed.
- Results from different models are reported on separate rows.
