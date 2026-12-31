// Scheduled maintainer jobs for the learning harness (WP9): extract candidates
// from episodes, consolidate duplicates, promote proven memories to the agent's
// curated MEMORY.md core, retire stale entries, and roll back audited changes.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	retireIfStale,
	shouldPromote,
	type MemoryScore
} from './harness-scoring.ts';
import {
	MEMORY_KINDS,
	StoreValidationError,
	validateAgent,
	type AllStatus,
	type LearningStore,
	type MemoryEntry,
	type MemoryKind,
	type MemoryPatch
} from './learning-store.ts';
import { MAX_MEMORY_CANDIDATE_TEXT_CHARS } from './episode-candidates.ts';
import {
	MaintenanceError,
	type MaintainerAuditInput,
	type MaintainerAuditRow,
	type MaintenanceStore,
	type ReviewQueueItem
} from './learning-maintenance.ts';

export const MAINTAINER_JOBS = ['extract', 'consolidate', 'promote', 'retire'] as const;
export type MaintainerJob = (typeof MAINTAINER_JOBS)[number];

export const DEFAULT_EXTRACT_CONFIDENCE = 0.7;
export const DEFAULT_MEMORY_CORE_MAX_CHARS = 4000;
export const DEFAULT_EPISODE_LOG = join(
	homedir(),
	'.local',
	'share',
	'agent-human-chat-environment',
	'episodes.jsonl'
);
export const DEFAULT_WORKSPACES_DIR = join(homedir(), 'workspace', 'agent-human-chat-environment-agents');
export const MAINTAINER_ACTOR = 'maintainer';
const CORE_START = '<!-- learning-maintainer:start -->';
const CORE_END = '<!-- learning-maintainer:end -->';

export type MaintainerRunOptions = {
	store: LearningStore;
	maintenance: MaintenanceStore;
	agents?: string[];
	jobs?: MaintainerJob[];
	episodeLogPath?: string;
	workspacesDir?: string;
	actor?: string;
	nowMs?: number;
	runId?: string;
	lockTtlMs?: number;
	extractConfidenceThreshold?: number;
	memoryCoreMaxChars?: number;
};

export type ExtractSummary = {
	activeCreated: number;
	candidatesQueued: number;
	skippedExisting: number;
	invalid: number;
};

export type ConsolidateSummary = { superseded: number };
export type PromoteSummary = { promoted: number; alreadyPresent: number; skippedOverCap: number };
export type RetireSummary = { retired: number };

export type BankMaintainerSummary = {
	agent: string;
	bankId: string;
	skippedLocked: boolean;
	extracted: ExtractSummary;
	consolidated: ConsolidateSummary;
	promoted: PromoteSummary;
	retired: RetireSummary;
	errors: string[];
};

export type MaintainerRunSummary = {
	runId: string;
	actor: string;
	startedAt: string;
	finishedAt: string;
	banks: BankMaintainerSummary[];
};

type EpisodeLine = {
	id: string;
	agent: string;
	memoryCandidates?: unknown;
};

type ExtractionCandidate = {
	index: number;
	kind: MemoryKind;
	text: string;
	source: string;
	confidence: number;
	requiresApproval: boolean;
};

function emptyExtract(): ExtractSummary {
	return { activeCreated: 0, candidatesQueued: 0, skippedExisting: 0, invalid: 0 };
}

