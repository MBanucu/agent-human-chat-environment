// Read model for the WP11 learning surface. It reads the private learning store
// and the shadow JSONL logs without changing the bridge or prompts. Review
// decisions are the only writes and go through the review queue.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	LearningStore,
	StoreNotFoundError,
	StoreValidationError,
	type MemoryEntry,
	type MemoryKind,
	type MemoryStatus
} from '../../../../scripts/lib/learning-store.ts';
import {
	MaintenanceError,
	MaintenanceStore,
	type MaintainerAuditRow,
	type ReviewQueueItem
} from '../../../../scripts/lib/learning-maintenance.ts';
import { defaultContextManifestLogPath } from '../../../../scripts/lib/context-orchestrator.ts';
import { decideReviewItem, parseReviewDecision, type ReviewDecision } from '../../../../scripts/lib/learning-review.ts';

const DEFAULT_EPISODE_LOG = join(
	homedir(),
	'.local',
	'share',
	'agent-human-chat-environment',
	'episodes.jsonl'
);
const MANIFEST_READ_LIMIT = 500;
const EPISODE_READ_LIMIT = 500;
const TRACE_LIMIT = 12;
const SUMMARY_LIMIT = 8;
const UPDATE_LIMIT = 20;

export type LearningSurfacePaths = {
	dbPath?: string;
	manifestLogPath?: string;
	episodeLogPath?: string;
};

export type LearningSurfaceTraceItem = {
	id: string;
	kind: MemoryKind;
	confidence: number;
	source: string;
	text: string | null;
	included: boolean;
	truncated: boolean;
	reason: string | null;
};

export type LearningSurfaceTrace = {
	id: string;
	ts: string;
	episodeId: string;
	agent: string;
	messageId: number;
	mode: 'shadow' | 'active';
	injected: boolean;
	budgetTokens: number;
	tokenCount: number;
	truncated: boolean;
	memoryCount: number;
	line: string;
	items: LearningSurfaceTraceItem[];
};

export type LearningSurfaceSummary = {
	episodeId: string;
	agent: string;
	ts: string;
	result: string;
	learned: number;
	updated: number;
	proposed: number;
	line: string;
};

export type LearningSurfaceUpdate = {
	id: number;
	ts: string;
	action: MaintainerAuditRow['action'];
	agent: string;
	entryId: string | null;
	reviewId: number | null;
	reason: string;
	rolledBackAt: string | null;
};

export type LearningSurfaceAgent = {
	agent: string;
	counts: Record<MemoryStatus, number> & { total: number };
	pendingReviews: number;
};

export type LearningSurfaceDto = {
	roomId: string;
	shadowMode: true;
	available: boolean;
	agents: LearningSurfaceAgent[];
	traces: LearningSurfaceTrace[];
	summaries: LearningSurfaceSummary[];
	reviewQueue: ReviewQueueItem[];
	updates: LearningSurfaceUpdate[];
	generatedAt: string;
};

export class LearningSurfaceError extends Error {
	readonly code: 'invalid' | 'not_found' | 'forbidden' | 'conflict' | 'unavailable';

	constructor(code: LearningSurfaceError['code'], message: string) {
		super(message);
		this.code = code;
	}
}

type StoredManifestItem = {
	id: string;
	kind: MemoryKind;
	confidence: number;
	source: string;
	included: boolean;
	truncated: boolean;
	reason: string | null;
};

type StoredManifest = {
	id: string;
	ts: string;
	episodeId: string;
	agent: string;
	roomId: string;
	messageId: number;
	mode: 'shadow' | 'active';
	injected: boolean;
	budgetTokens: number;
	tokenCount: number;
	truncated: boolean;
	memoryIds: string[];
	items: StoredManifestItem[];
};

type StoredEpisode = {
	id: string;
	ts: string;
	agent: string;
	roomId: string;
	result: string;
};

function pathFromEnv(name: string, fallback: string): string {
	return process.env[name]?.trim() || fallback;
}

export function resolveLearningSurfacePaths(paths: LearningSurfacePaths = {}): Required<LearningSurfacePaths> {
	return {
		dbPath: paths.dbPath ?? pathFromEnv('LEARNING_DB', join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'learning', 'learning.db')),
		manifestLogPath: paths.manifestLogPath ?? defaultContextManifestLogPath(),
		episodeLogPath: paths.episodeLogPath ?? pathFromEnv('LEARNING_EPISODES', DEFAULT_EPISODE_LOG)
	};
}

