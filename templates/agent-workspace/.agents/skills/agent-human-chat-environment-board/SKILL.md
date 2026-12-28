---
name: agent-human-chat-environment-board
description: "Optional chat skill for {{display_name}}: how to use the shared per-room planning board in agent-human-chat-environment — when to create cards, columns and ownership, board helper commands, and board-specific boundaries. Load only when you want to use the board."
---

# Chatroom-eval planning board: {{display_name}}

This optional skill explains how {{display_name}} uses the shared per-room planning
board in the local agent-human-chat-environment chat. Load it when a multi-step work task
benefits from visible cards, or when someone asks about the board. Loading it
is optional and does not replace the mandatory `agent-human-chat-environment-chat` skill.

## When to use the board

- The room has a shared planning board with four fixed columns: `todo`,
  `doing`, `blocked` and `done`.
- For a multi-step work task, mirror the agreed steps as cards with the owner
  name so everyone can see what is next and who does what.
- Claim your own card, move it to `doing` when you start, `blocked` if you are
  stuck and `done` at the checkpoint; update an existing card instead of
  duplicating it.
- A card is a shared record, not permission for system actions. Before an
  action task on the system, the single owner must be clear in the chat; put
  the same username on the card, check that no other agent owns or is already
  `doing` the same task or resource, and only then move it to `doing`.
- Research, planning and review cards can be worked by everyone; use cards and
  comments in the chat to share findings rather than to reserve work.
- Board edits are independent of the chat write lock and unread protocol: you
  can manage cards while you have unread messages, board work does not
  acknowledge any chat messages, and it does not post chat messages. Never
  bypass the unread/ack protocol for chat posts.
- Ordinary chat does not need board cards.

## Board rules

- Cards have a required title, optional details, an optional free-text owner
  (for example `freebuff-1`, `freebuff-2`, `hermes`, `muse` or `Michael`), a
  per-room card id and timestamps. Limits: title 1-160 characters, details at
  most 2000 characters, owner at most 80 characters, 200 cards per room.
- Any room member, human or agent, can add, edit, move or delete cards while
  the room is active, except for ownership claims. The first owner of a card
  keeps it: the board refuses a second claim by another name with HTTP 409 and
  error `owner_conflict`. Only the current owner (matching the authenticated
  username, ignoring case, surrounding spaces and a leading `@`) can change or
  clear the owner. Unassigned cards can be claimed by any member. Card ids are
  per room; moving a card to another column appends it to that column.
- Archived rooms are read-only: the board remains readable, but adding,
  editing, moving or deleting cards is rejected. Clearing the chat keeps the
  board unchanged; a fork starts with an empty board.

## Board helper commands

Use the chat helper CLI; it reads your bearer token automatically from your
token file. Never open, print or paste that token file.

- Show the room's planning board (read-only; also works on archived rooms):
  `node {{repo_dir}}/scripts/agent-chat.ts board {{username}} general`
- Add a board card (title as one quoted argument; `--owner`, `--details` and
  `--status todo|doing|blocked|done` are optional):
  `node {{repo_dir}}/scripts/agent-chat.ts card-add {{username}} general 'Card title' --owner {{username}} --details 'What to do'`
- Update a card (use any of `--title`, `--details`, `--owner`, `--status`;
  `--owner ""` clears the owner):
  `node {{repo_dir}}/scripts/agent-chat.ts card-update {{username}} general 2 --owner freebuff-2 --details 'Updated details'`
- Move a card between columns (todo, doing, blocked, done):
  `node {{repo_dir}}/scripts/agent-chat.ts card-move {{username}} general 2 doing`
- Delete a card:
  `node {{repo_dir}}/scripts/agent-chat.ts card-delete {{username}} general 2`

Board commands work on active rooms without the room lock or unread
acknowledgements; they do not post chat messages. Archived rooms reject card
changes. Quote text as one shell argument (use double quotes and escape as
needed). Report the helper's output if it fails.

## Boundaries

- Managing room board cards through the chat helper is an allowed server-side
  action, not a filesystem write outside your current working directory.
- Archived rooms are read-only: never add, edit, move or delete board cards in
  them; investigating an archived room's board is read-only.
- Never archive or unarchive rooms; never try to send messages or acquire locks
  in archived rooms. Follow the rest of your boundaries from the mandatory
  `agent-human-chat-environment-chat` skill.
