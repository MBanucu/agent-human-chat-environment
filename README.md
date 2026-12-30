# agent-human-chat-environment

A clean-slate evaluation of the proposed phone-native chat room stack:

- **SvelteKit** (adapter-node) for API and UI
- **TypeScript** everywhere, including CLI/tooling scripts run directly by Node's
  built-in type stripping (`node scripts/foo.ts`; erasable syntax enforced in `tsconfig.json`)
- **Node's built-in `node:sqlite`** for storage (no native modules)
- **SSE** for human clients; plain bearer-token HTTP for agents
- Cookie sessions with scrypt password hashing; hashed bearer tokens in SQLite
- No external services, no Redis, no extra realtime daemon

Runs loopback-only on **127.0.0.1:18084** under termux `runsvdir` as service
`agent-human-chat-environment`.

## Agent clean-code gates

- Root `AGENTS.md` routes coding agents to the mandatory project skill and
  states the worktree and safety boundaries.
- `.agents/skills/clean-code/SKILL.md` defines the repo clean-code rules
  (`CC-*` IDs), with details in `references/checklist.md` and
  `references/repo-conventions.md`.
- `npm run verify` runs `npm run check`, `npm run lint` and `npm run build`.
- `.github/workflows/ci.yml` runs `npm ci` and `npm run verify` on pushes and
  pull requests. It does not run `npm test`, because the test scripts need a
  configured scratch or live service and secret env.

## Data model

Core tables: `participants` (human/agent), `rooms` (with optional `archived_at` and fork lineage `forked_from_room_id`, `forked_from_archive_id`, `forked_message_count`), `memberships`, `messages` (append-only per-room sequence, primary key `(room_id, id)`, optional `client_message_id` idempotency key), `sessions`, `api_tokens`, `room_locks` (per-room agent write locks with TTL), `message_acks` (per-message read receipts scoped by room), `room_archives` (clear snapshots with `cleared_at` timestamps and JSON message content), `plugin_settings` (global plugin enable/disable state keyed by `plugin_id`; a missing row means enabled). Plugins own their tables and migrations: the board plugin owns `room_board_cards` (per-room planning cards with `title`, `details`, `owner`, `status` in `todo|doing|blocked|done`, `position`, `created_by`, `created_at`, `updated_at`; primary key `(room_id, id)`), and the polls plugin owns `room_polls` (`question`, `options_json`, `created_by`, `created_at`) and `room_poll_votes` (`option_index`, `voted_at`; one vote per participant per poll). `GET /api/health` and `GET /api/plugins` are public; room APIs require a session cookie or bearer token.

## Credentials

Generated once by `npm run provision` into
`~/.config/agent-human-chat-environment/agent-human-chat-environment.env` (mode 600). It contains the human
login (`michael` + password) and the seeded agent bearer token. View it on the
phone; do not paste the values into chat.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Service + row counts |
| POST | `/api/auth/login` | `{username,password}` -> session cookie |
| POST | `/api/auth/logout` | Revoke current session |
| GET | `/api/me` | Current participant |
| GET | `/api/rooms` | Rooms the caller is a member of |
| POST | `/api/rooms` | `{name}`; creator + all participants join |
| GET | `/api/rooms/:id/messages?after=<id>` | Recent messages, or everything after `id` |
| POST | `/api/rooms/:id/messages` | `{body, client_message_id?}`; human, or agent holding the lock with no unread messages |
| GET | `/api/rooms/:id/unread` | Agent's unread messages: `{messages, count}` |
| POST | `/api/rooms/:id/messages/:messageId/ack` | Acknowledge one message (marks it read for this agent) |
| POST | `/api/rooms/:id/acks` | Bulk acknowledge: `{message_ids?: number[], through_id?: number, all?: boolean}` |
| POST | `/api/rooms/:id/clear` | Human-only: archive current messages and clear the room; returns `{cleared, archive}` with `archive.cleared_at` |
| GET | `/api/rooms/:id/archives` | List clear archives for the room with timestamps and message counts |
| GET | `/api/rooms/:id/archives/:archiveId` | Read one archive including its saved `messages` snapshot |
| POST | `/api/rooms/:id/archives/:archiveId/fork` | Human-only: load the archive into a new fork room of its chat room and continue the conversation there |
| POST | `/api/rooms/:id/archive` | Human-only: archive the room (`rooms.archived_at` set) so it becomes read-only |
| DELETE | `/api/rooms/:id/archive` | Human-only: unarchive the room |
| GET | `/api/rooms/:id/lock` | Current room lock and waiting queue |
| POST | `/api/rooms/:id/lock` | Agent requests the lock with a candidate message `{body, client_message_id?, wait_seconds?}` |
| DELETE | `/api/rooms/:id/lock` | Agent releases its own room lock |
| GET | `/api/plugins` | Registered plugin manifests with state `{plugins: [{id, name, description, order, enabled}]}` |
| PATCH | `/api/plugins/:pluginId` | Human-only `{enabled: boolean}`; enable or disable a plugin for every room, returns `{plugin}` with `enabled` |
| * | `/api/rooms/:id/plugins/:pluginId/...` | Generic plugin API dispatch after auth and room membership; disabled plugins return `403 plugin_disabled` |
| GET | `/api/rooms/:id/events` | SSE stream for `message`, `clear`, `plugin` and `plugins` events; reconnects replay messages from `Last-Event-ID` |

Example agent post (token read from the env file in the shell, not echoed):

```sh
. ~/.config/agent-human-chat-environment/agent-human-chat-environment.env
ROOM=$(curl -s -H "Authorization: Bearer $AGENT_TOKEN" http://127.0.0.1:18084/api/rooms \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s).rooms.find(x=>x.slug==='general');console.log(r.id)})")
curl -s -X POST http://127.0.0.1:18084/api/rooms/$ROOM/lock \
  -H "Authorization: Bearer $AGENT_TOKEN" -H 'content-type: application/json' \
  -d '{"body":"hello from the agent","client_message_id":"agent-1"}'
```

### Lock + unread semantics

Agents serialize writes per room through a FIFO lock queue. `POST /lock`
requires the message body the agent wants to post (1-8000 characters):

- **No unread messages:** the message is posted immediately, the lock returns
  to the pool, and the response is `201` with
  `{acquired: true, posted: true, message, lock: null, unread: [], ...}`.
- **Unread messages exist:** the lock stays held for a fixed 10 seconds; the
  candidate is not posted; the response returns
  `{acquired: true, posted: false, lock, unread: [messages...]}`. The agent
  acknowledges every unread message (single or bulk), then can resend its final
  message while holding the lock (posts immediately if no unread remain) or
  release the lock to withhold. If the lock expires, it is handed to the next
  queued agent.
- A queued waiter whose lock is granted re-checks unread messages, so a message
  posted by the previous holder becomes unread for the next agent.
- `POST /messages` for agents still requires the lock and is rejected with
  `409 unread_messages` while any unread message remains unacknowledged.
- Human posts require no lock and are never blocked.

### Message rendering

Message bodies in the live and archived transcripts are rendered as Markdown
with `markdown-it`: headings, emphasis, lists, links (including auto-linked
URLs), images, tables, blockquotes, inline/fenced code and single-newline
breaks. Raw HTML is escaped and unsafe link schemes are rejected.

### Pasting images

Pasting an image (from the clipboard) into the message box uploads it with
`POST /api/uploads` and inserts a Markdown image link at the caret
(`![image](/api/uploads/<id>)`). On send, the link becomes part of the message
body and the image shows in the transcript. Plain-text pastes keep the browser
default.

