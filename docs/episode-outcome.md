# Episode outcome updater

Shadow-mode updater that links objective signals to bridge episodes so memory
scoring receives something other than the bridge's default `unknown`.

## What it does

- reads `episodes.jsonl` and the tool event log (`events.jsonl`);
- for each episode, collects linked `tool_result` events where `check` is true;
- computes an `EpisodeOutcome` (`success`, `failure`, `partial` or `unknown`)
  from failed/passed checks, PR review/merge outcomes, corrections and the
  base episode result;
- appends one record to `episode-outcomes.jsonl`;
- optionally applies the WP5 signal (`win`/`loss`/none) to every memory id
  listed in the episode through `LearningStore.applySignal()`.

The original episode lines are never rewritten; outcomes are appended, so the
capture log stays append-only.

## CLI

```sh
node scripts/episode-outcome.ts run --json
node scripts/episode-outcome.ts run --reviews outcomes.json --no-apply
node scripts/episode-outcome.ts list --episode ep-freebuff-26-m10 --json
node scripts/episode-outcome.ts record --episode ep-freebuff-26-m10 --agent freebuff-26 --result failure --correction --memory-id mem-1 --apply
```

Environment overrides: `LEARNING_EPISODES`, `HARNESS_EVENT_LOG`,
`LEARNING_OUTCOMES`, `LEARNING_DB`, `LEARNING_MAINTAINER_ACTOR`.

## Checks

```sh
npm run test:episode-outcome
npm run verify
```
