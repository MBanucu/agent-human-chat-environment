#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LearningStore } from './lib/learning-store.ts';
import type { BridgeEpisode } from './lib/episode-outcome.ts';
import {
	collectCheckResults,
	computeEpisodeOutcome,
	parseBridgeEpisode,
	parseToolResultEvent,
	runOutcomeUpdater
} from './lib/episode-outcome.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'episode-outcome-test-'));
const episodesPath = join(root, 'episodes.jsonl');
const eventsPath = join(root, 'events.jsonl');
const outcomesPath = join(root, 'outcomes.jsonl');
const dbPath = join(root, 'learning.db');

const episodeId = 'ep-freebuff-26-m10';
const episode = {
	id: episodeId,
	agent: 'freebuff-26',
	roomId: 'room-1',
	roomSlug: 'general',
	promptMessageId: 10,
	replyMessageId: 11,
	transcriptMessageId: 'msg-1',
	sessionDir: '/tmp/session',
	result: 'unknown',
	memoryIdsUsed: ['mem-1']
};
writeFileSync(episodesPath, JSON.stringify(episode) + '\n');

const failedCheck = {
	type: 'tool_result',
	id: 'evt-1',
	ts: new Date().toISOString(),
	callId: 'call-1',
	episodeId,
	agent: 'freebuff-26',
	tool: 'npm-test',
	check: true,
	exitCode: 1,
	signal: null,
	timedOut: false,
	ok: false
};
writeFileSync(eventsPath, JSON.stringify(failedCheck) + '\n');

// parse helpers
check('parse bridge episode', parseBridgeEpisode(JSON.stringify(episode))?.id === episodeId);
check('parse tool result event', parseToolResultEvent(JSON.stringify(failedCheck))?.ok === false);

const store = new LearningStore(dbPath);
const entry = store.remember('freebuff-26', {
	kind: 'lesson',
	text: 'Run tests before merge',
	source: 'episode:ep-1',
	confidence: 0.6,
	status: 'active'
});
// Use mem-1 id? store generated id; patch episode memory id to actual.
const patchedEpisode = { ...episode, memoryIdsUsed: [entry.id] };
writeFileSync(episodesPath, JSON.stringify(patchedEpisode) + '\n');

const checks = collectCheckResults([parseToolResultEvent(JSON.stringify(failedCheck))!], episodeId);
check('collect checks', checks.total === 1 && checks.failed === 1);

const computed = computeEpisodeOutcome({ episode: patchedEpisode as unknown as BridgeEpisode, checks });
check('failed check gives failure', computed.result === 'failure');

const summary1 = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: true
});
check('first run updates', summary1.updated === 1, JSON.stringify(summary1));
check('first run scores', summary1.scored === 1, JSON.stringify(summary1));

const updatedEntry = store.get('freebuff-26', entry.id)!;
check('memory score applied as loss', updatedEntry.losses === 1 && updatedEntry.confidence === 0.4, `losses=${updatedEntry.losses} conf=${updatedEntry.confidence}`);

// idempotency
const summary2 = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: true
});
check('second run skips', summary2.skipped === 1 && summary2.updated === 0, JSON.stringify(summary2));

// merged review overrides checks
const successEpisodeId = 'ep-freebuff-26-m11';
const successEpisode = { ...patchedEpisode, id: successEpisodeId, result: 'unknown', memoryIdsUsed: [] };
writeFileSync(episodesPath, JSON.stringify(patchedEpisode) + '\n' + JSON.stringify(successEpisode) + '\n');
const passCheck = { ...failedCheck, id: 'evt-2', callId: 'call-2', episodeId: successEpisodeId, ok: true, exitCode: 0 };
writeFileSync(eventsPath, JSON.stringify(failedCheck) + '\n' + JSON.stringify(passCheck) + '\n');
const summary3 = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	reviewOutcomes: [{ episodeId: successEpisodeId, merged: true }],
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: false
});
check('merged run updates', summary3.updated >= 1, JSON.stringify(summary3));

