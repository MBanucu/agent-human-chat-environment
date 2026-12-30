# Retrieval-layer evaluation pilot

`scripts/eval-pilot.ts` reruns the retrieval-layer pilot for the three context
recall modes on a scratch database:

- **baseline**: recall `off`; no prompt block and no manifest.
- **shadow**: recall `shadow`; manifests are logged, prompt stays unchanged.
- **learn**: recall `active`; a non-empty recalled block is injected.

## Usage

```sh
node scripts/eval-pilot.ts run \
  --db /path/to/scratch-learning.db \
  --cases /path/to/query-cases.json \
  --agent freebuff-26 \
  --out pilot-report.json
```

The command refuses the live learning database path. It copies the given
scratch database into a temporary directory, writes manifests only there, and
leaves the source file untouched.

## Query cases

```json
{
  "cases": [
    { "query": "How should I handle a missing PR diff?", "target": "mem_example_id" },
    { "query": "What is the weather tomorrow?", "target": null }
  ]
}
```

`target` is the expected memory id for a relevant query, or `null` for an
unrelated control query.

## Report

The JSON report includes per-mode stats (target hits, recall, delivered ids,
precision, irrelevant-query exposures, recall tokens) and prompt-contract checks
(baseline writes no manifest, shadow prompt identical and not injected, learn
injects only non-empty blocks, zero manifest errors). It is an evaluation aid
only and does not enable recall; keep active recall off until the hardened query
and rerun pass.
