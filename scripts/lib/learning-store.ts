// Per-agent learning memory store for the agent-human-chat harness.
// One SQLite database contains isolated private banks; no Hermes memory file is
// opened for writing here.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	applySignal as applyMemorySignal,
	type MemoryScore,
	type MemorySignal
} from './harness-scoring.ts';

export const MEMORY_KINDS = ['fact', 'preference', 'rule', 'lesson', 'observation'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ['candidate', 'active', 'superseded', 'retired', 'rejected'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export type MemoryEntry = {
	id: string;
	bankId: string;
	kind: MemoryKind;
	text: string;
	source: string;
	idempotencyKey: string | null;
	confidence: number;
	status: MemoryStatus;
	validFrom: string;
	validUntil: string | null;
	supersedes: string | null;
	supersededBy: string | null;
	uses: number;
	wins: number;
	losses: number;
	lastUsedAt: string | null;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
};

export type MemoryAuditRow = {
	id: number;
	entryId: string;
	bankId: string;
	action: 'remember' | 'update' | 'forget';
	actor: string;
	at: string;
	before: MemoryEntry | null;
	after: MemoryEntry | null;
};

export type RememberInput = {
	text: string;
	kind: MemoryKind;
	source: string;
	confidence?: number;
	idempotencyKey?: string;
	status?: 'candidate' | 'active';
};

export const SHARED_BANK_ID = 'shared:team';
export const SHARED_BANK_AGENT = 'team';
export const SHARED_DECISIONS = ['approve', 'reject', 'retire'] as const;
export type SharedDecision = (typeof SHARED_DECISIONS)[number];

export type SharedProposalInput = {
	text: string;
	kind: MemoryKind;
	source: string;
	confidence?: number;
	idempotencyKey?: string;
	supersedes?: string;
};

export type LearningStoreOptions = {
	sharedOwner?: string;
};

export type MemoryPatch = {
	text?: string;
	kind?: MemoryKind;
	source?: string;
	confidence?: number;
	status?: MemoryStatus;
	supersededBy?: string | null;
};

export type ListOptions = {
	status?: MemoryStatus | 'all';
	kind?: MemoryKind;
	limit?: number;
};

export type BankCounts = {
	active: number;
	candidate: number;
	superseded: number;
	retired: number;
	rejected: number;
	total: number;
};

export type AgentStatus = {
	dbPath: string;
	agent: string;
	bankId: string;
	counts: BankCounts;
};

export type AllStatus = {
	dbPath: string;
	banks: Array<{ agent: string; bankId: string; counts: BankCounts }>;
};

export type RecallStatusCounts = {
	active: number;
	candidate: number;
	superseded: number;
	retired: number;
	rejected: number;
	total: number;
};

export class StoreValidationError extends Error {}
export class StoreNotFoundError extends Error {}
export class StorePermissionError extends Error {}

const AGENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENTRY_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const MAX_TEXT_LENGTH = 20_000;
const MAX_SOURCE_LENGTH = 500;
const MAX_QUERY_LENGTH = 500;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_DB_PATH = join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'learning', 'learning.db');

const REDACTIONS: Array<{ pattern: RegExp; replacement: string }> = [
	{
		pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		replacement: '[REDACTED]'
	},
	{
		pattern: /\b(?:sk|rk)-[A-Za-z0-9_-]{16,}\b/g,
		replacement: '[REDACTED]'
	},
	{
		pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
		replacement: '[REDACTED]'
	},
	{
		pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
		replacement: '[REDACTED]'
	},
	{
		pattern: /\bAKIA[0-9A-Z]{16}\b/g,
		replacement: '[REDACTED]'
	},
	{
		pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
		replacement: 'Bearer [REDACTED]'
	},
	{
		pattern: /\b(api[_-]?key|token|secret|password|passwd)\s*[:=]\s*[^\s,;]+/gi,
		replacement: '$1=[REDACTED]'
	}
];

export function redactSensitiveText(value: string): string {
	let result = value;
	for (const { pattern, replacement } of REDACTIONS) {
		result = result.replace(pattern, replacement);
	}
	return result;
}

export function resolveLearningDbPath(): string {
	return process.env.LEARNING_DB ?? DEFAULT_DB_PATH;
}

export function validateAgent(agent: string): string {
	const trimmed = agent.trim();
	if (!AGENT_PATTERN.test(trimmed)) {
		throw new StoreValidationError('agent must be lowercase letters, digits, ".", "_" or "-" (1-64 chars)');
	}
	return trimmed;
}

export function validateEntryId(id: string): string {
	const trimmed = id.trim();
	if (!ENTRY_ID_PATTERN.test(trimmed)) {
		throw new StoreValidationError('memory id contains unsupported characters');
	}
	return trimmed;
}

export function validateIdempotencyKey(value: string): string {
	const trimmed = value.trim();
	if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
		throw new StoreValidationError('idempotency key must be 1-200 chars: letters, digits, ".", "_", "-", ":")');
	}
	return trimmed;
}

function validateKind(kind: string): MemoryKind {
	if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
		throw new StoreValidationError(`kind must be one of: ${MEMORY_KINDS.join(', ')}`);
	}
	return kind as MemoryKind;
}

export function validateStatus(status: string): MemoryStatus {
	if (!(MEMORY_STATUSES as readonly string[]).includes(status)) {
		throw new StoreValidationError(`status must be one of: ${MEMORY_STATUSES.join(', ')}`);
	}
	return status as MemoryStatus;
}