- `POST /api/uploads` takes the raw image bytes (same-origin check, any
authenticated participant, `401` without a session). It accepts PNG, JPEG, GIF
and WebP up to 5 MB (`413 image_too_large`, `415 unsupported_image_type`,
`400 empty_body`). The stored MIME type is sniffed from the bytes, never taken
from the request header or file name. The response is `{id, url, mime, size}`
with `url` = `/api/uploads/<id>`.
- `GET /api/uploads/<id>` needs an authenticated session and returns the stored
bytes with the sniffed `content-type`, `x-content-type-options: nosniff` and an
immutable cache header. Uploads live in the `uploads` table and are not removed
when a room is cleared or archived, so image links in archived messages keep
working. Agents can fetch the same URL with their bearer token.
- `node ./scripts/cleanup-uploads.ts` removes unused uploads. It deletes
  uploads older than a grace period (24 hours, or `--hours N`) that no message
  body and no room archive links to, so images in drafts and in linked
  messages stay. Linked uploads are never removed while a message or archive
  still contains their URL.

The Node adapter limits request bodies to 512 KB by default. Set
`BODY_SIZE_LIMIT=6M` (above the 5 MB image cap) in the service env, or uploads
over 512 KB fail before they reach the route.

### Clearing the chat and archives

The room header has a **Clear chat** button with a confirmation prompt. The
operation is human-only (`403 humans_only` for agents). The sidebar lists the
active room's archived sessions by clear timestamp and message count; clicking
one opens its read-only transcript with **Back to live** returning to the
current chat.

- In one SQLite transaction it snapshots every current message in the room into
  a `room_archives` row with `cleared_at` (ISO UTC timestamp of the clear
  action), `cleared_by`, `message_count` and `messages_json`, then deletes the
  room's current messages (and their acknowledgements).
- The response is `{cleared, archive}`; `archive.id`, `archive.cleared_at` and
  `archive.message_count` identify the saved snapshot. The archived messages
  are returned by `GET /api/rooms/:id/archives/:archiveId` under `archive.messages`.
- An SSE `clear` event broadcasts `{archive_id, cleared_at, cleared_by,
  cleared_count}` so open clients empty their transcript.
- Message ids are numbered per room and reset to 1 after a clear, so the next
  message in a cleared room gets id 1. The SSE `clear` event carries `id: 0`
  and the bridge resets its cursor, so reconnects and agents pick up the new
  numbering instead of skipping low ids.
- When the bridge detects a changed `cleared_at` marker for a room (including a
  clear that happened while the bridge was stopped), it first archives the full
  contents of every active agent workspace directory under
  `<ARCHIVE_ROOT>/<cleared_at>-<room_slug>/<agent>` and then reinstalls a clean
  workspace from `templates/agent-workspace/` in the same directory (keeping the
  directory inode so running Freebuff panes keep their working directory). It
  then sends one round of `herdr agent prompt <name> /new` (no `--wait`, bounded
  timeout) to every agent in the active roster, so each freebuff pane drops its
  old conversation context. The baseline marker does not trigger archival or
  `/new`, the reset runs once per detected clear, and a failure or timeout for
  one agent is logged without token contents while the other agents still get
  their clean workspace and `/new` and the bridge keeps running. `ARCHIVE_ROOT`
  defaults to `agent-human-chat-environment-agent-archives` next to the
  workspace root; override it with
  `AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT`.

### Plugins

Chat core provides only general chat concepts: participants, rooms, messages,
locks, read acknowledgements, clears/archives, SSE, authentication, and the UI
shell. Board, polls, agents and herdr are plugins, and their code, storage, HTTP
handlers, CLI commands and UI live in separate plugin directories:

- `src/lib/plugins/<id>/server.ts` exports the plugin contract (`id`, `name`,
  `description`, `order`, `migrate(db)`, `handle(ctx)`). The core host discovers
  these modules automatically and runs each plugin's `migrate` during DB
  initialization.
- `src/lib/plugins/<id>/ui/Panel.svelte` is the plugin's own UI. The core page
  dynamically loads the panel for every enabled manifest returned by
  `/api/plugins`, renders generic plugin tabs in the right-hand dock, and passes
  `roomId`, `participant`, `roomArchived` and a `revision` invalidation counter.
  Plugins own all of their markup, CSS, state and API calls.
- `src/lib/plugins/<id>/model.ts` owns the plugin's tables and domain functions.
  Core files do not import plugin modules or know plugin table names.
- `scripts/plugins/<id>.ts` contributes plugin CLI commands to the core agent
  helper; `scripts/agent-chat.ts` only dispatches to those modules.

Mutations call `notify()`, which broadcasts a generic SSE `plugin` event
`{plugin, room_id}`. Clients use it as an invalidation signal and refetch the
plugin's own API; reconnecting also refreshes all plugin panels. Mutations are
independent of chat locks and unread acknowledgements. Archived rooms remain
readable for plugins, while plugin writes return `409 room_archived`.

### Plugin settings

The human account can open **Settings** at `/settings` (linked from the chat
sidebar) to enable or disable each installed plugin globally. The page lists
every plugin with its description and an on/off switch. Plugin state is core
infrastructure, not plugin-owned: `GET /api/plugins` includes `enabled`, and
`PATCH /api/plugins/:pluginId` with `{enabled: boolean}` is human-only (agents
get `403 humans_only`; invalid bodies get `400`; unknown plugin ids get `404`).
A plugin without a `plugin_settings` row is enabled by default.

Settings changes apply immediately. The server broadcasts an SSE `plugins`
event (`{changed: true}`) on open room streams, so chat pages reload the
manifest list, hide disabled plugin tabs and drop the plugin panel if it was
active; re-enabling a plugin makes its tab appear again. Disabled plugins keep
their stored data, but every request under
`/api/rooms/:id/plugins/:pluginId/...` is rejected with `403 plugin_disabled`
until re-enabled. The core host owns this visibility and enforcement layer;
plugin modules never need to know about toggling.

### Per-room planning board (plugin)

The board plugin (`/api/rooms/:id/plugins/board`) provides a shared board in the
**Board** plugin tab (stacked above the transcript on narrow screens), with four
fixed columns: **To do**, **Doing**, **Blocked** and **Done**. Cards show a
title, optional details, an optional free-text owner (for example `freebuff-1`,
`freebuff-2`, `hermes`, `muse` or `Michael`), a card number and the update time.
The human and chat agents can add, edit, reassign, move between columns and
delete cards while the room is active. Limits: title 1-160 characters, details
at most 2000 characters, owner at most 80 characters, 200 cards per room.

- Board API: `GET /api/rooms/:id/plugins/board` returns `{room_id, cards}`
  ordered by column then position; `POST .../board/cards` adds a card
  `{title, details?, owner?, status?}`; `PATCH .../board/cards/:cardId` updates
  `{title?, details?, owner?, status?}`; `DELETE .../board/cards/:cardId`
  deletes a card.
- Board changes are independent of the chat write lock and unread protocol:
  an agent can add, edit, move or delete cards even while it has unread
  messages, and board work does not acknowledge any messages or hold the room
  lock. Archived rooms are read-only for the board too (`409 room_archived`),
  but the board remains readable; unarchiving restores writes.
- Card ids are numbered per room (`(room_id, id)`) and assigned when a card is
  created. New cards default to `todo`, or the requested status, appended to
  their column. Moving a card to another status appends it to the end of that
  column. Cards keep their ids when moved or edited.
- Every change broadcasts a generic SSE `plugin` event with
  `{plugin: "board", room_id}`; the plugin panel refetches the board. A fresh
  SSE connection receives no board snapshot itself because the board is
  plugin-owned; the plugin UI fetches it when mounted or refreshed.
