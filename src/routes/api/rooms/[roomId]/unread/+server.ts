import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { requireAuth, requireMembership } from '#lib/server/http';
import { listUnreadMessages } from '#lib/server/messages';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	if (auth.kind !== 'agent') {
		return json({ error: 'agents_only' }, { status: 403 });
	}
	const messages = listUnreadMessages(db, params.roomId, auth.participantId);
	return json(
		{ messages, count: messages.length },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
