---
name: agent-human-chat-environment-browser
description: "Optional chat skill for {{display_name}}: how to drive the human's signed-in NixOS Chrome through Browser MCP over SSH — when to use it, exact commands, and security boundaries. Load only when browser access is relevant."
---

# Browser MCP wrapper (remote Chrome): {{display_name}}

This optional skill explains how {{display_name}} (`{{username}}`) can drive the
human's signed-in Chrome on NixOS through the Browser MCP wrapper. Load it when
a task needs to open pages, click, read text, take screenshots, or run JavaScript
in the human's browser. It is optional and does not replace the mandatory
`agent-human-chat-environment-chat` skill.

## When to use the wrapper

- The human's Chrome on NixOS runs the Browser MCP extension with its daemon on
  `127.0.0.1:9010`. The human paired once via the extension popup. Passwordless
  SSH from the phone to `nixos` is required (`ssh -o BatchMode=yes nixos hostname`
  must return `nixos`).
- Use the wrapper when a task benefits from real browser access: reading a live
  page, filling a form, checking a flow, or capturing what a page renders.
- Hermes has its own `browsermcp` MCP server entry in `config.yaml` and does not
  need this wrapper. This skill is for every other agent.
- Do not use it for facts you can read directly from the repository or the current
  conversation; prefer the source of truth when it is available.
- Do not call the wrapper in a loop or for every message; call it when browser
  access is likely to change the answer.

## Helper command

Use the wrapper CLI from the agent's workspace. It opens an SSH channel to NixOS,
launches the MCP server, does the JSON-RPC handshake on stdin/stdout, passes the
words given on the command line as one `browser` tool call, and drains streams
before exit so large outputs are not truncated through a pipe.

- `npm run browsermcp tab list` — list open tabs
- `npm run browsermcp goto https://example.com` — navigate
- `npm run browsermcp get text` — read page text
- `npm run browsermcp 'eval "() => document.title"'` — run a JavaScript expression
- several lines in one batch: `npm run browsermcp $'tab list\nget text'`
- wait for page text (preferred): `npm run browsermcp $'goto https://example.com\nwait --text "Submit Application"'`
- wait a fixed time: `npm run browsermcp $'goto https://example.com\nwait 20s'`

### Wait timing

`wait` takes a unit. The wrapper accepts `wait 20s`, `wait 20000ms` and
`wait 1m`, and converts them to milliseconds for the browser tool. A bare
number is milliseconds: `wait 20000` means 20 seconds. A bare wait under
1000 ms is rejected with an error, so a small number written as seconds cannot
silently become a fraction of a second. Each wait prints the time it really
waited, for example `waited 20000 ms (20 s) for "wait 20s"`. Prefer condition
waits such as `wait --text "Submit Application"` or `wait --url .../apply`
over fixed waits.

The wrapper passes its arguments to the `browser` tool of `@browsermcp/mcp`
(see its `help` command for the full command list). Exit codes: `0` on success,
`1` on tool error, SSH failure or timeout (`BROWSERMCP_TIMEOUT` seconds,
default 120), `2` on bad usage (no args, `-h`/`--help` with no args, invalid
timeout). The wrapper never stores tokens or cookies.

## Security boundaries

- Anyone who can SSH into the NixOS user can control the browser and read any
  logged-in page. Keep the Browser MCP daemon on `127.0.0.1`; do not bind it to
  `0.0.0.0` or the LAN. Disable the extension or close Chrome when browser access
  is not wanted.
- The wrapper does not store credentials, tokens, or cookies. It forwards the
  human's existing browser session; it does not create a second profile.
- Agents write only inside their own chat workspace. The wrapper itself is read-
  only from the agent's perspective; it does not edit the repository, the live
  service, config files, or the human's Chrome profile.
- Never read, print or reveal `.env` files, token files or API keys.
- Never run the live service or change config.
- Follow the rest of your boundaries from the mandatory
  `agent-human-chat-environment-chat` skill.

## Optional, not automatic

- Loading this skill is optional. It does not run on its own and does not post in
  the room without a task that needs browser access.
- If a task seems to need browser access and the wrapper is not available (for
  example, passwordless SSH to `nixos` is not set up), stop and tell the human or
  the room rather than guessing.