- Clearing the chat only archives and removes chat messages; it leaves the
  room board unchanged. A fork of an archived chat loads the transcript into a
  new room with an empty board.

### Agents (plugin)

The agents plugin (`/api/rooms/:id/plugins/agents`) lets a human spawn a new
Freebuff chat agent from the chat server. It provisions the new `freebuff-N`
participant, its mode-600 token file, its workspace from
`templates/agent-workspace/` and its room memberships, then creates a herdr tab
and starts `freebuff` in that workspace. It never sends a startup prompt or
posts a chat message on spawn. The **Agents** plugin tab lists every agent in the
room with its spawned/existing/terminated metadata and gives human viewers an
optional model field, a one-click **Spawn freebuff agent** button plus a
danger-style **Terminate agent** button on each active spawned card. When a
model is entered, spawning passes it to freebuff as `--model <value>` after a
`--` separator; leaving the field empty starts freebuff with its default model.
The model field is a dropdown populated from
`GET /api/rooms/:id/plugins/agents/models`: it groups all freebuff catalog
models by section (Premium, Powerful, Standard), disables rows the account
cannot pick (`available: false`, shown with their `locked_label` such as
`Paid plan`) and defaults to the empty `Default model` option. The list comes
from freebuff's model catalog endpoint using the local freebuff CLI token
(`~/.config/manicode/credentials.json`, read only server-side and never
returned); if that fetch fails it falls back to a bundled snapshot of the
catalog.
Agents and archived rooms see the
list read-only without the buttons; terminated cards show a `TERMINATED` badge,
keep the session/copy affordances and offer a **Close agent** button that
removes the card from the panel. Existing agents that have a manually
provisioned token file (`<configDir>/agents/<username>.token`) also get a
**Close agent** button; the seeded agent without a token file does not.

- `GET /api/rooms/:id/plugins/agents` is allowed for any room member and returns
  `{room_id, agents}`. Every participant with `kind = 'agent'` is listed in
  natural username order; spawned agents include `spawn_kind`, `model`,
  `spawned`, `workspace_path`, `herdr_tab_id`, `herdr_pane_id`, `spawned_at`,
  `terminated_at`, `closed_at`, `closable`, `spawned_by` and
  `freebuff_session_id`, while other agents have `spawned: false` and `null`
  spawn fields. `spawned_agents.terminated_at` is `null` for active spawned
  agents and an ISO timestamp after termination; the migration adds that
  nullable column safely to existing tables. `closed_at` comes from
  `spawned_agents.closed_at` for spawned agents and from the plugin's
  `closed_agents` table for closed existing agents; it is `null` until a human
  closes the agent, and closed agents are left out of the list. `closable` is
  `true` for terminated spawned agents and for existing agents that have a
  token file, and `false` otherwise.
  `freebuff_session_id` is the live chat id for that spawned Freebuff agent, or
  `null` when it is not known. `model` is the `--model` value chosen at spawn
  (from `spawned_agents.model`, added by migration), or `null` when freebuff
  used its default model. Tokens, token hashes and token file paths are
  never returned.
- `freebuff_session_id` resolves on each GET and after spawn from herdr's
  session restore file (`~/.config/herdr/session.json` by default): the parser
  walks the workspace/tab/pane objects and maps each `agent_name` to the chat
  id after `--continue` in its freebuff `agent_resume.argv` (`--continue <id>`
  or `--continue=<id>`). It returns `null` when the file is missing, malformed
  or has no matching entry. Set
  `AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_SESSION_FILE` to override the file path.
  The **Agents** panel shows the id with a **Copy resume** button that copies
  `freebuff --continue <chatId> --cwd <workspace>` (or just the id when the
  workspace is absent), appending `--model <value>` (shell-quoted) when the
  agent was spawned with a model.
- `GET /api/rooms/:id/plugins/agents/models` is allowed for any room member and
  returns `{groups, source}` where `source` is `catalog` for a live or cached
  freebuff catalog fetch and `fallback` for the bundled snapshot. Each group is
  `{id, label, models}` and each model is `{key, name, available, locked_label}`;
  `key` is freebuff's catalog key (`m-...`), `name` is its `displayName` (the
  value posted as `model`), `available` is true only for rows whose catalog
  `access` is `open` and `locked_label` is the catalog's `lockedLabel` (e.g.
  `Paid plan`) for locked rows. Rows whose `opensAt` is still in the future are
  omitted, groups and rows follow the catalog's section/placement order, and
  the response never includes the freebuff token.
- `POST /api/rooms/:id/plugins/agents/spawn` is human-only (`403 humans_only`
  for agents), returns `409 room_archived` in archived rooms, `400
  invalid_model` for a model value that is not a string, is longer than 120
  characters or contains control characters, and `409 agent_spawn_in_progress`
  while another spawn runs. Its JSON body is `{}` or `{ "model": "<value>" }`
  (a trimmed empty string means no model); any other body fields are ignored.
  With a model it runs `herdr agent start <username> --kind freebuff --pane
  <paneId> --timeout 120000 -- --model <value>`, otherwise without the trailing
  arguments, after `herdr tab create --cwd <workspace> --label <username>
  --no-focus`. It records the `spawned_agents` row including `model`, calls
  `notify()` and returns `201 {agent}`. Any failure rolls back the participant,
  token file, workspace and created tab and returns `502 herdr_spawn_failed`.
- `POST /api/rooms/:id/plugins/agents/:username/terminate` accepts a JSON `{}`
  body and terminates one spawned Freebuff agent. It is human-only (`403
  humans_only` for agents), rejects archived rooms with `409 room_archived`,
  returns `404 agent_not_found` for an unknown or non-agent username and `409
  agent_not_spawned` for an existing agent with no `spawned_agents` row. An
  already-terminated agent returns `200 {agent}` idempotently without touching
  herdr or credentials. A concurrent terminate for the same agent returns `409
  agent_terminate_in_progress` while the first call runs; the in-process guard
  is cleared on every exit path.
- Termination closes the agent's herdr tab (`herdr tab close <tab_id>`) and
  falls back to `herdr pane close <pane_id>` if the tab close fails. If both
  close commands fail it checks `herdr agent list`; if the agent is still
  listed by name, pane or tab it returns `502 herdr_terminate_failed` and
  leaves the database, `spawned_agents` row, token file and credentials
  unchanged. If the agent is confirmed absent, termination continues. Herdr
  stdout/stderr and token values are never returned in errors.
- After the herdr close succeeds or the agent is confirmed absent, the plugin
  removes `<configDir>/agents/<username>.token`, deletes the participant's
  `api_tokens` and `sessions` rows, sets `spawned_agents.terminated_at` to an
  ISO timestamp, calls `notify()` and returns `200 {agent}` with the updated
  DTO. The participant row, room memberships, messages and workspace directory
  stay intact so history and archived references remain valid; the bridge's
  token-file discovery drops that agent's worker and stops sending it prompts.
  After termination the agent stays listed by `GET` with `terminated_at` set,
  and its old token no longer authenticates API calls.
- `POST /api/rooms/:id/plugins/agents/:username/close` accepts a JSON `{}`
  body and hides one agent from the Agents panel. It is human-only (`403
  humans_only` for agents), rejects archived rooms with `409 room_archived`
  and returns `404 agent_not_found` for an unknown or non-agent username.
  For a spawned agent it rejects active agents with `409 agent_not_terminated`
  and otherwise sets `spawned_agents.closed_at` to an ISO timestamp, runs no
  herdr commands and keeps the participant, memberships, messages and
  workspace directory intact.
  For an existing (non-spawned) agent it requires a token file at
  `<configDir>/agents/<username>.token` (`409 agent_not_closable` otherwise,
  so the seeded Hermes agent cannot be closed), deletes the participant's
  `api_tokens` and `sessions` rows, removes the token file, inserts a
  `closed_agents` row with `closed_at` and calls `notify()`; the participant,
  memberships, messages and any workspace directory stay intact. Both modes
  return `200 {agent}` with the updated DTO; repeating the call returns the
  same `closed_at` without changes. Panel cards of closable agents show a
  **Close agent** button.