function emptyBankSummary(agent: string): BankMaintainerSummary {
	return {
		agent,
		bankId: `private:${agent}`,
		skippedLocked: false,
		extracted: emptyExtract(),
		consolidated: { superseded: 0 },
		promoted: { promoted: 0, alreadyPresent: 0, skippedOverCap: 0 },
		retired: { retired: 0 },
		errors: []
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readEpisodeLines(path: string): string[] {
	if (!existsSync(path)) return [];
	const text = readFileSync(path, 'utf8');
	if (!text) return [];
	const lines = text.split('\n');
	if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
	return lines;
}

function parseEpisodeLine(raw: string): EpisodeLine | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (typeof record.agent !== 'string' || !record.agent.trim()) return null;
	const explicitId = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : null;
	// Early shadow episodes predate the explicit id field. Their transcript
	// message id is stable and unique, so older logs remain readable when a
	// newly discovered agent replays from checkpoint zero.
	const legacyId =
		typeof record.transcriptMessageId === 'string' && record.transcriptMessageId.trim()
			? record.transcriptMessageId.trim()
			: null;
	const id = explicitId ?? legacyId;
	if (!id) return null;
	return {
		id,
		agent: record.agent.trim(),
		memoryCandidates: record.memoryCandidates
	};
}

function discoverAgents(store: LearningStore, lines: string[]): string[] {
	const agents = new Set<string>();
	const status = store.status() as AllStatus;
	for (const bank of status.banks) agents.add(bank.agent);
	for (const line of lines) {
		const episode = parseEpisodeLine(line);
		if (!episode) continue;
		try {
			agents.add(validateAgent(episode.agent));
		} catch {
			// ignore an episode with an invalid agent name; extraction reports it
		}
	}
	return [...agents].sort();
}

function safeKeyPart(value: string): string {
	return value.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120);
}

function parseCandidates(episode: EpisodeLine, errors: string[]): {
	valid: ExtractionCandidate[];
	invalid: number;
} {
	if (episode.memoryCandidates === undefined || episode.memoryCandidates === null) {
		return { valid: [], invalid: 0 };
	}
	if (!Array.isArray(episode.memoryCandidates)) {
		errors.push(`episode ${episode.id}: memoryCandidates must be an array`);
		return { valid: [], invalid: 1 };
	}
	const valid: ExtractionCandidate[] = [];
	let invalid = 0;
	for (let index = 0; index < episode.memoryCandidates.length; index += 1) {
		const raw = episode.memoryCandidates[index];
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			errors.push(`episode ${episode.id} candidate ${index + 1}: not an object`);
			invalid += 1;
			continue;
		}
		const record = raw as Record<string, unknown>;
		const kind = record.kind;
		const text = record.text;
		if (typeof kind !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(kind)) {
			errors.push(`episode ${episode.id} candidate ${index + 1}: invalid kind`);
			invalid += 1;
			continue;
		}
		if (typeof text !== 'string' || !text.trim()) {
			errors.push(`episode ${episode.id} candidate ${index + 1}: empty text`);
			invalid += 1;
			continue;
		}
		if (text.trim().length > MAX_MEMORY_CANDIDATE_TEXT_CHARS) {
			errors.push(
				`episode ${episode.id} candidate ${index + 1}: text exceeds ${MAX_MEMORY_CANDIDATE_TEXT_CHARS} characters`
			);
			invalid += 1;
			continue;
		}
		const confidence =
			record.confidence === undefined ? 0.6 : typeof record.confidence === 'number' ? record.confidence : Number.NaN;
		if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
			errors.push(`episode ${episode.id} candidate ${index + 1}: confidence must be between 0 and 1`);
			invalid += 1;
			continue;
		}
		const source =
			typeof record.source === 'string' && record.source.trim()
				? record.source.trim()
				: `episode:${episode.id}`;
		const requiresApproval = record.requiresApproval === true;
		valid.push({
			index,
			kind: kind as MemoryKind,
			text: text.trim(),
			source,
			confidence,
			requiresApproval
		});
	}
	return { valid, invalid };
}

function findByIdempotencyKey(store: LearningStore, agent: string, key: string): MemoryEntry | null {
	return store.findByIdempotencyKey(agent, key);
}

