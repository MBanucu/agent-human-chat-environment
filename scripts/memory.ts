#!/usr/bin/env node
// Read-only memory helper for Hermes memory layers.
// Usage (Node >= 22.18 runs TypeScript directly through type stripping):
//   node scripts/memory.ts recall <query> [--limit N] [--since ISO] [--until ISO]
//   node scripts/memory.ts status
//   node scripts/memory.ts core
//   node scripts/memory.ts topics
//   node scripts/memory.ts topic <name>
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { argv, env, stderr, exit } from 'node:process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const SCRIPT_DIR = dirname(import.meta.filename!);
const BRIDGE = join(SCRIPT_DIR, 'lib/memory_bridge.py');
const PYTHON = '/data/data/com.termux/files/usr/lib/hermes-agent/venv/bin/python3';

function expandHome(path: string): string {
	const home = homedir();
	if (path.startsWith('~/') || path === '~') {
		return path.replace(/^~/, home);
	}
	return path;
}

function memoryDir(): string {
	const homeMemory = join(homedir(), 'hermes-memory');
	if (existsSync(homeMemory)) {
		return homeMemory;
	}
	return join(expandHome(env.HERMES_HOME ?? '~/hermes-trial/home'), 'memories');
}

function usage(): void {
	const lines = [
		'Usage:',
		'  memory.ts recall <query> [--limit N] [--since ISO] [--until ISO]',
		'  memory.ts status',
		'  memory.ts core',
		'  memory.ts topics',
		'  memory.ts topic <name>',
		'',
		'Environment:',
		'  HERMES_HOME  defaults to ~/hermes-trial/home'
	];
	stderr.write(lines.join('\n') + '\n');
}

type FlagValue = string | boolean;

