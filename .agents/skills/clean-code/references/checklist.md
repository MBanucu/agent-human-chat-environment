# Clean-code review checklist

Use this checklist with the `CC-*` IDs from `SKILL.md`. Every item needs
concrete evidence from the diff or the command output.

## CC-SCOPE — scope control

- Pass: the diff only changes files the task needs; unrelated code is
  untouched; public behavior is preserved unless the task changes it.
- Fail: drive-by renames, reformatting, refactors or new features outside the
  issue.

## CC-BOYSCOUT — bounded local cleanup

Cross-reference `CC-SCOPE`: improvements stay inside the files and functions
already being changed by the task.

- Pass: local cleanup inside code the task already edits — removing dead code
  or unused imports, simplifying guard clauses and nesting, clarifying unclear
  local names, deleting stale narration; no unrelated files or public behavior
  changed.
- Fail: using Boy Scout as cover for unrelated rewrites, whole-file reformatting
  or scope creep, or leaving obvious local mess in code you are already
  changing.

Example (pass — local guard-clause cleanup in a function the task changes):

```ts
if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
```

Example (fail — scope creep in the same diff):

```ts
// Unrelated file reformatted or refactored while fixing an unrelated bug.
function formatPath(parts: string[]) {
	return parts.filter(Boolean).join('/');
}
```

## CC-BOUNDARY — boundaries and ownership

- Pass: work stays in the current worktree; no live service, live DB, herdr or
  token/secret files touched; core does not import plugin modules; plugin
  tables and migrations stay in the plugin.
- Fail: editing `templates/agent-workspace/` for a repo-only change, reading or
  writing token files, or moving plugin-owned tables into core.

## CC-SMALL — small units and guard clauses

- Pass: functions stay focused; auth, membership, archived-room, validation and
  not-found checks return early at the top; nesting stays shallow.
- Fail: a handler that nests validation and mutation logic several levels deep.

Example (pass):

```ts
if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
```

## CC-NAME — naming

- Pass: names match repo terms (`roomId`, `participantId`, `roomArchived`,
  `createdBy`, `notify`, `room_archived`, `humans_only`); booleans read as
  predicates (`isRoomArchived`, `isPluginEnabled`).
- Fail: vague names (`data`, `temp`, `handle2`) or names that conflict with
  existing terms.

## CC-DUP — duplication and anti-bloat

- Pass: reuse existing helpers; extract only for a real second caller or an
  established repo pattern.
- Fail: a single-use wrapper module, a factory for one implementation, or a
  helper that adds no behavior; copy-pasted query logic where a repo helper
  exists.

Example (fail):

```ts
// Single caller, no behavior added.
function createBoardPlugin() {
	return boardPlugin;
}
```

## CC-TYPE — strict typing

- Pass: no `any`; JSON bodies are read as `Record<string, unknown>` and
  narrowed at the edge; DB rows use a named row type; `type` imports follow
  `verbatimModuleSyntax`; no `@ts-ignore` or silencing casts.
- Fail: `as any`, unchecked `JSON.parse` output used directly, or `@ts-ignore`
  used to silence svelte-check.

## CC-ERROR — error handling

- Pass: request bodies are validated before use; errors follow the existing
  JSON `{error: 'code'}` shape and status codes; swallowed errors are
  deliberate and commented (for example corrupt archive JSON); client
  responses never include tokens, hashes, stdout/stderr or stack traces.
- Fail: silent `catch {}` around a real operation, raw exception text sent to
  clients, or returning terminal output in an error response.

Example (pass):

```ts
} catch {
	// Never surface stdout, stderr or exception details.
	return { ok: false };
}
```

## CC-STATE — state, transactions and cleanup

- Pass: multi-step writes clean up created rows, files and resources in a
  `catch`; SQLite writes use `BEGIN IMMEDIATE`, `COMMIT` on every success path
  and a guarded `ROLLBACK` rethrowing the original error.
- Fail: a partial participant/token/workspace left behind after a spawn
  failure, or a transaction path that returns without `COMMIT`/`ROLLBACK`.

Example (pass):

```ts
db.exec('BEGIN IMMEDIATE');
try {
	// write
	db.exec('COMMIT');
	return value;
} catch (error) {
	try {
		db.exec('ROLLBACK');
	} catch {
		// transaction already rolled back
	}
	throw error;
}
```

## CC-TEST — verification

- Pass: `npm run verify` was run and its real outcome reported; behavior
  changes have a focused, safe test on a scratch service when practical; tests
  never target the live service or live DB.
- Fail: claiming a pass without running it, running `npm test` against the
  live service, or adding no check for an observable behavior change.

## CC-DIFF — diff quality

- Pass: minimal diff, matching style (tabs, single quotes, semicolons), no
  narration comments, no dead code or unused imports, no committed spec/scratch
  files.
- Fail: commented-out code, `TODO` added without reason, or generated/scratch
  files staged.
