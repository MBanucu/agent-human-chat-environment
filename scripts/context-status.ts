#!/usr/bin/env node
// Show context health for Freebuff agents: current context token count, the
// number of context compactions, and the time of the last log entry, read from
// each agent's newest session log under the manicode projects directory.
//
// Usage:
//   node scripts/context-status.ts [agent...] [--json] [--projects-dir <dir>]
//
// With no agent names, every freebuff-<number> project directory that has a
// chat log is shown. The projects directory defaults to
// ~/.config/manicode/projects and can also be set with FREEBUFF_PROJECTS_DIR.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type ContextStatus = {
	agent: string;
	session: string | null;
	tokens: number | null;
	compactions: number;
	runs: number;
	maxContextLength: number | null;
	last_log_at: string | null;
};

type LogLine = {
	timestamp?: unknown;
	data?: unknown;
};

// A session that has been compacted this many times has lost enough detail that
// the agent should start a fresh session before the next unrelated task.
export const FRESH_SESSION_COMPACTION_THRESHOLD = 3;
export const FRESH_SESSION_RUN_THRESHOLD = 100;
export const FRESH_SESSION_TOKEN_PERCENTAGE = 0.7;
export const FRESH_SESSION_MIN_RUNS_FOR_TOKEN = 10;

export function resolveProjectsDir(): string {
	return process.env.FREEBUFF_PROJECTS_DIR?.trim() || join(homedir(), '.config', 'manicode', 'projects');
}

function newestSessionLog(chatsDir: string): { session: string; logPath: string } | null {
	if (!existsSync(chatsDir)) return null;
	let best: { session: string; logPath: string; mtime: number } | null = null;
	for (const entry of readdirSync(chatsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const logPath = join(chatsDir, entry.name, 'log.jsonl');
		if (!existsSync(logPath)) continue;
		const mtime = statSync(logPath).mtimeMs;
		if (!best || mtime > best.mtime) best = { session: entry.name, logPath, mtime };
	}
	return best ? { session: best.session, logPath: best.logPath } : null;
}

export function readContextStatus(projectsDir: string, agent: string): ContextStatus {
	const found = newestSessionLog(join(projectsDir, agent, 'chats'));
	const status: ContextStatus = {
		agent,
		session: found?.session ?? null,
		tokens: null,
		compactions: 0,
		runs: 0,
		maxContextLength: null,
		last_log_at: null
	};
	if (!found) return status;

	const compactionRoots = new Set<string>();
	let lastTimestamp: string | null = null;
	let lines: string[];
	try {
		lines = readFileSync(found.logPath, 'utf8').split('\n');
	} catch {
		return status;
	}
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: LogLine;
		try {
			parsed = JSON.parse(trimmed) as LogLine;
		} catch {
			continue;
		}
		if (typeof parsed.timestamp === 'string') {
			if (lastTimestamp === null || parsed.timestamp > lastTimestamp) lastTimestamp = parsed.timestamp;
		}
		const data = parsed.data;
		if (!data || typeof data !== 'object') continue;
		const record = data as Record<string, unknown>;
		if (typeof record.contextTokenCount === 'number') status.tokens = record.contextTokenCount;
		countCompactionEvent(record, compactionRoots);
		if (typeof record.axiomEvent === 'string' && record.axiomEvent === 'context_compaction.first_output') {
			status.runs += 1;
		}
		if (typeof record.max_context_length === 'number') status.maxContextLength = record.max_context_length;
	}
	status.compactions = compactionRoots.size;
	status.last_log_at = lastTimestamp;
	return status;
}

function countCompactionEvent(
	record: Record<string, unknown>,
	compactionRoots: Set<string>
): void {
	const event = typeof record.axiomEvent === 'string' ? record.axiomEvent : '';
	if (!event.startsWith('context_compaction')) return;
	if (event === 'context_compaction.first_output') return;
	const compactionId = typeof record.compaction_id === 'string' && record.compaction_id
		? record.compaction_id
		: null;
	if (compactionId === null) return;
	if (event === 'context_compaction.attempt') {
		if (record.outcome !== 'applied') return;
	}
	compactionRoots.add(compactionId);
}

