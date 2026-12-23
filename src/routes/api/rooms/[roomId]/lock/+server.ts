import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth, requireMembership } from '#lib/server/http';
import { insertMessage, isRoomArchived, listUnreadMessages, type MessageDto } from '#lib/server/messages';
import {
	getRoomLock,
	getRoomLockQueue,
	LOCK_TTL_SECONDS,
	releaseRoomLockAndAdvance,
	requestRoomLock
} from '#lib/server/locks';
import { publish } from '#lib/server/bus';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	return json(
		{ lock: getRoomLock(db, params.roomId), queue: getRoomLockQueue(db, params.roomId) },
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
	if (auth.kind !== 'agent') {
		return json({ error: 'agents_only' }, { status: 403 });
	}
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
	let waitSeconds = 0;
	if (body.wait_seconds !== undefined) {
		if (
			typeof body.wait_seconds !== 'number' ||
			!Number.isFinite(body.wait_seconds) ||
			body.wait_seconds < 0 ||
			body.wait_seconds > 300
		) {
			return json({ error: 'wait_seconds must be between 0 and 300' }, { status: 400 });
		}
		waitSeconds = body.wait_seconds;
	}

	const result = await requestRoomLock(
		db,
		params.roomId,
		auth.participantId,
		waitSeconds * 1000,
		request.signal
	);
	if (result.granted && isRoomArchived(db, params.roomId)) {
		releaseRoomLockAndAdvance(db, params.roomId, auth.participantId);
		return json({ error: 'room_archived' }, { status: 409 });
	}
	if (!result.granted) {
		if (result.reason === 'blocked') {
			return json({ error: 'room_locked', lock: result.lock }, { status: 423 });
		}
		if (result.reason === 'timeout') {
			return json(
				{ error: 'lock_wait_timeout', lock: result.lock, queue: getRoomLockQueue(db, params.roomId) },
				{ status: 423 }
			);
		}
		return new Response(null, { status: 499 });
	}

	const unread = listUnreadMessages(db, params.roomId, auth.participantId);
	if (unread.length > 0) {
		return json({
			acquired: true,
			posted: false,
			message: null,
			lock: result.lock,
			unread,
			ttl_seconds: LOCK_TTL_SECONDS
		});
	}

	let posted: { message: MessageDto; duplicate: boolean };
	try {
		posted = insertMessage(db, {
			roomId: params.roomId,
			authorId: auth.participantId,
			body: text,
			clientMessageId
		});
	} catch (error) {
		releaseRoomLockAndAdvance(db, params.roomId, auth.participantId);
		throw error;
	}
	if (!posted.duplicate) publish(params.roomId, posted.message);
	releaseRoomLockAndAdvance(db, params.roomId, auth.participantId);
	return json(
		{
			acquired: true,
			posted: true,
			duplicate: posted.duplicate,
			message: posted.message,
			lock: null,
			unread: [],
			ttl_seconds: LOCK_TTL_SECONDS
		},
		{ status: posted.duplicate ? 200 : 201 }
	);
};

export const DELETE: RequestHandler = ({ request, params }) => {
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

	const result = releaseRoomLockAndAdvance(db, params.roomId, auth.participantId);
	if (result.released) return json({ released: true });
	if (result.reason === 'not_holder') {
		return json({ error: 'lock_held_by_other', lock: result.lock }, { status: 409 });
	}
	return json({ released: false, reason: 'no_lock' });
};
