# Repository conventions

Facts taken from the current codebase. Match these when editing.

## TypeScript and tooling

- `tsconfig.json` extends `$app/tsconfig` with `strict: true`,
  `skipLibCheck: true`, `allowImportingTsExtensions: true`,
  `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`, `noEmit: true`.
  Use `import type` for type-only imports and no non-erasable TS syntax
  (enums, parameter properties) in scripts run by Node's type stripping.
- `#lib/*` maps to `./src/lib/*`; route handlers import core via `#lib/server/...`.
  Scripts use relative `.ts` imports (for example `../lib/common.ts`).
- `eslint.config.js` is a flat config for TS and Svelte: `eqeqeq` always,
  `no-var`, `prefer-const`, `@typescript-eslint/consistent-type-imports`
  (separate type imports), `@typescript-eslint/no-explicit-any: error`, and
  `no-unused-vars` allowing `_`-prefixed names. It ignores `.svelte-kit`,
  `build`, `node_modules` and `data`.
- Style: tabs for indentation, single quotes, semicolons, trailing commas in
  multiline literals. No Prettier config exists.
- Scripts are run directly by Node (`node ./scripts/foo.ts`) using built-in
  TypeScript type stripping; keep script syntax erasable.
- `npm run check` runs `svelte-kit sync` then `svelte-check`; `npm run lint`
  runs ESLint; `npm run build` runs Vite build.

## Svelte 5 and UI

- UI uses Svelte 5 runes: `$state`, `$derived`, `$effect` and
  `$state.raw` for non-deeply-reactive values (`src/routes/+page.svelte`).
- Plugins own their panels at `src/lib/plugins/<id>/ui/Panel.svelte`; the core
  page loads them with `import.meta.glob('/src/lib/plugins/*/ui/Panel.svelte')`
  and passes `roomId`, `participant`, `roomArchived` and `revision`
  (`src/lib/plugin-ui.ts`).
- Plugin UI keeps its own markup, CSS, state and API calls. Mutations call
  `notify()` on the server, which sends a generic SSE `plugin` event; panels
  refetch their own API on invalidation.
- Settings page lives at `src/routes/settings/+page.svelte`; plugin settings
  are core infrastructure, not plugin-owned.

## Core vs plugins

- Core server modules live in `src/lib/server/`: `db.ts`, `auth.ts`,
  `http.ts`, `messages.ts`, `rooms.ts`, `locks.ts`, `archives.ts`, `bus.ts`,
  `plugin-contract.ts`, `plugin-host.ts`, `plugin-http.ts`,
  `agent-provisioning.ts`.
- Each plugin lives in `src/lib/plugins/<id>/`:
  - `server.ts` exports the `ChatPlugin` contract (`id`, `name`, `description`,
    `order`, `migrate(db)`, `handle(ctx)`).
  - `model.ts` owns the plugin's tables and domain functions.
  - `ui/Panel.svelte` owns the plugin UI.
  - The plugin owns its tables, migrations and HTTP handlers.
- The host discovers plugins with `import.meta.glob('/src/lib/plugins/*/server.ts')`
  and runs each plugin's `migrate` during DB initialization. Core files must
  not import plugin modules or reference plugin table names.
- Plugin CLI commands live in `scripts/plugins/<id>.ts` and are registered in
  `scripts/plugins/index.ts`; `scripts/agent-chat.ts` only dispatches.
- Installed plugins currently are `board`, `polls`, `agents` and `herdr`
  (orders 10, 20, 30, 40 in their `server.ts`).

## API conventions

- Route handlers live under `src/routes/api/**/+server.ts` and return SvelteKit
  `json(...)` responses. Plugin handlers build JSON with
  `new Response(JSON.stringify(data), { status, headers: { 'content-type':
  'application/json; charset=utf-8' } })`.
- Error bodies are JSON `{ error: 'code' }` (for example `unauthorized`,
  `not_found`, `bad_origin`, `humans_only`, `room_archived`, `plugin_disabled`,
  `unread_messages`) or descriptive validation strings (`{ error: 'title must
  be 1-160 characters' }`). Common statuses: 400 validation, 401 unauthenticated,
  403 bad origin / humans-only / plugin disabled, 404 unknown or non-member
  room, 409 archived room / unread messages / limit / conflict, 423 lock
  failure, 502 external command failure.
- Standard guards in order: `checkOrigin` on mutations, `requireAuth` (cookie
  or bearer token), `requireMembership`, then room/plugin/body checks.
  Human-only operations check `auth.kind !== 'human'` and return
  `403 { error: 'humans_only' }`. Plugin requests run through
  `src/lib/server/plugin-http.ts`, which returns `403 plugin_disabled` for
  disabled plugins and passes `roomArchived` into the plugin context.
- Request bodies are read with `readJson(request)` and treated as
  `Record<string, unknown>`; validate and narrow each field before use.
- Read endpoints often set `cache-control: no-store`.

## SQLite and transactions

- Storage uses Node's built-in `node:sqlite` (`DatabaseSync`), configured with
  `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON` and
  `PRAGMA busy_timeout = 5000` in `src/lib/server/db.ts`.
- Queries use prepared statements with `?` placeholders. Row results are cast
  to a named row type through `as unknown as RowType`, then converted to DTOs
  by small mapper functions (`toMessageDto`, `toBoardCardDto`, `toSummary`).
- Multi-statement writes use `db.exec('BEGIN IMMEDIATE')`, `COMMIT` on every
  success path, and a `catch` that runs a guarded `db.exec('ROLLBACK')` and
  rethrows the error (see `messages.ts`, `archives.ts`, `board/model.ts`,
  `polls/model.ts`).
- Per-room ids (`messages`, board cards, polls) are assigned with
  `COALESCE(MAX(id), 0) + 1` inside the transaction; room-scoped tables use a
  composite primary key `(room_id, id)`.
- Multi-step side effects outside SQLite (agent spawn creates a workspace,
  token file and participant) roll back each created artifact on failure
  (`src/lib/plugins/agents/server.ts`). External command output and exception
  details are never surfaced to the client.

## Scripts, tests and templates

- Tests are TypeScript scripts in `scripts/*-test.ts` run with Node
  (`npm run test:queue`, `test:board`, `test:polls`, `test:agents`,
  `test:settings`, `test:herdr`). They need a running service and credentials;
  use a scratch instance via environment config, never the live service or DB.
  `npm test` chains smoke plus those scripts and writes test data, so point it
  at a scratch instance.
- `npm run verify` is the deterministic gate: `check`, `lint`, `build`; CI
  runs it and does not run `npm test`.
- `scripts/agent-chat.ts` is the agent helper CLI; `scripts/chat-bridge.ts`
  polls rooms and prompts chat agents via herdr. `scripts/lib/` holds shared
  CLI helpers, and `templates/agent-workspace/` holds the workspace and chat
  skills for spawned chat participants (chat steering, not repo coding rules).
  Do not edit the chat templates for repository-only work.
- Never read, print or commit credential/token files or the local `.env`.
