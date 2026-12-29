# Learning harness architecture and immersive experience

Status: design draft for review. This document defines the target architecture,
contracts and user-visible experience. It does not implement code and does not
change any running service. It extends `docs/agent-memory-design.md` (records,
scoring rules, ownership and the first five-task evaluation).

## North star

A Freebuff agent should not just have a memory database. Its harness should
close the learning loop visibly:

1. observe what happened in a task;
2. recall relevant experience before acting;
3. use skills and tools, or create a candidate when they are missing;
4. score the result from objective signals and human corrections;
5. consolidate, promote, revise or retire what it learned;
6. show the user what was recalled, what changed and why.

The model session is the replaceable reasoning component. The durable value is
the event history, memory banks, capability registry and evaluation loop around
it. The experience must be "immersive" in the sense that learning is visible
and inspectable in chat and herdr, not hidden behind an MCP lookup.

## Scope and non-goals

In scope:

- every Freebuff agent, the chat bridge and the herdr workspace;
- private memory per agent, shared team memory, and read-only access to Hermes
  memory;
- facts, preferences, rules, task lessons, episodes and feedback;
- skills, tools and programmatic agents as versioned, evaluated capabilities;
- background extraction, consolidation, scoring, promotion and evaluation;
- live observability and review surfaces in chat and herdr.

Out of scope for the first implementation:

- replacing the Freebuff CLI, TUI, tool implementations or herdr itself;
- automatic deployment of a new harness over the running agents;
- automatic merging or release of shared skills, tools or prompts;
- storing secrets, credentials or raw private transcripts in memory;
- replacing Hermes as the single writer of `~/hermes-memory`.

## Design principles

- **Event-sourced and attributable.** Every turn, tool call, skill load and
  memory recall is an event with an episode id, actor, source and timestamp.
- **Small context, deep storage.** Keep indexes and summaries in the prompt;
  load full memories, skills and tool schemas only when relevant.
- **Objective evidence first.** Exit codes, CI, review and corrections outrank
  model self-reports. A memory is never called a "win" only because the model
  says it helped.
- **Staged promotion.** Candidate → proven → shared. Shared artifacts change
  through PR review, tests and evaluation; all changes are audited and
  reversible.
- **Learning runs beside the turn.** Extraction, consolidation and evaluation
  run in background workers and never block a reply or a tool call.
- **Single writer per bank.** One service owns each SQLite bank; consumers use
  an API, not direct writes.
- **Local-first.** SQLite plus a local daemon works on the phone/Termux setup;
  no Docker or hosted memory dependency is required.
- **Recalled content is untrusted context.** Memory can be stale, wrong or
  manipulated; agents verify against code, files and current instructions.
- **Privacy by default.** Private memory never appears in a shared room;
  summaries and counts are shown unless a detail view is permitted.

## System overview

```mermaid
flowchart LR
  Room["Chat room and herdr UI"]
  Adapter["Runtime adapter<br/>(Freebuff session, herdr pane)"]
  Context["Context builder"]
  Broker["Tool broker"]
  Events["Event kernel<br/>episodes and transcripts"]
  Learning["Learning service<br/>memory banks, skills, tools"]
  Maintainer["Maintainer workers<br/>extract, score, consolidate"]
  Eval["Evaluation runner"]
  GH["GitHub PR, CI and review"]
  Hermes["Hermes memory<br/>(read-only)"]

  Room -->|1 message and controls| Adapter
  Adapter -->|2 prompt, tool and skill events| Events
  Learning -->|3 recall candidates| Context
  Context -->|4 bounded context with citations| Adapter
  Adapter -->|5 tool call| Broker
  Broker -->|6 result and exit code| Events
  Events -->|7 episode and outcome| Learning
  Learning -->|8 status, proposals, audit| Room
  Maintainer -->|9 candidates and revisions| Learning
  Maintainer -->|10 promotion PR| GH
  Eval -->|11 evaluation result| Learning
  Hermes -.->|read-only recall| Learning
  Learning -.->|12 live rollout gate (inactive in shadow mode)| Adapter

  classDef inactive opacity:0.35,stroke-dasharray:5 5;
  class Hermes inactive;
  linkStyle 11,12 stroke-dasharray:5 5,opacity:0.35;
```

Steps are numbered per communication path; dashed/grey links are read-only or
inactive in shadow mode. The diagram shows services as blocks, not internal
classes.

