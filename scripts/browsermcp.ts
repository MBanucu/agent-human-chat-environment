#!/usr/bin/env node
// CLI wrapper for the Browser MCP server running on a remote machine (the NixOS host with Chrome).
// It starts the server over SSH, does the MCP handshake on stdin/stdout, and runs one browser command.
// Usage (Node >= 22.18 runs TypeScript directly through type stripping):
//   node scripts/browsermcp.ts tab list
//   node scripts/browsermcp.ts "goto https://example.com"
//   node scripts/browsermcp.ts $'tab list\nget text'
//   node scripts/browsermcp.ts --name freebuff-27 tab list
// One tab per agent: the wrapper remembers the tab an agent opened and selects it at the start of
// each later call, so `goto` navigates that tab instead of opening a second one. The Browser MCP
// server only keeps tab ownership inside one MCP connection; this wrapper starts a new connection
// per call, so it keeps the tab id itself.
// Environment:
//   BROWSERMCP_HOST       ssh destination of the machine that runs Chrome (default: nixos)
//   BROWSERMCP_TIMEOUT    timeout in seconds (default: 120)
//   BROWSERMCP_AGENT      MCP client name; Chrome names the tab group after it
//   BROWSERMCP_STATE_DIR  where an agent's tab id is kept (default: $XDG_STATE_HOME/browsermcp or ~/.local/state/browsermcp)
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

function stateDirectory(): string {
	const explicit = process.env.BROWSERMCP_STATE_DIR?.trim();
	if (explicit) return explicit;
	const xdg = process.env.XDG_STATE_HOME?.trim();
	if (xdg) return join(xdg, 'browsermcp');
	return join(process.env.HOME ?? homedir(), '.local', 'state', 'browsermcp');
}

