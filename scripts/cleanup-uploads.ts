#!/usr/bin/env node
// Remove pasted-image uploads that no message body and no room archive links to.
// Usage: node ./scripts/cleanup-uploads.ts [--hours N]
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pruneUnusedUploads, UPLOAD_RETENTION_HOURS } from '../src/lib/server/uploads.ts';

let hours = UPLOAD_RETENTION_HOURS;
const flagIndex = process.argv.indexOf('--hours');
if (flagIndex !== -1) {
	const value = Number(process.argv[flagIndex + 1]);
	if (!Number.isFinite(value) || value < 0) {
		console.error('--hours needs a non-negative number');
		process.exit(2);
	}
	hours = value;
}

const dbPath = process.env.DATABASE_PATH ?? resolve(process.cwd(), 'data/chatroom.db');
if (!existsSync(dbPath)) {
	console.error(`database not found: ${dbPath}`);
	process.exit(1);
}
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000');
const hasUploads = Boolean(
	db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'uploads'").get()
);
if (!hasUploads) {
	console.log('no uploads table; nothing to remove');
	db.close();
	process.exit(0);
}
const removed = pruneUnusedUploads(db, new Date(), hours);
const row = db.prepare('SELECT COUNT(*) AS count FROM uploads').get() as { count: number };
console.log(`removed ${removed} unused upload(s); ${row.count} upload(s) remain (grace period ${hours}h)`);
db.close();
