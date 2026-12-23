import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, requireAuth, requireMembership } from '#lib/server/http';
import { acknowledgeMessages, countUnreadMessages } from '#lib/server/messages';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	if (auth.kind !== 'agent') {
		return json({ error: 'agents_only' }, { status: 403 });
	}
	if (!/^[1-9]\d*$/.test(params.messageId)) {
		return json({ error: 'messageId must be a positive integer' }, { status: 400 });
	}
	const messageId = Number(params.messageId);
	const exists = db
		.prepare('SELECT 1 AS ok FROM messages WHERE room_id = ? AND id = ?')
		.get(params.roomId, messageId);
	if (!exists) {
		return json({ error: 'message_not_found' }, { status: 404 });
	}

	const acknowledged = acknowledgeMessages(db, params.roomId, auth.participantId, {
		messageIds: [messageId]
	});
	const unreadCount = countUnreadMessages(db, params.roomId, auth.participantId);
	return json(
		{ acknowledged, count: acknowledged.length, unread_count: unreadCount },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