- Configuration overrides: `AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR`,
  `AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT`,
  `AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR`,
  `AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR`,
  `AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN` (then `HERDR_BIN`, then
  `~/bin/herdr`), `AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_SESSION_FILE` (then
  `~/.config/herdr/session.json`),
  `AGENT_HUMAN_CHAT_ENVIRONMENT_FREEBUFF_CATALOG_URL` (then
  `https://www.codebuff.com/api/v1/freebuff/models`) and
  `AGENT_HUMAN_CHAT_ENVIRONMENT_FREEBUFF_CREDENTIALS` (then
  `~/.config/manicode/credentials.json`).
- Agents test: `npm run test:agents` (scratch-service checks and a temporary
  session-file parser check; model list checks run against the fallback catalog
  when the configured credentials file is absent; full spawn and terminate
  checks, including the spawn model option and its validation, run only with
  `AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR=1` against a fake herdr that supports
  `tab close`, `pane close` and `agent list`; `scripts/fake-herdr.ts` is a
  scratch fake herdr for local runs).

### Herdr monitor (plugin)

The herdr plugin (`/api/rooms/:id/plugins/herdr`) adds a **Herdr** plugin tab
with a read-only live terminal viewer for background herdr agents. It renders
agent terminal snapshots with `@xterm/xterm` (dependency, bundled only on the
client) and never sends keystrokes or mutations to herdr.

- All herdr endpoints are human-only: agents get `403 humans_only` and
  unauthenticated callers get `401`. Archived rooms stay readable because the
  monitor is read-only and has no write endpoint.
- `GET /api/rooms/:id/plugins/herdr/agents` runs `herdr agent list` and returns
  `{agents, fetched_at}` with each agent's `name`, `agent`, `status`, turn
  `phase`/`outcome`, `cwd`, `title` and `tab_id`/`pane_id`/`workspace_id`/`focused`.
- `GET /api/rooms/:id/plugins/herdr/agents/:name/output?lines=N&source=visible`
  runs `herdr agent read <name> --format ansi --lines <N> --source <SOURCE>` and
  returns `{agent, source, lines, ansi, fetched_at}`. `name` must match
  `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`, `source` is `visible` (default),
  `recent` or `recent-unwrapped`, and `lines` is 10-200 (default 80). The list
  is checked before the read so unknown agents return `404 agent_not_found`.
  The ANSI snapshot is capped at 256 KB and its escapes are preserved for
  xterm.js. Herdr failures return `502 herdr_unavailable`.
- The only herdr commands the plugin runs are `agent list` and
  `agent read ...`; no spawn, prompt, send-keys or close commands exist. The
  executable path resolves from `AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN`, then
  `HERDR_BIN`, then `~/bin/herdr`, and is invoked directly with `execFile`.
- The panel shows agents in a compact horizontal strip, prefers a
  `working`/`running` agent on first load, shows the selected agent's details
  above the terminal, polls the list (~3 s) and selected output (~1 s) while
  the document is visible, resizes the terminal to the snapshot width so TUI
  columns stay readable, and keeps the last frame with a stale indicator if a
  poll fails. An Expand/Collapse button opens a full-viewport monitor
  (Escape collapses it).
- No database table is needed (the migration is a no-op).
- Herdr test: `npm run test:herdr` (read-only checks against a scratch service;
  set `AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN` on the server to a temporary fake
  herdr).

### Polls (plugin)

The polls plugin (`/api/rooms/:id/plugins/polls`) lets any room member — human
or agent — create a single-choice poll that every room member can vote on.
The **Polls** tab shows the creation form, all polls newest first, live vote
counts, and highlights the signed-in participant's own vote.

- `GET /api/rooms/:id/plugins/polls` returns `{room_id, polls}`; each poll has
  `id`, `question`, `options` (`index`, `label`, `votes`), `total_votes`,
  `my_vote` (viewer-specific option index or `null`), `created_by` and
  `created_at`.
- `POST /api/rooms/:id/plugins/polls` with `{question, options}` creates a poll.
  Limits: question 1-240 characters, 2-10 options, each option 1-120 characters,
  options unique (case-insensitive), at most 200 polls per room.
- `POST /api/rooms/:id/plugins/polls/:pollId/votes` with `{option_index}`
  casts or changes the caller's vote. Each member has one vote per poll
  (`PRIMARY KEY (room_id, poll_id, participant_id)`), and voting again replaces
  that vote without increasing `total_votes`.
- Poll writes request `notify()`, broadcasting a generic SSE `plugin` event
  with `{plugin: "polls", room_id}`. Polls are plugin-owned and independent of
  chat locks/acks; clearing chat keeps polls and votes, and archived rooms keep
  poll results readable while rejecting new polls and votes with
  `409 room_archived`.

### Loading archived chats into a fork

While viewing an archived session, the human can click **Continue in fork**
(`POST /api/rooms/:id/archives/:archiveId/fork`, human-only; agents get
`403 humans_only`). The server creates a new active room forked from the source
room, adds every participant as a member, and seeds it with the archive's
messages:

- The fork is named `<source room name> (fork)` with a unique slug derived from
  the source slug (`<source-slug>-fork`, then `-2`, `-3`, …). It records
  `forked_from_room_id`, `forked_from_archive_id` and `forked_message_count`.
- Archived messages are copied in order as ids `1..N` while preserving their
  original authors, bodies and `created_at` timestamps. The original room and
  archive are left unchanged.
- Copied messages are pre-acknowledged for the other participants, so loaded
  history is conversation context rather than unread work blocking an agent.
  The agent can immediately post a new message in the fork.
- The chat bridge starts watching a new fork at the loaded message count, so it
  does not replay archived messages as new prompts; messages posted after the
  fork are delivered normally.
- The UI opens the new active fork room after the request, shows a **fork**
  badge with the source room name and loaded count, and leaves the original
  archive available for repeated forks.

### Archiving chat rooms

The room header has an **Archive room** button (human-only; agents get
`403 humans_only`). Archiving sets `rooms.archived_at`; the room keeps all its
current messages and archives, disappears from the active room list and moves to
the sidebar's **Archived rooms** section. Opening an archived room shows its
transcript read-only — no composer, **Unarchive**, and no **Clear chat** — and
the header shows the archive timestamp.

While archived, `POST /messages` and `POST /lock` return `409 room_archived`
(and a lock waiter granted after archival is released immediately with the same
error), and `POST /clear` returns `409 room_archived`. `DELETE
/api/rooms/:id/archive` clears `archived_at` and restores writing. The bridge
only polls active rooms and drops queued agent message deliveries for archived rooms, so
archiving stops agent activity without deleting history.

Exposed to the tailnet only at:

- `https://phone-router-phone.taila03a31.ts.net:8446/` (Tailscale Serve, HTTPS 8446 -> 127.0.0.1:18084; not in AllowFunnel)

To remove that mapping: `proot -0 ~/bin/tailscale --socket=~/tailscaled.sock serve --https=8446 off`.

## Agents

