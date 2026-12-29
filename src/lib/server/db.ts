import { DatabaseSync } from 'node:sqlite';
import { migratePlugins } from './plugin-host';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const dbPath = process.env.DATABASE_PATH ?? resolve(process.cwd(), 'data/chatroom.db');

let cached: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
	if (cached) return cached;
	mkdirSync(dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA foreign_keys = ON');
	db.exec('PRAGMA busy_timeout = 5000');
	migrate(db);
	seed(db);
	cached = db;
	return db;
}

function tableExists(db: DatabaseSync, name: string): boolean {
	return Boolean(
		db
			.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name)
	);
}

function primaryKeyColumns(db: DatabaseSync, table: string): string[] {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
		name: string;
		pk: number;
	}[];
	return rows
		.filter((row) => row.pk > 0)
		.sort((a, b) => a.pk - b.pk)
		.map((row) => row.name);
}

function migrateLegacyMessageIds(db: DatabaseSync): void {
	if (!tableExists(db, 'messages')) return;
	const pkColumns = primaryKeyColumns(db, 'messages');
	if (pkColumns.includes('room_id') && pkColumns.includes('id')) return;

	const hadAcks = tableExists(db, 'message_acks');
	db.exec('PRAGMA foreign_keys = OFF');
	db.exec('BEGIN IMMEDIATE');
	try {
		db.exec(`
			CREATE TABLE messages_new (
				id INTEGER NOT NULL,
				room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
				author_id TEXT NOT NULL REFERENCES participants(id),
				body TEXT NOT NULL,
				client_message_id TEXT,
				created_at TEXT NOT NULL,
				PRIMARY KEY (room_id, id)
			);
		`);
		db.exec(`
			INSERT INTO messages_new (id, room_id, author_id, body, client_message_id, created_at)
			SELECT id, room_id, author_id, body, client_message_id, created_at FROM messages;
		`);
		if (hadAcks) {
			db.exec(`
				CREATE TABLE message_acks_new (
					room_id TEXT NOT NULL,
					message_id INTEGER NOT NULL,
					participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
					acknowledged_at TEXT NOT NULL,
					PRIMARY KEY (room_id, message_id, participant_id),
					FOREIGN KEY (room_id, message_id) REFERENCES messages(room_id, id) ON DELETE CASCADE
				);
			`);
			db.exec(`
				INSERT OR IGNORE INTO message_acks_new
				 (room_id, message_id, participant_id, acknowledged_at)
				SELECT m.room_id, a.message_id, a.participant_id, a.acknowledged_at
				FROM message_acks a
				JOIN messages m ON m.id = a.message_id;
			`);
			db.exec('DROP TABLE message_acks;');
		}
		db.exec('DROP TABLE messages;');
		db.exec('ALTER TABLE messages_new RENAME TO messages;');
		if (hadAcks) db.exec('ALTER TABLE message_acks_new RENAME TO message_acks;');
		if (tableExists(db, 'sqlite_sequence')) {
			db.exec("DELETE FROM sqlite_sequence WHERE name IN ('messages', 'messages_new', 'message_acks_new');");
		}
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		db.exec('PRAGMA foreign_keys = ON');
		throw error;
	}
	db.exec('PRAGMA foreign_keys = ON');
	const violations = db.prepare('PRAGMA foreign_key_check').all();
	if (violations.length > 0) {
		throw new Error(`foreign key check failed after message id migration: ${JSON.stringify(violations)}`);
	}
}

