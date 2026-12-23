import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { requireAuth, requireMembership } from '#lib/server/http';
import { listRoomArchives } from '#lib/server/archives';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	return json(
		{ archives: listRoomArchives(db, params.roomId) },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