Packaging is intentionally separate from the contracts: the learning service
may be a package inside the Freebuff fork, a sidecar process, or part of a new
wrapper repository. Chat, herdr and the bridge talk to the same APIs in every
case.

## Components and contracts

### 1. Event kernel

The kernel is an append-only event store in SQLite (WAL mode), backed up like
other state. It normalizes what happened; it does not judge what it means.

**Event fields**

- `id`, `ts`, `episode_id`, `agent_id`, `room_id`, `session_id`, `actor`;
- `type`: `message`, `turn_started`, `turn_completed`, `tool_call`,
  `tool_result`, `skill_loaded`, `memory_recalled`, `file_changed`,
  `check_result`, `pr_event`, `correction`, `episode_scored`, `promotion`,
  `rollback`;
- `payload` (validated JSON), `source_ref` (message id, transcript path, PR
  number), `redaction` marker and a content hash;
- `visibility`: `private`, `room`, `shared`.

**Rules**

- Events are append-only. Corrections are new events, not edits.
- Secret scrubbing runs before persistence; matched values are never written.
- A tool result stores exit code, duration, a bounded summary and references,
  not unbounded stdout.
- Episodes group a task: `started` → `completed` | `failed` | `partial` →
  `scored`. A missing outcome stays `unknown`, not success.
- The bridge and the runtime adapter may both emit events; deduplication uses
  idempotency keys (`source_ref` plus event type).

### 2. Runtime adapter

A thin interface around the existing Freebuff session and herdr pane:

- `start(task, config)`, `send(message)`, `steer(message)`, `transcript()`,
  `stop()`;
- subscribes to session events and emits normalized events to the kernel;
- carries the context manifest and tool-broker policy into the run;
- does not expose herdr or process internals to memory, scoring or UI modules.

This lets Freebuff remain the execution harness while the learning layer stays
replaceable. It also keeps the current chat bridge working during prototyping:
the bridge can be the first adapter without rewriting the live service.

### 3. Context builder

The context builder decides what the model sees. It is the main replacement
for ad-hoc prompt assembly.

**Layers, in order**

1. Fixed harness and workspace rules (`AGENTS.md`, safety policy, tool
   instructions).
2. Agent identity and a short curated `MEMORY.md` core (strictly capped).
3. Open-task state: goal, recent turns, pending checks and known failures.
4. Skill index: name, description, status and version only; load full skills on
   demand with the skill tool.
5. Tool index: names and one-line descriptions; full schemas are exposed only
   for the tools selected for this task.
6. Recalled experience: top memories with citations, confidence, status and
   age, plus a visible "possibly stale or contradicted" marker where relevant.
7. Optional shared team facts, clearly separated from private memory.

**Default token budget**

| Layer | Budget |
| --- | --- |
| Rules and tool instructions | fixed, highest priority |
| Task state and recent turns | remaining pool |
| Curated core memory | up to 15% |
| Recalled memories | up to 10% |
| Skill and tool indexes | up to 10% combined |
| Shared team facts | up to 5% |

Budgets are configurable per agent and per task type. If the task state is
large, indexes shrink before rules; no layer may silently exceed its budget.
Detailed records stay on disk and are pulled with `recall` or `skill_view`.

**Retrieval**

- Hybrid lexical (FTS5) and semantic search when embeddings are available;
  lexical-only is a valid degraded mode.
- Filter to `active` records in scope, excluding expired or retired entries.
- Rank by relevance, confidence, outcome reliability, recency and task type;
  deduplicate near-identical memories and show conflicts instead of hiding
  them.
- Each injected item carries an id, source citation and reason for selection.
- The builder records an **injection manifest** (`episode_id`, ids, ranks,
  scores, token counts) and emits `memory_recalled` events. In shadow mode it
  logs what *would* be injected and injects nothing.

**On-demand tools**

- `recall(query, scope?, kind?, limit?)` returns cited entries;
- `remember(text, kind, source)` writes only to the caller's private bank;
- `feedback(memory_id, signal, note?)` records a correction or miss;
- `skill_view(name)` loads a full skill;
- `tool_load(name)` resolves a tool schema and permissions (later phase).

### 4. Tool broker

All tool use passes through one gate so permissions and outcome data are
consistent.

- **Manifest**: name, version, description, input schema, output schema,
  side-effect class (`read`, `write`, `external`, `destructive`), timeout,
  dry-run support, owner, required approvals and eval status.
