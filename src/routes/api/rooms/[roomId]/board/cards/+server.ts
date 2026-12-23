import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth, requireMembership } from '#lib/server/http';
import {
	BOARD_CARD_LIMIT,
	createBoardCard,
	getRoomBoard,
	isBoardStatus,
	type BoardStatus
} from '#lib/server/board';
import { isRoomArchived } from '#lib/server/messages';
import { publishBoard } from '#lib/server/bus';
import type { RequestHandler } from './$types';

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
	const title = typeof body.title === 'string' ? body.title.trim() : '';
	if (!title || title.length > 160) {
		return json({ error: 'title must be 1-160 characters' }, { status: 400 });
	}
	let details = '';
	if (body.details !== undefined) {
		if (typeof body.details !== 'string') {
			return json({ error: 'details must be a string' }, { status: 400 });
		}
		details = body.details.trim();
		if (details.length > 2000) {
			return json({ error: 'details must be at most 2000 characters' }, { status: 400 });
		}
	}
	let owner: string | null = null;
	if (body.owner !== undefined && body.owner !== null) {
		if (typeof body.owner !== 'string') {
			return json({ error: 'owner must be a string or null' }, { status: 400 });
		}
		owner = body.owner.trim() || null;
		if (owner && owner.length > 80) {
			return json({ error: 'owner must be at most 80 characters' }, { status: 400 });
		}
	}
	let status: BoardStatus = 'todo';
	if (body.status !== undefined) {
		if (!isBoardStatus(body.status)) {
			return json({ error: 'status must be todo, doing, blocked or done' }, { status: 400 });
		}
		status = body.status;
	}

	const result = createBoardCard(db, {
		roomId: params.roomId,
		title,
		details,
		owner,
		status,
		createdBy: auth.participantId
	});
	if (!result.created) {
		return json({ error: 'board_card_limit', limit: BOARD_CARD_LIMIT }, { status: 409 });
	}
	publishBoard(params.roomId, getRoomBoard(db, params.roomId));
	return json({ card: result.card }, { status: 201 });
};
