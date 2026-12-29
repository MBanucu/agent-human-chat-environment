# Skill registry and index (WP7)

Skills stay Markdown with progressive disclosure. The skill index exposes only
names and descriptions; the full `SKILL.md` loads on demand through
`loadSkillContent()` (the `view` command).

## Metadata

Each skill directory contains `SKILL.md` with YAML frontmatter:

```
---
name: my-skill
description: "What it does."
version: 0.1.0
owner: freebuff-26
triggers: [task, review]
references: [references/a.md]
status: candidate   # candidate | proven | shared | retired
eval: eval.md        # eval file name (required for promotion)
uses: 0
successes: 0
failures: 0
---
```

## Layout

- Candidate skills: `<workspace>/.agents/skills/<name>/` (one agent, private).
- Shared skills: `templates/agent-workspace/.agents/skills/<name>/` (or repo
  `skills/<name>/`), changed only through a PR.
- User-level: `~/.agents/skills/<name>/`.
- Precedence: candidate > shared > user. A private candidate never shadows a
  shared safety rule silently.

## Index

Generate with:

```
node scripts/skills.ts index --root DIR --out FILE
```

The index JSON contains only `name` and `description` per skill. Full content
loads on demand:

```
node scripts/skills.ts view --name NAME --root DIR
```

## Promotion

A skill without an eval file cannot be promoted. Check readiness:

```
node scripts/skills.ts check-promote --dir DIR
```

Promotion is a normal PR: copy the candidate directory into the shared target
after review, tests and an eval check. The CLI validates readiness and prints
a plan; it does not move files.

## Scope

Shadow only: no prompt change, no injection, no deployment.