// null signal (partial result) does not change memory scores
const nullEpisodeId = 'ep-freebuff-26-m12';
const nullEntry = store.remember('freebuff-26', {
	kind: 'lesson',
	text: 'Partial lesson',
	source: 'episode:ep-2',
	confidence: 0.6,
	status: 'active'
});
const nullEpisode = { ...patchedEpisode, id: nullEpisodeId, result: 'partial', memoryIdsUsed: [nullEntry.id] };
writeFileSync(episodesPath, JSON.stringify(patchedEpisode) + '\n' + JSON.stringify(successEpisode) + '\n' + JSON.stringify(nullEpisode) + '\n');
const nullSummary = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: true
});
check('null signal run updates', nullSummary.updated >= 1, JSON.stringify(nullSummary));
const nullUpdated = store.get('freebuff-26', nullEntry.id)!;
check('null signal leaves score unchanged', nullUpdated.losses === 0 && nullUpdated.wins === 0 && nullUpdated.confidence === 0.6, `losses=${nullUpdated.losses} wins=${nullUpdated.wins}`);

// failed apply does not double-score on retry
const failedApplyEpisodeId = 'ep-freebuff-26-m13';
const failedApplyEntry = store.remember('freebuff-26', {
	kind: 'lesson',
	text: 'Failed apply lesson',
	source: 'episode:ep-3',
	confidence: 0.6,
	status: 'active'
});
const failedApplyEpisode = { ...patchedEpisode, id: failedApplyEpisodeId, result: 'failure', memoryIdsUsed: [failedApplyEntry.id, 'mem-missing'] };
writeFileSync(episodesPath, JSON.stringify(patchedEpisode) + '\n' + JSON.stringify(successEpisode) + '\n' + JSON.stringify(nullEpisode) + '\n' + JSON.stringify(failedApplyEpisode) + '\n');
const failedCheck2 = { ...failedCheck, id: 'evt-3', callId: 'call-3', episodeId: failedApplyEpisodeId, ok: false, exitCode: 1 };
writeFileSync(eventsPath, JSON.stringify(failedCheck) + '\n' + JSON.stringify(passCheck) + '\n' + JSON.stringify(failedCheck2) + '\n');
const failedApplySummary1 = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: true
});
check('failed apply first run records errors', failedApplySummary1.errors.length > 0, JSON.stringify(failedApplySummary1));
const afterFirst = store.get('freebuff-26', failedApplyEntry.id)!;
check('failed apply scores valid memory once', afterFirst.losses === 1, `losses=${afterFirst.losses}`);
const _failedApplySummary2 = runOutcomeUpdater({
	episodeLogPath: episodesPath,
	eventLogPath: eventsPath,
	outcomeLogPath: outcomesPath,
	actor: 'test',
	nowMs: Date.now(),
	store,
	applyScores: true
});
const afterSecond = store.get('freebuff-26', failedApplyEntry.id)!;
check('failed apply retry does not double score', afterSecond.losses === 1, `losses=${afterSecond.losses}`);

// list --outcomes PATH --json CLI
const repoDir = dirname(import.meta.filename);
const cliResult = spawnSync(process.execPath, [join(repoDir, 'episode-outcome.ts'), 'list', '--outcomes', outcomesPath, '--json'], {
	cwd: repoDir,
	encoding: 'utf8',
	timeout: 10_000
});
check('list --outcomes PATH --json exits 0', cliResult.status === 0, cliResult.stderr);
let parsedArray = false;
try {
	const parsed = JSON.parse(cliResult.stdout);
	parsedArray = Array.isArray(parsed) && parsed.length > 0;
} catch {
	// keep parsedArray false
}
check('list --outcomes PATH --json prints array', parsedArray, cliResult.stdout.slice(0, 80));

store.close();
rmSync(root, { recursive: true, force: true });

if (failed) process.exit(1);
console.log('ALL PASS');
