import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { hashToken, verifyPassword } from './db';

export type AuthContext = {
	participantId: string;
	username: string;
	displayName: string;
	kind: 'human' | 'agent';
	via: 'cookie' | 'bearer';
};

export const SESSION_COOKIE = 'chatroom_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type ParticipantRow = {
	id: string;
	kind: 'human' | 'agent';
	username: string;
	display_name: string;
};

export function parseCookies(header: string | null): Record<string, string> {
	const cookies: Record<string, string> = {};
	if (!header) return cookies;
	for (const part of header.split(';')) {
		const index = part.indexOf('=');
		if (index === -1) continue;
		const key = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (!key) continue;
		try {
			cookies[key] = decodeURIComponent(value);
		} catch {
			cookies[key] = value;
		}
	}
	return cookies;
}

export function authenticate(db: DatabaseSync, request: Request): AuthContext | null {
	const authorization = request.headers.get('authorization');
	if (authorization?.toLowerCase().startsWith('bearer ')) {
		const token = authorization.slice(7).trim();
		if (!token) return null;
		const row = db
			.prepare(
				`SELECT p.id, p.username, p.display_name, p.kind
				 FROM api_tokens t JOIN participants p ON p.id = t.participant_id
				 WHERE t.token_hash = ?`
			)
			.get(hashToken(token)) as ParticipantRow | undefined;
		return row
			? {
					participantId: row.id,
					username: row.username,
					displayName: row.display_name,
					kind: row.kind,
					via: 'bearer'
				}
			: null;
	}

	const sessionToken = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
	if (!sessionToken) return null;
	const row = db
		.prepare(
			`SELECT p.id, p.username, p.display_name, p.kind, s.expires_at
			 FROM sessions s JOIN participants p ON p.id = s.participant_id
			 WHERE s.token_hash = ?`
		)
		.get(hashToken(sessionToken)) as (ParticipantRow & { expires_at: string }) | undefined;
	if (!row) return null;
	if (Date.parse(row.expires_at) <= Date.now()) {
		db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(sessionToken));
		return null;
	}
	return {
		participantId: row.id,
		username: row.username,
		displayName: row.display_name,
		kind: row.kind,
		via: 'cookie'
	};
}

export function verifyLogin(
	db: DatabaseSync,
	username: string,
	password: string
): ParticipantRow | null {
	const row = db
		.prepare(
			`SELECT id, username, display_name, kind, password_hash
			 FROM participants WHERE username = ? AND kind = 'human'`
		)
		.get(username) as (ParticipantRow & { password_hash: string | null }) | undefined;
	if (!row || !verifyPassword(password, row.password_hash)) return null;
	return { id: row.id, username: row.username, display_name: row.display_name, kind: row.kind };
}

export function createSession(
	db: DatabaseSync,
	participantId: string
): { token: string; expiresAt: string; maxAge: number } {
	const token = randomBytes(32).toString('base64url');
	const now = Date.now();
	const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
	db.prepare(
		'INSERT INTO sessions (token_hash, participant_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
	).run(hashToken(token), participantId, new Date(now).toISOString(), expiresAt);
	return { token, expiresAt, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

export function revokeSession(db: DatabaseSync, token: string): void {
	db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}