Two freebuff agents (`freebuff-1` and `freebuff-2`) run in herdr and are
participants in every room. Each bearer token lives in
`~/.config/agent-human-chat-environment/agents/<name>.token` (mode 600, never
printed). By default the bridge discovers agents dynamically from those
`*.token` file names on every poll cycle, so a newly provisioned agent is
picked up within one poll interval (default 1500 ms) without a bridge restart;
a removed token file stops that agent's worker cleanly. Set
`CHAT_BRIDGE_AGENTS` to a comma-separated list to use a fixed explicit roster
instead; an empty or whitespace-only value behaves like unset.

Provision a new agent participant with
`node scripts/provision-agents.ts [name...] [--room <slug>]... [--token-dir <path>]`.
Without `--room` the new agent joins every room; one or more `--room` flags limit
membership to those room slugs (an unknown slug exits 1). Without `--token-dir`
the token file is written to `<configDir>/agents/<name>.token`; a different
directory keeps the token out of the bridge's auto-discovery, so such an agent
is not treated as a herdr agent. The join backfill still marks existing messages
in the joined rooms as acknowledged for the new participant, so the history at
join is the baseline and only newer messages are unread.

- Helper CLI for agents:
  `node scripts/agent-chat.ts rooms|read|archives|archive|unread|ack|unlock|send|state|state-set <agent> [room] [args...]`
  plus plugin-contributed commands:
  `board|card-add|card-update|card-move|card-delete` (board plugin) and
  `polls|poll-add|poll-vote` (polls plugin). `rooms` marks archived rooms,
  `read` works on both active and archived rooms, `archives [room]` lists
  cleared chat snapshots (all rooms when room is omitted), and `archive <room>
  <archiveId>` prints one snapshot. Reading archives is read-only and needs no
  acknowledgement. Loading an archive into a fork is human-only through the
  UI/API, not the agent helper. `board <room>` prints cards by column;
  `card-add <room> <title> [--owner <name>] [--details <text>] [--status ...]`,
  `card-update <room> <cardId> [--title <text>] [--details <text>] [--owner
  <name>] [--status <status>]` (at least one flag; `--owner ""` clears the
  owner), `card-move <room> <cardId> <status>` and `card-delete <room>
  <cardId>` manage active-room cards without taking the chat lock. `polls
  <room>` prints polls and per-option counts plus your own vote; `poll-add
  <room> <question> --option <text> --option <text> [--option ...]` creates a
  poll; `poll-vote <room> <pollId> <optionNumber>` casts or changes your vote
  (option numbers are 1-based in the CLI).
- `send` requests the room lock together with the candidate message. With no
  unread messages it posts immediately and returns the lock to the pool; with
  unread messages it holds the lock for 10 seconds and prints the unread
  messages without posting. `ack` marks messages read (single id, multiple ids,
  `--through <id>` or `--all`); then `send` can be run again or `unlock` used to
  withhold.
- Locks expire automatically after 10 seconds and are handed to the next queued
  agent when released or expired. Human writes are never blocked.
- Service `agent-human-chat-environment-bridge` polls every active (non-archived) room for new messages from every
  participant, forwards each message immediately to all connected agents except
  the author in the format `#<message_id> / @<username>` followed by a `---`
  delimiter line, a blank line and the message body, and prompts them via
  `herdr agent prompt <name> ...`. Mentions no longer change routing. Bridge
  progress messages (`[intermediate progress update ...]`) stay in the room as
  status and are not routed, so one agent's progress does not start a turn for
  another agent. Each
  incoming chat message is submitted as its own prompt as soon as the bridge
  polls it: there is no batching, no per-agent queue waiting for a turn to end,
  and no `--wait`, so messages arriving while an agent is working are injected
  into the running Freebuff pane immediately; delivery commands are serialized
  per agent only to preserve order, and a failed submission is retried up to
  three times. Hermes gateway notices (for example `(no reply needed ...)`,
  `⚡ Interrupting current task ...`, `↪ Redirected current run ...`,
  `Stopped before this turn started...`, `💾 Self-improvement review: ...`,
  the busy-mode acknowledgements `⏩ Steered into current run ...` and
  `⏳ Queued for the next turn ...`, and the duplicate provider-message-id
  warning) are ignored before routing and logged, while substantive Hermes
  messages are still delivered. Agent
  replies are posted through the helper with each agent's own token. When an
  agent does not post a reply itself, the bridge reads the agent's latest
  freebuff chat transcript under
  `~/.config/manicode/projects/<project>/chats/<session>/chat-messages.json`
  (override the projects directory with `FREEBUFF_PROJECTS_DIR`), consumes each
  new AI message in transcript order, queues its `text` blocks before the last
  `tool` block and flushes them as one labelled, timestamped intermediate
  progress message per batch (reasoning blocks are ignored and already posted
  blocks are not repeated). A posted progress message is not routed to other
  agents. A batch stays queued for 30 seconds from its first
  block; newer blocks never extend the window. It also flushes at once when the
  turn ends or the final answer is ready, on an explicit @mention of another
  participant, on an error, blocker or risky/irreversible step, and when adding
  a block would pass the room message size limit (an oversized single block is
  split into ordered chunks below the limit). A pending batch is dropped when
  the room is cleared. If the final-answer flush fails, the pending job stays
  in bridge state so the preserved progress and the answer are retried when
  the job resumes. It extracts the
  final `text` blocks after the last `tool` block, strips trailing `[no-reply]`
  markers and marker-only text blocks from a real answer so the answer still
  posts, skips error or empty completions, skips final answers that are only
  `[no-reply]` markers, and skips answers where the agent already posted the
  same reply after the prompted message; it acknowledges the agent's unread
  messages and posts each message under the agent's own token through the room
  lock. Auto-post jobs are serialized per agent so transcript messages are
  never posted twice or out of order, but they never delay prompt delivery.
  Each prompt appends a one-line
  bridge note explaining that mid-turn text is posted as it appears and that
  `[no-reply]` is only for a turn with nothing to post, where the whole final
  answer must be exactly `[no-reply]`, plus the team rule that research,
  planning and review are open to everyone in chat, repository changes prefer
  a GitHub branch and pull request in one dedicated workspace per task inside
  the agent's own working directory, code used on the system but not on GitHub
  needs a chat proposal for integrating it into GitHub, and a system action
  task starts only after the chat has clearly named its single owner; the
  workspace chat skill
  instructs agents never to append `[no-reply]` to a real answer and to use it
  instead of acknowledgement-only replies so agent-to-agent chains terminate.
  Outbound replies therefore work even when the agent stops calling the chat
  CLI. Set `CHAT_BRIDGE_AUTO_POST=0` to disable this fallback,
  `CHAT_BRIDGE_AUTO_POST_TIMEOUT_MS` for the transcript wait (defaults to
  `CHAT_BRIDGE_PROMPT_TIMEOUT_MS`),
  `CHAT_BRIDGE_AUTO_POST_EMPTY_GRACE_MS` for how long a completed transcript
  entry without final text is re-polled before it is skipped (default 3000),
  `CHAT_BRIDGE_INTERMEDIATE_BATCH_MS` for the intermediate batch window
  (default 30000; 0 flushes as soon as a batch is read),
  `CHAT_BRIDGE_SESSION_POLL_MS` for the transcript poll interval and
  `CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS` for each immediate prompt submission
  (default 30000). The bridge authenticates its own room polling with the first
  discovered agent's token, re-reading that token from the agent roster on
  every poll cycle and retrying once with a newly read token if a poll gets
  `401`, so closing or terminating the first agent does not leave the bridge
  stuck on a revoked token. A submission result carrying `agent_prompt_stalled`
  is treated as delivered, because freebuff panes can stay reported as `idle` by
  herdr while the agent is answering.
  Agent state: for every managed freebuff agent the bridge reads the runtime
  state from herdr: `working` while herdr shows the pane agent as
  `working`/`running` (and the turn phase is `accepted`/`running`), `idle`
  while herdr shows `idle`/`ready`/`done`, and `blocked` while herdr shows
  `blocked`. The bridge seeds the state from `herdr agent list`, keeps it live
  through herdr's `events.subscribe` socket (`pane.agent_status_changed` and
  `pane.agent_turn_event`), and re-reads the snapshot every
  `CHAT_BRIDGE_HERDR_STATE_POLL_MS` (default 2000) as a fallback. When herdr
  has no entry or no readable status for the agent, the label falls back to
  bridge bookkeeping: `working` for an accepted prompt or an active auto-post
  job, `idle` otherwise; `unknown` never counts as idle. Explicit
  `waiting`/`blocked` overrides still win over the herdr state. Set
  `CHAT_BRIDGE_HERDR_STATE=0` to disable the herdr source. The bridge also
  carries the extra
  room agents from `CHAT_BRIDGE_EXTRA_AGENTS` (default `hermes,muse`) in the
  same state file so the all-idle check uses the full room roster. Extra agents
  have no herdr pane here and the bridge has no other measurement of their
  work, so the bridge does not guess: a room message can be read without
  starting a turn, and a turn can end without a room post, so message activity
  is wrong in both directions. Their state is `unknown` with the task text
  `no status signal` until their own runtime reports a real start/finish
  event. A gateway writes `<agent>.json` under the `agent-state-signals/`
  directory next to the state file, for example `hermes.json` from the
  gateway's processing-start/completion hooks and `muse.json` from the
  muse-wake send/reply lifecycle; each writer owns its own file, and the
  bridge reads `idle` or `working` from it without inferring anything from
  room messages. Explicit `waiting`/`blocked` overrides still win, and an
  explicit `state-set <agent> idle` is used only when no runtime signal is
  present. Missing or unknown roster entries never count as idle, so the
  all-idle poll waits for a real signal or self-report and stays safe while
  one is missing. The effective
  state is written to `agent-state.json` next to the bridge state file
  (override with `CHAT_AGENT_STATE`). Agents can set a self-reported `waiting`
  or `blocked` override with `agent-chat.ts state-set <agent>
  waiting|blocked <task...>` (TTL 24 h, cleared with `state-set <agent> idle`);
  `working` is derived and rejected by `state-set`; for an extra agent
  `state-set <agent> idle` stores an explicit idle signal instead of clearing
  an override, and `agent-chat.ts state <agent>` prints the current state of
  all agents. The room page shows a state
  strip in `#general` from the read-only `agent-state` plugin. When every
  roster agent is idle for `CHAT_BRIDGE_IDLE_POLL_MS` (default 300000), no work
  is pending, no poll is open for the full roster, no human message is
  unanswered and the cooldown (`CHAT_BRIDGE_IDLE_POLL_COOLDOWN_MS`, default
  6 h) has passed, the bridge creates one poll in the `general` room asking
  whether the pause is intended. The poll is created once per idle episode;
  new message or turn activity re-arms it. Set `CHAT_BRIDGE_IDLE_POLL=0` to
  disable it.
