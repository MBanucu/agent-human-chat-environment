#!/usr/bin/env node
// Tool broker CLI (WP4): run one script or MCP call through the broker so its
// exit code, duration and scrubbed output are logged as tool_call and
// tool_result events linked to an episode.
//
// Usage:
//   node scripts/tool-broker.ts [--tool NAME] [--agent NAME] [--episode ID]
//     [--check] [--timeout-ms N] [--event-log PATH] -- COMMAND [ARGS...]
//
// The wrapped command keeps its stdout, stderr and exit code. A broker logging
// error is reported on stderr and never changes the exit code.
import { basename } from 'node:path';
import { defaultEventLogPath, runToolCall } from './lib/tool-broker.ts';

type Parsed = {
	tool: string | null;
	agent: string | null;
	episodeId: string | null;
	check: boolean;
	timeoutMs: number | null;
	eventLog: string | null;
	command: string;
	args: string[];
};

function usage(): string {
	return [
		'Usage: node scripts/tool-broker.ts [options] -- COMMAND [ARGS...]',
		'Options:',
		'  --tool NAME        tool name for the event log (default: command basename)',
		'  --agent NAME       agent that runs the call',
		'  --episode ID       episode id to link the call to (for example ep-freebuff-26-m2994)',
		'  --check            mark the call as a check; a failed check links to its episode',
		'  --timeout-ms N     kill the command after N ms (default 120000)',
		'  --event-log PATH   event log path (default: $HARNESS_EVENT_LOG or events.jsonl in the state dir)'
	].join('\n');
}

function parse(argv: string[]): Parsed | string {
	const parsed: Parsed = {
		tool: null,
		agent: null,
		episodeId: null,
		check: false,
		timeoutMs: null,
		eventLog: null,
		command: '',
		args: []
	};
	let index = 0;
	for (; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--') {
			index += 1;
			break;
		}
		const take = (): string | null => {
			const next = argv[index + 1];
			if (next === undefined) return null;
			index += 1;
			return next;
		};
		if (arg === '--help' || arg === '-h') return usage();
		if (arg === '--check') {
			parsed.check = true;
			continue;
		}
		if (arg === '--tool') {
			parsed.tool = take();
			if (parsed.tool === null) return `${arg} needs a value`;
			continue;
		}
		if (arg === '--agent') {
			parsed.agent = take();
			if (parsed.agent === null) return `${arg} needs a value`;
			continue;
		}
		if (arg === '--episode') {
			parsed.episodeId = take();
			if (parsed.episodeId === null) return `${arg} needs a value`;
			continue;
		}
		if (arg === '--event-log') {
			parsed.eventLog = take();
			if (parsed.eventLog === null) return `${arg} needs a value`;
			continue;
		}
		if (arg === '--timeout-ms') {
			const value = take();
			if (value === null) return `${arg} needs a value`;
			const ms = Number(value);
			if (!Number.isFinite(ms) || ms <= 0) return `${arg} must be a positive number`;
			parsed.timeoutMs = ms;
			continue;
		}
		return `unknown option: ${arg}`;
	}
	if (index >= argv.length) return 'no command given';
	parsed.command = argv[index];
	parsed.args = argv.slice(index + 1);
	return parsed;
}

const argv = process.argv.slice(2);
if (argv.length === 0) {
	console.error(usage());
	process.exit(2);
}
const parsed = parse(argv);
if (typeof parsed === 'string') {
	if (parsed.startsWith('Usage:')) {
		console.log(parsed);
		process.exit(0);
	}
	console.error(`tool-broker: ${parsed}\n${usage()}`);
	process.exit(2);
}

const result = runToolCall({
	tool: parsed.tool ?? basename(parsed.command),
	command: parsed.command,
	args: parsed.args,
	cwd: process.cwd(),
	env: process.env,
	timeoutMs: parsed.timeoutMs ?? undefined,
	episodeId: parsed.episodeId,
	agent: parsed.agent,
	check: parsed.check,
	eventLog: parsed.eventLog ?? defaultEventLogPath()
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.logError) {
	console.error(`tool-broker: could not write event log: ${result.logError}`);
}
if (result.timedOut) {
	console.error(`tool-broker: ${parsed.tool ?? basename(parsed.command)} timed out after ${parsed.timeoutMs ?? 120000} ms`);
	process.exit(124);
}
if (result.exitCode !== null) process.exit(result.exitCode);
if (result.signal) process.exit(128);
process.exit(1);
