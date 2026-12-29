# Shadow learning surface (WP11)

The learning surface makes the harness visible while staying in shadow mode:
it shows what would be recalled, what a task learned or proposed, and the
review queue. It never changes prompts or injects context; recall injection
remains controlled by the WP6 bridge switch.

## Chat plugin

A `learning` plugin (`src/lib/plugins/learning/`) appears in the chat plugin
rail for every room where the plugin is enabled:

- **Recall traces**: recent `memory_recalled` manifests for the room, in
  reverse time order. A shadow entry reads `Would recall N memories (not
  injected) · M tokens`; an active entry reads `Recalled N memories · M
  tokens`. Every item lists `[mem:<id>]`, kind, confidence and its source
  (`source: pr:#101`), plus the current memory text when it is still in the
  store. Items excluded by budget, duplicate or truncation stay visible with
  their reason.
- **After-task summaries**: for each recent episode, a compact line such as
  `learned 1 memory · proposed 1 for review`, later updated with
  `updated 1` once its review item is approved or rejected. Only episodes with
  at least one learning change appear.
- **Review queue**: pending low-confidence candidates with memory kind,
  confidence, source and text, plus Approve and Reject buttons. Decided items
  show their status, deciding participant and time. Approving turns the linked
  candidate memory into `active`; rejecting turns it into `rejected`. Both
  decisions keep the actor in the memory audit trail; repeated identical
  decisions are idempotent and do not add duplicate audit lines.
- **Recent updates**: consolidated, promoted, retired or rolled-back audit
  rows from the maintainer.

The panel shows a `Shadow` badge. It is a display surface: prompting, bridge
routing and recall switches are untouched.

### HTTP endpoints

Plugin routes use the usual room plugin API (authentication, membership,
origin check and plugin-enabled check are provided by the host):

- `GET /api/rooms/<roomId>/plugins/learning` returns the room surface:
  agents and counts, traces, summaries, review queue and recent updates.
- `POST /api/rooms/<roomId>/plugins/learning/review/<reviewId>` with
  `{ "decision": "approve" | "reject" }` decides one pending review item and
  emits the plugin invalidation event.

Errors use `{ error }` with 400 for an invalid id or decision, 404 for an
unknown review item or one belonging to an agent outside the room, 409 for an
archived room or a conflicting decision on an already decided item, and 503
when the learning store is unavailable.

### Privacy and data sources

Every read is filtered to the requesting room:

- traces: manifest `roomId` must match the room and the manifest agent must be
  an agent participant of that room;
- summaries and updates: episode `roomId` and audit bank agent must match a
  room agent;
- review queue and review decisions: the review item's agent must be a room
  agent.

The plugin reads the existing learning files and never opens Hermes
`MEMORY.md` or `USER.md`. Paths use the same environment overrides as the
learning tools: `LEARNING_DB`, `CHAT_BRIDGE_CONTEXT_MANIFEST_LOG` and
`LEARNING_EPISODES`. If `learning.db` does not exist yet the surface reports
`available: false` and stays empty; no file is created by a read.

## CLI review

The WP9 CLI gains a `review` command that uses the same decision logic:

```sh
node scripts/learning-maintainer.ts queue --status pending --json
node scripts/learning-maintainer.ts review --review-id 3 --decision approve --json
node scripts/learning-maintainer.ts review --review-id 4 --decision reject
```

`--decision` accepts `approve`/`approved` or `reject`/`rejected`. The acting
participant comes from `LEARNING_MAINTAINER_ACTOR` (default `maintainer`) and
the decision is recorded in the memory audit trail of the reviewed entry.
`--now ISO` fixes the clock. Exit codes remain 0 success, 1 operational error
(including unknown review id or conflicting decision), 2 usage error.

## Files

- `src/lib/plugins/learning/model.ts`: read model and review handler glue.
- `src/lib/plugins/learning/server.ts`: plugin contract and routes.
- `src/lib/plugins/learning/ui/Panel.svelte`: chat panel.
- `scripts/lib/learning-review.ts`: decision rules shared by plugin and CLI.
- `scripts/learning-maintainer.ts`: `review` command.
- `scripts/learning-surface-test.ts`: hermetic checks (`npm run
  test:surface`), registered in `test` and `test:ci`.

## Checks

```sh
npm run test:surface
npm run test:maintainer
npm run verify
```

The checks use temporary learning files and an in-memory chat database; they
never touch the live service or the live learning DB.

## Deferred

- Chat slash commands such as `/learn status` and `/learn explain <id>` are
  not part of this first surface; the panel and CLI provide listing, review,
  and trace detail without changing chat command handling.
- Board cards for review proposals and herdr learning commands/badges are
  later surfaces; the review queue is deliberately visible in the plugin
  panel now so the shadow evaluation can inspect it.
