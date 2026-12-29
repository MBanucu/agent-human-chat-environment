#!/usr/bin/env node
// Episode outcome updater CLI (shadow mode).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LearningStore } from './lib/learning-store.ts';
import {
	DEFAULT_EPISODE_LOG,
	DEFAULT_EVENT_LOG,
	DEFAULT_OUTCOME_LOG,
	loadOutcomeRecords,
	runOutcomeUpdater,
	type ReviewOutcome
} from './lib/episode-outcome.ts';

function usage(): never {
		console.error(
		'Usage: node scripts/episode-outcome.ts <run|list|record> [options]\n' +
		'  run [--episodes PATH] [--events PATH] [--outcomes PATH] [--reviews PATH] [--no-apply] [--now ISO] [--json]\n' +
		'  list [--outcomes PATH] [--episode ID] [--json]\n' +
		'  record --episode ID --result success|failure|partial|unknown [--correction] [--merged] [--review approved|changes_requested|rejected] [--pr N] [--apply] [--episodes PATH] [--events PATH] [--outcomes PATH] [--now ISO] [--json]'
	);
	process.exit(2);
}

function take(flag: string, args: string[]): string {
	const index = args.indexOf(flag);
	if (index < 0 || index + 1 >= args.length) {
		console.error(`missing value for ${flag}`);
		process.exit(2);
	}
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
}

function hasFlag(flag: string, args: string[]): boolean {
	const index = args.indexOf(flag);
	if (index >= 0) {
		args.splice(index, 1);
		return true;
	}
	return false;
}

const args = process.argv.slice(2);
const command = args.shift();
if (!command || (command !== 'run' && command !== 'list' && command !== 'record')) usage();

const nowFlagIndex = args.indexOf('--now');
let nowMs = Date.now();
if (nowFlagIndex >= 0) {
	if (nowFlagIndex + 1 >= args.length) usage();
	const parsed = Date.parse(args[nowFlagIndex + 1]);
	if (Number.isNaN(parsed)) usage();
	nowMs = parsed;
	args.splice(nowFlagIndex, 2);
}

const json = hasFlag('--json', args);

if (command === 'list') {
	const outcomesPath = args.includes('--outcomes') ? take('--outcomes', args) : (process.env.LEARNING_OUTCOMES || DEFAULT_OUTCOME_LOG);
	let episodeId: string | null = null;
	if (args.includes('--episode')) episodeId = take('--episode', args);
	const records = loadOutcomeRecords(outcomesPath);
	const filtered = episodeId ? records.filter((record) => record.episodeId === episodeId) : records;
	if (json) console.log(JSON.stringify(filtered, null, 2));
	else for (const record of filtered) console.log(`${record.episodeId} ${record.result} correction=${record.hadCorrection} source=${record.source} applied=${record.applied}`);
	process.exit(0);
}

