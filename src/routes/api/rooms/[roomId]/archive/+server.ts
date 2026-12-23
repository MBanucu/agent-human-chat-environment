import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, requireAuth, requireMembership } from '#lib/server/http';
import { getRoomById } from '#lib/server/rooms';
import type { DatabaseSync } from 'node:sqlite';
import type { RequestHandler } from './$types';

function authorizeHuman(
	db: DatabaseSync,
	request: Request,
	roomId: string
): { ok: true } | { ok: false; response: Response } {
	const originError = checkOrigin(request);
	if (originError) return { ok: false, response: originError };
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return { ok: false, response: auth };
	const membershipError = requireMembership(db, auth, roomId);
	if (membershipError) return { ok: false, response: membershipError };
	if (auth.kind !== 'human') {
		return { ok: false, response: json({ error: 'humans_only' }, { status: 403 }) };
	}
	return { ok: true };
}

export const POST: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const authorization = authorizeHuman(db, request, params.roomId);
	if (!authorization.ok) return authorization.response;
	const existing = getRoomById(db, params.roomId);
	if (!existing) return json({ error: 'not_found' }, { status: 404 });
	if (!existing.archived_at) {
		db.prepare('UPDATE rooms SET archived_at = ? WHERE id = ?').run(
			new Date().toISOString(),
			params.roomId
		);
	}
	return json({ room: getRoomById(db, params.roomId) }, { headers: { 'cache-control': 'no-store' } });
};

export const DELETE: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const authorization = authorizeHuman(db, request, params.roomId);
	if (!authorization.ok) return authorization.response;
	const existing = getRoomById(db, params.roomId);
	if (!existing) return json({ error: 'not_found' }, { status: 404 });
	db.prepare('UPDATE rooms SET archived_at = NULL WHERE id = ?').run(params.roomId);
	return json({ room: getRoomById(db, params.roomId) }, { headers: { 'cache-control': 'no-store' } });
};
