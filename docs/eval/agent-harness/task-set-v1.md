# WP10 evaluation task set v1

This file defines the first evaluation task set for the self-improving
harness. It is revised per review and remains a draft until WP9 and WP10 are
implemented and the runner exists.

## Rules

- Tasks T01-T15 are contaminated. Their outcomes are present in repository
  and chat history, so they are not a true holdout. They form the `train` split.
- Tasks H01-H03 were authored at the starting commit and never ran in
  repository history. They form the `holdout` split.
- Holdout tasks must not be used for tuning prompts, recall, skills or tools.
  They exist to detect overfitting.
- Future unseen tasks are reserved as a further true holdout.
- Every task must be replayed in baseline, shadow and learn mode.
- Every replay must run on a scratch copy checked out at the task's
  `startingCommit`, never on the PR branch or current main, so holdout task
  text and checks stay unseen. It must never touch the live database, service,
  or production credentials.
- Mode order must be randomized per task.
- Each task has a starting commit, a replay prompt, setup steps, objective
  checks and hidden checks.
- Where a judgement is needed, two agents score blind and a disagreement
  goes to Michael.

## Metadata per task

Each task in `task-set-v1.json` includes:

- `startingCommit`: commit to check out before the replay.
- `replayPrompt`: the prompt given to the agent in the replay.
- `setup`: steps to prepare the scratch copy.
- `objectiveChecks`: checks visible to the agent and reviewers.
- `hiddenChecks`: checks used by the grader and not shown to the agent.
- `contaminated`: true for the train tasks, false for the holdout tasks.
- `split`: `train` or `holdout`. The validator requires at least one task in
  each split and rejects a declared split count that does not match the tasks.
- `tokens`: total tokens used by the replay, when recorded. Together with
  `taskSuccess` it gives cost per solved task.

## Metrics

Use the metrics from `docs/agent-harness-plan.md`:

- Task success.
- User corrections.
- Retries and duplicates.
- Turns or steps to done.
- Wrong-memory incidents.
- Recall usefulness.
- Skill or tool reuse.
- Tokens per task (`tokens` metric).
- Cost per solved task: total `tokens` divided by the number of tasks with
  `taskSuccess = 1` for that mode. Reported overall and per split; `n/a` when
  no solved task has token data.

## Split

- Train (contaminated): 15 tasks (T01-T15).
- Holdout (authored, unseen): 3 tasks (H01-H03).
- True holdout: future unseen tasks after this set.
- Total: 18 tasks (minimum 12).

## Runner commands

```
node scripts/eval-runner.ts validate docs/eval/agent-harness/task-set-v1.json
node scripts/eval-runner.ts plan docs/eval/agent-harness/task-set-v1.json --out <dir>
node scripts/eval-runner.ts report <runsDir> --task-set docs/eval/agent-harness/task-set-v1.json
node scripts/eval-runner.ts gate <runsDir> --task-set docs/eval/agent-harness/task-set-v1.json [--max-cost-ratio N]
```

`report` prints the overall metric lines and the overall cost per solved task.
With `--task-set` it also prints one section per split (`[train]`, `[holdout]`)
and fails on a run record for a task that is not in the task set.

`gate` is the regression gate for a candidate harness change. For each split it
requires a baseline, shadow and learn record for **every** task in that split
(a partial split fails), then checks:

- baseline solves at least one task (0 vs 0 is no signal and fails);
- learn succeeds on at least as many tasks as baseline;
- cost per solved task is recorded on every baseline and learn record (partial
  or missing `tokens` data fails; `report` shows `n/a` instead of a partial
  number), and learn cost is at most `N` times baseline (default `1.2`);
- learn records zero wrong-memory incidents.

The gate exits 1 on any failure. A split with missing or partial records always
fails, so a missing holdout cannot pass the gate.

## Tasks

| ID | Title | Type | Outcome |
| --- | --- | --- | --- |
| T01 | Review and merge PR #103: paste images into chat | review-pr | merged 03b9352 |
| T02 | Document BODY_SIZE_LIMIT=6M for image paste | docs | merged ec645b6 |
| T03 | Add a runbook for the public website monitor | docs | merged a1399e0 |
| T04 | Prune unused pasted images after a grace period | code | merged f849ecd |
| T05 | Update the monitor runbook for primary URLs and IPv4 retry | docs | merged 7c35530 |
| T06 | Fix stale-prompt replay when herdr reports done | bugfix | merged 8fd27f2 |
| T07 | Write the agent memory design document | docs | merged c9049cd |
| T08 | Write the learning harness architecture document | docs | merged 9b84924 |
| T09 | Write the harness implementation plan | docs | merged 4d36976 |
| T10 | Capture shadow episodes after auto-posted replies | code | merged 93c359b |
| T11 | Add outcome scoring rules and fixtures | code | merged aaee731 |
| T12 | Post Muse replies only after raw history completes | bugfix | merged d1923b2 |
| T13 | Diagnose and fix the Funnel false alarm | diagnosis | merged 0be3c68 |
| T14 | Restart the bridge from main after PR #112 | operations | done 93c359b |
| T15 | Deploy PR #114 and restart muse-wake | operations | done d1923b2 |
| H01 | Write an eval runner runbook for validate, plan and report | docs | holdout, reference-expected at 661b4ea |
| H02 | Add a --limit option to scripts/context-status.ts | code | holdout, reference-expected at 661b4ea |
| H03 | Add a zero-candidate troubleshooting section to docs/learning-maintainer.md | docs | holdout, reference-expected at 661b4ea |

## Machine-readable data

See `task-set-v1.json` in this directory.
