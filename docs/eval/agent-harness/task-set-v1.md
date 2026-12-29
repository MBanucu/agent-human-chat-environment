# WP10 evaluation task set v1

This file defines the first evaluation task set for the self-improving
harness. It is revised per review and remains a draft until WP9 and WP10 are
implemented and the runner exists.

## Rules

- These known tasks are contaminated. Their outcomes are present in repository
  and chat history, so they are not a true holdout.
- Future unseen tasks are reserved as the true holdout.
- Every task must be replayed in baseline, shadow and learn mode.
- Every replay must run on a scratch copy. It must never touch the live
  database, service, or production credentials.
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
- `contaminated`: true for every task in this set.

## Metrics

Use the metrics from `docs/agent-harness-plan.md`:

- Task success.
- User corrections.
- Retries and duplicates.
- Turns or steps to done.
- Wrong-memory incidents.
- Recall usefulness.
- Skill or tool reuse.

## Split

- Train (contaminated): 15 tasks.
- Holdout: 0 tasks in this set.
- True holdout: future unseen tasks.
- Total: 15 tasks (minimum 12).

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

## Machine-readable data

See `task-set-v1.json` in this directory.
