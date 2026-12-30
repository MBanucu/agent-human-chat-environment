#!/usr/bin/env node
// CLI wrapper for the Browser MCP server running on a remote machine (the NixOS host with Chrome).
// It starts the server over SSH, does the MCP handshake on stdin/stdout, and runs one browser command.
// Usage (Node >= 22.18 runs TypeScript directly through type stripping):
//   node scripts/browsermcp.ts tab list
//   node scripts/browsermcp.ts "goto https://example.com"
//   node scripts/browsermcp.ts $'tab list\nget text'
//   node scripts/browsermcp.ts --name freebuff-27 tab list
// Environment:
//   BROWSERMCP_HOST      ssh destination of the machine that runs Chrome (default: nixos)
//   BROWSERMCP_TIMEOUT   timeout in seconds (default: 120)
//   BROWSERMCP_AGENT     MCP client name; Chrome names the tab group after it
import { spawn } from 'node:child_process';

const host = process.env.BROWSERMCP_HOST ?? 'nixos';
const timeoutSeconds = Number(process.env.BROWSERMCP_TIMEOUT ?? '120');

// Chrome and the Browser MCP extension group the tabs opened by a client under
// the MCP client name from the initialize request. Use the calling agent's name
// so each agent gets its own named group instead of one shared group.
const DEFAULT_CLIENT_NAME = 'agent-human-chat-environment';
const AGENTS_DIR_NAME = 'agent-human-chat-environment-agents';
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,30}$/;

function normalizeClientName(value: string | undefined): string | null {
	const name = (value ?? '').trim();
	if (!name) return null;
	return name.slice(0, 60);
}

// An agent runs the wrapper from its own workspace below the agents directory,
// for example .../agent-human-chat-environment-agents/freebuff-27.
function clientNameFromWorkspace(cwd: string): string | null {
	const parts = cwd.split(/[\\/]+/).filter(Boolean);
	const index = parts.lastIndexOf(AGENTS_DIR_NAME);
	if (index < 0) return null;
	const name = parts[index + 1] ?? '';
	return AGENT_NAME_PATTERN.test(name) ? name : null;
}

function resolveClientName(
	explicitName: string | null,
	env: NodeJS.ProcessEnv,
	cwd: string
): string {
	return (
		normalizeClientName(explicitName ?? undefined) ??
		normalizeClientName(env.BROWSERMCP_AGENT) ??
		clientNameFromWorkspace(cwd) ??
		DEFAULT_CLIENT_NAME
	);
}

function usage(): void {
	const lines = [
		'Usage:',
		'  browsermcp.ts <command>            run one Browser MCP command line',
		'  browsermcp.ts <command1>\\n<command2>   run several lines in one batch',
		'  browsermcp.ts --name <agent> <command>   set the MCP client name (default: workspace agent name)',
		'',
		'Examples:',
		'  browsermcp.ts tab list',
		'  browsermcp.ts goto https://example.com',
		'  browsermcp.ts get text',
		'  browsermcp.ts wait --text "Submit Application"   wait until text appears (preferred)',
		'  browsermcp.ts wait 20s                            wait 20 seconds (unit required)',
		'',
		'Wait timing:',
		'  wait takes a unit. Accepted forms: "wait 20s", "wait 20000ms", "wait 1m".',
		'  A bare number is milliseconds: "wait 20000" is 20 seconds.',
		'  A bare wait under 1000 ms is rejected; write the unit instead ("wait 20s").',
		'  Prefer condition waits ("wait --text ...", "wait --url ...") over fixed times.',
		'',
		'Commands are passed to the `browser` tool of @browsermcp/mcp (see its help command for the full list).',
		`The server runs on BROWSERMCP_HOST (default: ${host}) over SSH.`
	];
	console.error(lines.join('\n'));
}

type ParsedBatch = {
	commands: string;
	waits: { original: string; ms: number }[];
};

// Reads a wait line with a time value and, when needed, converts it to the milliseconds the browser tool expects.
// Returns null for lines that are not a plain time wait (for example `wait --text "..."` or `wait <target>`).
function parseWaitLine(line: string): { ms: number } | { error: string } | null {
	const match = /^wait\s+(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i.exec(line);
	if (!match) return null;
	const value = Number(match[1]);
	const unit = match[2]?.toLowerCase();
	if (unit === undefined && value < 1000) {
		return {
			error:
				`browsermcp: "${line}" would wait ${value} ms, because wait takes milliseconds. ` +
				`Use "wait ${value}s" for ${value} seconds, or wait --text "<text>" to wait for the page.`
		};
	}
	let ms: number;
	if (unit === 'm') ms = value * 60_000;
	else if (unit === 's') ms = value * 1000;
	else ms = value;
	return { ms: Math.round(ms) };
}

function parseBatch(raw: string): ParsedBatch | { error: string } {
	const lines = raw.split('\n');
	const waits: { original: string; ms: number }[] = [];
	const out: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		const parsed = parseWaitLine(trimmed);
		if (parsed && 'error' in parsed) return { error: parsed.error };
		if (parsed) {
			waits.push({ original: trimmed, ms: parsed.ms });
			out.push(`wait ${parsed.ms}`);
		} else {
			out.push(line);
		}
	}
	return { commands: out.join('\n'), waits };
}

