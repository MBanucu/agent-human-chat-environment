#!/usr/bin/env node
// Checks for scripts/provision-agents.ts: --room, --token-dir, unknown room and the join ack backfill.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const repoDir = join(import.meta.dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'provision-agents-test-'));
const dbPath = join(workDir, 'chat.db');
const configDir = join(workDir, 'cfg');

function setupDb(): void {
	const db = new DatabaseSync(dbPath);
	db.exec(`
		CREATE TABLE participants (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, username TEXT NOT NULL UNIQUE,
			display_name TEXT NOT NULL, password_hash TEXT, created_at TEXT NOT NULL
		);
		CREATE TABLE rooms (
			id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
			created_at TEXT NOT NULL, archived_at TEXT, forked_from_room_id TEXT,
			forked_from_archive_id INTEGER, forked_from_message_count INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE memberships (
			room_id TEXT NOT NULL, participant_id TEXT NOT NULL, joined_at TEXT NOT NULL,
			PRIMARY KEY (room_id, participant_id)
		);
		CREATE TABLE messages (
			id INTEGER NOT NULL, room_id TEXT NOT NULL, author_id TEXT NOT NULL, body TEXT NOT NULL,
			client_message_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (room_id, id)
		);
		CREATE TABLE api_tokens (
			token_hash TEXT PRIMARY KEY, participant_id TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL
		);
		CREATE TABLE message_acks (
			room_id TEXT NOT NULL, message_id INTEGER NOT NULL, participant_id TEXT NOT NULL,
			acknowledged_at TEXT NOT NULL, PRIMARY KEY (room_id, message_id, participant_id)
		);
	`);
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO participants (id, kind, username, display_name, created_at) VALUES ('p_human','human','michael','Michael',?)"
	).run(now);
	db.prepare("INSERT INTO rooms (id, slug, name, created_at) VALUES ('r_general','general','General',?)").run(now);
	db.prepare("INSERT INTO rooms (id, slug, name, created_at) VALUES ('r_test','test','Test',?)").run(now);
	db.prepare("INSERT INTO memberships VALUES ('r_general','p_human',?)").run(now);
	db.prepare("INSERT INTO memberships VALUES ('r_test','p_human',?)").run(now);
	db.prepare(
		"INSERT INTO messages (id, room_id, author_id, body, created_at) VALUES (1,'r_general','p_human','hello',?)"
	).run(now);
	db.prepare(
		"INSERT INTO messages (id, room_id, author_id, body, created_at) VALUES (2,'r_general','p_human','second',?)"
	).run(now);
	db.prepare(
		"INSERT INTO messages (id, room_id, author_id, body, created_at) VALUES (1,'r_test','p_human','test msg',?)"
	).run(now);
	db.close();
}

function runProvision(args: string[]): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [join(repoDir, 'scripts', 'provision-agents.ts'), ...args], {
		cwd: repoDir,
		env: {
			...process.env,
			DATABASE_PATH: dbPath,
			AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
			AGENT_HUMAN_CHAT_ENVIRONMENT_ENV: join(workDir, 'none.env')
		},
		encoding: 'utf8'
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function membershipSlugs(username: string): string[] {
	const db = new DatabaseSync(dbPath);
	const rows = db
		.prepare(
			"SELECT r.slug FROM memberships m JOIN rooms r ON r.id = m.room_id JOIN participants p ON p.id = m.participant_id WHERE p.username = ? ORDER BY r.slug"
		)
		.all(username) as { slug: string }[];
	db.close();
	return rows.map((row) => row.slug);
}

function ackedMessages(username: string): string[] {
	const db = new DatabaseSync(dbPath);
	const rows = db
		.prepare(
			"SELECT a.room_id || ':' || a.message_id AS key FROM message_acks a JOIN participants p ON p.id = a.participant_id WHERE p.username = ? ORDER BY a.room_id, a.message_id"
		)
		.all(username) as { key: string }[];
	db.close();
	return rows.map((row) => row.key);
}

try {
	setupDb();

	const museTokenDir = join(workDir, 'muse');
	let result = runProvision(['muse', '--room', 'general', '--token-dir', museTokenDir]);
	check('muse provisioned with --room and --token-dir', result.status === 0, result.stderr.trim());
	check('muse joins only #general', JSON.stringify(membershipSlugs('muse')) === '["general"]');
	const museTokenFile = join(museTokenDir, 'muse.token');
	check('muse token written to --token-dir', existsSync(museTokenFile));
	check('muse token not written to agents/', !existsSync(join(configDir, 'agents', 'muse.token')));
	check(
		'token file mode is 600',
		existsSync(museTokenFile) && (statSync(museTokenFile).mode & 0o777) === 0o600
	);
	check('token file has a non-empty token', existsSync(museTokenFile) && readFileSync(museTokenFile, 'utf8').trim().length > 0);
	check(
		'muse ack backfill covers only joined room history',
		JSON.stringify(ackedMessages('muse')) === '["r_general:1","r_general:2"]',
		JSON.stringify(ackedMessages('muse'))
	);

	result = runProvision(['other', '--room=general']);
	check('--room=general form works and default token dir is agents/', result.status === 0 && existsSync(join(configDir, 'agents', 'other.token')));
	check('other joins only #general', JSON.stringify(membershipSlugs('other')) === '["general"]');

	result = runProvision(['allrooms']);
	check('without --room an agent joins every room', JSON.stringify(membershipSlugs('allrooms')) === '["general","test"]');
	check(
		'default join backfill covers both rooms',
		JSON.stringify(ackedMessages('allrooms')) === '["r_general:1","r_general:2","r_test:1"]'
	);

	result = runProvision(['badroom', '--room', 'nope']);
	check('unknown room slug exits 1', result.status === 1 && result.stderr.includes('Unknown room slug'));

	result = runProvision(['--room']);
	check('missing --room value exits 1', result.status === 1 && result.stderr.includes('--room needs a value'));

	result = runProvision(['--bogus']);
	check('unknown option exits 1', result.status === 1 && result.stderr.includes('Unknown option'));

	if (failed) {
		console.error('Provision agents check failed.');
		process.exit(1);
	}
	console.log('All provision agents checks passed.');
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
