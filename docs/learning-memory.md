# Per-agent learning memory store and helper (WP2)

This is the first shadow-mode implementation of the learning harness memory
layer. It adds a private local SQLite store and a CLI/MCP helper; it does not
wire recall into any live agent and does not change Hermes memory.

## What is implemented

- `scripts/lib/learning-store.ts`: one WAL SQLite database with a separate
  `private:<agent>` bank per agent, FTS5 lexical recall, write-time secret
  redaction, soft retirement and an audit trail.
- `scripts/learning.ts`: thin CLI helper with `remember`, `recall`, `reflect`,
  `get`, `list`, `update`, `forget`, `trace`, `status` and `core`.
- `scripts/learning-mcp.ts`: stdio MCP server exposing the same operations as
  `learning_*` tools.
- `scripts/learning-test.ts`: hermetic checks for bank isolation, citations,
  redaction, read-only Hermes access, CLI/MCP behavior and error handling.

The default database path is
`~/.local/share/agent-human-chat-environment/learning/learning.db`; set
`LEARNING_DB` to override it (the test suite uses a temporary path). The
database is created with owner-only permissions.

## Private banks

Every agent gets its own bank id, `private:<agent>`. A memory id is looked up
with both the id and the bank id, so `freebuff-26` cannot read, update, forget
or trace an entry in `freebuff-27`'s bank even when it knows the memory id.
Recall only returns `active` entries from the requesting agent's bank.

New entries default to confidence `0.6` and status `active`. Low-confidence
extractions can be stored with `--status candidate` and activated after review.
`remember` accepts an optional idempotency key (`--idempotency-key` or
`idempotencyKey` in MCP) so a retried write returns the original memory instead
of creating a duplicate.

Required memory fields follow the harness architecture: `id`, `bankId`, `kind`
(`fact`, `preference`, `rule`, `lesson`, `observation`), `text`, `source`,
`confidence`, `status`, validity timestamps, supersede links, use/win/loss
counters, creator and audit timestamps.

## Recall query hardening

Recall builds its FTS5 query only from informative terms: common English and
German stopwords, one- and two-character terms, and generic chat/corpus words
(for example `chat`, `message`, `memory`) are removed. A query with no
informative terms returns an explicit empty result instead of matching every
memory. Among the candidates, recall keeps only entries that match a meaningful
share of the best match (currently at least 60% of the best matched-term count,
minimum one term), then applies the requested `limit`. This drops single
generic term hits when a stronger multi-term match exists. Unrelated queries
such as weather, boiling point, or image resize return no memories.

## Hermes core is read-only

`learning.ts core` and the `learning_core` MCP tool read `MEMORY.md` and
`USER.md` from `~/hermes-memory` (falling back to
`$HERMES_HOME/memories`) using read-only file access. The helper has no write
path for those files, never opens them for writing and never modifies Hermes
memory. The tests hash both files before and after the full store, CLI and MCP
exercise.

## Citations and JSON output

Recall and reflect items carry a `citation` object (`id`, `bankId`, `source`,
`kind`, `status`, `confidence`, `createdAt`), and their JSON results also
include a top-level `citations` array. Default human output shows the memory id
and `source:` line; pass `--json` for structured output. `remember`, `get`,
`list`, `update`, `forget` and `trace` likewise expose the id and source.

Examples:

```sh
node scripts/learning.ts remember --agent freebuff-26 --kind lesson \
  --text "Check raw PR diffs before merging" --source "pr:#114" --json

node scripts/learning.ts recall --agent freebuff-26 "raw PR diffs" --json

node scripts/learning.ts reflect --agent freebuff-26 "raw PR diffs"

node scripts/learning.ts core --json
```

## Security and non-goals

- Secrets matching common token/key/password patterns are redacted before
  storage and before returning entries. The helper never reads `.env` files and
  never prints credentials or `.env` values.
- Recall is lexical (FTS5) in this phase; semantic embeddings and prompt
  injection are later phases.
- All writes through the private helper stay in the caller's private bank.
  WP12 adds a separate shared team bank with append-only proposals and owner
  approval; see `docs/shared-team-store.md`. No automatic promotion or live
  agent wiring is added here.
- The helper is a shadow-mode prototype only; existing agents and services
  continue to run unchanged.

## Checks

```sh
npm run test:learning
```