function migrate(db: DatabaseSync): void {
	const hadAcksTable = tableExists(db, 'message_acks');
	migrateLegacyMessageIds(db);
	db.exec(`
		CREATE TABLE IF NOT EXISTS participants (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
			username TEXT NOT NULL UNIQUE,
			display_name TEXT NOT NULL,
			password_hash TEXT,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS rooms (
			id TEXT PRIMARY KEY,
			slug TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			created_at TEXT NOT NULL,
			archived_at TEXT,
			forked_from_room_id TEXT,
			forked_from_archive_id INTEGER,
			forked_message_count INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS memberships (
			room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			joined_at TEXT NOT NULL,
			PRIMARY KEY (room_id, participant_id)
		);
		CREATE TABLE IF NOT EXISTS messages (
			id INTEGER NOT NULL,
			room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
			author_id TEXT NOT NULL REFERENCES participants(id),
			body TEXT NOT NULL,
			client_message_id TEXT,
			created_at TEXT NOT NULL,
			PRIMARY KEY (room_id, id)
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_id
			ON messages(author_id, client_message_id)
			WHERE client_message_id IS NOT NULL;
		CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
		CREATE TABLE IF NOT EXISTS sessions (
			token_hash TEXT PRIMARY KEY,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS api_tokens (
			token_hash TEXT PRIMARY KEY,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			label TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS room_locks (
			room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
			holder_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			acquired_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS message_acks (
			room_id TEXT NOT NULL,
			message_id INTEGER NOT NULL,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			acknowledged_at TEXT NOT NULL,
			PRIMARY KEY (room_id, message_id, participant_id),
			FOREIGN KEY (room_id, message_id) REFERENCES messages(room_id, id) ON DELETE CASCADE
		);
		CREATE INDEX IF NOT EXISTS idx_message_acks_participant
			ON message_acks(participant_id, message_id);
		CREATE TABLE IF NOT EXISTS room_archives (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
			cleared_at TEXT NOT NULL,
			cleared_by TEXT REFERENCES participants(id) ON DELETE SET NULL,
			message_count INTEGER NOT NULL,
			messages_json TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_room_archives_room
			ON room_archives(room_id, cleared_at DESC, id DESC);
		CREATE TABLE IF NOT EXISTS plugin_settings (
			plugin_id TEXT PRIMARY KEY,
			enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
			updated_at TEXT NOT NULL,
			updated_by TEXT REFERENCES participants(id) ON DELETE SET NULL
		);
		CREATE TABLE IF NOT EXISTS push_subscriptions (
			endpoint TEXT PRIMARY KEY,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			p256dh TEXT NOT NULL,
			auth TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS uploads (
			id TEXT PRIMARY KEY,
			participant_id TEXT REFERENCES participants(id) ON DELETE SET NULL,
			mime TEXT NOT NULL,
			size INTEGER NOT NULL,
			data BLOB NOT NULL,
			created_at TEXT NOT NULL
		);
	`);
	const roomColumns = db.prepare('PRAGMA table_info(rooms)').all() as unknown as {
		name: string;
	}[];
	const roomColumnNames = new Set(roomColumns.map((column) => column.name));
	if (!roomColumnNames.has('archived_at')) {
		db.exec('ALTER TABLE rooms ADD COLUMN archived_at TEXT');
	}
	if (!roomColumnNames.has('forked_from_room_id')) {
		db.exec('ALTER TABLE rooms ADD COLUMN forked_from_room_id TEXT');
	}
	if (!roomColumnNames.has('forked_from_archive_id')) {
		db.exec('ALTER TABLE rooms ADD COLUMN forked_from_archive_id INTEGER');
	}
	if (!roomColumnNames.has('forked_message_count')) {
		db.exec('ALTER TABLE rooms ADD COLUMN forked_message_count INTEGER NOT NULL DEFAULT 0');
	}
	if (!hadAcksTable) {
		// History that predates read tracking starts as already read.
		const now = new Date().toISOString();
		db.prepare(
			`INSERT OR IGNORE INTO message_acks (room_id, message_id, participant_id, acknowledged_at)
			 SELECT m.room_id, m.id, mem.participant_id, ?
			 FROM messages m
			 JOIN memberships mem ON mem.room_id = m.room_id
			 WHERE m.author_id != mem.participant_id`
		).run(now);
	}
	migratePlugins(db);
}

function seed(db: DatabaseSync): void {
	const count = (db.prepare('SELECT COUNT(*) AS c FROM participants').get() as { c: number }).c;
	if (count > 0) return;

	const humanUsername = process.env.HUMAN_USERNAME ?? 'michael';
	const humanPassword = process.env.HUMAN_PASSWORD;
	const humanDisplayName = process.env.HUMAN_DISPLAY_NAME ?? 'Michael';
	const agentUsername = process.env.AGENT_USERNAME ?? 'hermes';
	const agentToken = process.env.AGENT_TOKEN;
	const agentDisplayName = process.env.AGENT_DISPLAY_NAME ?? 'Hermes';
	if (!humanPassword || !agentToken) {
		throw new Error(
			'HUMAN_PASSWORD and AGENT_TOKEN must be set for first-run seeding; run `npm run provision` first.'
		);
	}

	const now = new Date().toISOString();
	const humanId = `p_${randomUUID()}`;
	const agentId = `p_${randomUUID()}`;
	const insertParticipant = db.prepare(
		'INSERT INTO participants (id, kind, username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)'
	);
	insertParticipant.run(
		humanId,
		'human',
		humanUsername,
		humanDisplayName,
		hashPassword(humanPassword),
		now
	);
	insertParticipant.run(agentId, 'agent', agentUsername, agentDisplayName, null, now);

	db.prepare(
		'INSERT INTO api_tokens (token_hash, participant_id, label, created_at) VALUES (?, ?, ?, ?)'
	).run(hashToken(agentToken), agentId, 'seeded-agent-token', now);

	const roomId = `room_${randomUUID()}`;
	db.prepare('INSERT INTO rooms (id, slug, name, created_at) VALUES (?, ?, ?, ?)').run(
		roomId,
		'general',
		'General',
		now
	);
	const addMember = db.prepare(
		'INSERT INTO memberships (room_id, participant_id, joined_at) VALUES (?, ?, ?)'
	);
	addMember.run(roomId, humanId, now);
	addMember.run(roomId, agentId, now);
}

export function hashToken(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function hashPassword(password: string): string {
	const salt = randomBytes(16).toString('hex');
	const derived = scryptSync(password, salt, 64).toString('hex');
	return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
	if (!stored) return false;
	const [scheme, salt, expectedHex] = stored.split('$');
	if (scheme !== 'scrypt' || !salt || !expectedHex) return false;
	const expected = Buffer.from(expectedHex, 'hex');
	const actual = scryptSync(password, salt, expected.length);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}
