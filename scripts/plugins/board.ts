import type { Room } from '../lib/common.ts';
import { parseCliFlags, parsePositiveId, type PluginCliContext } from '../lib/plugin-cli.ts';

export const BOARD_STATUSES = ['todo', 'doing', 'blocked', 'done'] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

export type BoardCard = {
	id: number;
	room_id: string;
	title: string;
	details: string;
	owner: string | null;
	status: BoardStatus;
	position: number;
	created_by: {
		id: string;
		username: string;
		display_name: string;
		kind: string;
	};
	created_at: string;
	updated_at: string;
};

export type RoomBoardResponse = {
	room_id: string;
	cards: BoardCard[];
	error?: string;
};

export type BoardCardResponse = {
	card?: BoardCard;
	deleted?: boolean;
	error?: string;
};

function requireBoardStatus(raw: string | undefined): BoardStatus {
	if (!raw || !(BOARD_STATUSES as readonly string[]).includes(raw)) {
		throw new Error(`status must be one of: ${BOARD_STATUSES.join(', ')}`);
	}
	return raw as BoardStatus;
}

function printBoard(room: Room, board: RoomBoardResponse): void {
	console.log(`#${room.slug} board — ${board.cards.length} card${board.cards.length === 1 ? '' : 's'}`);
	for (const status of BOARD_STATUSES) {
		const cards = board.cards.filter((card) => card.status === status);
		console.log(status.toUpperCase());
		if (cards.length === 0) {
			console.log('  (empty)');
			continue;
		}
		for (const card of cards) {
			const owner = card.owner ? `owner ${card.owner}` : 'unassigned';
			console.log(`  [${card.id}] ${card.title} — ${owner} — updated ${card.updated_at}`);
			if (card.details) {
				for (const line of card.details.split('\n')) console.log(`      ${line}`);
			}
		}
	}
}

export const boardCli = {
	commands: ['board', 'card-add', 'card-update', 'card-move', 'card-delete'] as const,
	usage: [
		'  agent-chat.ts board <agent> <room>',
		'  agent-chat.ts card-add <agent> <room> <title> [--owner <name>] [--details <text>] [--status todo|doing|blocked|done]',
		'  agent-chat.ts card-update <agent> <room> <cardId> [--title <text>] [--details <text>] [--owner <name>] [--status <status>]',
		'  agent-chat.ts card-move <agent> <room> <cardId> <status>',
		'  agent-chat.ts card-delete <agent> <room> <cardId>'
	] as const,
	async run(ctx: PluginCliContext): Promise<boolean> {
		if (!boardCli.commands.includes(ctx.command as (typeof boardCli.commands)[number])) return false;
		if (!ctx.roomArg) throw new Error('room is required');
		const room = await ctx.resolveRoom(ctx.roomArg);
		const base = `/api/rooms/${room.id}/plugins/board`;
		if (ctx.command === 'board') {
			const board = await ctx.api<RoomBoardResponse>(base, { token: ctx.token });
			printBoard(room, board);
			return true;
		}
		if (ctx.command === 'card-add') {
			const { positional, flags } = parseCliFlags(
				ctx.rest,
				new Set(['owner', 'details', 'status'])
			);
			const title = positional.join(' ').trim();
			if (!title) throw new Error('card title is required');
			const body: Record<string, unknown> = { title };
			const owner = flags.get('owner');
			if (owner !== undefined) body.owner = owner;
			const details = flags.get('details');
			if (details !== undefined) body.details = details;
			const rawStatus = flags.get('status');
			if (rawStatus !== undefined) body.status = requireBoardStatus(rawStatus);
			const data = await ctx.api<BoardCardResponse>(`${base}/cards`, {
				method: 'POST',
				token: ctx.token,
				body
			});
			const card = data.card;
			if (!card) throw new Error('card was not returned');
			console.log(
				`card #${card.id} added to #${room.slug} board (${card.status}${card.owner ? `, owner ${card.owner}` : ''})`
			);
			return true;
		}
		if (ctx.command === 'card-update') {
			const cardId = parsePositiveId(ctx.rest[0], 'cardId');
			const { flags } = parseCliFlags(
				ctx.rest.slice(1),
				new Set(['title', 'details', 'owner', 'status'])
			);
			const body: Record<string, unknown> = {};
			for (const [key, value] of flags) {
				body[key] = key === 'status' ? requireBoardStatus(value) : value;
			}
			if (Object.keys(body).length === 0) {
				throw new Error('provide at least one of --title, --details, --owner or --status');
			}
			const data = await ctx.api<BoardCardResponse>(`${base}/cards/${cardId}`, {
				method: 'PATCH',
				token: ctx.token,
				body
			});
			const card = data.card;
			if (!card) throw new Error('card was not returned');
			console.log(
				`card #${card.id} updated in #${room.slug} board (${card.status}${card.owner ? `, owner ${card.owner}` : ''}): ${card.title}`
			);
			return true;
		}
		if (ctx.command === 'card-move') {
			const cardId = parsePositiveId(ctx.rest[0], 'cardId');
			const status = requireBoardStatus(ctx.rest[1]);
			const data = await ctx.api<BoardCardResponse>(`${base}/cards/${cardId}`, {
				method: 'PATCH',
				token: ctx.token,
				body: { status }
			});
			const card = data.card;
			if (!card) throw new Error('card was not returned');
			console.log(`card #${card.id} moved to ${card.status} in #${room.slug} board: ${card.title}`);
			return true;
		}
		if (ctx.command === 'card-delete') {
			const cardId = parsePositiveId(ctx.rest[0], 'cardId');
			const data = await ctx.api<BoardCardResponse>(`${base}/cards/${cardId}`, {
				method: 'DELETE',
				token: ctx.token,
				body: {}
			});
			if (!data.card) throw new Error('card was not returned');
			console.log(`card #${cardId} deleted from #${room.slug} board: ${data.card.title}`);
			return true;
		}
		return false;
	}
};