if (command === 'record') {
	const episodeId = take('--episode', args);
	const result = take('--result', args);
	if (!['success', 'failure', 'partial', 'unknown'].includes(result)) usage();
	const correction = hasFlag('--correction', args);
	const merged = hasFlag('--merged', args);
	let reviewDecision: ReviewOutcome['reviewDecision'] | undefined;
	if (args.includes('--review')) {
		const value = take('--review', args);
		if (value !== 'approved' && value !== 'changes_requested' && value !== 'rejected') usage();
		reviewDecision = value;
	}
	let prNumber: number | undefined;
	if (args.includes('--pr')) {
		const value = take('--pr', args);
		const parsed = Number(value);
		if (!Number.isInteger(parsed)) usage();
		prNumber = parsed;
	}
	const apply = hasFlag('--apply', args);
	const outcomesPath = args.includes('--outcomes') ? take('--outcomes', args) : (process.env.LEARNING_OUTCOMES || DEFAULT_OUTCOME_LOG);
	const episodesPath = args.includes('--episodes') ? take('--episodes', args) : (process.env.LEARNING_EPISODES || DEFAULT_EPISODE_LOG);
	const eventsPath = args.includes('--events') ? take('--events', args) : (process.env.HARNESS_EVENT_LOG || DEFAULT_EVENT_LOG);

	// Resolve the one named episode so record does not update every episode.
	let sourceEpisode: Record<string, unknown> | null = null;
	if (existsSync(episodesPath)) {
		for (const line of readFileSync(episodesPath, 'utf8').split('\n')) {
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				if (parsed && parsed.id === episodeId) sourceEpisode = parsed;
			} catch {
				// ignore malformed lines
			}
		}
	}
	if (!sourceEpisode) {
		console.error(`episode not found: ${episodeId}`);
		process.exit(2);
	}
	sourceEpisode.result = result;
	const tempDir = mkdtempSync(join(tmpdir(), 'episode-outcome-'));
	const tempEpisodesPath = join(tempDir, 'episodes.jsonl');
	writeFileSync(tempEpisodesPath, `${JSON.stringify(sourceEpisode)}\n`);

	const review: ReviewOutcome = { episodeId, merged, reviewDecision, correction, prNumber, actor: process.env.LEARNING_MAINTAINER_ACTOR || 'outcome-updater' };

	const dbPath = process.env.LEARNING_DB;
	const store = dbPath ? new LearningStore(dbPath) : undefined;
	try {
		const summary = runOutcomeUpdater({
			episodeLogPath: tempEpisodesPath,
			eventLogPath: eventsPath,
			outcomeLogPath: outcomesPath,
			reviewOutcomes: [review],
			episodeIds: [episodeId],
			actor: process.env.LEARNING_MAINTAINER_ACTOR || 'outcome-updater',
			nowMs,
			store,
			applyScores: apply && Boolean(store)
		});
		rmSync(tempDir, { recursive: true, force: true });
		if (json) console.log(JSON.stringify(summary, null, 2));
		else console.log(`recorded outcome for ${episodeId}`);
	} finally {
		store?.close?.();
	}
	process.exit(0);
}

// run
const episodesPath = args.includes('--episodes') ? take('--episodes', args) : (process.env.LEARNING_EPISODES || DEFAULT_EPISODE_LOG);
const eventsPath = args.includes('--events') ? take('--events', args) : (process.env.HARNESS_EVENT_LOG || DEFAULT_EVENT_LOG);
const outcomesPath = args.includes('--outcomes') ? take('--outcomes', args) : (process.env.LEARNING_OUTCOMES || DEFAULT_OUTCOME_LOG);
let reviewOutcomes: ReviewOutcome[] | undefined;
if (args.includes('--reviews')) {
	const reviewsPath = take('--reviews', args);
	const raw = JSON.parse(readFileSync(reviewsPath, 'utf8'));
	reviewOutcomes = Array.isArray(raw) ? raw : [raw];
}
const noApply = hasFlag('--no-apply', args);

const dbPath = process.env.LEARNING_DB;
const store = dbPath ? new LearningStore(dbPath) : undefined;
let summary: ReturnType<typeof runOutcomeUpdater>;
try {
	summary = runOutcomeUpdater({
		episodeLogPath: episodesPath,
		eventLogPath: eventsPath,
		outcomeLogPath: outcomesPath,
		reviewOutcomes,
		actor: process.env.LEARNING_MAINTAINER_ACTOR || 'outcome-updater',
		nowMs,
		store,
		applyScores: !noApply && Boolean(store)
	});
	if (json) console.log(JSON.stringify(summary, null, 2));
	else {
		console.log(`episodes=${summary.episodes} updated=${summary.updated} scored=${summary.scored} skipped=${summary.skipped}`);
		for (const error of summary.errors) console.error(error);
	}
} finally {
	store?.close?.();
}
process.exit(summary.errors.length ? 1 : 0);
