#!/usr/bin/env node
// Create agent participants for agent-human-chat-environment and write each token to a mode-600 file.
// Usage: source ~/.config/agent-human-chat-environment/agent-human-chat-environment.env && node scripts/provision-agents.ts [name...]
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnvFile, resolveConfigDir } from './lib/common.ts';

type RoomRow = { id: string; slug: string };
type ParticipantRow = { id: string };

const configDir = resolveConfigDir();
const envFile = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
const fileEnv = existsSync(envFile) ? parseEnvFile(envFile) : {};
const dbPath =
	process.env.DATABASE_PATH ?? fileEnv.DATABASE_PATH ?? join(process.cwd(), 'data', 'chatroom.db');

const names: string[] = process.argv.slice(2);
if (names.length === 0) {
	for (let index = 1; index <= 5; index += 1) names.push(`freebuff-${index}`);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

const tokenDir = join(configDir, 'agents');
mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
chmodSync(tokenDir, 0o700);

const rooms = db
	.prepare('SELECT id, slug FROM rooms ORDER BY created_at ASC')
	.all() as unknown as RoomRow[];
const now = new Date().toISOString();
const insertParticipant = db.prepare(
	"INSERT INTO participants (id, kind, username, display_name, password_hash, created_at) VALUES (?, 'agent', ?, ?, NULL, ?)"
);
const insertToken = db.prepare(
	'INSERT INTO api_tokens (token_hash, participant_id, label, created_at) VALUES (?, ?, ?, ?)'
);
const insertMembership = db.prepare(
	'INSERT OR IGNORE INTO memberships (room_id, participant_id, joined_at) VALUES (?, ?, ?)'
);
const hasAcksTable = Boolean(
	db
		.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'message_acks'")
		.get()
);
const backfillAcks = hasAcksTable
	? db.prepare(
			`INSERT OR IGNORE INTO message_acks (room_id, message_id, participant_id, acknowledged_at)
			 SELECT m.room_id, m.id, ?, ?
			 FROM messages m
			 JOIN memberships mem ON mem.room_id = m.room_id
			 WHERE mem.participant_id = ? AND m.author_id != ?`
		)
	: null;

for (const name of names) {
	if (!/^[a-z0-9][a-z0-9_-]{1,30}$/.test(name)) {
		console.error(`Invalid agent name: ${name}`);
		process.exit(1);
	}
	const existing = db.prepare('SELECT id FROM participants WHERE username = ?').get(name) as
		| ParticipantRow
		| undefined;
	if (existing) {
		console.log(
			`exists ${name} ${existing.id} (token unchanged at ${join(tokenDir, `${name}.token`)})`
		);
		continue;
	}
	const id = `p_${randomUUID()}`;
	const displayName = name
		.split(/[-_]/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(' ');
	insertParticipant.run(id, name, displayName, now);
	const token = `cre_${randomBytes(32).toString('base64url')}`;
	insertToken.run(createHash('sha256').update(token, 'utf8').digest('hex'), id, `agent-${name}`, now);
	const tokenFile = join(tokenDir, `${name}.token`);
	writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
	chmodSync(tokenFile, 0o600);
	for (const room of rooms) {
		insertMembership.run(room.id, id, now);
	}
	if (backfillAcks) backfillAcks.run(id, now, id, id);
	console.log(
		`added ${name} ${id} display "${displayName}" rooms=${rooms.map((room) => room.slug).join(',')} token=${tokenFile}`
	);
}
console.log(`Agent tokens directory: ${tokenDir}`);
