# Maintainer jobs with audit and rollback (WP9)

This is the scheduled maintenance layer for the learning harness. It runs four
idempotent jobs behind one bank lock: **extract**, **consolidate**, **promote**
and **retire**. Every change writes an audit row that can be rolled back.

## Files

- `scripts/lib/learning-maintenance.ts`: durable state beside the memory
  entries in `learning.db` — locks, checkpoints, review queue and
  `maintainer_audit` with before/after snapshots and file snapshots.
- `scripts/lib/learning-maintainer.ts`: the four jobs and
  `rollbackMaintainerAudit()`. Uses the WP5 scoring rules (`shouldPromote`,
  `retireIfStale`) and the WP2 store.
- `scripts/learning-maintainer.ts`: CLI with `run`, `audit`, `queue` and
  `rollback`.
- `scripts/lib/episode-candidates.ts`: deterministic parser for explicit
  `MEMORY:` proposal lines in final answers.
- `scripts/episode-candidates-test.ts`: offline parser checks (`npm run
  test:extraction`).
- `scripts/learning-maintainer-test.ts`: offline checks (`npm run
  test:maintainer`).

`LearningStore` also exposes `applySignal()` (WP5 win/loss/correction/supersede
rules) and `restoreEntrySnapshot()` so the maintainer and future feedback paths
can write scored updates and exact rollbacks through the store. A memory's
`supersededBy` link is now writable through `update()`.

## Jobs

`run` defaults to all four jobs; `--jobs extract,consolidate` selects a subset.

1. **extract** reads new lines of `episodes.jsonl` after the per-bank
   checkpoint. An episode line may carry a `memoryCandidates` array from the
   extractor:

   ```json
   {"id":"ep-freebuff-26-m3028","agent":"freebuff-26","memoryCandidates":[
     {"kind":"lesson","text":"Check raw PR diffs before merging","source":"pr:#101","confidence":0.9},
     {"kind":"fact","text":"Maybe prefers tabs","source":"room:#general:message:1","confidence":0.4}
   ]}
   ```

   Each candidate needs a source citation; a missing source falls back to
   `episode:<episode id>`. Text and source pass through the store's redaction
   and validation. Candidates at or above the threshold (default `0.7`) become
   `active` memories. Lower-confidence candidates are stored as `candidate`
   memories and added to the review queue; they never reach `MEMORY.md`.
   Candidates carrying `requiresApproval: true` always stay `candidate` and
   enter the review queue even at high confidence, and their stored source is
   prefixed with `episode:<episode id>; agent-cited-source:` so the trusted
   episode provenance stays distinct from the unverified agent citation.
   A missing candidate array leaves the checkpoint advancing and writes no
   memory. Idempotency keys are `maintainer-extract:<episode>:<index>`.

   The bridge produces `requiresApproval` candidates deterministically from up
   to three explicit lines in an agent's final answer:

   ```text
   MEMORY: <kind> | <confidence 0-1> | <one-sentence text> | source: <citation>
   ```

   `scripts/lib/episode-candidates.ts` accepts only valid kinds, confidence in
   `[0,1]`, non-empty text up to 500 characters, a `source:` field (or safe
   fallback) and collapses duplicates. Malformed lines are ignored, never
   guessed. The bridge stores valid lines on the episode as `memoryCandidates`
   and the maintainer queues them for owner approval; approving the review item
   is what makes a candidate active and recall-eligible.

2. **consolidate** finds active entries with the same kind and normalized text
   (case-folded, whitespace-collapsed), keeps the highest-confidence winner and
   marks the others `superseded` with `superseded_by` pointing at the canonical
   id.

3. **promote** adds active entries satisfying the WP5 rule (`wins >= 2`,
   `losses == 0`, `confidence >= 0.8`) to the per-agent workspace
   `MEMORY.md` inside `<!-- learning-maintainer:start -->` markers. The file is
   mode 600 and capped (default 4,000 characters); an entry already present is
   not added again. The low-confidence review queue is separate from this file.

4. **retire** marks active entries with zero uses and no use for 30 days
   (`retireIfStale`) as `retired`.

A per-bank lock makes a concurrent run skip that bank (`skippedLocked`). An
expired lock is reclaimed. Work is checkpointed per job/bank in
`maintainer_checkpoints`; a second run immediately after the first does no work
and writes no audit rows.

## Audit and rollback

Every change inserts one `maintainer_audit` row with `run_id`, `actor`,
`bank_id`, `action`, `entry_id` or `review_id`, `reason`, evidence, entry
before/after snapshots, and for promotions the core file path and before/after
content. The queue and file state stay in the same SQLite DB so rollback has
the previous values.

`node scripts/learning-maintainer.ts rollback --audit-id N` restores the
previous entry snapshot (or removes an entry that did not exist before), marks
a linked review item rejected, restores the previous `MEMORY.md` content (or
removes a file the promotion created), writes a `rollback` audit row, and marks
the original row `rolled_back_at`. Rollback refuses if the entry or core file
changed since the audited change, or if the row was already rolled back.

Memory entries changed by the maintainer go through `LearningStore.update()`,
which also records its own `memory_audit` row; rollback uses
`restoreEntrySnapshot()` with a `memory_audit` row too.

## CLI

```sh
node scripts/learning-maintainer.ts run --json
node scripts/learning-maintainer.ts run --agent freebuff-26 --jobs extract,consolidate
node scripts/learning-maintainer.ts queue --status pending --json
node scripts/learning-maintainer.ts audit --agent freebuff-26 --limit 20 --json
node scripts/learning-maintainer.ts rollback --audit-id 12 --json
```

Environment overrides: `LEARNING_DB`, `LEARNING_EPISODES` (default
`~/.local/share/agent-human-chat-environment/episodes.jsonl`),
`LEARNING_WORKSPACES_DIR` (default
`~/workspace/agent-human-chat-environment-agents`) and
`LEARNING_MAINTAINER_ACTOR`. `--now ISO` fixes the clock for reproducible runs.
Exit codes: 0 success, 1 operational error, 2 usage error.

The command is safe to schedule repeatedly (for example by Hermes cron or a
runit timer). No cron entry is installed by this change; enable scheduling
only after review.

## Scope and non-goals

- The LLM judge that summarizes free-form episodes into `memoryCandidates` is
  still external to this pipeline; this change adds explicit `MEMORY:` marker
  extraction plus deterministic candidate handling through queue, storage,
  audit and owner approval. Episodes without candidates are checkpointed
  without inventing facts.
- No Hermes `MEMORY.md`/`USER.md` file is opened or changed; promotion only
  touches the per-agent workspace core inside the configured workspaces root.
- No shared-bank or skill/tool promotion is included (WP7/WP8/WP12/WP11).

## Checks

```sh
npm run test:maintainer
npm run verify
```