function extractAgent(
	options: {
		store: LearningStore;
		maintenance: MaintenanceStore;
		agent: string;
		lines: string[];
		runId: string;
		actor: string;
		at: string;
		threshold: number;
	},
	summary: BankMaintainerSummary
): void {
	const { store, maintenance, agent, lines, runId, actor, at, threshold } = options;
	const bankId = `private:${agent}`;
	const checkpoint = maintenance.getCheckpoint('extract', bankId);
	const start = checkpoint === null ? 0 : Number(checkpoint);
	const from = Number.isInteger(start) && start >= 0 ? start : 0;
	for (let index = from; index < lines.length; index += 1) {
		const episode = parseEpisodeLine(lines[index]);
		if (!episode) {
			summary.errors.push(`episode line ${index + 1}: invalid JSON or missing id/agent`);
			continue;
		}
		if (episode.agent !== agent) continue;
		const parsed = parseCandidates(episode, summary.errors);
		summary.extracted.invalid += parsed.invalid;
		for (const candidate of parsed.valid) {
			const idempotencyKey = `maintainer-extract:${safeKeyPart(episode.id)}:${candidate.index}`;
			if (findByIdempotencyKey(store, agent, idempotencyKey)) {
				summary.extracted.skippedExisting += 1;
				continue;
			}
			const lowConfidence = candidate.confidence < threshold;
			const needsApproval = candidate.requiresApproval || lowConfidence;
			const status = needsApproval ? 'candidate' : 'active';
			const source = candidate.requiresApproval
				? `episode:${episode.id}; agent-cited-source: ${candidate.source}`
				: candidate.source;
			try {
				const entry = store.remember(agent, {
					kind: candidate.kind,
					text: candidate.text,
					source,
					confidence: candidate.confidence,
					status,
					idempotencyKey
				});
				let review: { item: ReviewQueueItem; created: boolean } | null = null;
				try {
					if (needsApproval) {
						review = maintenance.enqueueReview({
							createdAt: at,
							bankId: entry.bankId,
							agent,
							kind: entry.kind,
							text: entry.text,
							source: entry.source,
							confidence: entry.confidence,
							reason: candidate.requiresApproval
								? 'automatic episode extraction requires owner approval'
								: `extracted confidence ${candidate.confidence} is below ${threshold}`,
							entryId: entry.id
						});
					}
					maintenance.recordAudit({
						ts: at,
						runId,
						actor,
						bankId: entry.bankId,
						action: 'extract',
						entryId: entry.id,
						reviewId: review?.item.id ?? null,
						reason: candidate.requiresApproval
							? 'queued automatic episode extraction for owner approval'
							: lowConfidence
								? 'queued low-confidence extracted candidate for review'
								: 'extracted active memory from episode',
						evidence: {
							episodeId: episode.id,
							candidateIndex: candidate.index,
							confidence: candidate.confidence,
							threshold,
							requiresApproval: candidate.requiresApproval
						},
						before: null,
						after: entry
					});
				} catch (error) {
					if (review?.created) {
						maintenance.decideReview(review.item.id, 'rejected', actor, at);
					}
					store.restoreEntrySnapshot(agent, entry.id, null, { actor, nowMs: Date.parse(at) });
					throw error;
				}
				if (needsApproval) summary.extracted.candidatesQueued += 1;
				else summary.extracted.activeCreated += 1;
			} catch (error) {
				summary.errors.push(`episode ${episode.id} candidate ${candidate.index + 1}: ${errorMessage(error)}`);
			}
		}
	}
	if (lines.length !== from) {
		maintenance.setCheckpoint('extract', bankId, String(lines.length), at);
	}
}

function normalizedText(text: string): string {
	return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function auditedUpdate(
	store: LearningStore,
	maintenance: MaintenanceStore,
	agent: string,
	before: MemoryEntry,
	patch: MemoryPatch,
	audit: Omit<MaintainerAuditInput, 'before' | 'after' | 'entryId'>
): MemoryEntry {
	const after = store.update(agent, before.id, patch);
	try {
		maintenance.recordAudit({ ...audit, entryId: before.id, before, after });
	} catch (error) {
		store.restoreEntrySnapshot(agent, before.id, before, { actor: audit.actor });
		throw error;
	}
	return after;
}

function consolidateAgent(
	options: { store: LearningStore; maintenance: MaintenanceStore; agent: string; runId: string; actor: string; at: string },
	summary: BankMaintainerSummary
): void {
	const { store, maintenance, agent, runId, actor, at } = options;
	const active = store.list(agent, { status: 'active', limit: 200 });
	const groups = new Map<string, MemoryEntry[]>();
	for (const entry of active) {
		const key = `${entry.kind}\u0000${normalizedText(entry.text)}`;
		const group = groups.get(key);
		if (group) group.push(entry);
		else groups.set(key, [entry]);
	}
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const sorted = [...group].sort(
			(a, b) =>
				b.confidence - a.confidence ||
				b.wins - a.wins ||
				a.createdAt.localeCompare(b.createdAt) ||
				a.id.localeCompare(b.id)
		);
		const canonical = sorted[0];
		for (const duplicate of sorted.slice(1)) {
			try {
				auditedUpdate(store, maintenance, agent, duplicate, { status: 'superseded', supersededBy: canonical.id }, {
					ts: at,
					runId,
					actor,
					bankId: duplicate.bankId,
					action: 'consolidate',
					reason: `merged duplicate of ${canonical.id}`,
					evidence: { duplicateOf: canonical.id, groupSize: group.length }
				});
				summary.consolidated.superseded += 1;
			} catch (error) {
				summary.errors.push(`consolidate ${duplicate.id}: ${errorMessage(error)}`);
			}
		}
	}
}

