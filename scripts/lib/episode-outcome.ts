// Episode outcome updater for the learning harness.
// Links objective signals (tool check results, PR review/merge outcomes and
// participant corrections) back to bridge episodes, so memory scoring gets
// something other than the bridge's default 'unknown'. Shadow-only: it writes
// outcome records and applies memory scores through the store; it does not
// change prompts or live bridge behavior.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	signalForUsedMemory,
	type EpisodeResult
} from './harness-scoring.ts';
import { validateAgent, type LearningStore } from './learning-store.ts';
import { errorMessage } from './common.ts';

export const DEFAULT_EPISODE_LOG = join(
	homedir(),
	'.local',
	'share',
	'agent-human-chat-environment',
	'episodes.jsonl'
);
export const DEFAULT_EVENT_LOG = join(
	homedir(),
	'.local',
	'share',
	'agent-human-chat-environment',
	'events.jsonl'
);
export const DEFAULT_OUTCOME_LOG = join(
	homedir(),
	'.local',
	'share',
	'agent-human-chat-environment',
	'episode-outcomes.jsonl'
);

export type BridgeEpisode = {
	id: string;
	agent: string;
	roomId?: string;
	roomSlug?: string;
	promptMessageId?: number;
	replyMessageId?: number | null;
	transcriptMessageId?: string | null;
	sessionDir?: string | null;
	result: EpisodeResult | 'unknown' | 'failure' | 'success' | 'partial';
	memoryIdsUsed?: string[];
};

export type CheckSummary = {
	total: number;
	passed: number;
	failed: number;
	timedOut: number;
	callIds: string[];
};

export type ToolResultEvent = {
	type: 'tool_result';
	id: string;
	ts: string;
	callId: string;
	episodeId: string | null;
	agent: string | null;
	tool: string;
	check: boolean;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	ok: boolean;
};

export type ReviewOutcome = {
	episodeId: string;
	merged?: boolean;
	reviewDecision?: 'approved' | 'changes_requested' | 'rejected';
	correction?: boolean;
	prNumber?: number;
	actor?: string;
	note?: string;
};

export type EpisodeOutcomeRecord = {
	ts: string;
	shadow: true;
	type: 'episode_outcome';
	id: string;
	episodeId: string;
	agent: string;
	result: EpisodeResult;
	hadCorrection: boolean;
	source: 'checks' | 'review' | 'manual' | 'merged' | 'base';
	evidence: {
		checks?: CheckSummary;
		review?: ReviewOutcome;
		prNumber?: number;
	};
	memoryIds: string[];
	memoryIdsApplied: string[];
	applied: boolean;
	actor: string;
};

export type OutcomeRunSummary = {
	runId: string;
	actor: string;
	startedAt: string;
	finishedAt: string;
	episodes: number;
	updated: number;
	scored: number;
	skipped: number;
	errors: string[];
};

function readLines(path: string): string[] {
	if (!existsSync(path)) return [];
	const text = readFileSync(path, 'utf8');
	if (!text) return [];
	const lines = text.split('\n');
	if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
	return lines;
}

export function parseBridgeEpisode(raw: string): BridgeEpisode | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (typeof record.id !== 'string' || !record.id.trim()) return null;
	if (typeof record.agent !== 'string' || !record.agent.trim()) return null;
	const result = record.result;
	if (
		result !== 'success' &&
		result !== 'failure' &&
		result !== 'partial' &&
		result !== 'unknown'
	) {
		return null;
	}
	const memoryIds = Array.isArray(record.memoryIdsUsed)
		? record.memoryIdsUsed.filter((item): item is string => typeof item === 'string')
		: [];
	return {
		id: record.id.trim(),
		agent: record.agent.trim(),
		roomId: typeof record.roomId === 'string' ? record.roomId : undefined,
		roomSlug: typeof record.roomSlug === 'string' ? record.roomSlug : undefined,
		promptMessageId: typeof record.promptMessageId === 'number' ? record.promptMessageId : undefined,
		replyMessageId: record.replyMessageId === null || typeof record.replyMessageId === 'number' ? (record.replyMessageId as number | null) : undefined,
		transcriptMessageId: typeof record.transcriptMessageId === 'string' ? record.transcriptMessageId : (record.transcriptMessageId === null ? null : undefined),
		sessionDir: typeof record.sessionDir === 'string' ? record.sessionDir : (record.sessionDir === null ? null : undefined),
		result,
		memoryIdsUsed: memoryIds
	};
}