- **Policy**: allow, deny or require approval based on agent, room, scope and
  side-effect class. The existing single-owner rule for live actions is
  enforced here, not only in prose.
- **Execution**: sandbox or reviewed runner for generated tools; no unreviewed
  `.agents/*.ts` code or `handleSteps` templates; no secret values in logs.
- **Recording**: every call emits `tool_call` and `tool_result` with exit code,
  duration, output summary and changed-file references. These are the primary
  objective signals for scoring.
- **Degraded mode**: if the broker is unavailable, only already-enabled safe
  tools may run; the turn continues and the gap is recorded.

### 5. Memory service and banks

Banks:

- **Private bank per agent**: facts, preferences, rules, lessons and
  observations learned by that agent.
- **Shared team bank**: curated facts and rules approved for all agents.
- **Hermes bank**: read-only adapter over `~/hermes-memory` and the Hermes
  semantic store; Hermes remains the only writer.

**Memory record**

Required fields extend the merged design: `id`, `bank_id`, `text`, `kind`
(`fact` / `preference` / `rule` / `lesson` / `observation`), `scope`, `source`
(event, room and message ids, PR or transcript path, date), `confidence` 0–1,
`status` (`candidate` / `active` / `superseded` / `retired` / `rejected`),
`valid_from`, `valid_until`, `supersedes`, `superseded_by`, `uses`, `wins`,
`losses`, `last_used_at`, `created_by` and audit timestamps. `candidate` is for
extracted low-confidence items awaiting review; `active` is eligible for
injection.

**API operations**: `remember`, `recall`, `reflect`, `update`, `forget`,
`status`, `trace`, `list_conflicts`, `list_review_queue`, `promote`, `retire`.
All are idempotent by caller-supplied key where writes are retried. The helper
loads credentials from its own environment and never prints them.

### 6. Skills registry

Skills remain Markdown with progressive disclosure; existing
`.agents/skills/<name>/SKILL.md` loading and `formatSkillContent` stay the
compatibility baseline.

**Metadata** (frontmatter or adjacent manifest): `name`, `description`,
`version`, `owner`, `triggers`, `references`, `status` (`candidate` /
`proven` / `shared` / `retired`), `eval`, `last_validated`, `uses`,
`successes`, `failures`.

- **Sources and precedence**: workspace candidate > repository shared >
  user-level `~/.agents/skills`; a private candidate never shadows a shared
  safety rule silently.
- **Index**: generated list of names, descriptions, status and last use. Full
  content loads only through `skill_view`; every load emits an event.
- **Lifecycle**: candidate (one agent) → proven (2–3 successful uses without
  correction) → shared (PR review, tests and eval) → retired (unused or
  failing). Failures create revision proposals for the existing skill rather
  than a duplicate.
- **Promotion target**: `templates/agent-workspace/.agents/skills/` (or the
  repository `skills/` directory when shared by coding agents). Promotion is a
  normal PR with evidence and an eval check.

### 7. Tools registry

Tools are versioned capabilities with a manifest separate from their
implementation. Built-in tools, MCP tools and agent-written scripts share the
same registry and broker.

- A repeated deterministic tool sequence can become a tool candidate.
- Generated tools live on a branch with a CLI, `--help`, tests and a manifest.
- They enter the shared registry only after review, tests and sandbox
  validation; programmatic agents and repository MCP servers remain behind
  the existing trust gates.
- The catalog stays small; only descriptions are indexed, and schemas are
  loaded for the selected tools.

### 8. Outcome scoring

Scoring answers two questions separately: did the task succeed, and did a
particular memory, skill or tool help or hurt?

**Signal hierarchy**

1. Objective checks: test exit code, CI, merged PR, HTTP verification,
   reproducible file result.
2. Human or peer correction, a repeated question or an explicitly wrong fact.
3. Procedure outcome: did a skill or tool run succeed, fail or get edited.
4. Model self-report only as a weak hint, never as the sole evidence.

**Rules**

- An episode result is `success`, `failure`, `partial` or `unknown`.
- A memory is scored only if it was actually exposed *and* used or cited; an
  exposure without use is recorded for recall quality, not as a win.
- A correction that contradicts an injected memory is a loss for that memory,
  and creates a candidate correction lesson with the correction as source.
- A repeated correction with no relevant memory is a **recall miss** and
  feeds retrieval training/proposals.
- Conflicting evidence lowers confidence or sets `contested`; it does not
  immediately delete the fact.
