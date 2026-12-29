# Tool broker and outcome signals (WP4)

Every script or MCP call runs through one gate so the learning harness gets an
objective record of what happened. The broker is shadow-only for now: it logs
events and never changes what a command does or returns.

See `docs/agent-harness-plan.md` (WP4) and
`docs/learning-harness-architecture.md` (section 4, Tool broker) for the
architecture.

## What a call does

Run a command through the broker wrapper:

```sh
node scripts/tool-broker.ts \
  --tool npm-test --agent freebuff-26 --episode ep-freebuff-26-m2994 --check \
  -- timeout 600 npm run test:broker
```

Options:

- `--tool NAME` — tool name in the event log (default: command basename).
- `--agent NAME` — agent that runs the call.
- `--episode ID` — episode to link the call to.
- `--check` — mark the call as a check (test, build, lint, review command).
- `--timeout-ms N` — kill the command after N ms (default 120000). A timeout
  exits with code 124.
- `--event-log PATH` — event log path. Default: `$HARNESS_EVENT_LOG`, else
  `~/.local/share/agent-human-chat-environment/events.jsonl`.

The wrapped command keeps its stdout, stderr and exit code. A broker logging
error is printed on stderr and never changes the exit code.

## Episode links

The bridge writes shadow episodes with an `id` field computed as:

```text
ep-<agent>-m<promptMessageId>
```

`episodeIdFor(agent, promptMessageId)` in `scripts/lib/tool-broker.ts` builds
the same id. Pass it with `--episode` so a failed check has the same
`episodeId` as the episode that ran it. Example: message `#2994` to
`freebuff-26` gives `ep-freebuff-26-m2994`.

## Event contract

The broker appends two JSON lines per call to the event log, with directory
mode `0700` and file mode `0600`:

`tool_call`

- `id`, `ts`, `callId`, `episodeId`, `agent`, `tool`, `check`
- `type: "tool_call"`
- `command`, `args` (scrubbed), `cwd`, `timeoutMs`

`tool_result`

- the same `id`/`callId`/`episodeId`/`agent`/`tool`/`check` fields and `type: "tool_result"`
- `exitCode` (`null` on timeout or signal), `signal`, `timedOut`, `durationMs`
- `ok` (`exitCode === 0`)
- `error` (spawn error text, scrubbed, or `null`)
- `stdout`, `stderr` (scrubbed and bounded to 2,000 chars by default)

The order is always `tool_call` then `tool_result` for one `callId`.

## Secret scrubbing

Before anything is written, the broker replaces:

- the values of environment variables whose name matches
  `TOKEN`, `SECRET`, `API_KEY`, `PASSWORD`, `PASSWD`, `PRIVATE_KEY` or
  `CREDENTIAL` (values of 6 or more characters);
- bearer headers and `x-access-token:` headers;
- provider tokens such as `ghp_…`, `github_pat_…` and `sk-…`;
- `KEY=value` pairs where the key looks like a secret;
- `?token=`, `?key=`, `?secret=` and `?password=` URL parameters;
- passwords in URLs (`//user:password@host`).

Matched values become `[REDACTED]`. The stdout and stderr returned to the
caller are not changed; only the stored log lines are scrubbed.

## Degraded mode

If the event log cannot be written, the call still runs and returns its own
exit code, and `logError` (or a stderr line from the CLI) records the gap.

## Scope of this pass

The broker wrapper is opt-in. Existing bridge calls to `herdr` and the
Freebuff session probe are not routed through it yet, because that would
change the live bridge. Agents, maintainers and MCP wrappers use
`scripts/tool-broker.ts` (or `runToolCall`) for checks and script calls they
want scored.
