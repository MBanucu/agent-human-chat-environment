# Harness outcome-scoring rules (WP5)

Implementation: `scripts/lib/harness-scoring.ts`. Fixtures:
`scripts/harness-scoring-test.ts` (`npm run test:scoring`, also part of
`test:ci`). Pure functions only: no I/O and no clock reads.

## Memory entry score

Fields: `confidence`, `status` (`active` / `superseded` / `retired`), `uses`,
`wins`, `losses`, `createdAt`, `lastUsedAt`.

| Signal | Effect |
| --- | --- |
| new entry | `confidence` 0.6, `active`, all counters 0 |
| `win` | `confidence` +0.1 (cap 1.0), `uses` +1, `wins` +1, `lastUsedAt` = now |
| `loss` | `confidence` -0.2 (floor 0), `uses` +1, `losses` +1, `lastUsedAt` = now |
| `correction` | same as `loss` (a participant correction) |
| `supersede` | `status` = `superseded`, confidence and counters unchanged |

## Episode outcome to signal

| Episode outcome | Signal for each memory id used |
| --- | --- |
| `success`, no correction | `win` |
| `failure` | `loss` |
| any result with a correction | `loss` |
| `partial` or `unknown`, no correction | none |
| any result, no memory used | none (the episode still records a recall miss if a correction happened) |

Bridge auto-post episodes record `result: unknown`: the bridge does not know
whether a reply solved the task. They give no signal until WP4 attaches an
objective outcome (check exit code, CI, merged PR) or a participant
correction.

## Status rules

- **Retire**: `active`, `uses` 0, and at least 30 days since `createdAt` (or
  `lastUsedAt` when present). Used entries do not retire by age alone.
- **Superseded**: stays superseded; never returns to active.
- **Promote to curated core memory**: `active`, `wins` >= 2, `losses` 0, and
  `confidence` >= 0.8.

## Fixtures

`harness-scoring-test.ts` covers: new entry, win, cap/floor, loss,
correction, supersede, all outcome mappings (including `unknown`), the 30-day
retire boundary, and promotion with one win, two wins, a loss, superseded and
retired entries.

## Links

- Design: `docs/agent-memory-design.md`
- Plan: `docs/agent-harness-plan.md` (WP5)