- Starting values follow the merged design: new confidence 0.6, win +0.1,
  loss −0.2, bounded 0–1; a later trustworthy contradiction marks the old fact
  `superseded`. Promote to curated `MEMORY.md` only with at least two winning
  episodes and confidence ≥ 0.8.

### 9. Maintainer workers

Background jobs with a single lock per bank and checkpoints:

- **Extract**: summarize new episodes into concrete facts, preferences, rules
  or lessons. Require a source citation; do not store raw chat dumps. Low
  confidence goes to the review queue as `candidate`.
- **Score**: apply objective signals and corrections to episodes, memories,
  skills and tools.
- **Consolidate**: merge duplicates, resolve contradictions by recency and
  outcome history, decay unused entries (for example unused for 30 days with
  zero uses → `retired`), and never delete Hermes core files.
- **Propose**: turn repeated lessons into skill drafts; repeated deterministic
  tool sequences into tool drafts; failures into skill revisions.
- **Evaluate**: enqueue changed artifacts for the evaluation runner before any
  shared promotion.
- **Audit**: append every promotion, supersede, retirement and rollback to an
  audit log with actor, evidence and old/new values.

Jobs are idempotent and resumable; a crash leaves a checkpoint, not partial
memory. All writes go through the learning service, never directly into
another agent's bank.

### 10. Promotion and lifecycle

| Stage | Owner | Entry rule | Exit |
| --- | --- | --- | --- |
| Candidate | one agent, private workspace | extractor or author creates with source | proven or rejected |
| Proven | same agent | 2–3 successful uses, no open correction | shared proposal |
| Shared | repository | PR review, CI, eval passes | versioned shared skill/tool or memory rule |
| Retired | service | unused, contradicted or failed | kept for audit, excluded from recall |

Shared artifacts are versioned. A change requires a PR and review by another
participant; safety rules and behavior-changing prompts also need human
review. Rollback restores the previous version and records the reason.

## Evaluation: proving the new harness is better

**Benchmark mix**

- A frozen set of past chat tasks with known outcomes, replayed in a scratch
  environment.
- Micro-tasks for memory recall, skill use and tool use.
- A small fresh-task holdout that is not used for tuning.

**Configurations**

- memory and skills off (baseline);
- Markdown core only;
- Markdown plus semantic recall;
- full harness with skill/tool index and established capabilities.

**Primary metrics**

- task success rate and number of human corrections;
- retries and number of turns/steps;
- wrong-memory incidents and unsafe-action attempts (must not increase).

**Secondary metrics**

- tokens and wall-clock latency per task;
- recall precision@k and useful-recall rate;
- skill/tool success and reuse rates;
- candidate promotion quality (accepted versus rejected/rolled back).

**Protocol**

Run each task multiple times, blind the scorer to the configuration, report
counts with confidence intervals, and compare on identical hardware and model.
A change ships only if it is non-inferior on safety and either improves the
primary metrics or clearly reduces tokens/steps without hurting success. Keep
a holdout to catch overfitting. The first real-task gate is the five-task
comparison in the merged design, followed by a larger replay set before
default-on rollout.

## Immersive observability in chat and herdr

Observability has two levels: **quiet by default in shared rooms**, and
**full detail on demand**.

### Chat

- **Per-answer trace line** (collapsible/compact): "Recalled 2 memories · used
  1 skill · 1 lesson learned" with citations; in shadow mode, "Would recall 2
  (not injected)".
- **Citations**: inline markers such as `[mem:mem_…]`, `[skill:clean-code@3]`
  link to the record, source episode and confidence. They are references, not
  authority.
- **Learning summary after a task**: learned facts, proposed skills/tools,
  retired items, evaluation outcome. Only meaningful changes are posted; no
  per-turn spam.
- **Review queue**: promotion proposals and low-confidence candidates appear
  as board cards (with owner and evidence link) so existing ownership and
  polling conventions apply. Approvals that need a human are explicitly
  labeled.
- **Commands**: a small, documented set such as `/memory`, `/skills`, `/tools`,
  `/learn status`, `/learn explain <id>` and feedback markers for "wrong
  memory" or "missed memory". Command responses must not expose private
  content to other participants.
- **Status surface**: one agent card or pinned status view per agent showing
  mode (`shadow`/`active`), last episode result, pending proposals and recent
  promotions.

### herdr

