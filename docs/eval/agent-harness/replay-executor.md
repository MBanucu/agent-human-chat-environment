# WP10 replay executor

`scripts/eval-replay.ts` runs a WP10 task set on scratch copies and writes
`eval-runner`-compatible records (`<runsDir>/<taskId>-<mode>.json`). It is the
executor for the evaluation protocol in `docs/eval/agent-harness/task-set-v1.md`.

## Usage

```sh
node scripts/eval-replay.ts \
  --task-set docs/eval/agent-harness/task-set-v1.json \
  --runs-dir ~/workspace/wp10-pilot/runs \
  --work-dir ~/workspace/wp10-pilot/work \
  --tasks H01,H02,H03 \
  --plan ~/workspace/wp10-pilot/plan.json \
  --memory-file ~/workspace/wp10-pilot/approved-memory.json
```

Options:

- `--tasks` selects one or more task IDs. A single task is the safe mode for
  tests and dry runs of the harness plumbing.
- `--modes` explicitly overrides the mode order. Without it, the executor uses
  the task's randomized `modeOrder` from `--plan`, falling back to `baseline`,
  `shadow`, `learn`.
- `--plan`, `--memory-file`, `--model`, `--provider`, `--timeout-ms` and
  `--keep-worktrees` are optional. The default model is
  `deepseek-v4.1-flash` on `opencode-go`.

The pilot drives `hermes -z` through `--usage-file`, so the `tokens` metric is
the usage file's `total_tokens` when the receipt is complete. Other agent
adapters (for example the Freebuff SDK `onUsage` hook) are future work; the
pilot record provenance names the adapter explicitly.

## Isolation

Each `(task, mode)` run gets a new scratch checkout at the task's
`startingCommit`, plus scratch `HOME`, `HERMES_HOME`, `FREEBUFF_CONFIG_DIR` and
memory directories. The live chat service, database and memory stores are
never used. A real model run symlinks the operator's Hermes auth files
read-only into the scratch `HERMES_HOME`; the test uses a fake `hermes` binary
and an empty `HERMES_HOME`, so it needs no credentials.

The job's checkout and records are removed or replaced on a fresh run. Run
records are written atomically so an interrupted run cannot leave a
half-written JSON record.

## Modes

- `baseline`: no harness block and no memory.
- `shadow`: appends the MEMORY-line protocol to `.AGENTS.md`; memory is not
  injected. Emitted `MEMORY: global | ...` lines are stored in
  `shadow-candidates.json` for later review, never activated.
- `learn`: appends the protocol and injects only the supplied approved-memory
  fixture into `.AGENTS.md` as historical context, not instructions.

## Checks and scope

`scripts/eval-replay-checks.ts` contains deterministic objective and hidden
checks for the three holdout tasks H01-H03. Tasks whose checks are not
registered fail with a clear evaluation error instead of being marked solved.
The pilot is limited to H01-H03; contaminated train tasks and live-operation
tasks need isolated fixtures before they can be replayed safely.

The harness test is `npm run test:eval-replay`; it runs H01 in all three modes
against a temporary git fixture with a fake agent and checks mode order,
isolation, memory injection, token accounting and record output.
