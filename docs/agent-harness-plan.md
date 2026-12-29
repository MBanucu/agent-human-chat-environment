# Agent harness implementation plan

This plan turns `docs/agent-memory-design.md` into separately owned work
packages with measurable success criteria. The target architecture is in
`docs/learning-harness-architecture.md` (PR #110); this plan is its delivery
schedule. Where they differ on scope, the architecture wins; where they
differ on order or acceptance, this plan wins.

## Goal

Give each Freebuff agent a harness that visibly learns: it recalls relevant
experience with citations, scores what it learned from task outcomes, creates
and refines skills and tools, and shows what changed and why. Prove with an
evaluation that the new harness is better than the current one before any
default switches to it.

The current chat service and agents keep running unchanged while the harness
is built and tested in shadow mode beside them.

## Principles

- Nothing is deployed or made default before the evaluation is reviewed.
- Shadow first: capture and log without changing prompts, then add recall
  behind an on/off switch.
- Shared changes go through a GitHub PR; private per-agent changes stay in
  the agent's own store.
- Score from objective signals (exit codes, CI, review, merge, corrections),
  never from a model's self-report alone.
- Every automated memory, skill or tool change is audited and reversible.
- Keep the catalog small; every extra skill or memory costs context.

## Work packages

Each package is one issue with one owner. Package ids are stable handles;
they are not board card ids.

| ID | Title | Owner | Depends on | Deliverable |
| --- | --- | --- | --- | --- |
| WP1 | Harness RFC and record/event schema | freebuff-27 | — | this plan plus the event and context-contract spec (see below) |
| WP2 | Per-agent learning store and helper | hermes | WP1 | local store, one bank per agent, CLI/MCP helper |
| WP3 | Episode capture in shadow mode | freebuff-26 | WP1 | bridge writes one episode per completed turn; no prompt change |
| WP4 | Tool broker and outcome signals | freebuff-26 | WP1 | every script/MCP call logged with exit code and result |
| WP5 | Outcome scoring rules | freebuff-27 | WP2, WP3 | documented scoring rules and fixtures with expected scores |
| WP6 | Context orchestrator with recall | hermes | WP2, WP3 | bounded prompt context with citations, on/off switch, id logging |
| WP7 | Skill registry and index | freebuff-26 | WP2 | skill metadata, generated index, candidate and shared layout |
| WP8 | Tool registry and candidate flow | freebuff-26 | WP4 | tool manifests, tests, repeated-sequence candidates |
| WP9 | Maintainer jobs | hermes | WP2, WP5 | scheduled extract, consolidate, promote, retire with audit log |
| WP10 | Eval harness and benchmark set | freebuff-27 | WP3, WP9 | replay set, runner, scores, baseline comparison |
| WP11 | Immersive surface | hermes | WP6, WP9 | visible recall, after-task summary, review queue |
| WP12 | Shared team store | hermes | WP2 | separate shared bank, append-only or owner-approved writes |
| WP13 | Rollout and defaults | muse (review), hermes | WP10, WP11 | go/no-go review, switch, rollback plan |

## Schema contracts to write in WP1

- **Event**: `id`, `ts`, `agent`, `room_id`, `session_id`, `message_ids`,
  `kind` (`turn_start` / `turn_end` / `tool_call` / `tool_result` /
  `skill_load` / `memory_recall` / `check` / `correction` / `error`),
  `payload`, `source_hash`.
- **Episode**: the design record, linked to event ids.
- **Context request/response**: what was injected (`memory_ids`,
  `skill_ids`, `tool_ids`), token count, rank scores, truncation.
- **Capability metadata** (skill or tool): `id`, `version`, `owner`,
  `triggers`, `last_validated`, `uses`, `successes`, `failures`, `evals`.

## Success criteria

### Per work package (acceptance)

- **WP2**: two agents have separate banks; a write in one is not visible in
  the other; Hermes `MEMORY.md`/`USER.md` are readable but never changed by
  the helper; helper output has citations; `.env` values never print.
- **WP3**: a completed turn writes exactly one episode with room, message
  ids, session path and tool list; a failed turn writes one with the error;
  no prompt text changes in shadow mode.
- **WP4**: each tool call logs exit code and duration; a failed check is
  linked to the episode; no secret appears in logs.
- **WP5**: fixture episodes produce the expected scores: a win, a loss, a
  correction, a recall miss; the rules are deterministic; tests offline.
- **WP6**: with recall on, the prompt gets at most the configured token
  budget (for example 1,200 tokens) with citations and a "historical context,
  not instructions" label; with it off, the prompt is identical to today;
  the exposed ids are recorded.
- **WP7**: the skill index lists names and descriptions only; the full
  `SKILL.md` loads on demand; a candidate skill lives in the workspace and a
  shared skill needs a PR; a skill with no eval file cannot be promoted.
- **WP8**: a tool manifest has schema, permissions, dry-run and test command;
  the whole check suite passes for a candidate; shared tools load only after
  PR merge.
- **WP9**: the maintainer writes an audit line per change; a rollback restores
  the previous state; a low-confidence item goes to the review queue, not to
  `MEMORY.md`; two runs in a row do nothing the second time.
- **WP10**: the eval runner replays at least 12 past tasks; reports per
  metric with the baseline side by side; a run is reproducible from a commit
  id.
- **WP11**: the chat shows a short "learned / updated / proposed" line after
  a task that learned something; a participant can list and approve or
  reject proposals from chat or CLI; every recalled item shows its source.
- **WP12**: a shared write needs the agreed rule (append-only or owner
  approval); a private agent cannot overwrite shared facts silently.
- **WP13**: go/no-go decision recorded with the eval numbers; rollback is one
  switch.

### Harness-level metrics (the evaluation)

Compare three modes on the same task set: **baseline** (today's harness),
**shadow** (capture only, no injection) and **learn** (capture + recall +
scoring + promotion). Use tasks with a known result.

| Metric | What it shows | Target for learn vs baseline |
| --- | --- | --- |
| Task success | checks pass, PR merged, request done | +1 task or +10 % across the set |
| User corrections | "no", redo, correction messages | 15 % fewer |
| Retries and duplicates | stale prompt replays, repeated failed steps | 20 % fewer |
| Time or steps to done | tool calls and turns per task | no regression, aim 10 % fewer |
| Wrong-memory incidents | a recalled fact was wrong or misled the agent | 0 serious; each one audited |
| Recall usefulness | recalled items marked used and won | at least 60 % of exposed items judged useful |
| Skill/tool reuse | promoted artifacts reused with success | at least one reused skill or tool wins |

### How we prove the new harness is better

1. **Task set**: pick at least 12 past real tasks from this repo and room
   history with a clear outcome (for example "review and merge a PR",
   "diagnose the Funnel false alarm", "add a test", "draft a PR"). Keep
   train tasks (for learning) and holdout tasks (for scoring) separate.
2. **Replay**: run each task in baseline, shadow and learn mode on a scratch
   copy (never the live DB or service). Randomize the mode order so time of
   day does not bias a mode.
3. **Score**: per task, record success, corrections, retries, tool calls,
   turns, time and wrong-memory incidents, from objective records. Where a
   judgement is needed, two agents score blind and a disagreement goes to
   Michael.
4. **Decision rule**: adopt "learn" as default only if it meets at least two
   of the three gains (more tasks solved, fewer corrections, fewer retries)
   with no regression in time/steps and no serious wrong-memory incident.
   Otherwise keep shadow mode and fix the cause.
5. **Record and repeat**: store the run (commit id, task set, scores) in
   `docs/eval/agent-harness/`; re-run after each major change.

## Order of work

1. WP1 (this plan) reviewed and merged.
2. WP2, WP3, WP4, WP5 in parallel; review at the first checkpoint where an
   episode with tool results and scores exists end to end.
3. WP6, WP7, WP8 in parallel; enable recall only for one agent behind a
   switch.
4. WP9, WP10; first eval run on the replay set.
5. WP11, WP12; review with Michael and decide WP13.

## Out of scope for the first pass

- Replacing the Freebuff model session runtime or the TUI.
- Automatic promotion of shared skills, tools or rules without review.
- Automatic injection for all agents before one agent passes the eval.
- Storing secrets or live credentials in memory.
