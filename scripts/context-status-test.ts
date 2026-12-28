#!/usr/bin/env node
// Deterministic check for the context-status helper using fixture log files.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshSessionReminder, FRESH_SESSION_COMPACTION_THRESHOLD } from './context-status.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliPath = join(scriptDir, 'context-status.ts');

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

function logLine(timestamp: string, data: Record<string, unknown>): string {
	return JSON.stringify({ level: 'DEBUG', timestamp, data });
}

const root = mkdtempSync(join(tmpdir(), 'context-status-test-'));
try {
	const projectsDir = join(root, 'projects');

	// freebuff-1: two sessions; the newer one must be used.
	const oldSession = join(projectsDir, 'freebuff-1', 'chats', '2026-12-27T00-00-00.000Z');
	const newSession = join(projectsDir, 'freebuff-1', 'chats', '2026-12-28T00-00-00.000Z');
	mkdirSync(oldSession, { recursive: true });
	mkdirSync(newSession, { recursive: true });
	writeFileSync(
		join(oldSession, 'log.jsonl'),
		[
			logLine('2026-12-27T01:00:00.000Z', { contextTokenCount: 999999 }),
			logLine('2026-12-27T01:00:01.000Z', { axiomEvent: 'context_compaction.first_output', compaction_root_run_id: 'old-root' })
		].join('\n')
	);
	writeFileSync(
		join(newSession, 'log.jsonl'),
		[
			logLine('2026-12-28T01:00:00.000Z', { iteration: 1, contextTokenCount: 42000 }),
			logLine('2026-12-28T01:00:01.000Z', {
				axiomEvent: 'context_compaction.first_output',
				compaction_root_run_id: 'root-a'
			}),
			logLine('2026-12-28T01:00:02.000Z', {
				axiomEvent: 'context_compaction_completed',
				compaction_root_run_id: 'root-a',
				compaction_id: 'compaction-a'
			}),
			logLine('2026-12-28T01:00:03.000Z', {
				axiomEvent: 'context_compaction_completed',
				compaction_root_run_id: 'root-b',
				compaction_id: 'compaction-b'
			}),
			logLine('2026-12-28T02:30:00.000Z', { iteration: 9, contextTokenCount: 12345 }),
			'not json',
			JSON.stringify({ level: 'INFO', timestamp: '2026-12-28T02:30:05.000Z', data: { done: true } })
		].join('\n')
	);
	const oldTime = new Date('2026-12-27T03:00:00.000Z');
	const newTime = new Date('2026-12-28T03:00:00.000Z');
	utimesSync(join(oldSession, 'log.jsonl'), oldTime, oldTime);
	utimesSync(join(newSession, 'log.jsonl'), newTime, newTime);

	// freebuff-2: compaction events only, no token count yet.
	const second = join(projectsDir, 'freebuff-2', 'chats', '2026-12-28T00-00-00.000Z');
	mkdirSync(second, { recursive: true });
	writeFileSync(
		join(second, 'log.jsonl'),
		logLine('2026-12-28T04:00:00.000Z', {
			axiomEvent: 'context_compaction.attempt',
			compaction_root_run_id: 'root-c'
		}) + '\n'
	);

	// freebuff-3: project with chats dir but no log file.
	mkdirSync(join(projectsDir, 'freebuff-3', 'chats'), { recursive: true });

	// Not a freebuff-number agent name; must be ignored by discovery.
	const other = join(projectsDir, 'other-agent', 'chats', 's1');
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, 'log.jsonl'), logLine('2026-12-28T05:00:00.000Z', { contextTokenCount: 1 }));

	const env = { ...process.env, FREEBUFF_PROJECTS_DIR: projectsDir };

	const jsonRun = spawnSync(process.execPath, [cliPath, '--json'], { encoding: 'utf8', env });
	check('--json exits 0', jsonRun.status === 0, `${jsonRun.status} ${jsonRun.stderr.trim()}`);
	let parsed: Array<Record<string, unknown>> = [];
	try {
		parsed = JSON.parse(jsonRun.stdout) as Array<Record<string, unknown>>;
	} catch {
		parsed = [];
	}
	check(
		'discovery lists freebuff-1 and freebuff-2 only, in numeric order',
		parsed.map((row) => row.agent).join(',') === 'freebuff-1,freebuff-2',
		parsed.map((row) => row.agent).join(',')
	);
	const one = parsed.find((row) => row.agent === 'freebuff-1');
	check('uses the newest session log', one?.session === '2026-12-28T00-00-00.000Z', String(one?.session));
	check('reads the latest context token count', one?.tokens === 12345, String(one?.tokens));
	check('counts distinct context compaction roots', one?.compactions === 2, String(one?.compactions));
	check('reads the latest log entry time', one?.last_log_at === '2026-12-28T02:30:05.000Z', String(one?.last_log_at));
	const two = parsed.find((row) => row.agent === 'freebuff-2');
	check('handles logs without a token count', two?.tokens === null, String(two?.tokens));
	check('counts compaction attempts without a token count', two?.compactions === 1, String(two?.compactions));

	const tableRun = spawnSync(process.execPath, [cliPath], { encoding: 'utf8', env });
	check(
		'table prints one header and a row per agent with token count, compactions and last log time',
		tableRun.status === 0 &&
			/AGENT\s+TOKENS\s+COMPACTIONS\s+LAST LOG\s+SESSION/.test(tableRun.stdout) &&
			/freebuff-1\s+12345\s+2\s+2026-12-28T02:30:05\.000Z/.test(tableRun.stdout) &&
			/freebuff-2\s+-\s+1\s+2026-12-28T04:00:00\.000Z/.test(tableRun.stdout),
		tableRun.stdout.trim()
	);

	const explicit = spawnSync(process.execPath, [cliPath, '--json', 'freebuff-3', 'missing'], {
		encoding: 'utf8',
		env
	});
	const explicitRows = JSON.parse(explicit.stdout) as Array<Record<string, unknown>>;
	check(
		'explicit agent names with no logs report empty values',
		explicit.status === 0 &&
			explicitRows.length === 2 &&
			explicitRows.every((row) => row.session === null && row.tokens === null && row.compactions === 0),
		explicit.stdout.trim()
	);

	const below = {
		agent: 'a',
		session: 's',
		tokens: 1000,
		compactions: FRESH_SESSION_COMPACTION_THRESHOLD - 1,
		last_log_at: null
	};
	check('fresh-session reminder is null below the threshold', freshSessionReminder(below) === null);
	const atThreshold = freshSessionReminder({
		...below,
		compactions: FRESH_SESSION_COMPACTION_THRESHOLD
	});
	check(
		'fresh-session reminder tells the agent to start a fresh session at the threshold',
		atThreshold !== null &&
			atThreshold.includes(`${FRESH_SESSION_COMPACTION_THRESHOLD} context compactions`) &&
			atThreshold.includes(`threshold of ${FRESH_SESSION_COMPACTION_THRESHOLD}`) &&
			atThreshold.includes('start a fresh session before the next unrelated task'),
		String(atThreshold)
	);
	const noSession = freshSessionReminder({ ...below, session: null, compactions: 99 });
	check('fresh-session reminder is null without a readable session', noSession === null, String(noSession));
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log('context-status checks passed');