function formatWait(ms: number): string {
	if (ms >= 1000 && ms % 1000 === 0) return `${ms} ms (${ms / 1000} s)`;
	if (ms >= 1000) return `${ms} ms (${(ms / 1000).toFixed(2).replace(/\.?0+$/, '')} s)`;
	return `${ms} ms`;
}

const rawArgs = process.argv.slice(2);
let explicitClientName: string | null = null;
let args = rawArgs;
if (rawArgs[0] === '--name') {
	const value = rawArgs[1]?.trim() ?? '';
	if (!value || value.startsWith('-')) {
		console.error('browsermcp: --name needs an agent name, for example --name freebuff-27');
		process.exit(2);
	}
	explicitClientName = value;
	args = rawArgs.slice(2);
}
const clientName = resolveClientName(explicitClientName, process.env, process.cwd());
if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
	usage();
	process.exit(args.length === 0 ? 2 : 0);
}
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
	console.error(`BROWSERMCP_TIMEOUT must be a positive number of seconds, got: ${process.env.BROWSERMCP_TIMEOUT}`);
	process.exit(2);
}

const joined = args.join(' ');
const batch = parseBatch(joined);
if ('error' in batch) {
	console.error(batch.error);
	process.exit(2);
}
const commands = batch.commands;
const waitNotes = batch.waits.map((wait) => `waited ${formatWait(wait.ms)} for "${wait.original}"`);
const sshArgs = [
	'-o',
	'BatchMode=yes',
	'-o',
	'ConnectTimeout=10',
	host,
	'npx',
	'--yes',
	'@browsermcp/mcp@latest'
];

type McpMessage = {
	id?: number | string;
	result?: {
		content?: { type?: string; text?: string }[];
		isError?: boolean;
	};
	error?: { code?: number; message?: string; data?: unknown };
};

type ToolText = { text: string; isError: boolean };

const child = spawn('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
let stdoutBuffer = '';
let stderrBuffer = '';
let settled = false;
const pending = new Map<number, (message: McpMessage) => void>();

function finish(code: number, output: ToolText | string | null): void {
	if (settled) return;
	settled = true;
	clearTimeout(timer);
	// Let stdout/stderr drain before Node exits; an immediate process.exit() can cut large replies on a pipe.
	process.exitCode = code;
	child.stdin.end();
	child.kill();
	if (typeof output === 'string') {
		if (output) console.log(output);
	} else if (output) {
		const log = output.isError ? console.error : console.log;
		if (output.text) log(output.text);
	}
	if (code !== 0 && stderrBuffer.trim()) console.error(stderrBuffer.trim());
}

const timer = setTimeout(() => {
	finish(1, `browsermcp: no answer from ${host} within ${timeoutSeconds}s (still waiting for the browser or the SSH command)`);
}, timeoutSeconds * 1000);

child.on('error', (error) => finish(1, `browsermcp: could not start ssh: ${error.message}`));
child.on('exit', () => {
	if (!settled) {
		finish(
			1,
			`browsermcp: the Browser MCP server on ${host} ended before answering${stderrBuffer.trim() ? `\n${stderrBuffer.trim()}` : ''}`
		);
	}
});
child.stderr.on('data', (chunk: Buffer) => {
	stderrBuffer = (stderrBuffer + chunk.toString()).slice(-4000);
});
child.stdin.on('error', () => {
	// The ssh process may close stdin early; the exit handler reports the failure.
});
child.stdout.on('data', (chunk: Buffer) => {
	stdoutBuffer += chunk.toString();
	let newline = stdoutBuffer.indexOf('\n');
	while (newline >= 0) {
		const line = stdoutBuffer.slice(0, newline).trim();
		stdoutBuffer = stdoutBuffer.slice(newline + 1);
		newline = stdoutBuffer.indexOf('\n');
		if (!line) continue;
		let message: McpMessage;
		try {
			message = JSON.parse(line) as McpMessage;
		} catch {
			// Not a protocol line (for example a banner from npx); keep it out of the way.
			stderrBuffer = `${stderrBuffer}${line}\n`.slice(-4000);
			continue;
		}
		if (typeof message.id === 'number') {
			const resolve = pending.get(message.id);
			if (resolve) {
				pending.delete(message.id);
				resolve(message);
			}
		}
	}
});

function send(message: unknown): void {
	child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(id: number, method: string, params: unknown): Promise<McpMessage> {
	return new Promise((resolve) => {
		pending.set(id, resolve);
		send({ jsonrpc: '2.0', id, method, params });
	});
}

async function main(): Promise<void> {
	const init = await request(1, 'initialize', {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: clientName, version: '0.1.0' }
	});
	if (init.error) {
		finish(1, `browsermcp: initialize failed: ${init.error.message ?? JSON.stringify(init.error)}`);
		return;
	}
	send({ jsonrpc: '2.0', method: 'notifications/initialized' });
	const call = await request(2, 'tools/call', { name: 'browser', arguments: { commands } });
	if (call.error) {
		finish(1, `browsermcp: tool call failed: ${call.error.message ?? JSON.stringify(call.error)}`);
		return;
	}
	const text = (call.result?.content ?? [])
		.filter((part) => part.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text ?? '')
		.join('\n');
	const withWaits = waitNotes.length ? `${text}${text ? '\n' : ''}${waitNotes.join('\n')}` : text;
	finish(call.result?.isError ? 1 : 0, { text: withWaits, isError: Boolean(call.result?.isError) });
}

main().catch((error: unknown) => {
	finish(1, `browsermcp: ${error instanceof Error ? error.message : String(error)}`);
});