function recordOf(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function asText(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

function asKind(value: unknown): MemoryKind | null {
	if (value === 'fact' || value === 'preference' || value === 'rule' || value === 'lesson' || value === 'observation') {
		return value;
	}
	return null;
}

function readJsonLines(path: string, limit: number): unknown[] {
	if (!existsSync(path)) return [];
	let raw: string;
	try {
		raw = readFileSync(path, 'utf8');
	} catch {
		// The surface is optional observability; an unreadable log is shown as empty.
		return [];
	}
	const lines = raw.split('\n').filter((line) => line.trim().length > 0).slice(-limit);
	const rows: unknown[] = [];
	for (const line of lines) {
		try {
			rows.push(JSON.parse(line) as unknown);
		} catch {
			// Malformed JSONL lines are skipped; other lines remain readable.
		}
	}
	return rows;
}

function parseManifest(value: unknown): StoredManifest | null {
	const record = recordOf(value);
	if (!record || record.type !== 'memory_recalled') return null;
	if (typeof record.id !== 'string' || typeof record.ts !== 'string' || typeof record.agent !== 'string') return null;
	if (typeof record.roomId !== 'string' || typeof record.episodeId !== 'string') return null;
	const mode = record.mode === 'active' ? 'active' : record.mode === 'shadow' ? 'shadow' : null;
	if (!mode) return null;
	const items: StoredManifestItem[] = [];
	const rawItems = Array.isArray(record.items) ? record.items : [];
	for (const rawItem of rawItems) {
		const item = recordOf(rawItem);
		const kind = item ? asKind(item.kind) : null;
		if (!item || !kind || typeof item.id !== 'string' || typeof item.source !== 'string') continue;
		items.push({
			id: item.id,
			kind,
			confidence: asNumber(item.confidence),
			source: item.source,
			included: asBoolean(item.included),
			truncated: asBoolean(item.truncated),
			reason: typeof item.reason === 'string' ? item.reason : null
		});
	}
	const memoryIds = Array.isArray(record.memoryIds)
		? record.memoryIds.filter((id): id is string => typeof id === 'string')
		: [];
	return {
		id: record.id,
		ts: record.ts,
		episodeId: record.episodeId,
		agent: record.agent,
		roomId: record.roomId,
		messageId: asNumber(record.messageId),
		mode,
		injected: asBoolean(record.injected),
		budgetTokens: asNumber(record.budgetTokens),
		tokenCount: asNumber(record.tokenCount),
		truncated: asBoolean(record.truncated),
		memoryIds,
		items
	};
}

function parseEpisode(value: unknown): StoredEpisode | null {
	const record = recordOf(value);
	if (!record || typeof record.id !== 'string' || typeof record.ts !== 'string') return null;
	if (typeof record.agent !== 'string' || typeof record.roomId !== 'string') return null;
	return {
		id: record.id,
		ts: record.ts,
		agent: record.agent,
		roomId: record.roomId,
		result: asText(record.result, 'unknown')
	};
}

function agentSet(roomAgents: string[]): Set<string> {
	return new Set(roomAgents.map((agent) => agent.trim().toLowerCase()).filter((agent) => agent.length > 0));
}

function traceLine(manifest: StoredManifest): string {
	const count = manifest.memoryIds.length;
	const noun = count === 1 ? 'memory' : 'memories';
	if (manifest.injected) return `Recalled ${count} ${noun} · ${manifest.tokenCount} tokens`;
	if (count === 0) return 'Would recall 0 memories (not injected)';
	return `Would recall ${count} ${noun} (not injected) · ${manifest.tokenCount} tokens`;
}

function emptyCounts(): LearningSurfaceAgent['counts'] {
	return { candidate: 0, active: 0, superseded: 0, retired: 0, rejected: 0, total: 0 };
}

function countsForAgent(store: LearningStore, agent: string): LearningSurfaceAgent['counts'] {
	try {
		const status = store.status(agent);
		if ('counts' in status) return { ...emptyCounts(), ...status.counts };
	} catch {
		// An invalid or absent agent bank has no visible counts.
	}
	return emptyCounts();
}

function traceItems(
	manifest: StoredManifest,
	store: LearningStore | null
): LearningSurfaceTraceItem[] {
	return manifest.items.map((item) => {
		let text: string | null = null;
		if (store) {
			try {
				text = store.get(manifest.agent, item.id)?.text ?? null;
			} catch {
				// A missing or invalid entry is shown as source-only.
			}
		}
		return { ...item, text };
	});
}

function buildSummaries(
	episodes: StoredEpisode[],
	audit: MaintainerAuditRow[],
	reviewQueue: ReviewQueueItem[],
	agents: Set<string>
): LearningSurfaceSummary[] {
	const reviewById = new Map(reviewQueue.map((item) => [item.id, item]));
	const summaries: LearningSurfaceSummary[] = [];
	for (const episode of episodes) {
		if (!agents.has(episode.agent.toLowerCase())) continue;
		const rows = audit.filter(
			(row) => row.bankId === `private:${episode.agent}` && row.evidence['episodeId'] === episode.id
		);
		let learned = 0;
		let proposed = 0;
		let updated = 0;
		for (const row of rows) {
			if (row.action !== 'extract') continue;
			if (row.after?.status === 'active') learned += 1;
			if (row.reviewId !== null) {
				proposed += 1;
				const decision = reviewById.get(row.reviewId);
				if (decision && decision.status !== 'pending') updated += 1;
			}
		}
		if (learned === 0 && proposed === 0 && updated === 0) continue;
		const parts: string[] = [];
		if (learned > 0) parts.push(`learned ${learned} memor${learned === 1 ? 'y' : 'ies'}`);
		if (updated > 0) parts.push(`updated ${updated}`);
		if (proposed > 0) parts.push(`proposed ${proposed} for review`);
		summaries.push({
			episodeId: episode.id,
			agent: episode.agent,
			ts: episode.ts,
			result: episode.result,
			learned,
			updated,
			proposed,
			line: parts.join(' · ')
		});
		if (summaries.length >= SUMMARY_LIMIT) break;
	}
	return summaries;
}

export function buildLearningSurface(input: {
	roomId: string;
	roomAgents: string[];
	paths?: LearningSurfacePaths;
	nowMs?: number;
}): LearningSurfaceDto {
	const paths = resolveLearningSurfacePaths(input.paths);
	const agents = agentSet(input.roomAgents);
	const available = existsSync(paths.dbPath);
	let store: LearningStore | null = null;
	let maintenance: MaintenanceStore | null = null;
	let reviewQueue: ReviewQueueItem[] = [];
	let audit: MaintainerAuditRow[] = [];
	const countsByAgent = new Map<string, LearningSurfaceAgent['counts']>();
	try {
		if (available) {
			store = new LearningStore(paths.dbPath);
			maintenance = new MaintenanceStore(paths.dbPath);
			reviewQueue = maintenance
				.listReviewQueue({})
				.filter((item) => agents.has(item.agent.toLowerCase()))
				.sort((a, b) => {
					if (a.status === 'pending' && b.status !== 'pending') return -1;
					if (a.status !== 'pending' && b.status === 'pending') return 1;
					return b.id - a.id;
				});
			audit = maintenance
				.listAudit({ limit: 200 })
				.filter((row) => {
					if (!row.bankId.startsWith('private:')) return false;
					return agents.has(row.bankId.slice('private:'.length).toLowerCase());
				});
			for (const agent of agents) countsByAgent.set(agent, countsForAgent(store, agent));
		}
		const manifests = readJsonLines(paths.manifestLogPath, MANIFEST_READ_LIMIT)
			.map(parseManifest)
			.filter((item): item is StoredManifest => item !== null)
			.filter((item) => item.roomId === input.roomId && agents.has(item.agent.toLowerCase()))
			.slice(-TRACE_LIMIT)
			.reverse();
		const traces: LearningSurfaceTrace[] = manifests.map((manifest) => ({
			id: manifest.id,
			ts: manifest.ts,
			episodeId: manifest.episodeId,
			agent: manifest.agent,
			messageId: manifest.messageId,
			mode: manifest.mode,
			injected: manifest.injected,
			budgetTokens: manifest.budgetTokens,
			tokenCount: manifest.tokenCount,
			truncated: manifest.truncated,
			memoryCount: manifest.memoryIds.length,
			line: traceLine(manifest),
			items: traceItems(manifest, store)
		}));
		const episodes = readJsonLines(paths.episodeLogPath, EPISODE_READ_LIMIT)
			.map(parseEpisode)
			.filter((item): item is StoredEpisode => item !== null)
			.filter((item) => item.roomId === input.roomId && agents.has(item.agent.toLowerCase()))
			.slice(-50)
			.reverse();
		const summaries = buildSummaries(episodes, audit, reviewQueue, agents);
		const updates: LearningSurfaceUpdate[] = audit
			.filter((row) => row.action !== 'extract')
			.slice(0, UPDATE_LIMIT)
			.map((row) => ({
				id: row.id,
				ts: row.ts,
				action: row.action,
				agent: row.bankId.startsWith('private:') ? row.bankId.slice('private:'.length) : row.bankId,
				entryId: row.entryId,
				reviewId: row.reviewId,
				reason: row.reason,
				rolledBackAt: row.rolledBackAt
			}));
		const pendingByAgent = new Map<string, number>();
		for (const item of reviewQueue) {
			if (item.status !== 'pending') continue;
			const key = item.agent.toLowerCase();
			pendingByAgent.set(key, (pendingByAgent.get(key) ?? 0) + 1);
		}
		return {
			roomId: input.roomId,
			shadowMode: true,
			available,
			agents: [...agents].sort().map((agent) => ({
				agent,
				counts: countsByAgent.get(agent) ?? emptyCounts(),
				pendingReviews: pendingByAgent.get(agent) ?? 0
			})),
			traces,
			summaries,
			reviewQueue,
			updates,
			generatedAt: new Date(input.nowMs ?? Date.now()).toISOString()
		};
	} finally {
		maintenance?.close();
		store?.close();
	}
}

export type ReviewQueueActionInput = {
	roomAgents: string[];
	reviewId: number;
	decision: unknown;
	actor: string;
	nowMs?: number;
	paths?: LearningSurfacePaths;
};

export type ReviewQueueAction = {
	item: ReviewQueueItem;
	entry: MemoryEntry;
	alreadyDecided: boolean;
};

export function reviewLearningItem(input: ReviewQueueActionInput): ReviewQueueAction {
	if (!Number.isInteger(input.reviewId) || input.reviewId < 1) {
		throw new LearningSurfaceError('invalid', 'reviewId must be a positive integer');
	}
	let decision: ReviewDecision;
	try {
		decision = parseReviewDecision(input.decision);
	} catch (error) {
		throw new LearningSurfaceError('invalid', error instanceof Error ? error.message : 'invalid decision');
	}
	const paths = resolveLearningSurfacePaths(input.paths);
	if (!existsSync(paths.dbPath)) throw new LearningSurfaceError('unavailable', 'learning store is not available');
	const agents = agentSet(input.roomAgents);
	const store = new LearningStore(paths.dbPath);
	const maintenance = new MaintenanceStore(paths.dbPath);
	try {
		let item: ReviewQueueItem;
		try {
			item = maintenance.getReviewItem(input.reviewId);
		} catch (error) {
			if (error instanceof MaintenanceError) throw new LearningSurfaceError('not_found', 'review item not found');
			throw error;
		}
		if (!agents.has(item.agent.toLowerCase())) {
			throw new LearningSurfaceError('not_found', 'review item not found');
		}
		if (item.status !== 'pending' && item.status !== decision) {
			throw new LearningSurfaceError('conflict', `review item is already ${item.status}`);
		}
		try {
			return decideReviewItem({
				store,
				maintenance,
				reviewId: input.reviewId,
				decision,
				actor: input.actor,
				nowMs: input.nowMs
			});
		} catch (error) {
			if (error instanceof MaintenanceError || error instanceof StoreValidationError) {
				throw new LearningSurfaceError('conflict', error.message);
			}
			if (error instanceof StoreNotFoundError) throw new LearningSurfaceError('not_found', error.message);
			throw error;
		}
	} finally {
		maintenance.close();
		store.close();
	}
}
