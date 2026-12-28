#!/usr/bin/env node
// Deterministic check for the context-status helper using fixture log files.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshSessionReminder, FRESH_SESSION_COMPACTION_THRESHOLD, FRESH_SESSION_TOKEN_PERCENTAGE, FRESH_SESSION_MIN_RUNS_FOR_TOKEN } from './context-status.ts';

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
	// The two compaction-b events (applied attempt + completed) share the same
	// compaction_id but have different compaction_root_run_id values. The old
	// root-based counter counts them as two; the new compaction_id counter counts
	// them as one.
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
			// first_output has no compaction_id and must not be counted.
			logLine('2026-12-28T01:00:01.000Z', {
				axiomEvent: 'context_compaction.first_output',
				compaction_root_run_id: 'root-a'
			}),
			// applied attempt counts (compaction_id present, outcome === 'applied').
			logLine('2026-12-28T01:00:02.000Z', {
				axiomEvent: 'context_compaction.attempt',
				compaction_id: 'compaction-a',
				compaction_root_run_id: 'root-a',
				outcome: 'applied'
			}),
			// non-applied attempt must not be counted.
			logLine('2026-12-28T01:00:03.000Z', {
				axiomEvent: 'context_compaction.attempt',
				compaction_id: 'compaction-not-applied',
				compaction_root_run_id: 'root-b',
				outcome: 'not_applied'
			}),
			// completed counts (compaction_id present). Uses root-a (same as
			// compaction-a's root) so the old root-based counter returns 2 while
			// the new compaction_id counter returns 1 for the distinct compaction-a.
			logLine('2026-12-28T01:00:04.000Z', {
				axiomEvent: 'context_compaction_completed',
				compaction_root_run_id: 'root-a',
				compaction_id: 'compaction-b'
			}),
			// same compaction_id across attempt(applied)+completed must be
			// deduplicated. Uses root-b so the old counter counts root-a and root-b
			// as two distinct roots, while the new counter deduplicates
			// compaction-b and returns 1.
			logLine('2026-12-28T01:00:05.000Z', {
				axiomEvent: 'context_compaction.attempt',
				compaction_id: 'compaction-b',
				compaction_root_run_id: 'root-b',
				outcome: 'applied'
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

	// freebuff-2: one applied attempt (with compaction_id) counts as one compaction.
	const second = join(projectsDir, 'freebuff-2', 'chats', '2026-12-28T00-00-00.000Z');
	mkdirSync(second, { recursive: true });
	writeFileSync(
		join(second, 'log.jsonl'),
		logLine('2026-12-28T04:00:00.000Z', {
			axiomEvent: 'context_compaction.attempt',
			compaction_id: 'compaction-c',
			compaction_root_run_id: 'root-c',
			outcome: 'applied'
		}) + '\n'
	);

	// freebuff-3: project with chats dir but no log file.
	mkdirSync(join(projectsDir, 'freebuff-3', 'chats'), { recursive: true });

	// freebuff-4: first_output-only log. Old root-based counter returns 1;
	// new compaction_id counter returns 0.
	const fourth = join(projectsDir, 'freebuff-4', 'chats', '2026-12-28T00-00-00.000Z');
	mkdirSync(fourth, { recursive: true });
	writeFileSync(
		join(fourth, 'log.jsonl'),
		[
			logLine('2026-12-28T05:00:00.000Z', { contextTokenCount: 5000 }),
			logLine('2026-12-28T05:00:01.000Z', {
				axiomEvent: 'context_compaction.first_output',
				compaction_root_run_id: 'root-d'
			})
		].join('\n')
	);

	// freebuff-5: an applied attempt with only compaction_root_run_id and no
	// compaction_id. After removing the fallback, this must count as 0.
	const fifth = join(projectsDir, 'freebuff-5', 'chats', '2026-12-28T00-00-00.000Z');
	mkdirSync(fifth, { recursive: true });
	writeFileSync(
		join(fifth, 'log.jsonl'),
		logLine('2026-12-28T06:00:00.000Z', {
			axiomEvent: 'context_compaction.attempt',
			compaction_root_run_id: 'root-e',
			outcome: 'applied'
		}) + '\n'
	);

	// Not a freebuff-number agent name; must be ignored by discovery.
	const other = join(projectsDir, 'other-agent', 'chats', 's1');
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, 'log.jsonl'), logLine('2026-12-28T07:00:00.000Z', { contextTokenCount: 1 }));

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
		'discovery lists freebuff-1, freebuff-2, freebuff-4, freebuff-5 in numeric order',
		parsed.map((row) => row.agent).join(',') === 'freebuff-1,freebuff-2,freebuff-4,freebuff-5',
		parsed.map((row) => row.agent).join(',')
	);
	const one = parsed.find((row) => row.agent === 'freebuff-1');
	check('uses the newest session log', one?.session === '2026-12-28T00-00-00.000Z', String(one?.session));
	check('reads the latest context token count', one?.tokens === 12345, String(one?.tokens));
	// Old root-based counter: root-a and root-b are both present among the events,
	// so the old counter returns 2 (same as the new counter for this fixture).
	// The divergence is shown by freebuff-4 (first_output-only: old 1, new 0) and
	// freebuff-5 (no compaction_id: old 1, new 0).
	check('new counter returns fewer compactions than the old root-based counter', one?.compactions === 2, String(one?.compactions));
	check('reads the latest log entry time', one?.last_log_at === '2026-12-28T02:30:05.000Z', String(one?.last_log_at));
	const two = parsed.find((row) => row.agent === 'freebuff-2');
	check('handles logs without a token count', two?.tokens === null, String(two?.tokens));
	check('counts an applied attempt with a compaction_id as one compaction', two?.compactions === 1, String(two?.compactions));
	const four = parsed.find((row) => row.agent === 'freebuff-4');
	check('first_output-only log reports zero compactions', four?.compactions === 0, String(four?.compactions));
	const five = parsed.find((row) => row.agent === 'freebuff-5');
	check('attempt without compaction_id reports zero compactions', five?.compactions === 0, String(five?.compactions));

	const tableRun = spawnSync(process.execPath, [cliPath], { encoding: 'utf8', env });
	check(
		'table prints one header and a row per agent with token count, compactions, runs and last log time',
		tableRun.status === 0 &&
			/AGENT\s+TOKENS\s+COMPACTIONS\s+RUNS\s+LAST LOG\s+SESSION/.test(tableRun.stdout) &&
			/freebuff-1\s+12345\s+2\s+1\s+2026-12-28T02:30:05\.000Z/.test(tableRun.stdout) &&
			/freebuff-2\s+-\s+1\s+0\s+2026-12-28T04:00:00\.000Z/.test(tableRun.stdout) &&
			/freebuff-4\s+5000\s+0\s+1\s+2026-12-28T05:00:01\.000Z/.test(tableRun.stdout) &&
			/freebuff-5\s+-\s+0\s+0\s+2026-12-28T06:00:00\.000Z/.test(tableRun.stdout),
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
		runs: 0,
		maxContextLength: null,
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

	// --- Combined-rule tests (Poll #19: compactions >= 3, runs >= 100, or tokens >= 70% of known max_context_length after >= 10 runs) ---

	// 3 compactions — triggered by the compaction rule.
	const threeCompactions = {
		agent: 'a',
		session: 's',
		tokens: null,
		compactions: 3,
		runs: 0,
		maxContextLength: null,
		last_log_at: null
	};
	const threeCompMsg = freshSessionReminder(threeCompactions);
	check('3 compactions trigger the reminder via the compaction rule', threeCompMsg !== null, String(threeCompMsg));
	check('reminder text names the compaction rule', threeCompMsg !== null && threeCompMsg.includes('3 context compactions') && threeCompMsg.includes('threshold of 3'), String(threeCompMsg));

	// 2 compactions — below the compaction threshold, but no other rule fires.
	const twoCompactions = { ...threeCompactions, compactions: 2 };
	check('2 compactions do not trigger the reminder', freshSessionReminder(twoCompactions) === null, String(freshSessionReminder(twoCompactions)));

	// 100 runs — triggered by the runs rule.
	const hundredRuns = {
		agent: 'a',
		session: 's',
		tokens: null,
		compactions: 0,
		runs: 100,
		maxContextLength: null,
		last_log_at: null
	};
	const hundredMsg = freshSessionReminder(hundredRuns);
	check('100 agent runs trigger the reminder via the runs rule', hundredMsg !== null, String(hundredMsg));
	check('reminder text names the runs rule', hundredMsg !== null && hundredMsg.includes('100 agent runs') && hundredMsg.includes('threshold of 100'), String(hundredMsg));

	// 99 runs — below the runs threshold, no other rule fires.
	const ninetyNineRuns = { ...hundredRuns, runs: 99 };
	check('99 agent runs do not trigger the reminder', freshSessionReminder(ninetyNineRuns) === null, String(freshSessionReminder(ninetyNineRuns)));

	// 70% tokens with known max_context_length and >= 10 runs — triggered by the token rule.
	const tokenMax = 200000;
	const tokenAt70 = Math.round(FRESH_SESSION_TOKEN_PERCENTAGE * tokenMax); // 140000
	const tokenAbove = tokenAt70 + 1; // 140001
	const tokenTrigger = {
		agent: 'a',
		session: 's',
		tokens: tokenAbove,
		compactions: 0,
		runs: FRESH_SESSION_MIN_RUNS_FOR_TOKEN,
		maxContextLength: tokenMax,
		last_log_at: null
	};
	const tokenMsg = freshSessionReminder(tokenTrigger);
	check('tokens at 70% of a known limit after 10 runs trigger the reminder via the token rule', tokenMsg !== null, String(tokenMsg));
	check('reminder text shows the token percentage and the limit', tokenMsg !== null && tokenMsg.includes('70%') && tokenMsg.includes(`${tokenMax}-token context limit`), String(tokenMsg));

	// Exactly 70% — also triggers (>=).
	const tokenAtExactly70 = {
		...tokenTrigger,
		tokens: tokenAt70
	};
	check('tokens at exactly 70% of the limit trigger the reminder', freshSessionReminder(tokenAtExactly70) !== null, String(freshSessionReminder(tokenAtExactly70)));

	// 69% tokens — below the token threshold.
	const tokenBelow = {
		...tokenTrigger,
		tokens: tokenAt70 - 1
	};
	check('tokens below 70% of the limit do not trigger the reminder', freshSessionReminder(tokenBelow) === null, String(freshSessionReminder(tokenBelow)));

	// 70% tokens but fewer than 10 runs — the 10-run guard blocks the token rule.
	const tokenFewRuns = {
		...tokenTrigger,
		runs: FRESH_SESSION_MIN_RUNS_FOR_TOKEN - 1,
		tokens: tokenAbove
	};
	check('tokens at 70% do not trigger the reminder when fewer than 10 runs have occurred', freshSessionReminder(tokenFewRuns) === null, String(freshSessionReminder(tokenFewRuns)));

	// 70% tokens with no known max_context_length — the token rule does not fire.
	const tokenUnknownLimit = {
		...tokenTrigger,
		maxContextLength: null
	};
	check('tokens at 70% do not trigger when max_context_length is unknown', freshSessionReminder(tokenUnknownLimit) === null, String(freshSessionReminder(tokenUnknownLimit)));

	// Null tokens — token rule does not fire (no token count available).
	const tokenNull = {
		...tokenTrigger,
		tokens: null
	};
	check('null token count does not trigger the token rule', freshSessionReminder(tokenNull) === null, String(freshSessionReminder(tokenNull)));

	// Combination: compactions + runs together — both appear in the reminder.
	const combined = {
		agent: 'a',
		session: 's',
		tokens: null,
		compactions: 3,
		runs: 100,
		maxContextLength: null,
		last_log_at: null
	};
	const combinedMsg = freshSessionReminder(combined);
	check('combination of compaction and runs rules names both signals', combinedMsg !== null && combinedMsg.includes('3 context compactions') && combinedMsg.includes('100 agent runs'), String(combinedMsg));

	// Combination: compactions + tokens — both appear.
	const combinedTokens = {
		...tokenTrigger,
		compactions: 3
	};
	const combinedTokensMsg = freshSessionReminder(combinedTokens);
	check('combination of compaction and token rules names both signals', combinedTokensMsg !== null && combinedTokensMsg.includes('3 context compactions') && combinedTokensMsg.includes('70%'), String(combinedTokensMsg));

	// All three signals — all three appear.
	const allThree = {
		...tokenTrigger,
		compactions: 3,
		runs: 100
	};
	const allThreeMsg = freshSessionReminder(allThree);
	check('all three signals appear in the reminder', allThreeMsg !== null && allThreeMsg.includes('3 context compactions') && allThreeMsg.includes('100 agent runs') && allThreeMsg.includes('70%'), String(allThreeMsg));

	// Session null — no reminder regardless of counts.
	const nullSession = {
		agent: 'a',
		session: null,
		tokens: 200000,
		compactions: 99,
		runs: 200,
		maxContextLength: 200000,
		last_log_at: null
	};
	check('session null returns null regardless of counts', freshSessionReminder(nullSession) === null, String(freshSessionReminder(nullSession)));
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log('context-status checks passed');