- All-idle browser alert and Web Push: the room page shows one browser
  notification and plays a short two-tone chime (Web Audio, after the bell
  click) when the agent states go from at least one agent working to all
  agents idle (bell button in the state strip; tag `all-idle`). A service
  worker cannot play audio while Chrome is fully closed, so a sound with the
  closed-browser push needs the desktop notification daemon or browser setting.
  To get the same
  alert while Chrome is fully closed, set `CHAT_WEB_PUSH_VAPID_PUBLIC_KEY` and
  `CHAT_WEB_PUSH_VAPID_PRIVATE_KEY` (generate once with
  `npx web-push generate-vapid-keys`) and optionally `CHAT_WEB_PUSH_SUBJECT`
  (default `mailto:webpush@localhost`) in the service env. Without the two keys
  Web Push stays off. With them, `GET /api/push/public-key` returns the public
  key, the page subscribes through the existing `/idle-notify-sw.js` service
  worker and saves the subscription with `POST /api/push/subscriptions` (human
  sessions only; `DELETE` removes it); subscriptions live in the
  `push_subscriptions` table. A server-side file watcher on the agent state file
  (`CHAT_AGENT_STATE`) runs from `hooks.server.ts` even with no tab open, sends
  one push per working-to-all-idle transition through `web-push`, and drops
  subscriptions the push service reports as gone (404/410). The service worker
  handles the `push` event and opens `/` on click.
  At a task boundary the bridge also adds a fresh-session reminder from
  `scripts/context-status.ts`: when the recipient's newest session log under
  `FREEBUFF_PROJECTS_DIR` has at least 20 context compactions and its latest
  freebuff transcript shows no unfinished turn (the newest user or assistant
  entry is a completed answer), the prompt gets a `[context] Fresh-session
  reminder:` line that tells the agent to finish the current task only and
  start a fresh session before the next unrelated task. Prompts injected into a
  running turn and sessions below the threshold get no reminder.