function validateText(text: string): string {
	const cleaned = redactSensitiveText(text.trim());
	if (!cleaned) {
		throw new StoreValidationError('memory text must not be empty');
	}
	if (cleaned.length > MAX_TEXT_LENGTH) {
		throw new StoreValidationError(`memory text must be at most ${MAX_TEXT_LENGTH} characters`);
	}
	return cleaned;
}

function validateSource(source: string): string {
	const cleaned = redactSensitiveText(source.trim());
	if (!cleaned) {
		throw new StoreValidationError('memory source must not be empty');
	}
	if (cleaned.length > MAX_SOURCE_LENGTH) {
		throw new StoreValidationError(`memory source must be at most ${MAX_SOURCE_LENGTH} characters`);
	}
	return cleaned;
}

function validateConfidence(value: number): number {
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new StoreValidationError('confidence must be a number between 0 and 1');
	}
	return value;
}

function validateLimit(value: number, max = MAX_LIMIT): number {
	if (!Number.isInteger(value) || value < 1 || value > max) {
		throw new StoreValidationError(`limit must be an integer between 1 and ${max}`);
	}
	return value;
}

function privateBankId(agent: string): string {
	return `private:${validateAgent(agent)}`;
}

function rowString(row: Record<string, unknown>, key: string): string {
	const value = row[key];
	if (typeof value !== 'string') {
		throw new Error(`learning store row is missing string field ${key}`);
	}
	return value;
}

function rowNullableString(row: Record<string, unknown>, key: string): string | null {
	const value = row[key];
	if (value === null || value === undefined) return null;
	if (typeof value !== 'string') {
		throw new Error(`learning store row has invalid field ${key}`);
	}
	return value;
}

function rowNumber(row: Record<string, unknown>, key: string): number {
	const value = row[key];
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new Error(`learning store row has invalid number field ${key}`);
	}
	return value;
}

function rowToEntry(row: unknown): MemoryEntry {
	if (!row || typeof row !== 'object') {
		throw new Error('learning store returned an invalid row');
	}
	const record = row as Record<string, unknown>;
	return {
		id: rowString(record, 'id'),
		bankId: rowString(record, 'bank_id'),
		kind: validateKind(rowString(record, 'kind')),
		text: rowString(record, 'text'),
		source: rowString(record, 'source'),
		idempotencyKey: rowNullableString(record, 'idempotency_key'),
		confidence: rowNumber(record, 'confidence'),
		status: validateStatus(rowString(record, 'status')),
		validFrom: rowString(record, 'valid_from'),
		validUntil: rowNullableString(record, 'valid_until'),
		supersedes: rowNullableString(record, 'supersedes'),
		supersededBy: rowNullableString(record, 'superseded_by'),
		uses: rowNumber(record, 'uses'),
		wins: rowNumber(record, 'wins'),
		losses: rowNumber(record, 'losses'),
		lastUsedAt: rowNullableString(record, 'last_used_at'),
		createdBy: rowString(record, 'created_by'),
		createdAt: rowString(record, 'created_at'),
		updatedAt: rowString(record, 'updated_at')
	};
}

export function parseMemorySnapshot(value: unknown): MemoryEntry | null {
	if (typeof value !== 'string' || value === '') return null;
	const parsed = JSON.parse(value) as unknown;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('learning store snapshot is invalid');
	}
	const snapshot = parsed as Record<string, unknown>;
	return {
		id: rowString(snapshot, 'id'),
		bankId: rowString(snapshot, 'bankId'),
		kind: validateKind(rowString(snapshot, 'kind')),
		text: rowString(snapshot, 'text'),
		source: rowString(snapshot, 'source'),
		idempotencyKey: rowNullableString(snapshot, 'idempotencyKey'),
		confidence: rowNumber(snapshot, 'confidence'),
		status: validateStatus(rowString(snapshot, 'status')),
		validFrom: rowString(snapshot, 'validFrom'),
		validUntil: rowNullableString(snapshot, 'validUntil'),
		supersedes: rowNullableString(snapshot, 'supersedes'),
		supersededBy: rowNullableString(snapshot, 'supersededBy'),
		uses: rowNumber(snapshot, 'uses'),
		wins: rowNumber(snapshot, 'wins'),
		losses: rowNumber(snapshot, 'losses'),
		lastUsedAt: rowNullableString(snapshot, 'lastUsedAt'),
		createdBy: rowString(snapshot, 'createdBy'),
		createdAt: rowString(snapshot, 'createdAt'),
		updatedAt: rowString(snapshot, 'updatedAt')
	};
}

function rowToAudit(row: unknown): MemoryAuditRow {
	if (!row || typeof row !== 'object') {
		throw new Error('learning store returned an invalid audit row');
	}
	const record = row as Record<string, unknown>;
	const action = rowString(record, 'action');
	if (action !== 'remember' && action !== 'update' && action !== 'forget') {
		throw new Error('learning store returned an invalid audit action');
	}
	return {
		id: rowNumber(record, 'id'),
		entryId: rowString(record, 'entry_id'),
		bankId: rowString(record, 'bank_id'),
		action,
		actor: rowString(record, 'actor'),
		at: rowString(record, 'at'),
		before: parseMemorySnapshot(record['before_json']),
		after: parseMemorySnapshot(record['after_json'])
	};
}

function emptyCounts(): BankCounts {
	return { active: 0, candidate: 0, superseded: 0, retired: 0, rejected: 0, total: 0 };
}