function scoreOf(entry: MemoryEntry): MemoryScore {
	return {
		confidence: entry.confidence,
		status: entry.status === 'active' || entry.status === 'superseded' || entry.status === 'retired' ? entry.status : 'active',
		uses: entry.uses,
		wins: entry.wins,
		losses: entry.losses,
		createdAt: Date.parse(entry.createdAt) || 0,
		lastUsedAt: entry.lastUsedAt === null ? null : Date.parse(entry.lastUsedAt) || null
	};
}

function bulletFor(entry: MemoryEntry): string {
	const text = entry.text.replace(/\s+/g, ' ').trim();
	return `- [mem:${entry.id}] [${entry.kind}] ${text} (source: ${entry.source}; confidence: ${entry.confidence.toFixed(2)}; wins: ${entry.wins})`;
}

function addManagedBullet(current: string, bullet: string, maxChars: number): string | null {
	const startAt = current.indexOf(CORE_START);
	const endAt = current.indexOf(CORE_END);
	let next: string;
	if (startAt >= 0 && endAt > startAt) {
		next = `${current.slice(0, endAt)}${bullet}\n${current.slice(endAt)}`;
	} else {
		const block = `${CORE_START}\n${bullet}\n${CORE_END}\n`;
		const trimmed = current.replace(/\s+$/, '');
		next = trimmed ? `${trimmed}\n\n${block}` : block;
	}
	return next.length > maxChars ? null : next;
}

function promoteAgent(
	options: {
		store: LearningStore;
		maintenance: MaintenanceStore;
		agent: string;
		workspacesDir: string;
		memoryCoreMaxChars: number;
		runId: string;
		actor: string;
		at: string;
	},
	summary: BankMaintainerSummary
): void {
	const { store, maintenance, agent, workspacesDir, memoryCoreMaxChars, runId, actor, at } = options;
	const active = store.list(agent, { status: 'active', limit: 200 });
	for (const entry of active) {
		if (!shouldPromote(scoreOf(entry))) continue;
		const file = join(workspacesDir, agent, 'MEMORY.md');
		try {
			const existed = existsSync(file);
			const beforeText = existed ? readFileSync(file, 'utf8') : null;
			const current = beforeText ?? '';
			if (current.includes(`[mem:${entry.id}]`)) {
				summary.promoted.alreadyPresent += 1;
				continue;
			}
			const next = addManagedBullet(current, bulletFor(entry), memoryCoreMaxChars);
			if (next === null) {
				summary.promoted.skippedOverCap += 1;
				continue;
			}
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			writeFileSync(file, next, { mode: 0o600 });
			chmodSync(file, 0o600);
			try {
				maintenance.recordAudit({
					ts: at,
					runId,
					actor,
					bankId: entry.bankId,
					action: 'promote',
					entryId: entry.id,
					reason: 'promoted to curated core memory',
					evidence: { path: file, wins: entry.wins, confidence: entry.confidence },
					before: entry,
					after: entry,
					filePath: file,
					fileBefore: beforeText,
					fileAfter: next
				});
			} catch (error) {
				if (beforeText === null) unlinkSync(file);
				else writeFileSync(file, beforeText, { mode: 0o600 });
				throw error;
			}
			summary.promoted.promoted += 1;
		} catch (error) {
			summary.errors.push(`promote ${entry.id}: ${errorMessage(error)}`);
		}
	}
}

