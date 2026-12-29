#!/usr/bin/env node
// CLI for the tool registry (WP8).
import { argv, exit, stderr, stdout } from 'node:process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	buildToolIndex,
	checkTool,
	createCandidateTool,
	defaultToolIndexPath,
	discoverTools,
	findTool,
	loadManifest,
	parseToolManifest,
	planPromotion,
	promotionReadiness,
	readToolIndex,
	writeToolIndex
} from './lib/tool-registry.ts';

class UsageError extends Error {}

function parseArgs(args: string[]): { command: string; flags: Record<string, string | boolean> } {
	if (args.length === 0) throw new UsageError('missing command');
	const command = args[0]!;
	const flags: Record<string, string | boolean> = {};
	let i = 1;
	while (i < args.length) {
		const arg = args[i]!;
		if (!arg.startsWith('--')) {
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
	return { command, flags };
}

function printUsage(stream: typeof stdout | typeof stderr): void {
	const lines = [
		'Usage:',
		'  tools.ts scan [--root DIR]',
		'  tools.ts index [--root DIR] [--out FILE]',
		'  tools.ts list [--index FILE]',
		'  tools.ts view --name NAME [--root DIR]',
		'  tools.ts check --name NAME [--root DIR] | --dir DIR',
		'  tools.ts check-promote --dir DIR',
		'  tools.ts candidate --root DIR --name NAME --description TEXT'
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
	const root = typeof flags.root === 'string' ? flags.root : process.cwd();
	const roots = [root];

	try {
		if (command === 'help' || command === '--help' || command === '-h') {
			printUsage(stdout);
			return;
		}
		if (command === 'scan') {
			const tools = discoverTools(roots);
			const out = tools.map((t) => ({
				name: t.name,
				description: t.description,
				status: t.status,
				version: t.version,
				permissions: t.permissions,
				hasDryRun: t.dryRun !== '',
				hasTest: t.test !== ''
			}));
			stdout.write(JSON.stringify(out, null, 2) + '\n');
			return;
		}
		if (command === 'index') {
			const tools = discoverTools(roots);
			const index = buildToolIndex(tools);
			const outPath = typeof flags.out === 'string' ? flags.out : defaultToolIndexPath();
			writeToolIndex(outPath, index);
			stdout.write(JSON.stringify({ out: outPath, count: index.tools.length }, null, 2) + '\n');
			return;
		}
		if (command === 'list') {
			const indexPath = typeof flags.index === 'string' ? flags.index : defaultToolIndexPath();
			const index = readToolIndex(indexPath);
			if (!index) {
				const tools = discoverTools(roots);
				const fallback = buildToolIndex(tools);
				for (const entry of fallback.tools) stdout.write(`${entry.name}: ${entry.description}\n`);
				return;
			}
			for (const entry of index.tools) stdout.write(`${entry.name}: ${entry.description}\n`);
			return;
		}
		if (command === 'view') {
			const name = typeof flags.name === 'string' ? flags.name : '';
			if (name === '') throw new UsageError('--name is required');
			const tools = discoverTools(roots);
			const tool = findTool(tools, name);
			if (!tool) throw new Error(`tool not found: ${name}`);
			stdout.write(loadManifest(tool));
			return;
		}
		if (command === 'check') {
			let tool;
			if (typeof flags.dir === 'string') {
				const skillDir = flags.dir.endsWith('manifest.json') ? dirname(flags.dir) : flags.dir;
				const mf = join(skillDir, 'manifest.json');
				if (!existsSync(mf)) throw new Error(`manifest not found in ${skillDir}`);
				const content = readFileSync(mf, 'utf8');
				tool = parseToolManifest(content, skillDir);
			} else {
				const name = typeof flags.name === 'string' ? flags.name : '';
				if (name === '') throw new UsageError('--name or --dir is required');
				const tools = discoverTools(roots);
				tool = findTool(tools, name);
				if (!tool) throw new Error(`tool not found: ${name}`);
			}
			const result = checkTool(tool);
			stdout.write(JSON.stringify(result, null, 2) + '\n');
			if (!result.ok) exit(1);
			return;
		}
		if (command === 'check-promote') {
			const dir = typeof flags.dir === 'string' ? flags.dir : '';
			if (dir === '') throw new UsageError('--dir is required');
			const skillDir = dir.endsWith('manifest.json') ? dirname(dir) : dir;
			const mf = join(skillDir, 'manifest.json');
			if (!existsSync(mf)) throw new Error(`manifest not found in ${skillDir}`);
			const content = readFileSync(mf, 'utf8');
			const tool = parseToolManifest(content, skillDir);
			const readiness = promotionReadiness(tool);
			const plan = planPromotion(tool, '');
			stdout.write(JSON.stringify({ ready: readiness.ready, missing: readiness.missing, plan }, null, 2) + '\n');
			if (!readiness.ready) exit(1);
			return;
		}
		if (command === 'candidate') {
			const name = typeof flags.name === 'string' ? flags.name : '';
			const description = typeof flags.description === 'string' ? flags.description : '';
			if (name === '') throw new UsageError('--name is required');
			const created = createCandidateTool(root, name, description);
			stdout.write(JSON.stringify(created, null, 2) + '\n');
			return;
		}
		throw new UsageError(`unknown command: ${command}`);
	} catch (error) {
		stderr.write(`${(error as Error).message}\n`);
		exit(1);
	}
}

main();