function parseArgs(): { command: string; query: string; flags: Record<string, FlagValue> } {
	const args = argv.slice(2);
	if (args.length === 0) {
		usage();
		throw new Error('missing command');
	}

	const command = args[0]!;
	const flags: Record<string, FlagValue> = {};
	const allowedFlags = new Set<string>(['limit', 'since', 'until']);
	const positional: string[] = [];
	const maxPositional = command === 'recall' || command === 'topic' ? 1 : 0;

	for (let i = 1; i < args.length; i++) {
		const arg = args[i]!;
		if (arg.startsWith('--')) {
			if (command !== 'recall') {
				const flagName = arg.slice(2).split('=')[0] ?? '';
				stderr.write(`error: unknown flag --${flagName}\n`);
				exit(2);
			}
			const eqIndex = arg.indexOf('=');
			if (eqIndex > 0) {
				const key = arg.slice(2, eqIndex);
				const value = arg.slice(eqIndex + 1);
				if (!allowedFlags.has(key)) {
					stderr.write(`error: unknown flag --${key}\n`);
					exit(2);
				}
				if (value === '') {
					stderr.write(`error: --${key} requires a value\n`);
					exit(2);
				}
				if (flags[key] !== undefined) {
					stderr.write(`error: --${key} specified more than once\n`);
					exit(2);
				}
				flags[key] = value;
			} else {
				const key = arg.slice(2);
				if (!allowedFlags.has(key)) {
					stderr.write(`error: unknown flag --${key}\n`);
					exit(2);
				}
				if (flags[key] !== undefined) {
					stderr.write(`error: --${key} specified more than once\n`);
					exit(2);
				}
				if (i + 1 < args.length && !args[i + 1]!.startsWith('--')) {
					const next = args[++i]!;
					if (next === '') {
						stderr.write(`error: --${key} requires a value\n`);
						exit(2);
					}
					flags[key] = next;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positional.push(arg);
		}
	}

	if (positional.length > maxPositional) {
		const cmdName = command === 'recall' ? 'query' : 'argument';
		stderr.write(`error: ${command} takes at most ${maxPositional} ${cmdName}${maxPositional === 1 ? '' : 's'}; got ${positional.length}\n`);
		exit(2);
	}

	return { command, query: positional.join(' '), flags };
}

function runPython(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	return new Promise((resolve) => {
		const child = spawn(PYTHON, [BRIDGE, ...args], {
			env: { ...env, HERMES_HOME: env.HERMES_HOME ?? '~/hermes-trial/home' },
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let stdout = '';
		let stderrOutput = '';

		child.stdout.on('data', (data: Buffer) => {
			stdout += data.toString('utf8');
		});

		child.stderr.on('data', (data: Buffer) => {
			stderrOutput += data.toString('utf8');
		});

		child.on('error', (err: Error) => {
			stderr.write(`error starting python: ${err.message}\n`);
			resolve({ stdout: '', stderr: err.message, exitCode: 1 });
		});

		child.on('close', (code: number | undefined) => {
			resolve({ stdout, stderr: stderrOutput, exitCode: code ?? 1 });
		});
	});
}

async function handleRecall(query: string, flags: Record<string, FlagValue>): Promise<void> {
	const limit = Number(flags.limit ?? 10);
	const since = flags.since as string | undefined;
	const until = flags.until as string | undefined;
	const limitFlagSpecified = 'limit' in flags;
	const sinceFlagSpecified = 'since' in flags;
	const untilFlagSpecified = 'until' in flags;

	if (limitFlagSpecified) {
		if (flags.limit === true) {
			stderr.write('error: --limit requires a value\n');
			exit(2);
		}
		if (isNaN(limit) || limit < 1 || limit > 100) {
			stderr.write('error: --limit must be an integer between 1 and 100\n');
			exit(2);
		}
	}

	if (sinceFlagSpecified) {
		if (flags.since === true) {
			stderr.write('error: --since requires a value\n');
			exit(2);
		}
		if (since !== undefined && since !== '' && isNaN(Date.parse(since))) {
			stderr.write('error: --since must be a valid ISO 8601 date\n');
			exit(2);
		}
	}

	if (untilFlagSpecified) {
		if (flags.until === true) {
			stderr.write('error: --until requires a value\n');
			exit(2);
		}
		if (until !== undefined && until !== '' && isNaN(Date.parse(until))) {
			stderr.write('error: --until must be a valid ISO 8601 date\n');
			exit(2);
		}
	}

	if (since && until && Date.parse(since) > Date.parse(until)) {
		stderr.write('error: --since must be before --until\n');
		exit(2);
	}

	const args = ['recall', query];
	if (limitFlagSpecified) args.push(`--limit=${limit}`);
	if (sinceFlagSpecified && since) args.push(`--since=${since}`);
	if (untilFlagSpecified && until) args.push(`--until=${until}`);

	const result = await runPython(args);
	if (result.exitCode !== 0) {
		if (result.stderr) {
			stderr.write(result.stderr);
		} else {
			stderr.write(result.stdout);
		}
		exit(result.exitCode);
	}
	process.stdout.write(result.stdout);
}

async function handleStatus(): Promise<void> {
	const result = await runPython(['status']);
	if (result.exitCode !== 0) {
		if (result.stderr) {
			stderr.write(result.stderr);
		} else {
			stderr.write(result.stdout);
		}
		exit(1);
	}
	process.stdout.write(result.stdout);
}

async function handleCore(): Promise<void> {
	const memDir = memoryDir();
	const memoryPath = join(memDir, 'MEMORY.md');
	const userPath = join(memDir, 'USER.md');

	try {
		const memory = readFileSync(memoryPath, 'utf8');
		process.stdout.write(memory);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		stderr.write(`error reading MEMORY.md: ${message}\n`);
		exit(1);
	}

	process.stdout.write('\n');

	try {
		const user = readFileSync(userPath, 'utf8');
		process.stdout.write(user);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		stderr.write(`error reading USER.md: ${message}\n`);
		exit(1);
	}
}

async function handleTopics(): Promise<void> {
	const memDir = memoryDir();
	const indexPath = join(memDir, 'topics', 'INDEX.md');

	try {
		const index = readFileSync(indexPath, 'utf8');
		process.stdout.write(index);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		stderr.write(`error reading topics INDEX.md: ${message}\n`);
		exit(1);
	}
}

async function handleTopic(name: string): Promise<void> {
	if (name.includes('/') || name.includes('\\') || name.includes('..')) {
		stderr.write('error: topic name must not contain path separators or ".."\n');
		exit(2);
	}

	const memDir = memoryDir();
	const topicName = name.endsWith('.md') ? name.slice(0, -3) : name;
	const topicPath = join(memDir, 'topics', `${topicName}.md`);

	try {
		const topic = readFileSync(topicPath, 'utf8');
		process.stdout.write(topic);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (message.includes('ENOENT')) {
			stderr.write(`error: topic not found: ${name}\n`);
		} else {
			stderr.write(`error reading topic ${name}: ${message}\n`);
		}
		exit(1);
	}
}

try {
	const { command, query, flags } = parseArgs();

	if (command === 'recall') {
		if (query === '') {
			stderr.write('error: recall requires a query argument\n');
			usage();
			exit(2);
		}
		await handleRecall(query, flags);
	} else if (command === 'status') {
		await handleStatus();
	} else if (command === 'core') {
		await handleCore();
	} else if (command === 'topics') {
		await handleTopics();
	} else if (command === 'topic') {
		if (query === '') {
			stderr.write('error: topic requires a name argument\n');
			usage();
			exit(2);
		}
		await handleTopic(query);
	} else {
		stderr.write(`error: unknown command ${command}\n`);
		usage();
		exit(2);
	}
} catch (error) {
	stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
	exit(2);
}
