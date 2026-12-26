# Agent instructions

This file is a routing file for coding agents in every worktree of this
repository.

## Mandatory skill

Loading the project `clean-code` skill is mandatory before planning or changing
code. Load it with the `skill` tool call:

```json
{"name":"clean-code"}
```

Fallback: if the skill tool cannot load it, read
`.agents/skills/clean-code/SKILL.md` directly before editing. If neither works,
stop before changing code.

## Boundaries

- Work only in the current branch and worktree.
- Never touch live chat services, the live DB, herdr, or credential/token files.
- Keep edits limited to the issue's scope.

## Verification

Code changes require `npm run verify`. Report the real command outcome; do not
assume it passed.

## Browser access (agent CLI)

`npm run browsermcp` drives the human's signed-in NixOS Chrome through Browser
MCP over SSH (see `README.md` § Browser MCP wrapper). Hermes has its own
`browsermcp` entry in `config.yaml`; other agents use the wrapper. Requires
passwordless SSH to `nixos` and the Browser MCP extension paired on the human's
Chrome. Do not bind the Browser MCP daemon to `0.0.0.0` or the LAN.
