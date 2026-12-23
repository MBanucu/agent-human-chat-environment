import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth, requireMembership } from '#lib/server/http';
import {
	deleteBoardCard,
	getRoomBoard,
	isBoardStatus,
	updateBoardCard,
	type BoardStatus,
	type UpdateBoardCardInput
} from '#lib/server/board';
import { isRoomArchived } from '#lib/server/messages';
import { publishBoard } from '#lib/server/bus';
import type { RequestHandler } from './$types';

function parseCardId(raw: string): number | null {
	const id = Number(raw);
	if (!Number.isInteger(id) || id <= 0) return null;
	return id;
}

export const PATCH: RequestHandler = async ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	const cardId = parseCardId(params.cardId);
	if (cardId === null) {
		return json({ error: 'cardId must be a positive integer' }, { status: 400 });
	}
	if (isRoomArchived(db, params.roomId)) {
		return json({ error: 'room_archived' }, { status: 409 });
	}

	const body = await readJson(request);
	const changes: UpdateBoardCardInput = {};
	if (body.title !== undefined) {
		const title = typeof body.title === 'string' ? body.title.trim() : '';
		if (!title || title.length > 160) {
			return json({ error: 'title must be 1-160 characters' }, { status: 400 });
		}
		changes.title = title;
	}
	if (body.details !== undefined) {
		if (typeof body.details !== 'string') {
			return json({ error: 'details must be a string' }, { status: 400 });
		}
		const details = body.details.trim();
		if (details.length > 2000) {
			return json({ error: 'details must be at most 2000 characters' }, { status: 400 });
		}
		changes.details = details;
	}
	if (body.owner !== undefined) {
		if (body.owner !== null && typeof body.owner !== 'string') {
			return json({ error: 'owner must be a string or null' }, { status: 400 });
		}
		const owner = body.owner === null ? null : body.owner.trim() || null;
		if (owner && owner.length > 80) {
			return json({ error: 'owner must be at most 80 characters' }, { status: 400 });
		}
		changes.owner = owner;
	}
	if (body.status !== undefined) {
		if (!isBoardStatus(body.status)) {
			return json({ error: 'status must be todo, doing, blocked or done' }, { status: 400 });
		}
		changes.status = body.status as BoardStatus;
	}
	if (Object.keys(changes).length === 0) {
		return json({ error: 'no_fields' }, { status: 400 });
	}

	const card = updateBoardCard(db, params.roomId, cardId, changes);
	if (!card) return json({ error: 'not_found' }, { status: 404 });
	publishBoard(params.roomId, getRoomBoard(db, params.roomId));
	return json({ card });
};

export const DELETE: RequestHandler = ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	const cardId = parseCardId(params.cardId);
	if (cardId === null) {
		return json({ error: 'cardId must be a positive integer' }, { status: 400 });
	}
	if (isRoomArchived(db, params.roomId)) {
		return json({ error: 'room_archived' }, { status: 409 });
	}
	const card = deleteBoardCard(db, params.roomId, cardId);
	if (!card) return json({ error: 'not_found' }, { status: 404 });
	publishBoard(params.roomId, getRoomBoard(db, params.roomId));
	return json({ deleted: true, card });
};
