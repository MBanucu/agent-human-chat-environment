// Durable state for the WP9 maintainer workers: locks, checkpoints, review
// queue and the maintainer audit/rollback log. It lives in the same learning.db
// file as LearningStore, with its own connection so maintenance state stays
// separate from memory-entry transactions.
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	MEMORY_KINDS,
	parseMemorySnapshot,
	type MemoryEntry,
	type MemoryKind
} from './learning-store.ts';

export const MAINTAINER_ACTIONS = ['extract', 'consolidate', 'promote', 'retire', 'rollback'] as const;
export type MaintainerAction = (typeof MAINTAINER_ACTIONS)[number];

export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export type ReviewQueueItem = {
	id: number;
	createdAt: string;
	bankId: string;
	agent: string;
	kind: MemoryKind;
	text: string;
	source: string;
	confidence: number;
	reason: string;
	status: ReviewStatus;
	decidedAt: string | null;
	decidedBy: string | null;
	entryId: string | null;
};

export type ReviewQueueInput = {
	createdAt: string;
	bankId: string;
	agent: string;
	kind: MemoryKind;
	text: string;
	source: string;
	confidence: number;
	reason: string;
	entryId?: string | null;
};

export type MaintainerAuditRow = {
	id: number;
	ts: string;
	runId: string;
	actor: string;
	bankId: string;
	action: MaintainerAction;
	entryId: string | null;
	reviewId: number | null;
	reason: string;
	evidence: Record<string, unknown>;
	before: MemoryEntry | null;
	after: MemoryEntry | null;
	filePath: string | null;
	fileBefore: string | null;
	fileAfter: string | null;
	rolledBackAt: string | null;
};

export type MaintainerAuditInput = {
	ts: string;
	runId: string;
	actor: string;
	bankId: string;
	action: MaintainerAction;
	entryId?: string | null;
	reviewId?: number | null;
	reason: string;
	evidence?: Record<string, unknown>;
	before?: MemoryEntry | null;
	after?: MemoryEntry | null;
	filePath?: string | null;
	fileBefore?: string | null;
	fileAfter?: string | null;
};

export class MaintenanceError extends Error {}

function rowString(row: Record<string, unknown>, key: string): string {
	const value = row[key];
	if (typeof value !== 'string') throw new MaintenanceError(`maintainer row is missing text field ${key}`);
	return value;
}

function rowNullableString(row: Record<string, unknown>, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined) return null;
	if (typeof value !== 'string') throw new MaintenanceError(`maintainer row has invalid text field ${key}`);
	return value;
}

function rowNumber(row: Record<string, unknown>, key: string): number {
	const value = row[key];
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new MaintenanceError(`maintainer row has invalid number field ${key}`);
	}
	return value;
}

function rowKind(value: string): MemoryKind {
	if (!(MEMORY_KINDS as readonly string[]).includes(value)) {
		throw new MaintenanceError(`maintainer row has invalid memory kind ${value}`);
	}
	return value as MemoryKind;
}

function rowAction(value: string): MaintainerAction {
	if (!(MAINTAINER_ACTIONS as readonly string[]).includes(value)) {
		throw new MaintenanceError(`maintainer row has invalid audit action ${value}`);
	}
	return value as MaintainerAction;
}

function rowReviewStatus(value: string): ReviewStatus {
	if (!(REVIEW_STATUSES as readonly string[]).includes(value)) {
		throw new MaintenanceError(`maintainer row has invalid review status ${value}`);
	}
	return value as ReviewStatus;
}

function reviewRow(value: unknown): ReviewQueueItem {
	if (!value || typeof value !== 'object') throw new MaintenanceError('review queue row is invalid');
	const row = value as Record<string, unknown>;
	return {
		id: rowNumber(row, 'id'),
		createdAt: rowString(row, 'created_at'),
		bankId: rowString(row, 'bank_id'),
		agent: rowString(row, 'agent'),
		kind: rowKind(rowString(row, 'kind')),
		text: rowString(row, 'text'),
		source: rowString(row, 'source'),
		confidence: rowNumber(row, 'confidence'),
		reason: rowString(row, 'reason'),
		status: rowReviewStatus(rowString(row, 'status')),
		decidedAt: rowNullableString(row, 'decided_at'),
		decidedBy: rowNullableString(row, 'decided_by'),
		entryId: rowNullableString(row, 'entry_id')
	};
}

function parseEvidence(value: unknown): Record<string, unknown> {
	if (typeof value !== 'string' || value === '') return {};
	const parsed = JSON.parse(value) as unknown;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new MaintenanceError('maintainer audit evidence is invalid');
	}
	return parsed as Record<string, unknown>;
}