export function parseToolResultEvent(raw: string): ToolResultEvent | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (record.type !== 'tool_result') return null;
	if (typeof record.id !== 'string') return null;
	if (typeof record.callId !== 'string') return null;
	if (typeof record.ts !== 'string') return null;
	if (typeof record.tool !== 'string') return null;
	if (typeof record.check !== 'boolean') return null;
	if (typeof record.ok !== 'boolean') return null;
	if (typeof record.timedOut !== 'boolean') return null;
	const episodeId = record.episodeId === null || typeof record.episodeId === 'string' ? (record.episodeId as string | null) : null;
	const agent = record.agent === null || typeof record.agent === 'string' ? (record.agent as string | null) : null;
	const exitCode = record.exitCode === null || typeof record.exitCode === 'number' ? (record.exitCode as number | null) : null;
	return {
		type: 'tool_result',
		id: record.id,
		ts: record.ts,
		callId: record.callId,
		episodeId,
		agent,
		tool: record.tool,
		check: record.check,
		exitCode,
		signal: typeof record.signal === 'string' ? record.signal : (record.signal === null ? null : null),
		timedOut: record.timedOut,
		ok: record.ok
	};
}

export function collectCheckResults(events: ToolResultEvent[], episodeId: string): CheckSummary {
	const summary: CheckSummary = { total: 0, passed: 0, failed: 0, timedOut: 0, callIds: [] };
	for (const event of events) {
		if (event.episodeId !== episodeId) continue;
		if (!event.check) continue;
		summary.total += 1;
		if (event.ok) summary.passed += 1;
		else summary.failed += 1;
		if (event.timedOut) summary.timedOut += 1;
		summary.callIds.push(event.callId);
	}
	return summary;
}

export function outcomeFromChecks(checks: CheckSummary): EpisodeResult | null {
	if (checks.total === 0) return null;
	if (checks.failed > 0) return 'failure';
	return 'success';
}

export function computeEpisodeOutcome(input: {
	episode: BridgeEpisode;
	checks: CheckSummary;
	review?: ReviewOutcome;
}): { result: EpisodeResult; hadCorrection: boolean; source: EpisodeOutcomeRecord['source'] } {
	const review = input.review;
	let hadCorrection = false;
	if (review?.correction === true) hadCorrection = true;
	if (review?.reviewDecision === 'changes_requested') hadCorrection = true;

	if (review?.merged === true) {
		return { result: 'success', hadCorrection, source: 'merged' };
	}
	if (review?.reviewDecision === 'changes_requested' || review?.reviewDecision === 'rejected') {
		return { result: 'failure', hadCorrection: true, source: 'review' };
	}
	if (review?.correction === true) {
		return { result: 'failure', hadCorrection: true, source: 'review' };
	}
	const fromChecks = outcomeFromChecks(input.checks);
	if (fromChecks !== null) {
		return { result: fromChecks, hadCorrection, source: 'checks' };
	}
	if (input.episode.result === 'success' || input.episode.result === 'failure' || input.episode.result === 'partial' || input.episode.result === 'unknown') {
		if (input.episode.result !== 'unknown') {
			return { result: input.episode.result, hadCorrection, source: 'base' };
		}
	}
	return { result: 'unknown', hadCorrection, source: 'base' };
}

export function parseOutcomeRecord(raw: string): EpisodeOutcomeRecord | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (record.type !== 'episode_outcome') return null;
	if (typeof record.id !== 'string') return null;
	if (typeof record.episodeId !== 'string') return null;
	if (typeof record.agent !== 'string') return null;
	if (record.result !== 'success' && record.result !== 'failure' && record.result !== 'partial' && record.result !== 'unknown') return null;
	if (typeof record.hadCorrection !== 'boolean') return null;
	if (typeof record.applied !== 'boolean') return null;
	if (!Array.isArray(record.memoryIds)) return null;
	const memoryIdsApplied = Array.isArray(record.memoryIdsApplied)
		? record.memoryIdsApplied.filter((item): item is string => typeof item === 'string')
		: record.applied
			? [...record.memoryIds]
			: [];
	return { ...(record as unknown as EpisodeOutcomeRecord), memoryIdsApplied };
}

export function loadOutcomeRecords(path: string): EpisodeOutcomeRecord[] {
	const records: EpisodeOutcomeRecord[] = [];
	for (const line of readLines(path)) {
		const parsed = parseOutcomeRecord(line);
		if (parsed) records.push(parsed);
	}
	return records;
}

export function latestOutcomeByEpisode(records: EpisodeOutcomeRecord[]): Map<string, EpisodeOutcomeRecord> {
	const map = new Map<string, EpisodeOutcomeRecord>();
	for (const record of records) {
		map.set(record.episodeId, record);
	}
	return map;
}

export function reviewOutcomeFor(reviewOutcomes: ReviewOutcome[] | undefined, episodeId: string): ReviewOutcome | undefined {
	if (!reviewOutcomes) return undefined;
	let found: ReviewOutcome | undefined;
	for (const item of reviewOutcomes) {
		if (item.episodeId === episodeId) found = item;
	}
	return found;
}

export type RunOutcomeUpdaterOptions = {
	episodeLogPath?: string;
	eventLogPath?: string;
	outcomeLogPath?: string;
	reviewOutcomes?: ReviewOutcome[];
	actor?: string;
	nowMs?: number;
	store?: LearningStore;
	applyScores?: boolean;
	episodeIds?: string[];
};