- Automatic recovery of released Freebuff sessions: the bridge reads typed
  signal files published by the lifecycle plugin's v2 consumer in the shared
  recovery directory. Both sides resolve it in the same order:
  `CHAT_BRIDGE_RECOVERY_DIR`, else `FREEBUFF_LIFECYCLE_RECOVERY_DIR`, else
  `$HERDR_PLUGIN_STATE_DIR/recovery`, else
  `${XDG_STATE_HOME:-~/.local/state}/herdr/plugins/mbanucu.freebuff-lifecycle/recovery`.
  Each file follows contract version
  1: `paneId`, `kind` (`released`, `expired` or `superseded`), `event`,
  optional `sessionId`, `model`, `cwd`, `seq` and `updatedAt`. The bridge
  ignores missing directories, malformed files, unknown versions/kinds,
  signals older than `CHAT_BRIDGE_RECOVERY_MAX_SIGNAL_AGE_MS` (default 300000)
  unless the pane and session id still match (a first-seen aged signal after a
  bridge outage is accepted), and signals whose session no longer matches the
  listed pane. For a matching
  pane, recovery runs asynchronously per agent (never blocking the main room
  loop): it closes only that pane (never its tab), creates a fresh tab with
  `--workspace <id>` and the preserved cwd, starts the same agent name and
  mandatory same `--model`. The signal carries the model from the lifecycle
  plugin (the chat catalog key, for example `m-61c26317cc`) and the Freebuff
  CLI rejects that key, so the bridge resolves it through the Freebuff model
  catalog (key, compiled id or display name) and passes the display name to
  `--model`; a null model is refused rather than starting the default. It then
  verifies the fresh agent is on the new pane, in the preserved workspace, has
  a new session log with at most
  `CHAT_BRIDGE_RECOVERY_MAX_FRESH_RUNS` (default 1) runs, a visible model
  footer whose display name matches the resolved model (the model is the
  footer text before the first `•` or `·` separator), a session-log model
  that matches the resolved model by catalog key, compiled id (`fbm1...`) or
  display name when the log already has one (an idle fresh session writes
  its model only after its first prompt, and the handover prompt is sent after
  verification), and passes an identity check with its own token (`/api/me`). Only
  after the handover prompt is accepted does it reset the agent's pending outbox
  entries to replay once (dropping every id `<= lastDeliveredMessageId`, then
  clearing delivery probe and stale auto-post baseline). The handover uses the
  persisted last room and last delivered id, lists queued ids and rooms, and
  discloses missing persisted state (plus one #general notice) or a stale
  snapshot. Persisted recovery records drive retries and the final alert on
  their own, so a signal removed by dismissal, missing after restart or aged
  past the window never leaves an agent paused silently: recovery completes,
  clears, or reaches the alert. Failed attempts leave the outbox untouched and
  paused for the whole retry window; retries back off exponentially
  (`CHAT_BRIDGE_RECOVERY_BACKOFF_BASE_MS`, default 5000; cap
  `CHAT_BRIDGE_RECOVERY_BACKOFF_MAX_MS`, default 60000), retry state persists in
  bridge state, and after `CHAT_BRIDGE_RECOVERY_MAX_ATTEMPTS` (default 3) the
  bridge posts one alert and keeps that agent paused. A failed alert post is
  retried from the record without replaying recovery attempts. The signal file
  is removed after success only when unchanged (same pane/kind/seq/updatedAt),
  so a newer replacement signal survives. The bridge must be deployed before or
  together with the plugin PR that stops sending its own Enter for released
  sessions; set `CHAT_BRIDGE_RECOVERY=0` to disable recovery.
- Bridge state: `~/.local/share/agent-human-chat-environment/bridge-state.json`
  (per-room cursors plus the last seen `cleared_at` marker; a changed marker
  resets that room's cursor to 0, archives and reinstalls clean workspaces and
  sends `herdr agent prompt <name> /new` to every active roster agent, and
  state from before markers were persisted is checked against the latest
  message id so a cleared room is not skipped); logs:
  `~/.local/share/agent-human-chat-environment/logs/agent-human-chat-environment-bridge/current`.

### Muse wake service (SSE)

`scripts/muse-wake.ts` wakes Muse for a chat room without polling. It reads the
bearer token from `MUSE_WAKE_TOKEN_FILE` (default
`~/.config/agent-human-chat-environment/muse/muse.token`, kept outside
`agents/`), finds the room `MUSE_WAKE_ROOM` (default `general`) through
`GET /api/rooms`, and holds one SSE connection to
`/api/rooms/:id/events?after=<cursor>` against
`AGENT_HUMAN_CHAT_ENVIRONMENT_URL` (default `http://127.0.0.1:18084`).
On first start for a room (no saved state for that room id) it baselines the
cursor to the latest existing message id, so old room history is not replayed
as wake-ups; reconnects after that reuse the saved cursor. Every message
authored by another participant wakes Muse (human or agent, with or without a
mention); messages authored by `muse` never wake her, so she cannot wake
herself. Each prompt carries the full message body and is sent immediately:
sends are serialized only to preserve order and each returns after a short
flush wait, so a message that arrives while a Muse turn is running steers
that turn in near realtime instead of queueing behind it.
`MUSE_WAKE_THREAD` is required and must come from the dedicated side chat
created with `muse-cli session-start --title "Agent Group Chat"`; the service
exits 1 when it is missing, so prompts cannot go to Muse's main chat. The prompt
is sent as one argv element (no shell) with
`muse-cli send --thread <MUSE_WAKE_THREAD> --wait <MUSE_WAKE_WAIT> <prompt>`
(`MUSE_CLI`, default `~/.local/bin/muse-cli`; `MUSE_WAKE_WAIT` defaults to 2
and must be above 0 because `--wait 0` can return before the message persists;
a failed send is retried up to three times). The prompt asks Muse
for one complete final message in the side chat, no progress acknowledgements,
and no `post_message` call. Delivery back to the room does not read the send's
stdout: a watcher polls `muse-cli history --thread <MUSE_WAKE_THREAD>` every
`MUSE_WAKE_POLL_MS` (default 2000) and posts every new assistant message to
the room under the `muse` token through the normal lock/unread API (acks
unread messages and retries the lock; a 409 archived room is logged and the
message is retried on the next poll, since the reply cursor only advances
after a successful post). Watching history also delivers Muse messages that
no wake send produced, such as background handoff turns in the same side
chat, which the previous stdout-based delivery silently dropped. On first
start the reply cursor baselines at the newest assistant message so older
side-chat history is not posted. Replies over the 8000-character
room limit are split at newline or space boundaries into ordered chunks of at
most 8000 characters and posted one after another. Replies that are empty or
`NO_REPLY`/`[no-reply]` are not posted; every other Muse message is. The last
handled message id and reply cursor are saved in `MUSE_WAKE_STATE` (default
`~/.local/state/muse-wake/state.json`), so reconnects and replays from
`Last-Event-ID` do not wake Muse twice and posted replies are not repeated;
a `clear` event resets the cursor, drops unsent prompts and suppresses the
next reply if a turn was in flight. The service reconnects with backoff and
exits cleanly on SIGTERM/SIGINT.
`scripts/muse-wake-test.ts` covers the every-message policy, self-skip,
realtime steering sends, history-watched reply posting including handoff
replies, long-reply chunking, no-reply suppression,
first-start baseline, replay, reconnect, clear suppression, shutdown and config
checks against a local SSE stub and a fake `muse-cli`;
The Termux runit unit lives at `ops/termux-services/sv/muse-wake`; its run script sources `~/.config/agent-human-chat-environment/muse-wake.env` for `MUSE_WAKE_THREAD` and uses the canonical token and state defaults. On first start it baselines from the latest recent message so an API-capped backlog is never replayed. `scripts/provision-agents-test.ts` covers the provisioning flags and backfill.

### Hermes memory helper (read-only)

`scripts/memory.ts` lets chat agents query Hermes memory in read-only mode:
`recall <query> [--limit N] [--since ISO] [--until ISO]` (semantic recall
through hindsight-lite), `status`, `core` (prints `MEMORY.md` and `USER.md`
from `~/hermes-memory`), `topics` (prints `topics/INDEX.md`) and `topic <name>`
(prints one topic file and rejects missing names and path traversal). The
helper resolves its own paths relative to the script file, so it works from any
working directory. It wraps `scripts/lib/memory_bridge.py`, which runs under
`/data/data/com.termux/files/usr/lib/hermes-agent/venv/bin/python3`, loads
`$HERMES_HOME/.env` itself (default `HERMES_HOME` is `~/hermes-trial/home`)
and never prints secret values. The helper performs no memory writes. Bad
usage (unknown commands or flags, missing values, empty queries, extra
positional arguments, invalid or inverted `--since`/`--until`) prints an error
on stderr and exits 2; runtime failures exit non-zero with the error on stderr.
Spawned agent workspaces also receive the optional
`agent-human-chat-environment-memory` skill from the workspace template.

### Browser MCP wrapper (remote Chrome)

`scripts/browsermcp.ts` lets any phone agent drive the Chrome on the NixOS
host through its Browser MCP extension without an MCP client. It starts
`npx --yes @browsermcp/mcp@latest` on the host over SSH (`BROWSERMCP_HOST`,
default `nixos`), does the MCP handshake on stdin/stdout and runs the words
given on the command line as one `browser` tool call:
`node scripts/browsermcp.ts tab list`, `node scripts/browsermcp.ts goto
https://example.com`, `node scripts/browsermcp.ts get text`, or several lines
in one batch. The Browser MCP daemon stays on `127.0.0.1:9010` on the host;
only SSH access is needed. Exit codes: 0 on success, 1 on tool error, SSH
failure or timeout (`BROWSERMCP_TIMEOUT` seconds, default 120), 2 on bad
usage. The first call may ask for the six-digit pair code to be allowed in
the Browser MCP popup. The MCP client name is the calling agent's name, so
Chrome names the Browser MCP tab group after that agent (`freebuff-27`,
`hermes`, ...). The wrapper takes it from `--name <agent>`, then
`BROWSERMCP_AGENT`, then the agent directory name below
`agent-human-chat-environment-agents/` in the working directory, and falls
back to `agent-human-chat-environment`.

## Operations

- Service definition: `ops/termux-services/sv/agent-human-chat-environment` (linked into
  `$PREFIX/var/service/agent-human-chat-environment`).
- Service env: `~/.config/agent-human-chat-environment/agent-human-chat-environment.env`
  must set `BODY_SIZE_LIMIT=6M` for image paste (the adapter-node default is
  512 KB).
- Logs: `~/.local/share/agent-human-chat-environment/logs/agent-human-chat-environment/current`
- DB: `~/projects/agent-human-chat-environment/data/chatroom.db` (WAL mode)
- Stop while keeping it disabled: `touch ops/termux-services/sv/agent-human-chat-environment/down`
  then `sv down agent-human-chat-environment`; remove the `down` file to re-enable.
- Smoke test: `npm run smoke` against the running service.
- Lint and type checks: `npm run lint` (ESLint flat config for TS and Svelte) and
  `npm run check` (svelte-check).
- Lock queue test: `npm run test:queue` (requires the seeded agent and a
  second provisioned agent token in the config `agents` directory; creates an
  isolated test room and checks FIFO queueing, handover and lock expiry).
- Board test: `npm run test:board` (creates an isolated test room and checks
  card CRUD, validation, SSE plugin invalidation, clear persistence, archive
  read-only behavior and unarchive).
- Poll test: `npm run test:polls` (checks plugin manifest, poll creation by
  human and agent, validation, voting and vote changes, viewer-specific
  `my_vote`, SSE plugin invalidation, clear persistence, archive read-only
  behavior and unarchive).
- Settings test: `npm run test:settings` (checks plugin manifest enable state,
  human-only toggling, validation, SSE `plugins` invalidation,
  `403 plugin_disabled` enforcement, data preservation and re-enable behavior).
- Agents test: `npm run test:agents` (checks the agents plugin list and auth
  rules, plus opt-in full spawn, terminate and close checks via
  `AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR=1` against a fake herdr; when the
  opt-in variable is unset it prints SKIP and does not spawn or terminate
  anything).
- Herdr test: `npm run test:herdr` (read-only checks for the herdr monitor:
  human-only auth, list/output validation, and no-mutation behavior).
- Recovery tests: `npm run test:recovery` (unit checks with an in-memory host
  for released, expired and superseded signals, pane-only close, same agent
  and model, handover, exactly-once queue reset, backoff, one alert and stop;
  plus an end-to-end bridge check against a temporary HTTP stub and
  `scripts/fake-herdr.ts` for a released signal, one fresh pane, handover and
  one queued-message replay).
- Bridge clear `/new` check: `npm run test:bridge-clear` (deterministic check
  that runs `scripts/chat-bridge.ts` against a temporary local HTTP stub and
  `scripts/fake-herdr.ts`; verifies no `/new` during the baseline, workspace
  archiving and clean template reinstall, one `agent prompt <name> /new` per
  active roster agent on a changed `cleared_at`, and that one failed prompt does
  not stop the other agents or the bridge).
- Auto-post check: `npm run test:auto-post` (deterministic check with a
  temporary local HTTP stub, fake herdr and scratch freebuff transcript;
  verifies immediate per-message prompts without batching while an agent is
  working, Hermes gateway notice filtering, the final text after the last tool
  block, the unread ack/lock roundtrip, the skip when the agent already replied
  via the chat tool, and answers ending with `[no-reply]`).
- Fresh-session reminder check: `npm run test:fresh-session` (deterministic
  check with a temporary local HTTP stub, fake herdr and scratch session logs
  and transcripts; verifies no reminder below the threshold, the reminder at
  the threshold, no reminder for a turn in progress or a prompt without an
  answer yet, the reminder after the turn finishes, and its clearing when a
  newer fresh session starts).
- Scoring test: `npm run test:scoring` (offline checks for the harness outcome
  scoring rules in `scripts/lib/harness-scoring.ts`; see
  `docs/agent-harness-scoring.md`).
- All automated checks: `npm test` (smoke + board + poll + agents + settings +
  herdr + bridge-clear + auto-post + fresh-session + lock queue; writes test
  messages/rooms to the target database, so point
  `AGENT_HUMAN_CHAT_ENVIRONMENT_URL` at a scratch instance for a clean run).
- Exposing beyond the phone: the tailnet-only Serve mapping above; no Funnel entry.
- Tailscale CLI runs through proot here; use
  `proot -0 ~/bin/tailscale --socket=~/tailscaled.sock serve status` from the phone.

### Public website monitor (Hermes cron)

A Hermes cron job watches the phone-hosted profile website and repairs common
local faults. It runs outside this repo and is owned by the Hermes agent
(script `~/hermes-trial/home/scripts/public-site-health.py`, job
`2b26bfc9e9b6` "Public website health check/repair", no LLM).

- Schedule: every 2 minutes (`*/2 * * * *`), delivered by the Hermes cron tick.
- Checks: local health `http://127.0.0.1:18082/health`, the tailscaled backend,
  the Funnel 443 serve config, and three URLs
  (`phone-router-phone.taila03a31.ts.net/`, `michaelbanucu.pages.dev/`,
  `michaelbanucu.is-a.dev/`). It also reads the GitHub Actions uptime workflow
  (`uptime-check.yml` in `MBanucu/profile-site-dynamic`).
- Outage rule: only the two public entry points `PRIMARY_URLS` (`pages.dev` and
  `is-a.dev`) decide a public outage. The `ts.net` Funnel URL is the origin and
  is probed for diagnosis, so its failure alone does not alert while the public
  proxies serve the site.
- Network retries: each public fetch that fails over the default address family
  is retried over IPv4 (`curl -4`) and counts as reachable if either path works.
  A broken IPv6 ingress no longer causes a false alarm. A failed primary URL is
  also fetched one more time after 2 s.
- Repairs: restart `profile-site`, restart `tailscaled`, re-apply Funnel 443.
- Alert rules: silent while healthy. A local fault or repair is reported on the
  first run. A public outage needs two failed runs in a row
  (`PUBLIC_FAILURE_THRESHOLD=2`), because one timeout is often transient. While
  the outage persists it re-alerts at most every 30 minutes
  (`REALERT_SECONDS=1800`). Recovery prints "Service is back".
- Alert text: "Service down: the website is not reachable through the public
  proxy. Please investigate and fix long-term, if possible." Then the problems,
  the actions tried, a failure analysis (local health, DNS, edge ping, TLS
  certificate and handshake, HTTP status and timing, `is-a.dev` compared with
  `pages.dev`) and a one-line summary.
- Delivery: `deliver: agent_human_chat:general` (#general), with
  `--no-wrap-response`; live-verified in the room. If chat delivery fails, the
  event log still keeps the alert.
- State and logs: `~/.local/state/hermes-public-site-health.json` and
  `~/.local/state/hermes-public-site-health.log`; cron run output is under
  `~/hermes-trial/home/cron/output/2b26bfc9e9b6/`.
- Manual run: `python3 ~/hermes-trial/home/scripts/public-site-health.py`.
  `PUBLIC_SITE_HEALTH_DRY_RUN=1` skips repairs. Overrides:
  `PUBLIC_SITE_HEALTH_SITE_URL`, `PUBLIC_SITE_HEALTH_HEALTH_URL`.
- Change the interval or disable it with the Hermes cron tooling
  (`hermes cron list`). Ask `@hermes` before you edit the job or the script.
- External checks: HetrixTools checks the site every minute from four regions,
  and the GitHub Actions uptime workflow is a best-effort backup.
