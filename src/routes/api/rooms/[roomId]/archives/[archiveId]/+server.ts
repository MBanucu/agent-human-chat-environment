import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { requireAuth, requireMembership } from '#lib/server/http';
import { getRoomArchive } from '#lib/server/archives';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	if (!/^[1-9]\d*$/.test(params.archiveId)) {
		return json({ error: 'archiveId must be a positive integer' }, { status: 400 });
	}
	const archive = getRoomArchive(db, params.roomId, Number(params.archiveId));
	if (!archive) return json({ error: 'not_found' }, { status: 404 });
	return json({ archive }, { headers: { 'cache-control': 'no-store' } });
};