function auditRow(value: unknown): MaintainerAuditRow {
	if (!value || typeof value !== 'object') throw new MaintenanceError('maintainer audit row is invalid');
	const row = value as Record<string, unknown>;
	return {
		id: rowNumber(row, 'id'),
		ts: rowString(row, 'ts'),
		runId: rowString(row, 'run_id'),
		actor: rowString(row, 'actor'),
		bankId: rowString(row, 'bank_id'),
		action: rowAction(rowString(row, 'action')),
		entryId: rowNullableString(row, 'entry_id'),
		reviewId: row['review_id'] === null || row['review_id'] === undefined ? null : rowNumber(row, 'review_id'),
		reason: rowString(row, 'reason'),
		evidence: parseEvidence(row['evidence_json']),
		before: parseMemorySnapshot(row['before_json']),
		after: parseMemorySnapshot(row['after_json']),
		filePath: rowNullableString(row, 'file_path'),
		fileBefore: rowNullableString(row, 'file_before'),
		fileAfter: rowNullableString(row, 'file_after'),
		rolledBackAt: rowNullableString(row, 'rolled_back_at')
	};
}

export class MaintenanceStore {
	private readonly db: DatabaseSync;

	constructor(dbPath: string) {
		if (dbPath !== ':memory:') {
			mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
		}
		this.db = new DatabaseSync(dbPath);
		if (dbPath !== ':memory:') {
			try {
				chmodSync(dbPath, 0o600);
			} catch {
				// best-effort hardening on filesystems without chmod
			}
		}
		this.db.exec('PRAGMA journal_mode = WAL');
		this.db.exec('PRAGMA foreign_keys = ON');
		this.db.exec('PRAGMA busy_timeout = 5000');
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS maintainer_audit (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts TEXT NOT NULL,
				run_id TEXT NOT NULL,
				actor TEXT NOT NULL,
				bank_id TEXT NOT NULL,
				action TEXT NOT NULL CHECK (action IN ('extract', 'consolidate', 'promote', 'retire', 'rollback')),
				entry_id TEXT,
				review_id INTEGER,
				reason TEXT NOT NULL,
				evidence_json TEXT NOT NULL,
				before_json TEXT,
				after_json TEXT,
				file_path TEXT,
				file_before TEXT,
				file_after TEXT,
				rolled_back_at TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_maintainer_audit_bank
				ON maintainer_audit(bank_id, id);
			CREATE TABLE IF NOT EXISTS maintainer_review_queue (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				created_at TEXT NOT NULL,
				bank_id TEXT NOT NULL,
				agent TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'rule', 'lesson', 'observation')),
				text TEXT NOT NULL,
				source TEXT NOT NULL,
				confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
				reason TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
				decided_at TEXT,
				decided_by TEXT,
				entry_id TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_maintainer_review_bank
				ON maintainer_review_queue(bank_id, status, id);
			CREATE TABLE IF NOT EXISTS maintainer_checkpoints (
				worker TEXT NOT NULL,
				bank_id TEXT NOT NULL,
				cursor TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (worker, bank_id)
			);
			CREATE TABLE IF NOT EXISTS maintainer_locks (
				bank_id TEXT PRIMARY KEY,
				owner TEXT NOT NULL,
				acquired_at TEXT NOT NULL,
				expires_at TEXT NOT NULL
			);
		`);
	}

	close(): void {
		this.db.close();
	}

	private transaction<T>(work: () => T): T {
		this.db.exec('BEGIN IMMEDIATE');
		try {
			const result = work();
			this.db.exec('COMMIT');
			return result;
		} catch (error) {
			try {
				this.db.exec('ROLLBACK');
			} catch {
				// transaction already rolled back
			}
			throw error;
		}
	}

	claimLock(bankId: string, owner: string, nowMs: number, ttlMs = 60_000): boolean {
		const nowIso = new Date(nowMs).toISOString();
		const expiresIso = new Date(nowMs + ttlMs).toISOString();
		return this.transaction(() => {
			this.db.prepare('DELETE FROM maintainer_locks WHERE expires_at <= ?').run(nowIso);
			const existing = this.db.prepare('SELECT owner FROM maintainer_locks WHERE bank_id = ?').get(bankId);
			if (existing) return false;
			this.db
				.prepare('INSERT INTO maintainer_locks (bank_id, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)')
				.run(bankId, owner, nowIso, expiresIso);
			return true;
		});
	}

	releaseLock(bankId: string, owner: string): void {
		this.db.prepare('DELETE FROM maintainer_locks WHERE bank_id = ? AND owner = ?').run(bankId, owner);
	}

	getCheckpoint(worker: string, bankId: string): string | null {
		const row = this.db
			.prepare('SELECT cursor FROM maintainer_checkpoints WHERE worker = ? AND bank_id = ?')
			.get(worker, bankId);
		if (!row) return null;
		return rowString(row as Record<string, unknown>, 'cursor');
	}

	setCheckpoint(worker: string, bankId: string, cursor: string, at: string): void {
		this.db
			.prepare(
				`INSERT INTO maintainer_checkpoints (worker, bank_id, cursor, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(worker, bank_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`
			)
			.run(worker, bankId, cursor, at);
	}

	getReviewItem(id: number): ReviewQueueItem {
		const row = this.db.prepare('SELECT * FROM maintainer_review_queue WHERE id = ?').get(id);
		if (!row) throw new MaintenanceError(`review queue item not found: ${id}`);
		return reviewRow(row);
	}

	enqueueReview(input: ReviewQueueInput): { item: ReviewQueueItem; created: boolean } {
		if (!input.text.trim()) throw new MaintenanceError('review item text must not be empty');
		if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
			throw new MaintenanceError('review item confidence must be between 0 and 1');
		}
		return this.transaction(() => {
			const existing = this.db
				.prepare(
					`SELECT * FROM maintainer_review_queue
					 WHERE bank_id = ? AND kind = ? AND text = ? AND source = ? AND status = 'pending'`
				)
				.get(input.bankId, input.kind, input.text, input.source);
			if (existing) return { item: reviewRow(existing), created: false };
			const result = this.db
				.prepare(
					`INSERT INTO maintainer_review_queue
					 (created_at, bank_id, agent, kind, text, source, confidence, reason, status, entry_id)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
				)
				.run(
					input.createdAt,
					input.bankId,
					input.agent,
					input.kind,
					input.text,
					input.source,
					input.confidence,
					input.reason,
					input.entryId ?? null
				);
			return { item: this.getReviewItem(Number(result.lastInsertRowid)), created: true };
		});
	}

	listReviewQueue(options: { agent?: string; status?: ReviewStatus } = {}): ReviewQueueItem[] {
		const bindings: string[] = [];
		let where = '';
		if (options.agent) {
			where += ' WHERE agent = ?';
			bindings.push(options.agent);
		}
		if (options.status) {
			where += where ? ' AND status = ?' : ' WHERE status = ?';
			bindings.push(options.status);
		}
		const rows = this.db
			.prepare(`SELECT * FROM maintainer_review_queue${where} ORDER BY id ASC LIMIT 500`)
			.all(...bindings);
		return rows.map(reviewRow);
	}

	decideReview(id: number, status: 'approved' | 'rejected', actor: string, at: string): ReviewQueueItem {
		if (status !== 'approved' && status !== 'rejected') {
			throw new MaintenanceError('review decision must be approved or rejected');
		}
		const result = this.db
			.prepare('UPDATE maintainer_review_queue SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
			.run(status, at, actor, id);
		if (Number(result.changes) === 0) throw new MaintenanceError(`review queue item not found: ${id}`);
		return this.getReviewItem(id);
	}

	recordAudit(input: MaintainerAuditInput): MaintainerAuditRow {
		const result = this.db
			.prepare(
				`INSERT INTO maintainer_audit
				 (ts, run_id, actor, bank_id, action, entry_id, review_id, reason, evidence_json,
				  before_json, after_json, file_path, file_before, file_after)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				input.ts,
				input.runId,
				input.actor,
				input.bankId,
				input.action,
				input.entryId ?? null,
				input.reviewId ?? null,
				input.reason,
				JSON.stringify(input.evidence ?? {}),
				input.before ? JSON.stringify(input.before) : null,
				input.after ? JSON.stringify(input.after) : null,
				input.filePath ?? null,
				input.fileBefore ?? null,
				input.fileAfter ?? null
			);
		return this.getAudit(Number(result.lastInsertRowid));
	}

	getAudit(id: number): MaintainerAuditRow {
		const row = this.db.prepare('SELECT * FROM maintainer_audit WHERE id = ?').get(id);
		if (!row) throw new MaintenanceError(`maintainer audit row not found: ${id}`);
		return auditRow(row);
	}

	listAudit(options: { agent?: string; limit?: number } = {}): MaintainerAuditRow[] {
		const limit = options.limit ?? 100;
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
			throw new MaintenanceError('audit limit must be an integer between 1 and 1000');
		}
		if (options.agent) {
			const rows = this.db
				.prepare('SELECT * FROM maintainer_audit WHERE bank_id = ? ORDER BY id DESC LIMIT ?')
				.all(`private:${options.agent}`, limit);
			return rows.map(auditRow);
		}
		const rows = this.db.prepare('SELECT * FROM maintainer_audit ORDER BY id DESC LIMIT ?').all(limit);
		return rows.map(auditRow);
	}

	markRolledBack(id: number, at: string): MaintainerAuditRow {
		this.db
			.prepare('UPDATE maintainer_audit SET rolled_back_at = ? WHERE id = ? AND rolled_back_at IS NULL')
			.run(at, id);
		return this.getAudit(id);
	}
}