export function runOutcomeUpdater(options: RunOutcomeUpdaterOptions = {}): OutcomeRunSummary {
	const nowMs = options.nowMs ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const actor = options.actor ?? 'outcome-updater';
	const runId = `outcome-${randomUUID()}`;
	const episodeLogPath = options.episodeLogPath ?? DEFAULT_EPISODE_LOG;
	const eventLogPath = options.eventLogPath ?? DEFAULT_EVENT_LOG;
	const outcomeLogPath = options.outcomeLogPath ?? DEFAULT_OUTCOME_LOG;
	const applyScores = options.applyScores ?? true;

	const events: ToolResultEvent[] = [];
	for (const line of readLines(eventLogPath)) {
		const parsed = parseToolResultEvent(line);
		if (parsed) events.push(parsed);
	}

	const existing = loadOutcomeRecords(outcomeLogPath);
	const latest = latestOutcomeByEpisode(existing);
	const alreadyApplied = new Set(existing.filter((record) => record.applied).map((record) => record.episodeId));

	const episodes: BridgeEpisode[] = [];
	for (const line of readLines(episodeLogPath)) {
		const parsed = parseBridgeEpisode(line);
		if (parsed) episodes.push(parsed);
	}

	let updated = 0;
	let scored = 0;
	const errors: string[] = [];
	let skipped = 0;

	const allowedEpisodes = options.episodeIds ? new Set(options.episodeIds) : null;
	for (const episode of episodes) {
		if (allowedEpisodes && !allowedEpisodes.has(episode.id)) continue;
		let agent: string;
		try {
			agent = validateAgent(episode.agent);
		} catch {
			errors.push(`episode ${episode.id}: invalid agent ${episode.agent}`);
			continue;
		}
		const checks = collectCheckResults(events, episode.id);
		const review = reviewOutcomeFor(options.reviewOutcomes, episode.id);
		const computed = computeEpisodeOutcome({ episode, checks, review });
		const previous = latest.get(episode.id);
		const identical =
			previous !== undefined &&
			previous.result === computed.result &&
			previous.hadCorrection === computed.hadCorrection;
		const memoryIds = episode.memoryIdsUsed ?? [];
		const previouslyApplied = new Set(
			previous?.memoryIdsApplied ??
			(previous?.applied ? previous.memoryIds : [])
		);
		// Dedupe: skip when the outcome is unchanged and there is nothing left
		// to apply (no memory ids, all already applied, or scoring disabled).
		const canApply = applyScores && Boolean(options.store);
		const hasPendingMemoryIds =
			canApply &&
			memoryIds.length > 0 &&
			memoryIds.some((id) => !previouslyApplied.has(id));
		if (identical && !hasPendingMemoryIds) {
			skipped += 1;
			continue;
		}
		let applied = false;
		const appliedMemoryIds: string[] = [];
		let signalApplied = false;
		if (applyScores && options.store && memoryIds.length > 0 && !alreadyApplied.has(episode.id)) {
			const signal = signalForUsedMemory({ result: computed.result, hadCorrection: computed.hadCorrection });
			if (signal === null) {
				applied = true;
				appliedMemoryIds.push(...memoryIds);
			} else {
				for (const memoryId of memoryIds) {
					if (previouslyApplied.has(memoryId)) {
						appliedMemoryIds.push(memoryId);
						continue;
					}
					try {
						options.store.applySignal(agent, memoryId, signal, { actor, nowMs });
						appliedMemoryIds.push(memoryId);
						signalApplied = true;
					} catch (error) {
						errors.push(`episode ${episode.id} memory ${memoryId}: ${errorMessage(error)}`);
					}
				}
				applied = appliedMemoryIds.length === memoryIds.length;
				if (signalApplied) scored += 1;
			}
		} else if (alreadyApplied.has(episode.id)) {
			applied = true;
			appliedMemoryIds.push(...(previous?.memoryIdsApplied ?? memoryIds));
		}

		const record: EpisodeOutcomeRecord = {
			ts: at,
			shadow: true,
			type: 'episode_outcome',
			id: randomUUID(),
			episodeId: episode.id,
			agent,
			result: computed.result,
			hadCorrection: computed.hadCorrection,
			source: computed.source,
			evidence: {
				checks,
				review,
				prNumber: review?.prNumber
			},
			memoryIds,
			memoryIdsApplied: appliedMemoryIds,
			applied,
			actor
		};

		try {
			mkdirSync(dirname(outcomeLogPath), { recursive: true, mode: 0o700 });
			appendFileSync(outcomeLogPath, JSON.stringify(record) + '\n', { mode: 0o600 });
			updated += 1;
		} catch (error) {
			errors.push(`episode ${episode.id}: ${errorMessage(error)}`);
		}
	}

	return {
		runId,
		actor,
		startedAt: at,
		finishedAt: new Date(nowMs).toISOString(),
		episodes: episodes.length,
		updated,
		scored,
		skipped,
		errors
	};
}