function retireAgent(
	options: { store: LearningStore; maintenance: MaintenanceStore; agent: string; runId: string; actor: string; at: string; nowMs: number },
	summary: BankMaintainerSummary
): void {
	const { store, maintenance, agent, runId, actor, at, nowMs } = options;
	const active = store.list(agent, { status: 'active', limit: 200 });
	for (const entry of active) {
		const result = retireIfStale(scoreOf(entry), nowMs);
		if (result.status !== 'retired' || entry.status === 'retired') continue;
		try {
			auditedUpdate(store, maintenance, agent, entry, { status: 'retired' }, {
				ts: at,
				runId,
				actor,
				bankId: entry.bankId,
				action: 'retire',
				reason: 'unused for 30 days with zero uses',
				evidence: { createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, uses: entry.uses }
			});
			summary.retired.retired += 1;
		} catch (error) {
			summary.errors.push(`retire ${entry.id}: ${errorMessage(error)}`);
		}
	}
}

function memoryStateEqual(a: MemoryEntry | null, b: MemoryEntry | null): boolean {
	if (a === null || b === null) return a === b;
	return (
		a.id === b.id &&
		a.bankId === b.bankId &&
		a.kind === b.kind &&
		a.text === b.text &&
		a.source === b.source &&
		a.confidence === b.confidence &&
		a.status === b.status &&
		a.validFrom === b.validFrom &&
		a.validUntil === b.validUntil &&
		a.supersedes === b.supersedes &&
		a.supersededBy === b.supersededBy &&
		a.uses === b.uses &&
		a.wins === b.wins &&
		a.losses === b.losses &&
		a.lastUsedAt === b.lastUsedAt &&
		a.createdBy === b.createdBy &&
		a.createdAt === b.createdAt
	);
}

export function runMaintainer(options: MaintainerRunOptions): MaintainerRunSummary {
	const store = options.store;
	const maintenance = options.maintenance;
	const jobs = options.jobs ?? [...MAINTAINER_JOBS];
	for (const job of jobs) {
		if (!(MAINTAINER_JOBS as readonly string[]).includes(job)) {
			throw new StoreValidationError(`unknown maintainer job: ${job}`);
		}
	}
	const nowMs = options.nowMs ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const actor = options.actor ?? MAINTAINER_ACTOR;
	const runId = options.runId ?? `maintainer-${randomUUID()}`;
	const episodeLogPath = options.episodeLogPath ?? DEFAULT_EPISODE_LOG;
	const workspacesDir = options.workspacesDir ?? DEFAULT_WORKSPACES_DIR;
	const threshold = options.extractConfidenceThreshold ?? DEFAULT_EXTRACT_CONFIDENCE;
	if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
		throw new StoreValidationError('extract confidence threshold must be between 0 and 1');
	}
	const memoryCoreMaxChars = options.memoryCoreMaxChars ?? DEFAULT_MEMORY_CORE_MAX_CHARS;
	if (!Number.isInteger(memoryCoreMaxChars) || memoryCoreMaxChars < 200) {
		throw new StoreValidationError('memory core character limit must be at least 200');
	}
	const lines = jobs.includes('extract') ? readEpisodeLines(episodeLogPath) : [];
	const agents = options.agents
		? [...new Set(options.agents.map((agent) => validateAgent(agent)))].sort()
		: discoverAgents(store, lines);
	const run: MaintainerRunSummary = { runId, actor, startedAt: at, finishedAt: at, banks: [] };
	for (const agent of agents) {
		const summary = emptyBankSummary(agent);
		const bankId = summary.bankId;
		const owner = `${runId}:${agent}`;
		if (!maintenance.claimLock(bankId, owner, nowMs, options.lockTtlMs ?? 60_000)) {
			summary.skippedLocked = true;
			run.banks.push(summary);
			continue;
		}
		try {
			if (jobs.includes('extract')) {
				extractAgent(
					{ store, maintenance, agent, lines, runId, actor, at, threshold },
					summary
				);
			}
			if (jobs.includes('consolidate')) {
				consolidateAgent({ store, maintenance, agent, runId, actor, at }, summary);
			}
			if (jobs.includes('promote')) {
				promoteAgent(
					{ store, maintenance, agent, workspacesDir, memoryCoreMaxChars, runId, actor, at },
					summary
				);
			}
			if (jobs.includes('retire')) {
				retireAgent({ store, maintenance, agent, runId, actor, at, nowMs }, summary);
			}
		} finally {
			maintenance.releaseLock(bankId, owner);
		}
		run.banks.push(summary);
	}
	run.finishedAt = new Date(nowMs).toISOString();
	return run;
}