function tabStatePath(name: string): string {
	return join(stateDirectory(), `${name.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function readSavedTab(name: string): number | null {
	try {
		const value = JSON.parse(readFileSync(tabStatePath(name), 'utf8')) as { tabId?: unknown };
		return typeof value.tabId === 'number' && Number.isInteger(value.tabId) && value.tabId > 0
			? value.tabId
			: null;
	} catch {
		return null;
	}
}

// State is a convenience for keeping one tab. Never fail a browser call because the state cannot be written.
function saveTab(name: string, tabId: number): void {
	try {
		mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 });
		writeFileSync(tabStatePath(name), `${JSON.stringify({ tabId })}\n`);
	} catch {
		// ignore
	}
}

function clearSavedTab(name: string): void {
	try {
		rmSync(tabStatePath(name), { force: true });
	} catch {
		// ignore
	}
}

type BatchIntent = {
	gotoCount: number;
	tabNewCount: number;
	tabSelectCount: number;
};

// Counts the commands that can open or change the agent's tab.
function analyzeBatch(commands: string): BatchIntent {
	const intent: BatchIntent = { gotoCount: 0, tabNewCount: 0, tabSelectCount: 0 };
	for (const raw of commands.split('\n')) {
		const line = raw.trim();
		if (/^goto(\s|$)/.test(line)) intent.gotoCount++;
		else if (/^tab\s+new(\s|$)/.test(line)) intent.tabNewCount++;
		else if (/^tab\s+select\s+\d+(\s|$)/.test(line)) intent.tabSelectCount++;
	}
	return intent;
}

// A tab list line looks like `* 123 "Title" — url (yours, active)`; `*` marks the session's tab.
// The tool output puts a `✓ tab list` line first and indents the tab lines.
function tabIdFromListLine(line: string): number | null {
	const match = /^\s*(?:\*\s+)?(\d+)\b/.exec(line);
	return match ? Number(match[1]) : null;
}

function currentTabIdFromList(text: string): number | null {
	for (const line of text.split('\n')) {
		const match = /^\s*\*\s+(\d+)\b/.exec(line);
		if (match) return Number(match[1]);
	}
	return null;
}

function listedTabIds(text: string): Set<number> {
	const ids = new Set<number>();
	for (const line of text.split('\n')) {
		const id = tabIdFromListLine(line);
		if (id !== null) ids.add(id);
	}
	return ids;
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
		'One tab per agent:',
		'  The wrapper selects the tab an agent opened at the start of each later call, so',
		'  "goto" navigates that tab instead of opening a second one. A batch may open only',
		'  one new tab; "tab new" is refused while the agent already has its tab open.',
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
const batchIntent = analyzeBatch(commands);
// One tab per agent: refuse a batch that would open two tabs by itself, before any SSH call.
if (batchIntent.tabNewCount > 1 || (batchIntent.tabNewCount > 0 && batchIntent.gotoCount > 0)) {
	console.error(
		'browsermcp: a batch may open only one new tab. Use at most one "tab new", and do not mix "tab new" with "goto".'
	);
	process.exit(2);
}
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

let nextRequestId = 2;

async function callBrowser(toolCommands: string): Promise<ToolText> {
	const response = await request(nextRequestId++, 'tools/call', {
		name: 'browser',
		arguments: { commands: toolCommands }
	});
	if (response.error) {
		return {
			text: `browsermcp: tool call failed: ${response.error.message ?? JSON.stringify(response.error)}`,
			isError: true
		};
	}
	const text = (response.result?.content ?? [])
		.filter((part) => part.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text ?? '')
		.join('\n');
	return { text, isError: Boolean(response.result?.isError) };
}

function closeOwnershipNote(tabId: number): string {
	return (
		`browsermcp: tab ${tabId} was opened by an earlier call. Browser MCP lets only the call that opened a tab close it, ` +
		`so this call cannot close tab ${tabId}. Close it in Chrome, or keep it and use it with "goto".`
	);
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

	let savedTab = readSavedTab(clientName);

	// Refuse "tab new" while the agent's tab is still open. If the saved tab was closed by hand,
	// drop the saved id and let this call open a tab.
	if (savedTab !== null && batchIntent.tabNewCount > 0) {
		const check = await callBrowser('tab list');
		if (!check.isError && listedTabIds(check.text).has(savedTab)) {
			finish(1, {
				text:
					`browsermcp: ${clientName} already has tab ${savedTab} open. "tab new" would open a second tab; ` +
					`use "goto <url>" to navigate tab ${savedTab}, or close it in Chrome first.`,
				isError: true
			});
			return;
		}
		if (!check.isError) {
			clearSavedTab(clientName);
			savedTab = null;
		}
	}

	const selectedTab = savedTab;
	let result = await callBrowser(
		selectedTab !== null ? `tab select ${selectedTab}\n${commands}` : commands
	);

	// The saved tab can be closed between calls; then the select step fails before anything else runs.
	if (selectedTab !== null && result.isError && result.text.includes(`There's no tab ${selectedTab}`)) {
		clearSavedTab(clientName);
		savedTab = null;
		result = await callBrowser(commands);
	}

	// Remember the tab the batch ended on, so the next call selects it instead of opening another.
	const shouldTrack =
		batchIntent.gotoCount > 0 || batchIntent.tabNewCount > 0 || batchIntent.tabSelectCount > 0;
	if (shouldTrack) {
		const listed = await callBrowser('tab list');
		if (!listed.isError) {
			const current = currentTabIdFromList(listed.text);
			if (current !== null) {
				saveTab(clientName, current);
				savedTab = current;
			} else {
				clearSavedTab(clientName);
				savedTab = null;
			}
		}
	}

	let text = result.text;
	const isError = result.isError;
	if (isError && savedTab !== null && /isn't one you opened/.test(text)) {
		text = `${text}${text ? '\n' : ''}${closeOwnershipNote(savedTab)}`;
	}
	if (waitNotes.length) text = `${text}${text ? '\n' : ''}${waitNotes.join('\n')}`;
	finish(isError ? 1 : 0, { text, isError });
}

main().catch((error: unknown) => {
	finish(1, `browsermcp: ${error instanceof Error ? error.message : String(error)}`);
});
