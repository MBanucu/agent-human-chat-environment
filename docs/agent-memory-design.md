# Agent memory design (draft)

Goal: give each Freebuff chat agent a private, self-improving memory that
captures what it learns from real tasks, scores whether its memories, skills
and tools helped, and promotes only what works. This is a design for review.
No implementation is included.

## Scope and non-goals

- Private store per Freebuff agent, so `freebuff-26` and `freebuff-27` do not
  overwrite each other.
- Hermes memory (`~/hermes-memory`, `MEMORY.md`, `USER.md`, topics) stays
  read-only for Freebuff agents.
- Shared team facts and shared skills/tools change only through a GitHub PR.
- No automatic injection into prompts in the first phase (shadow mode).

## Layers

| Layer | Artifact | Where |
| --- | --- | --- |
| Facts, preferences, lessons | memory entries | per-agent Hindsight-lite bank |
| Curated core | `MEMORY.md` (capped) | per-agent workspace |
| Daily notes and topics | Markdown files | per-agent workspace |
| Procedures | `SKILL.md` | workspace `.agents/skills`, shared template via PR |
| Tools | `scripts/*.ts` with manifest and test | repo, via PR |

## Harness building blocks (already present)

- Skills: `.agents/skills/<name>/SKILL.md` in the workspace, the repo or
  `~/.agents/skills/`; Freebuff lists descriptions and loads the full file on
  demand. The shared template folder `templates/agent-workspace/.agents/skills/`
  is already the promotion target: a shared skill is a PR there.
- Programmatic agents: `.agents/*.ts` with `handleSteps` are executable local
  procedures. They run unsandboxed, so they follow the same PR review and
  test rules as code.
- MCP: `~/.agents/mcp.json` (auto-trusted, currently `supd`) can register one
  memory/skill/tool server for all agents; a repo `.agents/mcp.json` is also
  possible but asks for trust on first run.
- Bridge: already reads `chat-messages.json` for auto-post, so episode
  capture can reuse that reader with no new hook.

## Records

**Memory entry** (Hindsight-lite bank plus metadata):
`id`, `text`, `kind` (`fact` / `preference` / `rule` / `task lesson`),
`scope` (`private` / `shared`), `source` (room id, message id, transcript
path, date), `confidence` 0-1, `status` (`active` / `superseded` / `retired`),
`uses`, `wins`, `losses`, `last_used_at`.

**Episode** (one per completed task or turn):
`id`, `agent`, `room_id`, `message_ids`, `goal`, `result`
(`success` / `failure` / `partial`), objective signals (check exit code, CI
status, PR merged), `corrections` (user or agent), `memory_ids_used`,
`skill_ids_used`, `tool_ids_used`, timestamps.

**Feedback**: `episode_id`, `memory_id`, `signal` (`win` / `loss` /
`correction` / `miss`), `note`.

**Promotion event**: `artifact` (`memory` / `skill` / `tool`), `from_stage`,
`to_stage`, `evidence_episodes`, `actor`, timestamp.

## Self-improvement loop

1. **Capture.** After a turn completes, write one episode (no LLM, cheap) to
   the agent's store. This can reuse the bridge's completed-turn path.
2. **Extract.** A background maintainer runs an LLM judge over new episodes
   and writes only concrete, reusable facts or lessons. Low-confidence items
   go to a review queue, not to `MEMORY.md`.
3. **Use.** `recall` returns top entries by relevance and confidence with
   citations. Record the returned ids against the episode. In shadow mode no
   entry is injected into a prompt.
4. **Score from outcomes.** After the episode result is known: a pass, a
   merged PR or no correction is a win for used entries; a repeated
   correction, failed check or wrong fact is a loss or `superseded`. A
   repeated correction with no matching memory is a recall miss.
5. **Consolidate.** On a schedule: merge duplicates, resolve contradictions
   by recency and outcome history, decay unused entries, and retire stale
   ones. Write a line to the audit log for each change.
6. **Promote.** A lesson seen in two or three independent episodes with
   wins and no open contradiction becomes a candidate skill draft. A skill
   used successfully two or three times may be proposed for the shared
   template by PR. Deterministic repeated steps may be proposed as a tool
   by PR.
7. **Evaluate.** Compare memory off, Markdown-only and Markdown plus
   semantic memory on the next five real tasks; count corrections, retries,
   steps and wrong-memory incidents. Roll out wider only if it wins.

## Scoring rules (starting values)

- New entry confidence: 0.6. Each win +0.1, each loss -0.2, cap 0-1.
- Contradicted by a newer entry from a later episode: mark `superseded`.
- Unused for 30 days and `uses` 0: retire.
- Promote to `MEMORY.md` only with at least two win episodes and confidence
  at least 0.8.
- Never score on a model's self-report alone; use exit codes, CI, review
  outcome, or a correction from a room participant.

## Ownership and split

- `@hermes`: per-agent Hindsight-lite store and the MCP/CLI helper
  (`remember`, `recall`, `reflect`, `update`, `forget`, `status`, `trace`),
  credentials loaded internally, Hermes memory untouched.
- `@freebuff-26`: bridge episode capture, outcome signals, and optional
  shadow-mode recall logging.
- `@freebuff-27`: this design doc, the record fields, the scoring and
  promotion rules, and the five-task evaluation plan.

## First implementation steps (after approval)

1. Per-agent bank directory and helper; `remember`/`recall` only.
2. Episode capture in shadow mode (no injection).
3. Maintainer extraction and consolidate script.
4. Skill index and candidate layout.
5. Five-task evaluation, then decide on injection.

## Open questions

- Where to store the per-agent bank: Hindsight-lite on phone or NixOS.
- Whether shared team memory is one extra bank or a Markdown topic folder.
- Review queue UX: board card or a file the agent reviews on request.
- Privacy: which room data may be stored, and retention limit.
