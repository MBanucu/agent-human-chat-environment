#!/usr/bin/env node
// Unit checks for pruning unused pasted-image uploads. No server is used.
import { DatabaseSync } from 'node:sqlite';
import { pruneUnusedUploads, saveImageUpload } from '../src/lib/server/uploads.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const NOW = new Date('2026-12-29T12:00:00.000Z');
const OLD = new Date('2026-12-27T12:00:00.000Z');
const RECENT = new Date('2026-12-29T11:30:00.000Z');

const db = new DatabaseSync(':memory:');
db.exec(`
	CREATE TABLE uploads (
		id TEXT PRIMARY KEY,
		participant_id TEXT,
		mime TEXT NOT NULL,
		size INTEGER NOT NULL,
		data BLOB NOT NULL,
		created_at TEXT NOT NULL
	);
	CREATE TABLE messages (
		id INTEGER NOT NULL,
		room_id TEXT NOT NULL,
		body TEXT NOT NULL
	);
	CREATE TABLE room_archives (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		messages_json TEXT NOT NULL
	);
`);

const linked = saveImageUpload(db, 'p_human', PNG, 'image/png', OLD);
const archived = saveImageUpload(db, 'p_human', PNG, 'image/png', OLD);
const unused = saveImageUpload(db, 'p_human', PNG, 'image/png', OLD);
const draft = saveImageUpload(db, 'p_human', PNG, 'image/png', RECENT);
// An id with base64url characters must match literally, not as a LIKE pattern.
db.prepare('INSERT INTO uploads (id, participant_id, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
	.run('abc_def-123', 'p_human', 'image/png', PNG.length, PNG, OLD.toISOString());

db.prepare('INSERT INTO messages (id, room_id, body) VALUES (?, ?, ?)').run(
	1,
	'room_1',
	`look: ![image](${linked.url})`
);
db.prepare('INSERT INTO room_archives (messages_json) VALUES (?)').run(
	JSON.stringify([{ body: `![image](${archived.url})` }])
);
db.prepare('INSERT INTO messages (id, room_id, body) VALUES (?, ?, ?)').run(
	2,
	'room_1',
	'the link is /api/uploads/abc_def-123 in a sentence'
);

const removed = pruneUnusedUploads(db, NOW);
check('removes only the old unreferenced upload', removed === 1, `removed=${removed}`);

function exists(id: string): boolean {
	return Boolean(db.prepare('SELECT 1 AS ok FROM uploads WHERE id = ?').get(id));
}
check('keeps an upload linked in a message', exists(linked.id));
check('keeps an upload linked only in a room archive', exists(archived.id));
check('keeps an upload with a base64url id linked in a message', exists('abc_def-123'));
check('keeps a recent upload that is not linked yet', exists(draft.id));
check('deletes the old unreferenced upload', !exists(unused.id));

const again = pruneUnusedUploads(db, NOW);
check('a second run removes nothing', again === 0, `removed=${again}`);

db.prepare('DELETE FROM messages').run();
db.prepare('DELETE FROM room_archives').run();
const afterClear = pruneUnusedUploads(db, NOW);
check('removes linked uploads once no message or archive links them', afterClear === 3, `removed=${afterClear}`);
db.close();

if (failed) {
	console.error('upload cleanup checks failed');
	process.exit(1);
}
console.log('upload cleanup checks passed');
