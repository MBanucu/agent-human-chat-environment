import type { DatabaseSync } from 'node:sqlite';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';
import {
	BOARD_CARD_LIMIT,
	createBoardCard,
	deleteBoardCard,
	getRoomBoard,
	isBoardStatus,
	migrateBoard,
	updateBoardCard,
	type BoardStatus,
	type UpdateBoardCardInput
} from './model';

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

function parseCardId(raw: string | undefined): number | null {
	const id = Number(raw);
	if (!Number.isInteger(id) || id <= 0) return null;
	return id;
}

function migrate(db: DatabaseSync): void {
	migrateBoard(db);
}

function handleCreate(ctx: PluginRequestContext): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const { body } = ctx;
	const title = typeof body.title === 'string' ? body.title.trim() : '';
	if (!title || title.length > 160) {
		return json({ error: 'title must be 1-160 characters' }, 400);
	}
	let details = '';
	if (body.details !== undefined) {
		if (typeof body.details !== 'string') {
			return json({ error: 'details must be a string' }, 400);
		}
		details = body.details.trim();
		if (details.length > 2000) {
			return json({ error: 'details must be at most 2000 characters' }, 400);
		}
	}
	let owner: string | null = null;
	if (body.owner !== undefined && body.owner !== null) {
		if (typeof body.owner !== 'string') {
			return json({ error: 'owner must be a string or null' }, 400);
		}
		owner = body.owner.trim() || null;
		if (owner && owner.length > 80) {
			return json({ error: 'owner must be at most 80 characters' }, 400);
		}
	}
	let status: BoardStatus = 'todo';
	if (body.status !== undefined) {
		if (!isBoardStatus(body.status)) {
			return json({ error: 'status must be todo, doing, blocked or done' }, 400);
		}
		status = body.status;
	}

	const result = createBoardCard(ctx.db, {
		roomId: ctx.roomId,
		title,
		details,
		owner,
		status,
		createdBy: ctx.auth.participantId
	});
	if (!result.created) {
		return json({ error: 'board_card_limit', limit: BOARD_CARD_LIMIT }, 409);
	}
	ctx.notify();
	return json({ card: result.card }, 201);
}

function handleUpdate(ctx: PluginRequestContext, cardId: number): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const { body } = ctx;
	const changes: UpdateBoardCardInput = {};
	if (body.title !== undefined) {
		const title = typeof body.title === 'string' ? body.title.trim() : '';
		if (!title || title.length > 160) {
			return json({ error: 'title must be 1-160 characters' }, 400);
		}
		changes.title = title;
	}
	if (body.details !== undefined) {
		if (typeof body.details !== 'string') {
			return json({ error: 'details must be a string' }, 400);
		}
		const details = body.details.trim();
		if (details.length > 2000) {
			return json({ error: 'details must be at most 2000 characters' }, 400);
		}
		changes.details = details;
	}
	if (body.owner !== undefined) {
		if (body.owner !== null && typeof body.owner !== 'string') {
			return json({ error: 'owner must be a string or null' }, 400);
		}
		const owner = body.owner === null ? null : body.owner.trim() || null;
		if (owner && owner.length > 80) {
			return json({ error: 'owner must be at most 80 characters' }, 400);
		}
		changes.owner = owner;
	}
	if (body.status !== undefined) {
		if (!isBoardStatus(body.status)) {
			return json({ error: 'status must be todo, doing, blocked or done' }, 400);
		}
		changes.status = body.status as BoardStatus;
	}
	if (Object.keys(changes).length === 0) return json({ error: 'no_fields' }, 400);

	const result = updateBoardCard(ctx.db, ctx.roomId, cardId, changes, ctx.auth.username);
	if (result.status === 'not_found') return json({ error: 'not_found' }, 404);
	if (result.status === 'owner_conflict') {
		return json({ error: 'owner_conflict', owner: result.owner }, 409);
	}
	ctx.notify();
	return json({ card: result.card });
}

function handleDelete(ctx: PluginRequestContext, cardId: number): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const card = deleteBoardCard(ctx.db, ctx.roomId, cardId);
	if (!card) return json({ error: 'not_found' }, 404);
	ctx.notify();
	return json({ deleted: true, card });
}

const boardPlugin: ChatPlugin = {
	id: 'board',
	name: 'Board',
	description: 'Per-room planning board with cards, owners and status columns.',
	order: 10,
	migrate,
	handle(ctx) {
		const [first, second] = ctx.path;
		if (ctx.method === 'GET' && ctx.path.length === 0) {
			return json(getRoomBoard(ctx.db, ctx.roomId));
		}
		if (ctx.method === 'POST' && ctx.path.length === 1 && first === 'cards') {
			return handleCreate(ctx);
		}
		if (
			(ctx.method === 'PATCH' || ctx.method === 'DELETE') &&
			ctx.path.length === 2 &&
			first === 'cards'
		) {
			const cardId = parseCardId(second);
			if (cardId === null) return json({ error: 'cardId must be a positive integer' }, 400);
			return ctx.method === 'PATCH'
				? handleUpdate(ctx, cardId)
				: handleDelete(ctx, cardId);
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default boardPlugin;