function isUniqueConstraintError(error: unknown): boolean {
	return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

// Function words plus words that are generic in this chat/learning corpus (they
// match almost every query or every memory and add no retrieval signal).
const RECALL_STOPWORDS = new Set([
	// English function words
	'a', 'about', 'after', 'again', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be',
	'because', 'been', 'before', 'being', 'between', 'both', 'but', 'by', 'can', 'could', 'did',
	'do', 'does', 'doing', 'for', 'from', 'had', 'has', 'have', 'having', 'he', 'her', 'here',
	'hers', 'him', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'more',
	'most', 'my', 'new', 'no', 'nor', 'not', 'of', 'on', 'once', 'only', 'or', 'other', 'our', 'out',
	'over', 'own', 'please', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the',
	'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
	'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
	'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
	// German function words
	'aber', 'auch', 'bei', 'bitte', 'dann', 'das', 'dass', 'dem', 'den', 'der', 'des', 'die',
	'dies', 'diese', 'dieser', 'doch', 'dort', 'ein', 'eine', 'einem', 'einen', 'einer', 'eines',
	'es', 'für', 'hat', 'habe', 'haben', 'hier', 'ich', 'ihr', 'ihre', 'im', 'in', 'ist', 'kann',
	'können', 'man', 'mein', 'meine', 'mit', 'muss', 'müssen', 'nach', 'nicht', 'noch', 'nur',
	'ob', 'oder', 'schon', 'sein', 'seine', 'sich', 'sie', 'sind', 'so', 'soll', 'sollen', 'über',
	'und', 'uns', 'unser', 'unter', 'vom', 'von', 'vor', 'war', 'waren', 'was', 'welche', 'welcher',
	'wenn', 'wer', 'wie', 'wird', 'werden', 'wo', 'zu', 'zum', 'zur',
	// High-frequency words in this chat/corpus
	'agent', 'agents', 'chat', 'freebuff', 'hermes', 'memory', 'memories', 'message', 'messages',
	'room', 'rooms'
]);
const RECALL_MIN_MATCH_RATIO = 0.6;
const RECALL_CANDIDATE_POOL = 200;

type RecallQuery = {
	terms: string[];
	ftsQuery: string;
};

function tokenizeRecallText(text: string): string[] {
	return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((word) => word.length > 0);
}

// Build the lexical query from informative terms only. Returns null when the
// query has no informative terms (for example only stopwords), so recall can
// return an explicit no-match instead of matching every memory.
function buildRecallQuery(query: string): RecallQuery | null {
	const trimmed = query.trim();
	if (!trimmed) {
		throw new StoreValidationError('recall requires a non-empty query');
	}
	if (trimmed.length > MAX_QUERY_LENGTH) {
		throw new StoreValidationError(`recall query must be at most ${MAX_QUERY_LENGTH} characters`);
	}
	if (!/[\p{L}\p{N}]/u.test(trimmed)) {
		throw new StoreValidationError('recall query must contain at least one letter or number');
	}
	const terms: string[] = [];
	const seen = new Set<string>();
	for (const word of tokenizeRecallText(trimmed)) {
		if (word.length < 3) continue;
		if (RECALL_STOPWORDS.has(word)) continue;
		if (seen.has(word)) continue;
		seen.add(word);
		terms.push(word);
	}
	if (terms.length === 0) return null;
	return {
		terms,
		ftsQuery: terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ')
	};
}

function countMatchedTerms(terms: string[], entry: MemoryEntry): number {
	const tokens = new Set(tokenizeRecallText(`${entry.text} ${entry.source}`));
	let matched = 0;
	for (const term of terms) {
		if (tokens.has(term)) matched += 1;
	}
	return matched;
}

export class LearningStore {
	private readonly db: DatabaseSync;
	readonly dbPath: string;
	readonly sharedOwner: string;

	constructor(dbPath = resolveLearningDbPath(), options: LearningStoreOptions = {}) {
		this.dbPath = dbPath;
		this.sharedOwner = validateAgent(
			options.sharedOwner ?? process.env.LEARNING_SHARED_OWNER ?? 'michael'
		);
		if (dbPath !== ':memory:') {
			mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
		}
		this.db = new DatabaseSync(dbPath);
		if (dbPath !== ':memory:') {
			try {
				chmodSync(dbPath, 0o600);
			} catch {
				// best-effort mode hardening; the database may live on a filesystem without chmod
			}
		}
		this.db.exec('PRAGMA journal_mode = WAL');
		this.db.exec('PRAGMA foreign_keys = ON');
		this.db.exec('PRAGMA busy_timeout = 5000');
		this.migrate();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS memory_banks (
				id TEXT PRIMARY KEY,
				agent_id TEXT NOT NULL UNIQUE,
				scope TEXT NOT NULL CHECK (scope IN ('private', 'shared')),
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS memory_entries (
				id TEXT PRIMARY KEY,
				bank_id TEXT NOT NULL REFERENCES memory_banks(id),
				kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'rule', 'lesson', 'observation')),
				text TEXT NOT NULL,
				source TEXT NOT NULL,
				idempotency_key TEXT,
				confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
				status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'superseded', 'retired', 'rejected')),
				valid_from TEXT NOT NULL,
				valid_until TEXT,
				supersedes TEXT,
				superseded_by TEXT,
				uses INTEGER NOT NULL DEFAULT 0,
				wins INTEGER NOT NULL DEFAULT 0,
				losses INTEGER NOT NULL DEFAULT 0,
				last_used_at TEXT,
				created_by TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_memory_entries_bank_status
				ON memory_entries(bank_id, status, updated_at);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_entries_idempotency
				ON memory_entries(bank_id, idempotency_key)
				WHERE idempotency_key IS NOT NULL;
			CREATE TABLE IF NOT EXISTS memory_audit (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				entry_id TEXT NOT NULL,
				bank_id TEXT NOT NULL,
				action TEXT NOT NULL CHECK (action IN ('remember', 'update', 'forget')),
				actor TEXT NOT NULL,
				at TEXT NOT NULL,
				before_json TEXT,
				after_json TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_memory_audit_entry
				ON memory_audit(entry_id, bank_id, id);
			CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
				id UNINDEXED,
				bank_id UNINDEXED,
				text,
				source
			);
		`);
		this.migrateSharedBankScope();
	}

	private migrateSharedBankScope(): void {
		const table = this.db
			.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_banks'")
			.get() as { sql?: unknown } | undefined;
		const sql = typeof table?.sql === 'string' ? table.sql : '';
		if (sql.includes("'shared'")) return;
		this.db.exec('PRAGMA foreign_keys = OFF');
		try {
			this.db.exec('BEGIN IMMEDIATE');
			try {
				this.db.exec(`
					CREATE TABLE memory_banks_shared_migration (
						id TEXT PRIMARY KEY,
						agent_id TEXT NOT NULL UNIQUE,
						scope TEXT NOT NULL CHECK (scope IN ('private', 'shared')),
						created_at TEXT NOT NULL
					);
					INSERT INTO memory_banks_shared_migration (id, agent_id, scope, created_at)
						SELECT id, agent_id, scope, created_at FROM memory_banks;
					DROP TABLE memory_banks;
					ALTER TABLE memory_banks_shared_migration RENAME TO memory_banks;
				`);
				this.db.exec('COMMIT');
			} catch (error) {
				try {
					this.db.exec('ROLLBACK');
				} catch {
					// transaction already rolled back
				}
				throw error;
			}
		} finally {
			this.db.exec('PRAGMA foreign_keys = ON');
		}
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

	private ensureBank(agent: string, at: string): string {
		const bankId = privateBankId(agent);
		this.db
			.prepare('INSERT OR IGNORE INTO memory_banks (id, agent_id, scope, created_at) VALUES (?, ?, ?, ?)')
			.run(bankId, agent, 'private', at);
		return bankId;
	}

	private ensureSharedBank(at: string): string {
		this.db
			.prepare('INSERT OR IGNORE INTO memory_banks (id, agent_id, scope, created_at) VALUES (?, ?, ?, ?)')
			.run(SHARED_BANK_ID, SHARED_BANK_AGENT, 'shared', at);
		return SHARED_BANK_ID;
	}

	private insertEntryRecord(entry: MemoryEntry): void {
		this.db
			.prepare(
				`INSERT INTO memory_entries
				 (id, bank_id, kind, text, source, idempotency_key, confidence, status, valid_from, valid_until,
				  supersedes, superseded_by, uses, wins, losses, last_used_at, created_by, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 0, 0, 0, NULL, ?, ?, ?)`
			)
			.run(
				entry.id,
				entry.bankId,
				entry.kind,
				entry.text,
				entry.source,
				entry.idempotencyKey,
				entry.confidence,
				entry.status,
				entry.validFrom,
				entry.supersedes,
				entry.createdBy,
				entry.createdAt,
				entry.updatedAt
			);
		this.db
			.prepare('INSERT INTO memory_fts (id, bank_id, text, source) VALUES (?, ?, ?, ?)')
			.run(entry.id, entry.bankId, entry.text, entry.source);
	}

	private getRow(bankId: string, id: string): MemoryEntry | null {
		const row = this.db
			.prepare('SELECT * FROM memory_entries WHERE id = ? AND bank_id = ?')
			.get(id, bankId);
		return row ? rowToEntry(row) : null;
	}

	private writeAuditRecord(
		entryId: string,
		bankId: string,
		action: 'remember' | 'update' | 'forget',
		actor: string,
		at: string,
		before: MemoryEntry | null,
		after: MemoryEntry | null
	): void {
		this.db
			.prepare(
				`INSERT INTO memory_audit (entry_id, bank_id, action, actor, at, before_json, after_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				entryId,
				bankId,
				action,
				actor,
				at,
				before ? JSON.stringify(before) : null,
				after ? JSON.stringify(after) : null
			);
	}

	private writeAudit(
		entry: MemoryEntry,
		action: 'remember' | 'update' | 'forget',
		actor: string,
		at: string,
		before: MemoryEntry | null
	): void {
		this.writeAuditRecord(entry.id, entry.bankId, action, actor, at, before, entry);
	}

	remember(agent: string, input: RememberInput): MemoryEntry {
		const bankAgent = validateAgent(agent);
		const kind = validateKind(input.kind);
		const text = validateText(input.text);
		const source = validateSource(input.source);
		const confidence = validateConfidence(input.confidence ?? 0.6);
		const idempotencyKey =
			input.idempotencyKey === undefined ? null : validateIdempotencyKey(input.idempotencyKey);
		const status = input.status ?? 'active';
		if (status !== 'active' && status !== 'candidate') {
			throw new StoreValidationError('new memories must be active or candidate');
		}
		const at = new Date().toISOString();
		const entryId = `mem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

		return this.transaction(() => {
			const bankId = this.ensureBank(bankAgent, at);
			if (idempotencyKey) {
				const existingRow = this.db
					.prepare('SELECT * FROM memory_entries WHERE bank_id = ? AND idempotency_key = ?')
					.get(bankId, idempotencyKey);
				if (existingRow) {
					const existing = rowToEntry(existingRow);
					if (existing.kind !== kind || existing.text !== text || existing.source !== source) {
						throw new StoreValidationError('idempotency key was already used for a different memory');
					}
					return existing;
				}
			}
			const entry: MemoryEntry = {
				id: entryId,
				bankId,
				kind,
				text,
				source,
				idempotencyKey,
				confidence,
				status,
				validFrom: at,
				validUntil: null,
				supersedes: null,
				supersededBy: null,
				uses: 0,
				wins: 0,
				losses: 0,
				lastUsedAt: null,
				createdBy: bankAgent,
				createdAt: at,
				updatedAt: at
			};
			this.insertEntryRecord(entry);
			this.writeAudit(entry, 'remember', bankAgent, at, null);
			return entry;
		});
	}

	recall(agent: string, query: string, options: { limit?: number; kind?: MemoryKind } = {}): MemoryEntry[] {
		return this.recallInBank(privateBankId(agent), query, options);
	}

	private recallInBank(
		bankId: string,
		query: string,
		options: { limit?: number; kind?: MemoryKind } = {}
	): MemoryEntry[] {
		const limit = validateLimit(options.limit ?? DEFAULT_LIMIT);
		const kind = options.kind === undefined ? null : validateKind(options.kind);
		const parsed = buildRecallQuery(query);
		if (!parsed) return [];
		const bindings: Array<string | number> = [parsed.ftsQuery, bankId];
		let kindFilter = '';
		if (kind) {
			kindFilter = ' AND m.kind = ?';
			bindings.push(kind);
		}
		const poolLimit = Math.min(Math.max(limit * 5, 50), RECALL_CANDIDATE_POOL);
		bindings.push(poolLimit);
		const rows = this.db
			.prepare(
				`SELECT m.*
				 FROM memory_fts
				 JOIN memory_entries m ON m.id = memory_fts.id
				 WHERE memory_fts MATCH ? AND m.bank_id = ? AND m.status = 'active'${kindFilter}
				 ORDER BY bm25(memory_fts) ASC, m.confidence DESC, m.updated_at DESC
				 LIMIT ?`
			)
			.all(...bindings);
		const scored = rows
			.map(rowToEntry)
			.map((entry, index) => ({ entry, index, matched: countMatchedTerms(parsed.terms, entry) }))
			.filter((candidate) => candidate.matched > 0);
		if (scored.length === 0) return [];
		// Keep only entries that match a meaningful share of the best match. This
		// drops single generic term hits when a stronger multi-term match exists.
		const bestMatched = Math.max(...scored.map((candidate) => candidate.matched));
		const minMatched = Math.max(1, Math.ceil(bestMatched * RECALL_MIN_MATCH_RATIO));
		return scored
			.filter((candidate) => candidate.matched >= minMatched)
			.sort(
				(a, b) =>
					b.matched - a.matched ||
					b.entry.confidence - a.entry.confidence ||
					a.index - b.index
			)
			.slice(0, limit)
			.map((candidate) => candidate.entry);
	}

	get(agent: string, id: string): MemoryEntry | null {
		const bankId = privateBankId(agent);
		return this.getRow(bankId, validateEntryId(id));
	}

	findByIdempotencyKey(agent: string, idempotencyKey: string): MemoryEntry | null {
		const bankId = privateBankId(agent);
		const key = validateIdempotencyKey(idempotencyKey);
		const row = this.db
			.prepare('SELECT * FROM memory_entries WHERE bank_id = ? AND idempotency_key = ?')
			.get(bankId, key);
		return row ? rowToEntry(row) : null;
	}

	list(agent: string, options: ListOptions = {}): MemoryEntry[] {
		return this.listInBank(privateBankId(agent), options);
	}

	private listInBank(bankId: string, options: ListOptions = {}): MemoryEntry[] {
		const limit = validateLimit(options.limit ?? 50, 200);
		const bindings: Array<string | number> = [bankId];
		let statusFilter = '';
		if (options.status && options.status !== 'all') {
			statusFilter = ' AND status = ?';
			bindings.push(validateStatus(options.status));
		}
		let kindFilter = '';
		if (options.kind) {
			kindFilter = ' AND kind = ?';
			bindings.push(validateKind(options.kind));
		}
		bindings.push(limit);
		const rows = this.db
			.prepare(
				`SELECT * FROM memory_entries
				 WHERE bank_id = ?${statusFilter}${kindFilter}
				 ORDER BY updated_at DESC, id DESC
				 LIMIT ?`
			)
			.all(...bindings);
		return rows.map(rowToEntry);
	}

	proposeShared(agent: string, input: SharedProposalInput): MemoryEntry {
		const proposer = validateAgent(agent);
		const kind = validateKind(input.kind);
		const text = validateText(input.text);
		const source = validateSource(input.source);
		const confidence = validateConfidence(input.confidence ?? 0.6);
		const idempotencyKey =
			input.idempotencyKey === undefined ? null : validateIdempotencyKey(input.idempotencyKey);
		const supersedes = input.supersedes === undefined ? null : validateEntryId(input.supersedes);
		const at = new Date().toISOString();
		const entryId = `mem_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

		return this.transaction(() => {
			this.ensureSharedBank(at);
			if (idempotencyKey) {
				const existingRow = this.db
					.prepare('SELECT * FROM memory_entries WHERE bank_id = ? AND idempotency_key = ?')
					.get(SHARED_BANK_ID, idempotencyKey);
				if (existingRow) {
					const existing = rowToEntry(existingRow);
					if (
						existing.kind !== kind ||
						existing.text !== text ||
						existing.source !== source ||
						existing.supersedes !== supersedes
					) {
						throw new StoreValidationError('idempotency key was already used for a different shared proposal');
					}
					return existing;
				}
			}
			if (supersedes) {
				const target = this.getRow(SHARED_BANK_ID, supersedes);
				if (!target) throw new StoreNotFoundError(`shared memory not found: ${supersedes}`);
				if (target.status !== 'active') {
					throw new StoreValidationError('superseded shared memory must be active');
				}
			}
			const entry: MemoryEntry = {
				id: entryId,
				bankId: SHARED_BANK_ID,
				kind,
				text,
				source,
				idempotencyKey,
				confidence,
				status: 'candidate',
				validFrom: at,
				validUntil: null,
				supersedes,
				supersededBy: null,
				uses: 0,
				wins: 0,
				losses: 0,
				lastUsedAt: null,
				createdBy: proposer,
				createdAt: at,
				updatedAt: at
			};
			this.insertEntryRecord(entry);
			this.writeAudit(entry, 'remember', proposer, at, null);
			return entry;
		});
	}

	recallShared(
		query: string,
		options: { limit?: number; kind?: MemoryKind } = {}
	): MemoryEntry[] {
		return this.recallInBank(SHARED_BANK_ID, query, options);
	}

	recallStatusCounts(
		agent: string,
		query: string,
		options: { kind?: MemoryKind } = {}
	): RecallStatusCounts {
		return this.recallStatusCountsInBank(privateBankId(agent), query, options);
	}

	recallSharedStatusCounts(
		query: string,
		options: { kind?: MemoryKind } = {}
	): RecallStatusCounts {
		return this.recallStatusCountsInBank(SHARED_BANK_ID, query, options);
	}

	private recallStatusCountsInBank(
		bankId: string,
		query: string,
		options: { kind?: MemoryKind } = {}
	): RecallStatusCounts {
		const counts: RecallStatusCounts = {
			active: 0,
			candidate: 0,
			superseded: 0,
			retired: 0,
			rejected: 0,
			total: 0
		};
		const parsed = buildRecallQuery(query);
		if (!parsed) return counts;
		const bindings: Array<string | number> = [parsed.ftsQuery, bankId];
		let kindFilter = '';
		if (options.kind !== undefined) {
			kindFilter = ' AND m.kind = ?';
			bindings.push(validateKind(options.kind));
		}
		const rows = this.db
			.prepare(
				`SELECT m.status AS status, COUNT(*) AS count
				 FROM memory_fts
				 JOIN memory_entries m ON m.id = memory_fts.id
				 WHERE memory_fts MATCH ? AND m.bank_id = ?${kindFilter}
				 GROUP BY m.status`
			)
			.all(...bindings) as Array<{ status: MemoryStatus; count: number }>;
		for (const row of rows) {
			const count = Number(row.count);
			if (
				row.status === 'active' ||
				row.status === 'candidate' ||
				row.status === 'superseded' ||
				row.status === 'retired' ||
				row.status === 'rejected'
			) {
				counts[row.status] = count;
			}
			counts.total += count;
		}
		return counts;
	}

	listShared(options: ListOptions = {}): MemoryEntry[] {
		return this.listInBank(SHARED_BANK_ID, options);
	}

	getShared(id: string): MemoryEntry | null {
		return this.getRow(SHARED_BANK_ID, validateEntryId(id));
	}

	decideShared(actor: string, id: string, decision: SharedDecision): MemoryEntry {
		const owner = validateAgent(actor);
		if (owner !== this.sharedOwner) {
			throw new StorePermissionError(
				`only shared owner ${this.sharedOwner} can ${decision} shared memories`
			);
		}
		if (!(SHARED_DECISIONS as readonly string[]).includes(decision)) {
			throw new StoreValidationError(`decision must be one of: ${SHARED_DECISIONS.join(', ')}`);
		}
		const entryId = validateEntryId(id);
		const targetStatus: MemoryStatus =
			decision === 'approve' ? 'active' : decision === 'reject' ? 'rejected' : 'retired';
		return this.transaction(() => {
			const before = this.getRow(SHARED_BANK_ID, entryId);
			if (!before) throw new StoreNotFoundError(`shared memory not found: ${entryId}`);
			if (before.status === targetStatus) return before;
			if (decision === 'approve' && before.status !== 'candidate') {
				throw new StoreValidationError(`cannot approve shared memory with status ${before.status}`);
			}
			if (decision === 'reject' && before.status !== 'candidate') {
				throw new StoreValidationError(`cannot reject shared memory with status ${before.status}`);
			}
			if (
				decision === 'retire' &&
				before.status !== 'active' &&
				before.status !== 'candidate'
			) {
				throw new StoreValidationError(`cannot retire shared memory with status ${before.status}`);
			}
			const at = new Date().toISOString();
			if (decision === 'approve' && before.supersedes) {
				const replaced = this.getRow(SHARED_BANK_ID, before.supersedes);
				if (!replaced || replaced.status !== 'active') {
					throw new StoreValidationError('superseded shared memory is no longer active');
				}
				const superseded: MemoryEntry = {
					...replaced,
					status: 'superseded',
					supersededBy: before.id,
					validUntil: replaced.validUntil ?? at,
					updatedAt: at
				};
				this.db
					.prepare(
						`UPDATE memory_entries
						 SET status = ?, superseded_by = ?, valid_until = ?, updated_at = ?
						 WHERE id = ? AND bank_id = ?`
					)
					.run(
						superseded.status,
						superseded.supersededBy,
						superseded.validUntil,
						superseded.updatedAt,
						superseded.id,
						SHARED_BANK_ID
					);
				this.writeAudit(superseded, 'update', owner, at, replaced);
			}
			const updated: MemoryEntry = {
				...before,
				status: targetStatus,
				validUntil: targetStatus === 'active' ? null : (before.validUntil ?? at),
				updatedAt: at
			};
			this.db
				.prepare(
					`UPDATE memory_entries
					 SET status = ?, valid_until = ?, updated_at = ?
					 WHERE id = ? AND bank_id = ?`
				)
				.run(updated.status, updated.validUntil, updated.updatedAt, updated.id, SHARED_BANK_ID);
			this.writeAudit(updated, 'update', owner, at, before);
			return updated;
		});
	}

	traceShared(id: string): MemoryAuditRow[] {
		const entryId = validateEntryId(id);
		const existing = this.getRow(SHARED_BANK_ID, entryId);
		if (!existing) throw new StoreNotFoundError(`shared memory not found: ${entryId}`);
		const rows = this.db
			.prepare('SELECT * FROM memory_audit WHERE entry_id = ? AND bank_id = ? ORDER BY id ASC')
			.all(entryId, SHARED_BANK_ID);
		return rows.map(rowToAudit);
	}

	update(agent: string, id: string, patch: MemoryPatch): MemoryEntry {
		const bankAgent = validateAgent(agent);
		const bankId = privateBankId(bankAgent);
		const entryId = validateEntryId(id);
		const fields = Object.keys(patch).filter((key) => patch[key as keyof MemoryPatch] !== undefined);
		if (fields.length === 0) {
			throw new StoreValidationError('update requires at least one field to change');
		}
		const next: Partial<MemoryEntry> = {};
		if (patch.text !== undefined) next.text = validateText(patch.text);
		if (patch.kind !== undefined) next.kind = validateKind(patch.kind);
		if (patch.source !== undefined) next.source = validateSource(patch.source);
		if (patch.confidence !== undefined) next.confidence = validateConfidence(patch.confidence);
		if (patch.status !== undefined) next.status = validateStatus(patch.status);
		if (patch.supersededBy !== undefined) {
			next.supersededBy = patch.supersededBy === null ? null : validateEntryId(patch.supersededBy);
		}

		return this.transaction(() => {
			const before = this.getRow(bankId, entryId);
			if (!before) throw new StoreNotFoundError(`memory not found in agent bank: ${entryId}`);
			const at = new Date().toISOString();
			const nextStatus = next.status ?? before.status;
			const updated: MemoryEntry = {
				...before,
				...next,
				validUntil: nextStatus === 'active' ? null : (before.validUntil ?? at),
				updatedAt: at
			};
			this.db
				.prepare(
					`UPDATE memory_entries
					 SET kind = ?, text = ?, source = ?, confidence = ?, status = ?, valid_until = ?, superseded_by = ?, updated_at = ?
					 WHERE id = ? AND bank_id = ?`
				)
				.run(
					updated.kind,
					updated.text,
					updated.source,
					updated.confidence,
					updated.status,
					updated.validUntil,
					updated.supersededBy,
					updated.updatedAt,
					updated.id,
					updated.bankId
				);
			this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(updated.id);
			this.db
				.prepare('INSERT INTO memory_fts (id, bank_id, text, source) VALUES (?, ?, ?, ?)')
				.run(updated.id, updated.bankId, updated.text, updated.source);
			this.writeAudit(updated, 'update', bankAgent, at, before);
			return updated;
		});
	}

	forget(agent: string, id: string): MemoryEntry {
		const bankAgent = validateAgent(agent);
		const bankId = privateBankId(bankAgent);
		const entryId = validateEntryId(id);
		return this.transaction(() => {
			const before = this.getRow(bankId, entryId);
			if (!before) throw new StoreNotFoundError(`memory not found in agent bank: ${entryId}`);
			const at = new Date().toISOString();
			const updated: MemoryEntry = {
				...before,
				status: 'retired',
				validUntil: before.validUntil ?? at,
				updatedAt: at
			};
			this.db
				.prepare(
					`UPDATE memory_entries
					 SET status = 'retired', valid_until = ?, updated_at = ?
					 WHERE id = ? AND bank_id = ?`
				)
				.run(updated.validUntil, updated.updatedAt, updated.id, updated.bankId);
			this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(updated.id);
			this.writeAudit(updated, 'forget', bankAgent, at, before);
			return updated;
		});
	}

	applySignal(
		agent: string,
		id: string,
		signal: MemorySignal,
		options: { actor?: string; nowMs?: number } = {}
	): MemoryEntry {
		const bankAgent = validateAgent(agent);
		const bankId = privateBankId(bankAgent);
		const entryId = validateEntryId(id);
		if (signal !== 'win' && signal !== 'loss' && signal !== 'correction' && signal !== 'supersede') {
			throw new StoreValidationError('signal must be win, loss, correction or supersede');
		}
		const actor = options.actor ?? 'maintainer';
		const nowMs = options.nowMs ?? Date.now();
		const at = new Date(nowMs).toISOString();
		return this.transaction(() => {
			const before = this.getRow(bankId, entryId);
			if (!before) throw new StoreNotFoundError(`memory not found in agent bank: ${entryId}`);
			if (before.status !== 'active' && before.status !== 'superseded' && before.status !== 'retired') {
				throw new StoreValidationError('signals apply only to active, superseded or retired memories');
			}
			const createdAt = Date.parse(before.createdAt);
			const lastUsedAt = before.lastUsedAt === null ? null : Date.parse(before.lastUsedAt);
			if (!Number.isFinite(createdAt) || (lastUsedAt !== null && !Number.isFinite(lastUsedAt))) {
				throw new Error('memory score has an invalid timestamp');
			}
			const score: MemoryScore = {
				confidence: before.confidence,
				status: before.status,
				uses: before.uses,
				wins: before.wins,
				losses: before.losses,
				createdAt,
				lastUsedAt
			};
			const next = applyMemorySignal(score, signal, nowMs);
			const updated: MemoryEntry = {
				...before,
				confidence: next.confidence,
				status: next.status,
				validUntil: next.status === 'active' ? null : (before.validUntil ?? at),
				uses: next.uses,
				wins: next.wins,
				losses: next.losses,
				lastUsedAt: next.lastUsedAt === null ? null : new Date(next.lastUsedAt).toISOString(),
				updatedAt: at
			};
			this.db
				.prepare(
					`UPDATE memory_entries
					 SET confidence = ?, status = ?, valid_until = ?, uses = ?, wins = ?, losses = ?,
					     last_used_at = ?, updated_at = ?
					 WHERE id = ? AND bank_id = ?`
				)
				.run(
					updated.confidence,
					updated.status,
					updated.validUntil,
					updated.uses,
					updated.wins,
					updated.losses,
					updated.lastUsedAt,
					updated.updatedAt,
					updated.id,
					updated.bankId
				);
			this.writeAudit(updated, 'update', actor, at, before);
			return updated;
		});
	}

	// Restore one memory entry to a saved snapshot (used by maintainer rollback).
	// A null snapshot removes an entry that did not exist before the audited change.
	restoreEntrySnapshot(
		agent: string,
		id: string,
		snapshot: MemoryEntry | null,
		options: { actor?: string; nowMs?: number } = {}
	): MemoryEntry | null {
		const bankAgent = validateAgent(agent);
		const bankId = privateBankId(bankAgent);
		const entryId = validateEntryId(id);
		const actor = options.actor ?? 'maintainer';
		const at = new Date(options.nowMs ?? Date.now()).toISOString();
		if (snapshot !== null && (snapshot.id !== entryId || snapshot.bankId !== bankId)) {
			throw new StoreValidationError('restore snapshot does not match the target entry');
		}
		return this.transaction(() => {
			const current = this.getRow(bankId, entryId);
			if (snapshot === null) {
				if (!current) return null;
				this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(entryId);
				this.db.prepare('DELETE FROM memory_entries WHERE id = ? AND bank_id = ?').run(entryId, bankId);
				this.writeAuditRecord(entryId, bankId, 'forget', actor, at, current, null);
				return null;
			}
			const restored: MemoryEntry = {
				...snapshot,
				kind: validateKind(snapshot.kind),
				status: validateStatus(snapshot.status),
				text: validateText(snapshot.text),
				source: validateSource(snapshot.source),
				confidence: validateConfidence(snapshot.confidence),
				updatedAt: at
			};
			this.db
				.prepare(
					`UPDATE memory_entries
					 SET kind = ?, text = ?, source = ?, idempotency_key = ?, confidence = ?, status = ?,
					     valid_from = ?, valid_until = ?, supersedes = ?, superseded_by = ?, uses = ?, wins = ?,
					     losses = ?, last_used_at = ?, created_by = ?, created_at = ?, updated_at = ?
					 WHERE id = ? AND bank_id = ?`
				)
				.run(
					restored.kind,
					restored.text,
					restored.source,
					restored.idempotencyKey,
					restored.confidence,
					restored.status,
					restored.validFrom,
					restored.validUntil,
					restored.supersedes,
					restored.supersededBy,
					restored.uses,
					restored.wins,
					restored.losses,
					restored.lastUsedAt,
					restored.createdBy,
					restored.createdAt,
					restored.updatedAt,
					restored.id,
					restored.bankId
				);
			this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(entryId);
			this.db
				.prepare('INSERT INTO memory_fts (id, bank_id, text, source) VALUES (?, ?, ?, ?)')
				.run(restored.id, restored.bankId, restored.text, restored.source);
			this.writeAuditRecord(
				entryId,
				bankId,
				current ? 'update' : 'remember',
				actor,
				at,
				current,
				restored
			);
			return restored;
		});
	}

	trace(agent: string, id: string): MemoryAuditRow[] {
		const bankId = privateBankId(agent);
		const entryId = validateEntryId(id);
		const existing = this.getRow(bankId, entryId);
		if (!existing) throw new StoreNotFoundError(`memory not found in agent bank: ${entryId}`);
		const rows = this.db
			.prepare('SELECT * FROM memory_audit WHERE entry_id = ? AND bank_id = ? ORDER BY id ASC')
			.all(entryId, bankId);
		return rows.map(rowToAudit);
	}

	status(agent?: string): AgentStatus | AllStatus {
		if (agent !== undefined) {
			const bankAgent = validateAgent(agent);
			const bankId = privateBankId(bankAgent);
			const rows = this.db
				.prepare('SELECT status, COUNT(*) AS n FROM memory_entries WHERE bank_id = ? GROUP BY status')
				.all(bankId);
			return { dbPath: this.dbPath, agent: bankAgent, bankId, counts: countsFromRows(rows) };
		}
		const bankRows = this.db.prepare('SELECT id, agent_id FROM memory_banks ORDER BY agent_id').all();
		const banks = bankRows.map((row) => {
			const record = row as Record<string, unknown>;
			const bankId = rowString(record, 'id');
			const counts = this.db
				.prepare('SELECT status, COUNT(*) AS n FROM memory_entries WHERE bank_id = ? GROUP BY status')
				.all(bankId);
			return { agent: rowString(record, 'agent_id'), bankId, counts: countsFromRows(counts) };
		});
		return { dbPath: this.dbPath, banks };
	}
}

function countsFromRows(rows: unknown[]): BankCounts {
	const counts = emptyCounts();
	for (const row of rows) {
		if (!row || typeof row !== 'object') continue;
		const record = row as Record<string, unknown>;
		const status = rowString(record, 'status');
		const n = rowNumber(record, 'n');
		if (status === 'active' || status === 'candidate' || status === 'superseded' || status === 'retired' || status === 'rejected') {
			counts[status] = n;
			counts.total += n;
		}
	}
	return counts;
}

export { isUniqueConstraintError };
