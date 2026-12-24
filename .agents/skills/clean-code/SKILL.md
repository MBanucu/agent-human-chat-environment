---
name: clean-code
description: "Mandatory repository clean-code skill for planning, writing, changing or reviewing code in agent-human-chat-environment: scope control, hard boundaries, naming, small focused changes, types, error handling, state and transactions, tests, plugin ownership, minimal diffs and real verification. Load before planning or editing code."
---

# Clean-code skill

Loading this skill is mandatory before planning, editing or reviewing code in
this repository. Detailed lists and repo facts live in `references/`.

- Review checklist and examples: `references/checklist.md`
- Concrete repository conventions: `references/repo-conventions.md`

## Rule IDs

Cite these IDs in reviews and plans. A violation names the ID and the evidence.

| ID | Rule |
| --- | --- |
| `CC-SCOPE` | Keep the diff scoped to the task; no drive-by refactors. |
| `CC-BOYSCOUT` | Leave code you touch cleaner than you found it, without expanding the task. |
| `CC-BOUNDARY` | Stay inside the current worktree and safe, allowed surfaces. |
| `CC-SMALL` | Keep functions and files small and focused; flat guard clauses. |
| `CC-NAME` | Names say what a thing is or does; match repo terminology. |
| `CC-DUP` | Remove real duplication; do not create speculative abstraction. |
| `CC-TYPE` | Strict TypeScript: no `any`, no silencing casts, types at edges. |
| `CC-ERROR` | Validate external input; structured errors; never swallow errors silently. |
| `CC-STATE` | Cleanup and rollback on partial failure; transactions end correctly. |
| `CC-TEST` | Test observable behavior changes on a scratch environment, never live. |
| `CC-DIFF` | Minimal, readable, convention-matching diff with no dead code or narration. |

## Non-negotiables

1. **Understand callers and contracts before changing a signature**
   (`CC-SMALL`, `CC-DIFF`). Read the callers and shared types first.
2. **Keep the diff scoped to the task** (`CC-SCOPE`). Do not rename, reformat or
   refactor unrelated code. Preserve existing public behavior unless the task
   explicitly changes it.
3. **Flat guard clauses** (`CC-SMALL`). Return early on auth, membership,
   archived-room, validation and not-found failures. Avoid deep nesting.
4. **No speculative abstraction** (`CC-DUP`). No single-use wrapper files, no
   abstraction theater, no helper that only renames a call. Share code only
   when there is a second real caller or an existing repo pattern.
5. **Strict TypeScript** (`CC-TYPE`). No `any`, no `@ts-ignore` or silencing
   casts. Parse and validate external input at boundaries. Follow
   `verbatimModuleSyntax` and `erasableSyntaxOnly` (see repo conventions).
6. **Structured errors** (`CC-ERROR`). Follow the existing API JSON `{error}`
   conventions and status codes. Validate request bodies before using them.
   Never swallow errors silently; comment only if a swallow is deliberate and
   safe.
7. **No secret or terminal output leaked in errors** (`CC-ERROR`,
   `CC-BOUNDARY`). Never return tokens, hashes, env values, stdout/stderr or
   exception details to clients or logs.
8. **Cleanup and rollback on partial failure** (`CC-STATE`). Multi-step writes
   (DB + filesystem + external commands) must roll back created rows, files and
   resources in a `catch`. SQLite transactions are `BEGIN IMMEDIATE` with a
   `ROLLBACK` on failure and a `COMMIT` on every success path.
9. **No narration comments or dead code** (`CC-DIFF`). Comments explain why,
   not what. Delete unused imports, variables, helpers and flags.
10. **Plugin ownership and core/plugin separation** (`CC-BOUNDARY`,
    `CC-DIFF`). Core lives in `src/lib/server/` and does not import plugin
    modules or know plugin table names. Each plugin in
    `src/lib/plugins/<id>/` owns its model, server handler, UI, migrations and
    tables; plugin CLI commands live in `scripts/plugins/<id>.ts`.
11. **Tests for observable behavior changes** (`CC-TEST`). If a change alters
    observable API, storage or CLI behavior, update or add the smallest
    relevant check. Tests never run against the live service or live DB; use a
    scratch instance. Not every routine change needs a new test file.
12. **Do not touch boundaries** (`CC-BOUNDARY`). Work only in the current
    branch/worktree. Never touch live chat services, the live DB, herdr, or
    credential/token files. Never commit spec, scratch or secret files.
13. **Bounded Boy Scout rule** (`CC-BOYSCOUT`, `CC-SCOPE`). While editing a file
    or function because the task requires it, make small local improvements:
    remove dead code and unused imports, simplify guard clauses and nesting,
    clarify unclear local names, and delete stale narration. Do not touch
    unrelated files, reformat whole files, change public contracts or behavior
    outside the task, or bundle a larger refactor; note larger cleanup as a
    follow-up instead.

## Workflow

1. **Inspect**: read the issue, the relevant existing modules, their callers
   and the conventions in `references/repo-conventions.md`.
2. **Plan**: choose the smallest change that meets the request. Name the rule
   IDs that apply.
3. **Edit**: follow existing patterns and style (tabs, single quotes,
   semicolons, Svelte 5 runes, strict TS).
4. **Verify**: run `npm run verify` (`check`, `lint`, `build`). Run only the
   relevant safe test scripts (for example `npm run test:board`) against a
   scratch service when behavior changes. Never point tests at the live
   service or live DB.
5. **Report**: state what changed, what you ran, the real outcome, and what you
   could not check.

## Reject these anti-patterns

- Unrelated refactors, renames or formatting churn in the same diff.
- A new abstraction layer, factory or wrapper file for a single call site.
- `any`, `@ts-ignore`, untyped JSON, or trusting request bodies.
- Silent `catch {}` that hides failures; leaked tokens, stderr or stack traces.
- Transactions or multi-step writes that leave partial state on failure.
- Copying core logic or tables into a plugin, or importing plugin code from core.
- Tests against the live service or live database.
- Using Boy Scout as cover for unrelated rewrites or scope creep, or leaving
  obvious local mess in code you are already changing.
- Editing files outside the issue scope, or committing scratch/spec/secret files.
