import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth, requireMembership } from '#lib/server/http';
import {
	insertMessage,
	isRoomArchived,
	listMessagesAfter,
	listRecentMessages,
	listUnreadMessages
} from '#lib/server/messages';
import { checkAgentWriteLock } from '#lib/server/locks';
import { publish } from '#lib/server/bus';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params, url }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;

	const afterParam = url.searchParams.get('after');
	if (afterParam !== null) {
		const afterId = Number(afterParam);
		if (!Number.isInteger(afterId) || afterId < 0) {
			return json({ error: 'after must be a non-negative integer' }, { status: 400 });
		}
		return json(
			{ messages: listMessagesAfter(db, params.roomId, afterId) },
			{ headers: { 'cache-control': 'no-store' } }
		);
	}
	return json(
		{ messages: listRecentMessages(db, params.roomId) },
		{ headers: { 'cache-control': 'no-store' } }
	);
};

export const POST: RequestHandler = async ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	if (isRoomArchived(db, params.roomId)) {
		return json({ error: 'room_archived' }, { status: 409 });
	}

	const body = await readJson(request);
	const text = typeof body.body === 'string' ? body.body.trim() : '';
	if (!text || text.length > 8000) {
		return json({ error: 'body must be 1-8000 characters' }, { status: 400 });
	}
	const clientMessageId =
		typeof body.client_message_id === 'string' && body.client_message_id.trim()
			? body.client_message_id.trim().slice(0, 128)
			: null;

	if (auth.kind === 'agent') {
		const lockCheck = checkAgentWriteLock(db, params.roomId, auth.participantId);
		if (!lockCheck.ok) {
			return json({ error: lockCheck.code, lock: lockCheck.lock }, { status: 423 });
		}
		const unread = listUnreadMessages(db, params.roomId, auth.participantId);
		if (unread.length > 0) {
			return json({ error: 'unread_messages', unread }, { status: 409 });
		}
	}

	const { message, duplicate } = insertMessage(db, {
		roomId: params.roomId,
		authorId: auth.participantId,
		body: text,
		clientMessageId
	});
	if (!duplicate) publish(params.roomId, message);
	return json({ message, duplicate }, { status: duplicate ? 200 : 201 });
};