function agentFromBank(bankId: string): string {
	if (!bankId.startsWith('private:')) throw new MaintenanceError(`cannot roll back non-private bank: ${bankId}`);
	return validateAgent(bankId.slice('private:'.length));
}

export function rollbackMaintainerAudit(options: {
	store: LearningStore;
	maintenance: MaintenanceStore;
	auditId: number;
	actor?: string;
	nowMs?: number;
}): MaintainerAuditRow {
	const { store, maintenance, auditId } = options;
	const actor = options.actor ?? MAINTAINER_ACTOR;
	const nowMs = options.nowMs ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const audit = maintenance.getAudit(auditId);
	if (audit.action === 'rollback') throw new MaintenanceError('cannot roll back a rollback audit row');
	if (audit.rolledBackAt !== null) throw new MaintenanceError(`maintainer audit row ${auditId} was already rolled back`);
	const agent = agentFromBank(audit.bankId);
	const memoryChanged = !memoryStateEqual(audit.before, audit.after);
	let currentEntry: MemoryEntry | null = null;
	if (memoryChanged) {
		if (!audit.entryId) throw new MaintenanceError(`audit row ${auditId} has no memory entry to restore`);
		currentEntry = store.get(agent, audit.entryId);
		if (!memoryStateEqual(currentEntry, audit.after)) {
			throw new MaintenanceError(`memory entry changed since audit row ${auditId}; rollback refused`);
		}
	}
	let currentFile: string | null = null;
	if (audit.filePath !== null) {
		currentFile = existsSync(audit.filePath) ? readFileSync(audit.filePath, 'utf8') : null;
		if (currentFile !== audit.fileAfter) {
			throw new MaintenanceError(`memory core file changed since audit row ${auditId}; rollback refused`);
		}
	}
	try {
		if (audit.reviewId !== null) {
			maintenance.decideReview(audit.reviewId, 'rejected', actor, at);
		}
		if (memoryChanged && audit.entryId) {
			store.restoreEntrySnapshot(agent, audit.entryId, audit.before, { actor, nowMs });
		}
		if (audit.filePath !== null) {
			if (audit.fileBefore === null) {
				if (existsSync(audit.filePath)) unlinkSync(audit.filePath);
			} else {
				mkdirSync(dirname(audit.filePath), { recursive: true, mode: 0o700 });
				writeFileSync(audit.filePath, audit.fileBefore, { mode: 0o600 });
				chmodSync(audit.filePath, 0o600);
			}
		}
		const row = maintenance.recordAudit({
			ts: at,
			runId: `rollback-${randomUUID()}`,
			actor,
			bankId: audit.bankId,
			action: 'rollback',
			entryId: audit.entryId,
			reviewId: audit.reviewId,
			reason: `rollback of maintainer audit #${audit.id}`,
			evidence: { rolledBackAuditId: audit.id, originalAction: audit.action },
			before: audit.after,
			after: audit.before,
			filePath: audit.filePath,
			fileBefore: audit.fileAfter,
			fileAfter: audit.fileBefore
		});
		maintenance.markRolledBack(audit.id, at);
		return row;
	} catch (error) {
		if (memoryChanged && audit.entryId) {
			store.restoreEntrySnapshot(agent, audit.entryId, currentEntry, { actor, nowMs });
		}
		if (audit.filePath !== null) {
			if (currentFile === null) {
				if (existsSync(audit.filePath)) unlinkSync(audit.filePath);
			} else {
				mkdirSync(dirname(audit.filePath), { recursive: true, mode: 0o700 });
				writeFileSync(audit.filePath, currentFile, { mode: 0o600 });
				chmodSync(audit.filePath, 0o600);
			}
		}
		if (error instanceof MaintenanceError) throw error;
		throw new MaintenanceError(`rollback failed: ${errorMessage(error)}`);
	}
}
