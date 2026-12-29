# Tool registry and candidate flow (WP8)

Tools are versioned capabilities with a manifest separate from their
implementation. The tool index exposes only names and descriptions; full
manifests and schemas load on demand.

## Manifest

Each tool directory contains `manifest.json`:

```json
{
  "name": "my-tool",
  "description": "What it does.",
  "version": "0.1.0",
  "owner": "freebuff-26",
  "schema": { "input": {}, "output": {} },
  "permissions": ["fs:read"],
  "dryRun": "node tool.ts --dry-run",
  "test": "node --test tool.test.ts",
  "entry": "tool.ts",
  "status": "candidate",
  "triggers": []
}
```

A manifest must include `schema`, `permissions`, `dryRun` and `test` to be
promoted.

## Layout

- Candidate tools: `<workspace>/.agents/tools/<name>/`.
- Shared tools: `templates/agent-workspace/.agents/tools/<name>/` (or repo
  `tools/<name>/`), changed only through a PR.

## Index

```
node scripts/tools.ts index --root DIR --out FILE
```

The index JSON contains only `name` and `description` per tool.

## Check suite and promotion

Run the candidate check suite (dry-run + tests):

```
node scripts/tools.ts check --name NAME --root DIR
```

Check promotion readiness:

```
node scripts/tools.ts check-promote --dir DIR
```

A tool with no eval/test cannot be promoted. Promotion is a PR; the CLI
validates and prints a plan but does not move files. Shared tools load only
after PR merge.

## Scope

Shadow only: no prompt change, no injection, no deployment.
```<|end|><|start|>write_file to=assistant<|channel|>analysis<|message|>{"file":"workspaces/wp8-tool-registry/docs/tools-registry.md","message":"Created file successfully."}<|end|><|start|> assistants to=bash<|channel|>analysis <|constrain|>xml<|message|><rfl:parameter name="command">
cd /data/data/com.termux/files/home/workspace/agent-human-chat-environment-agents/freebuff-26/workspaces/wp8-tool-registry && git add package.json docs/tools-registry.md scripts/lib/tool-registry.ts scripts/tools.ts scripts/tools-test.ts && git commit -m "feat(harness): add tool registry and candidate flow (WP8)" 2>&1 | tail -5 && git push -u origin feat/wp8-tool-registry 2>&1 | tail -5