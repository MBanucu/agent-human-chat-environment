#!/usr/bin/env node
// CLI for the skill registry (WP7).
// Usage:
//   node scripts/skills.ts scan [--root DIR]...
//   node scripts/skills.ts index [--root DIR]... [--out FILE]
//   node scripts/skills.ts list [--index FILE]
//   node scripts/skills.ts view --name NAME [--root DIR]...
//   node scripts/skills.ts check-promote --dir DIR
//   node scripts/skills.ts candidate --root DIR --name NAME --description TEXT
import { argv, exit, stderr, stdout } from 'node:process';
import {
	buildSkillIndex,
	createCandidateSkill,
	defaultSkillIndexPath,
	discoverSkills,
	findSkill,
	loadSkillContent,
	parseSkillMetadata,
	planPromotion,
	promotionReadiness,
	readSkillIndex,
	writeSkillIndex,
} from './lib/skill-registry.ts';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

class UsageError extends Error {}

function parseArgs(args: string[]): { command: string; flags: Record<string, string | boolean>; positionals: string[] } {
	if (args.length === 0) throw new UsageError('missing command');
	const command = args[0]!;
	const flags: Record<string, string | boolean> = {};
	const positionals: string[] = [];
	let i = 1;
	while (i < args.length) {
		const arg = args[i]!;
		if (!arg.startsWith('--')) {
			positionals.push(arg);
			i += 1;
			continue;
		}
		const eq = arg.indexOf('=');
		const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
		if (eq >= 0) {
			flags[name] = arg.slice(eq + 1);
			i += 1;
			continue;
		}
		const next = args[i + 1];
		if (next !== undefined && !next.startsWith('--')) {
			flags[name] = next;
			i += 2;
		} else {
			flags[name] = true;
			i += 1;
		}
	}
	return { command, flags, positionals };
}

function printUsage(stream: typeof stdout | typeof stderr): void {
	const lines = [
		'Usage:',
		'  skills.ts scan [--root DIR]',
		'  skills.ts index [--root DIR] [--out FILE]',
		'  skills.ts list [--index FILE]',
		'  skills.ts view --name NAME [--root DIR]',
		'  skills.ts check-promote --dir DIR',
		'  skills.ts candidate --root DIR --name NAME --description TEXT',
		'',
		'Index contains names and descriptions only; full SKILL.md loads on demand via view.'
	];
	stream.write(lines.join('\n') + '\n');
}

function main(): void {
	let parsed: ReturnType<typeof parseArgs>;
	try {
		parsed = parseArgs(argv.slice(2));
	} catch (error) {
		stderr.write(`${(error as Error).message}\n`);
		printUsage(stderr);
		exit(2);
	}
	const { command, flags } = parsed;
	if (command === 'help' || command === '--help' || command === '-h') {
		printUsage(stdout);
		return;
	}

	const root = typeof flags.root === 'string' ? flags.root : process.cwd();
	const roots = [root];

	try {
		if (command === 'scan') {
			const skills = discoverSkills(roots);
			const out = skills.map((s) => ({
				name: s.name,
				description: s.description,
				status: s.status,
				version: s.version,
				eval: s.eval
			}));
			stdout.write(JSON.stringify(out, null, 2) + '\n');
			return;
		}
		if (command === 'index') {
			const skills = discoverSkills(roots);
			const index = buildSkillIndex(skills);
			const outPath = typeof flags.out === 'string' ? flags.out : defaultSkillIndexPath();
			writeSkillIndex(outPath, index);
			stdout.write(JSON.stringify({ out: outPath, count: index.skills.length }, null, 2) + '\n');
			return;
		}
		if (command === 'list') {
			const indexPath = typeof flags.index === 'string' ? flags.index : defaultSkillIndexPath();
			const index = readSkillIndex(indexPath);
			if (!index) {
				// fall back to scanning cwd
				const skills = discoverSkills(roots);
				const fallback = buildSkillIndex(skills);
				for (const entry of fallback.skills) {
					stdout.write(`${entry.name}: ${entry.description}\n`);
				}
				return;
			}
			for (const entry of index.skills) {
				stdout.write(`${entry.name}: ${entry.description}\n`);
			}
			return;
		}
		if (command === 'view') {
			const name = typeof flags.name === 'string' ? flags.name : '';
			if (name === '') throw new UsageError('--name is required');
			const skills = discoverSkills(roots);
			const skill = findSkill(skills, name);
			if (!skill) throw new Error(`skill not found: ${name}`);
			stdout.write(loadSkillContent(skill));
			return;
		}
		if (command === 'check-promote') {
			const dir = typeof flags.dir === 'string' ? flags.dir : '';
			if (dir === '') throw new UsageError('--dir is required');
			const skillDir = dir.endsWith('SKILL.md') ? dirname(dir) : dir;
			const skillFile = join(skillDir, 'SKILL.md');
			if (!existsSync(skillFile)) throw new Error(`SKILL.md not found in ${skillDir}`);
			const content = readFileSync(skillFile, 'utf8');
			const skill = parseSkillMetadata(content, skillDir);
			const readiness = promotionReadiness(skill);
			const plan = planPromotion(skill, '');
			stdout.write(JSON.stringify({ ready: readiness.ready, missing: readiness.missing, plan }, null, 2) + '\n');
			if (!readiness.ready) exit(1);
			return;
		}
		if (command === 'candidate') {
			const name = typeof flags.name === 'string' ? flags.name : '';
			const description = typeof flags.description === 'string' ? flags.description : '';
			if (name === '') throw new UsageError('--name is required');
			const dir = createCandidateSkill(root, name, description);
			stdout.write(JSON.stringify(dir, null, 2) + '\n');
			return;
		}
		throw new UsageError(`unknown command: ${command}`);
	} catch (error) {
		stderr.write(`${(error as Error).message}\n`);
		exit(1);
	}
}

main();