/**
 * Reminder for an agent at a task boundary whose current session has passed
 * the context compaction threshold. Returns null when the session is still
 * fresh or when the agent has no readable session log.
 */
export function freshSessionReminder(
	status: ContextStatus,
	threshold = FRESH_SESSION_COMPACTION_THRESHOLD
): string | null {
	if (status.session === null) return null;
	const compactionsExceed = status.compactions >= threshold;
	const runsExceed = status.runs >= FRESH_SESSION_RUN_THRESHOLD;
	const tokenExceeds =
		status.runs >= FRESH_SESSION_MIN_RUNS_FOR_TOKEN &&
		status.tokens !== null &&
		status.maxContextLength !== null &&
		status.tokens >= FRESH_SESSION_TOKEN_PERCENTAGE * status.maxContextLength;
	if (!compactionsExceed && !runsExceed && !tokenExceeds) return null;
	const parts: string[] = [];
	if (compactionsExceed) {
		parts.push(
			`this session has ${status.compactions} context compactions, ` +
			`at or above the threshold of ${threshold}`
		);
	}
	if (runsExceed) {
		parts.push(`${status.runs} agent runs, at or above the threshold of ${FRESH_SESSION_RUN_THRESHOLD}`);
	}
	if (tokenExceeds) {
		// At this point both status.tokens and status.maxContextLength are
		// definitely non-null (the boolean above checked both), so the division
		// and the limit string are safe.
		const tokenPct = Math.round((status.tokens! / status.maxContextLength!) * 100);
		parts.push(
			`context tokens at ${tokenPct}% ` +
			`of the ${status.maxContextLength!}-token context limit`
		);
	}
	return (
		`[context] Fresh-session reminder: ` +
		parts.join('; ') +
		`; finish the current task only, then start a fresh session before the next unrelated task ` +
		`(for example, ask @hermes to close this session and start a fresh one under the same identity).`
	);
}

export function discoverAgents(projectsDir: string): string[] {
	if (!existsSync(projectsDir)) return [];
	return readdirSync(projectsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && /^freebuff-\d+$/.test(entry.name))
		.map((entry) => entry.name)
		.filter((name) => newestSessionLog(join(projectsDir, name, 'chats')) !== null)
		.sort((a, b) => Number(a.slice('freebuff-'.length)) - Number(b.slice('freebuff-'.length)));
}

function formatTimestamp(timestamp: string | null): string {
	return timestamp ?? '-';
}

function printTable(rows: ContextStatus[]): void {
	const headers = ['AGENT', 'TOKENS', 'COMPACTIONS', 'RUNS', 'LAST LOG', 'SESSION'];
	const values = rows.map((row) => [
		row.agent,
		row.tokens === null ? '-' : String(row.tokens),
		String(row.compactions),
		String(row.runs),
		formatTimestamp(row.last_log_at),
		row.session ?? '-'
	]);
	const widths = headers.map((header, index) =>
		Math.max(header.length, ...values.map((value) => value[index]?.length ?? 0))
	);
	const line = (cells: string[]) =>
		cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();
	console.log(line(headers));
	for (const row of values) console.log(line(row));
}

function main(): void {
	const args = process.argv.slice(2);
	let projectsDir = resolveProjectsDir();
	let json = false;
	const requested: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--json') {
			json = true;
		} else if (arg === '--projects-dir') {
			index += 1;
			const value = args[index];
			if (!value) throw new Error('--projects-dir requires a value');
			projectsDir = value;
		} else if (arg === '--help' || arg === '-h') {
			console.log(
				'Usage: node scripts/context-status.ts [agent...] [--json] [--projects-dir <dir>]'
			);
			return;
		} else if (arg.startsWith('-')) {
			throw new Error(`unknown option: ${arg}`);
		} else {
			requested.push(arg);
		}
	}
	const agents = requested.length > 0 ? requested : discoverAgents(projectsDir);
	const rows = agents.map((agent) => readContextStatus(projectsDir, agent));
	if (json) {
		console.log(JSON.stringify(rows, null, 2));
	} else if (rows.length === 0) {
		console.log('no freebuff agent chat logs found');
	} else {
		printTable(rows);
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		main();
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}