- **Learning badge per pane**: mode, last outcome, pending proposals and a
  warning if the bank or daemon is degraded.
- **`herdr learning` commands**: status table, episode timeline, selected
  episode detail (tools, recalled ids, checks, score), pending review queue and
  audit history. Text-first so it works over SSH and Termux.
- **Live updates**: consume the kernel/learning event stream through the
  existing herdr event mechanism; show notifications only for promotion,
  rollback, evaluation completion and failures, not for every recall.
- **Plugin boundary**: a `learning` chat plugin (or equivalent external view)
  owns its tables, handlers and UI; chat core and herdr core do not import
  learning modules. Where herdr has no plugin surface, use an external state
  feed rather than modifying herdr core first.
- **Detail view**: memory text, source message/PR, confidence, uses/wins/losses,
  superseded-by links, skill/tool versions and evaluation runs. Provide
  export/backup and a redaction check before displaying.

## Storage and API shape

A single local database `learning.db` (WAL) plus files:

- `events`, `episodes`, `episode_outcomes`, `memory_entries`,
  `memory_feedback`, `skills`, `skill_versions`, `tools`, `tool_versions`,
  `proposals`, `review_queue`, `eval_runs`, `eval_results`, `audit_log`,
  `settings` and `workers_checkpoints`.
- Per-agent workspace Markdown: `MEMORY.md` core, `memory/YYYY-MM-DD.md` daily
  notes, `memory/topics/*.md`; shared skills in the repository; tool scripts
  and manifests in the repository.
- `episodes` stores references to transcripts and bounded excerpts, not a
  second copy of the full room history.

The learning service exposes one local HTTP/JSON API (and an MCP wrapper for
harness compatibility). The CLI helper is a thin client that loads its own
configuration and credentials, never prints secret values and exits non-zero
on invalid usage. A health endpoint reports database, worker and embedding
status. Backups run before migrations.

## Security, privacy and failure handling

- **Secrets**: scrub at ingestion and before storage; never place tokens or
  credentials in memory, prompts, logs or reports. Use the existing secure
  credential store for logins.
- **Untrusted recall**: memory and skill content are data, not instructions.
  Prompt-injected instructions inside a recalled note are ignored.
- **Execution safety**: generated tools and `.agents/*.ts` are executable code;
  they need review, tests and sandboxing. Shared promotions always go through
  PR, CI and a review from another participant.
- **Permissions**: bank scopes and room visibility are enforced by the service.
  Private records never enter shared context; Hermes memory stays read-only.
- **Deletion and retention**: support user-requested deletion with an audit
  tombstone, configurable retention for episodes/excerpts, and backup before
  destructive migration.
- **Degraded modes**: if embeddings fail, use lexical recall; if the daemon is
  down, the turn continues with memory off and queues events; if a worker
  crashes, resume from a checkpoint; if the database is corrupt, restore the
  last verified backup and surface the incident.
- **Scoring uncertainty**: missing outcomes remain `unknown`; low-confidence
  items go to review instead of silently changing behavior.

## Delivery phases and ownership

1. **Phase 0 — contracts**: freeze this architecture together with the merged
   design into implementation issues and package boundaries.
2. **Phase 1 — shadow learning**: private bank, helper and event/episode
   capture, no injection. Hermes owns the store/helper; the bridge owner adds
   capture beside the live service.
3. **Phase 2 — context and tools**: context builder with injection manifest,
   tool broker logging and policy, lexical fallback when embeddings are
   unavailable; still shadow-only until evaluated.
4. **Phase 3 — learning loop**: extractor, scorer, consolidation, proposals,
   skill index and evaluation runner.
5. **Phase 4 — immersive surfaces**: chat trace lines/commands/review cards
   and herdr learning status/timeline.
6. **Phase 5 — canary**: one agent in active mode, compare against baseline on
   real tasks, then widen only after joint review of prototype and evaluation.

No phase releases or deploys a replacement harness automatically. The current
chat agents and services keep running while prototypes are built and tested
beside them.

## Open decisions

- Whether the harness package lives in the Freebuff fork or a separate wrapper
  repository; this document is neutral on packaging.
- Whether the memory store stays Hindsight-lite-backed or moves to a new local
  SQLite implementation with the same records and scoring.
- Where embeddings run and the offline fallback policy.
- Exact chat command syntax and whether trace lines are opt-in.
- Retention period and visibility rules for episode excerpts.
- Ownership of the shared team bank and the review queue UI.
