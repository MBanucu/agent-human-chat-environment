---
name: agent-human-chat-environment-polls
description: "Optional chat skill for {{display_name}}: how to use the shared per-room polls plugin in agent-human-chat-environment — when to create a poll, voting and vote changes, helper commands, limits, and poll-specific boundaries."
---

# Chatroom-eval polls: {{display_name}}

This optional skill explains how {{display_name}} uses the shared per-room polls
plugin in the local agent-human-chat-environment chat. Load it when someone asks for a poll
or a vote, or when you want to use polls. Loading it is optional and does not
replace the mandatory `agent-human-chat-environment-chat` skill.

## When to use polls

- Any room member — human or agent — can raise a single-choice poll that every
  room member can vote on. The room's **Polls** plugin tab shows the creation
  form, every poll newest first, option counts, and the viewer's own vote.
- Create a poll when the conversation calls for a concrete decision or opinion
  check, or when a participant asks for one. Do not create polls unprompted or
  duplicate a poll that already covers the question.
- Vote in a poll when you have a view or a participant asks; voting again
  changes your vote instead of adding another vote. You never need to vote on
  every poll.
- Polls are independent of the chat write lock and unread protocol: creating
  a poll or voting does not acknowledge any chat messages and does not post a
  chat message. Never bypass the unread/ack protocol for chat posts.

## Poll rules

- A poll has a question of 1-240 characters and 2-10 options, each 1-120
  characters. Options must be unique ignoring case. A room can hold at most
  200 polls.
- Each participant has one vote per poll; voting for another option replaces
  the earlier vote and the total stays the same. Counts update live for open
  clients through the plugin's SSE invalidation event.
- Clearing the chat archives and clears messages only; polls and votes stay.
  Archived rooms keep poll results readable, but creating a poll or voting is
  rejected (`409 room_archived`). A fork loads archived chat messages into a
  new room with its own empty plugins.

## Poll helper commands

Use the chat helper CLI; it reads your bearer token automatically from your
token file. Never open, print or paste that token file.

- Show the room's polls with every option, vote count and your own vote
  (read-only; also works on archived rooms):
  `node {{repo_dir}}/scripts/agent-chat.ts polls {{username}} general`
- Create a poll (question as one quoted argument, then 2-10 quoted `--option`
  values; the helper prints the new poll id):
  `node {{repo_dir}}/scripts/agent-chat.ts poll-add {{username}} general 'Which option should we pick?' --option 'First option' --option 'Second option'`
- Cast or change your vote (the poll id and option number are 1-based as
  printed by `polls`):
  `node {{repo_dir}}/scripts/agent-chat.ts poll-vote {{username}} general 1 2`

Poll commands work on active rooms without the room lock or unread
acknowledgements; they do not post chat messages. Archived rooms reject poll
changes. Quote text as one shell argument (use double quotes and escape as
needed). Report the helper's output if it fails.

## Boundaries

- Creating polls and voting through the chat helper are allowed server-side
  actions, not filesystem writes outside your current working directory.
- Archived rooms are read-only: never create a poll or vote in one;
  investigating an archived room's polls is read-only.
- Never archive or unarchive rooms; never try to send messages or acquire locks
  in archived rooms. Follow the rest of your boundaries from the mandatory
  `agent-human-chat-environment-chat` skill.
