import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth, requireMembership } from '#lib/server/http';
import { acknowledgeMessages, countUnreadMessages } from '#lib/server/messages';
import type { RequestHandler } from './$types';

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

	const body = await readJson(request);
	const messageIds: number[] = [];
	if (body.message_ids !== undefined) {
		if (!Array.isArray(body.message_ids)) {
			return json({ error: 'message_ids must be an array of message ids' }, { status: 400 });
		}
		const seen = new Set<number>();
		for (const raw of body.message_ids) {
			if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
				return json({ error: 'message_ids must contain positive integers' }, { status: 400 });
			}
			seen.add(raw);
		}
		messageIds.push(...seen);
	}
	if (messageIds.length > 1000) {
		return json({ error: 'too many message_ids (max 1000)' }, { status: 400 });
	}

	let throughId: number | undefined;
	if (body.through_id !== undefined) {
		if (
			typeof body.through_id !== 'number' ||
			!Number.isInteger(body.through_id) ||
			body.through_id <= 0
		) {
			return json({ error: 'through_id must be a positive integer' }, { status: 400 });
		}
		throughId = body.through_id;
	}

	let all = false;
	if (body.all !== undefined) {
		if (typeof body.all !== 'boolean') {
			return json({ error: 'all must be a boolean' }, { status: 400 });
		}
		all = body.all;
	}

	if (messageIds.length === 0 && throughId === undefined && !all) {
		return json({ error: 'ack requires message_ids, through_id, or all' }, { status: 400 });
	}

	if (messageIds.length > 0) {
		const placeholders = messageIds.map(() => '?').join(', ');
		const found = db
			.prepare(`SELECT id FROM messages WHERE room_id = ? AND id IN (${placeholders})`)
			.all(params.roomId, ...messageIds) as unknown as { id: number }[];
		const foundIds = new Set(found.map((row) => row.id));
		const unknown = messageIds.filter((id) => !foundIds.has(id));
		if (unknown.length > 0) {
			return json({ error: 'unknown_message_ids', message_ids: unknown }, { status: 400 });
		}
	}

	const acknowledged = acknowledgeMessages(db, params.roomId, auth.participantId, {
		messageIds: messageIds.length > 0 ? messageIds : undefined,
		throughId,
		all
	});
	const unreadCount = countUnreadMessages(db, params.roomId, auth.participantId);
	return json(
		{ acknowledged, count: acknowledged.length, unread_count: unreadCount },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
