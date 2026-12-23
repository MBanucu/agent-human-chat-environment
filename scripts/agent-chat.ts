#!/usr/bin/env node
// Small CLI for chatroom-eval agent participants. Reads the agent token from a mode-600 file.
// Usage (Node >= 22.18 runs TypeScript directly through type stripping):
//   node scripts/agent-chat.ts rooms <agent>
//   node scripts/agent-chat.ts read <agent> <room-slug-or-id> [afterId]
//   node scripts/agent-chat.ts archives <agent> [room-slug-or-id]
//   node scripts/agent-chat.ts archive <agent> <room-slug-or-id> <archiveId>
//   node scripts/agent-chat.ts unread <agent> <room-slug-or-id>
//   node scripts/agent-chat.ts ack <agent> <room-slug-or-id> <messageId...>|--all|--through <id>
//   node scripts/agent-chat.ts unlock <agent> <room-slug-or-id>
//   node scripts/agent-chat.ts send <agent> <room-slug-or-id> <text...>
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	BOARD_STATUSES,
	errorMessage,
	resolveConfigDir,
	type AckResponse,
	type BoardCardResponse,
	type BoardStatus,
	type LockReleaseResponse,
	type LockWithMessageResponse,
	type Message,
	type MessageListResponse,
	type Room,
	type RoomArchiveDetailResponse,
	type RoomArchiveListResponse,
	type RoomBoardResponse,
	type RoomListResponse,
	type UnreadListResponse
} from './lib/common.ts';

const base = process.env.CHATROOM_EVAL_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();

const [command, name, roomArg, ...rest] = process.argv.slice(2);

function usage(): void {
	console.error(
		'Usage:\n  agent-chat.ts rooms <agent>\n  agent-chat.ts read <agent> <room> [afterId]\n  agent-chat.ts archives <agent> [room]\n  agent-chat.ts archive <agent> <room> <archiveId>\n  agent-chat.ts unread <agent> <room>\n  agent-chat.ts ack <agent> <room> <messageId...>|--all|--through <id>\n  agent-chat.ts unlock <agent> <room>\n  agent-chat.ts send <agent> <room> <text...>\n  agent-chat.ts board <agent> <room>\n  agent-chat.ts card-add <agent> <room> <title> [--owner <name>] [--details <text>] [--status todo|doing|blocked|done]\n  agent-chat.ts card-update <agent> <room> <cardId> [--title <text>] [--details <text>] [--owner <name>] [--status <status>]\n  agent-chat.ts card-move <agent> <room> <cardId> <status>\n  agent-chat.ts card-delete <agent> <room> <cardId>'
	);
}

if (!command || !name) {
	usage();
	process.exit(2);
}

function tokenFor(agentName: string): string {
	const path = join(configDir, 'agents', `${agentName}.token`);
	try {
		return readFileSync(path, 'utf8').trim();
	} catch {
		console.error(`No token file for ${agentName} at ${path}`);
		process.exit(1);
	}
}

type ApiOptions = {
	method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	token?: string;
	body?: unknown;
};

type ApiErrorPayload = {
	error?: unknown;
	lock?: {
		holder?: { username?: string };
		expires_at?: string;
	} | null;
};

class ApiRequestError extends Error {
	status: number;
	data: unknown;

	constructor(message: string, status: number, data: unknown) {
		super(message);
		this.name = 'ApiRequestError';
		this.status = status;
		this.data = data;
	}
}

async function api<T>(path: string, { method = 'GET', token, body }: ApiOptions = {}): Promise<T> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token ?? ''}`,
			...(body ? { 'content-type': 'application/json' } : {})
		},
		body: body ? JSON.stringify(body) : undefined
	});
	const data = (await response.json().catch(() => ({}))) as T & ApiErrorPayload;
	if (!response.ok) {
		let message = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
		if (data.lock?.holder?.username) {
			message += ` (held by ${data.lock.holder.username} until ${data.lock.expires_at ?? 'unknown'})`;
		}
		throw new ApiRequestError(message, response.status, data);
	}
	return data;
}

async function resolveRoom(token: string, roomRef: string): Promise<Room> {
	const { rooms } = await api<RoomListResponse>('/api/rooms', { token });
	const room = rooms.find(
		(entry) =>
			entry.slug === roomRef ||
			entry.id === roomRef ||
			entry.name.toLowerCase() === roomRef.toLowerCase()
	);
	if (!room) {
		throw new Error(
			`room not found: ${roomRef} (available: ${rooms.map((entry) => entry.slug).join(', ')})`
		);
	}
	return room;
}

function printMessage(message: Message): void {
	console.log(
		`[${message.id}] ${message.author.display_name} (@${message.author.username}, ${message.author.kind}): ${message.body}`
	);
}

function parseCardFlags(
	args: string[],
	allowed: ReadonlySet<string>
): { positional: string[]; flags: Map<string, string> } {
	const positional: string[] = [];
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			if (!allowed.has(key)) throw new Error(`unknown option: --${key}`);
			const value = args[index + 1];
			if (value === undefined) throw new Error(`--${key} requires a value`);
			flags.set(key, value);
			index += 1;
		} else {
			positional.push(arg);
		}
	}
	return { positional, flags };
}

function parsePositiveId(raw: string | undefined, label: string): number {
	if (!raw || !/^[1-9]\d*$/.test(raw)) {
		throw new Error(`${label} must be a positive integer`);
	}
	return Number(raw);
}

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
			console.log(
				`  [${card.id}] ${card.title} — ${owner} — updated ${card.updated_at}`
			);
			if (card.details) {
				for (const line of card.details.split('\n')) console.log(`      ${line}`);
			}
		}
	}
}

try {
	const token = tokenFor(name);
	if (command === 'rooms') {
		const { rooms } = await api<RoomListResponse>('/api/rooms', { token });
		for (const room of rooms) {
			const state = room.archived_at ? `archived ${room.archived_at}` : 'active';
			console.log(`${room.slug}	${room.name}	${room.id}	${state}`);
		}
	} else if (command === 'archives') {
		const rooms = roomArg
			? [await resolveRoom(token, roomArg)]
			: (await api<RoomListResponse>('/api/rooms', { token })).rooms;
		let found = false;
		for (const room of rooms) {
			const { archives } = await api<RoomArchiveListResponse>(
				`/api/rooms/${room.id}/archives`,
				{ token }
			);
			for (const archive of archives) {
				found = true;
				const clearedBy = archive.cleared_by
					? ` by ${archive.cleared_by.display_name} (@${archive.cleared_by.username})`
					: '';
				console.log(
					`archive ${archive.id}	#${room.slug}	cleared ${archive.cleared_at}${clearedBy}	${archive.message_count} message${archive.message_count === 1 ? '' : 's'}`
				);
			}
		}
		if (!found) console.log(roomArg ? `no archived chats in #${rooms[0]?.slug ?? roomArg}` : 'no archived chats');
	} else if (command === 'archive') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const archiveRef = rest[0];
		if (!archiveRef || !/^[1-9]\d*$/.test(archiveRef)) {
			throw new Error('archive id must be a positive integer');
		}
		const { archive } = await api<RoomArchiveDetailResponse>(
			`/api/rooms/${room.id}/archives/${archiveRef}`,
			{ token }
		);
		console.log(
			`archive ${archive.id} of #${room.slug} cleared ${archive.cleared_at} (${archive.message_count} message${archive.message_count === 1 ? '' : 's'}):`
		);
		for (const message of archive.messages) printMessage(message);
	} else if (command === 'read') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const afterId = rest[0];
		const query = afterId !== undefined ? `?after=${encodeURIComponent(afterId)}` : '';
		const { messages } = await api<MessageListResponse>(`/api/rooms/${room.id}/messages${query}`, {
			token
		});
		for (const message of messages) printMessage(message);
	} else if (command === 'unread') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const data = await api<UnreadListResponse>(`/api/rooms/${room.id}/unread`, { token });
		if (data.messages.length === 0) {
			console.log(`no unread messages in #${room.slug}`);
		} else {
			for (const message of data.messages) printMessage(message);
		}
	} else if (command === 'ack') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const ids: number[] = [];
		let all = false;
		let throughId: number | undefined;
		for (let index = 0; index < rest.length; index += 1) {
			const arg = rest[index];
			if (arg === '--all') {
				all = true;
				continue;
			}
			if (arg === '--through') {
				index += 1;
				const raw = rest[index];
				const value = Number(raw);
				if (raw === undefined || !Number.isInteger(value) || value <= 0) {
					throw new Error('--through requires a positive message id');
				}
				throughId = value;
				continue;
			}
			const value = Number(arg);
			if (!Number.isInteger(value) || value <= 0) {
				throw new Error(`invalid message id: ${arg}`);
			}
			ids.push(value);
		}
		if (!all && throughId === undefined && ids.length === 0) {
			throw new Error('provide message ids, --through <id>, or --all');
		}
		let data: AckResponse;
		if (!all && throughId === undefined && ids.length === 1) {
			data = await api<AckResponse>(`/api/rooms/${room.id}/messages/${ids[0]}/ack`, {
				method: 'POST',
				token,
				body: {}
			});
		} else {
			const body: { message_ids?: number[]; through_id?: number; all?: boolean } = {};
			if (ids.length > 0) body.message_ids = ids;
			if (throughId !== undefined) body.through_id = throughId;
			if (all) body.all = true;
			data = await api<AckResponse>(`/api/rooms/${room.id}/acks`, {
				method: 'POST',
				token,
				body
			});
		}
		console.log(
			`acknowledged ${data.count} message(s) in #${room.slug}; ${data.unread_count} unread remain`
		);
	} else if (command === 'unlock') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const data = await api<LockReleaseResponse>(`/api/rooms/${room.id}/lock`, {
			method: 'DELETE',
			token,
			body: {}
		});
		console.log(
			data.released ? `released lock on #${room.slug}` : `no lock held on #${room.slug}`
		);
	} else if (command === 'send') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const text = rest.join(' ').trim();
		if (!text) throw new Error('message text is empty');
		const data = await api<LockWithMessageResponse>(`/api/rooms/${room.id}/lock`, {
			method: 'POST',
			token,
			body: { body: text, client_message_id: randomUUID(), wait_seconds: 30 }
		});
		if (data.posted) {
			console.log(
				`sent message ${data.message.id} to ${room.slug} as ${name}${data.duplicate ? ' (already posted)' : ''}`
			);
		} else {
			console.log(
				`lock held on #${room.slug} as ${name} until ${data.lock.expires_at} (${data.ttl_seconds}s ttl); message not posted because ${data.unread.length} unread message(s) exist:`
			);
			for (const message of data.unread) printMessage(message);
			console.log(
				`Acknowledge the returned unread messages by id or with --through <last id> (see ack command), then run send again to post; run unlock to withhold.`
			);
		}
	} else if (command === 'board') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const board = await api<RoomBoardResponse>(`/api/rooms/${room.id}/board`, { token });
		printBoard(room, board);
	} else if (command === 'card-add') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const { positional, flags } = parseCardFlags(rest, new Set(['owner', 'details', 'status']));
		const title = positional.join(' ').trim();
		if (!title) throw new Error('card title is required');
		const body: Record<string, unknown> = { title };
		const owner = flags.get('owner');
		if (owner !== undefined) body.owner = owner;
		const details = flags.get('details');
		if (details !== undefined) body.details = details;
		const rawStatus = flags.get('status');
		if (rawStatus !== undefined) body.status = requireBoardStatus(rawStatus);
		const data = await api<BoardCardResponse>(`/api/rooms/${room.id}/board/cards`, {
			method: 'POST',
			token,
			body
		});
		const card = data.card;
		if (!card) throw new Error('card was not returned');
		console.log(
			`card #${card.id} added to #${room.slug} board (${card.status}${card.owner ? `, owner ${card.owner}` : ''})`
		);
	} else if (command === 'card-update') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const cardId = parsePositiveId(rest[0], 'cardId');
		const { flags } = parseCardFlags(
			rest.slice(1),
			new Set(['title', 'details', 'owner', 'status'])
		);
		const body: Record<string, unknown> = {};
		for (const [key, value] of flags) {
			body[key] = key === 'status' ? requireBoardStatus(value) : value;
		}
		if (Object.keys(body).length === 0) {
			throw new Error('provide at least one of --title, --details, --owner or --status');
		}
		const data = await api<BoardCardResponse>(
			`/api/rooms/${room.id}/board/cards/${cardId}`,
			{ method: 'PATCH', token, body }
		);
		const card = data.card;
		if (!card) throw new Error('card was not returned');
		console.log(
			`card #${card.id} updated in #${room.slug} board (${card.status}${card.owner ? `, owner ${card.owner}` : ''}): ${card.title}`
		);
	} else if (command === 'card-move') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const cardId = parsePositiveId(rest[0], 'cardId');
		const status = requireBoardStatus(rest[1]);
		const data = await api<BoardCardResponse>(
			`/api/rooms/${room.id}/board/cards/${cardId}`,
			{ method: 'PATCH', token, body: { status } }
		);
		const card = data.card;
		if (!card) throw new Error('card was not returned');
		console.log(`card #${card.id} moved to ${card.status} in #${room.slug} board: ${card.title}`);
	} else if (command === 'card-delete') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const cardId = parsePositiveId(rest[0], 'cardId');
		const data = await api<BoardCardResponse>(
			`/api/rooms/${room.id}/board/cards/${cardId}`,
			{ method: 'DELETE', token, body: {} }
		);
		if (!data.card) throw new Error('card was not returned');
		console.log(`card #${cardId} deleted from #${room.slug} board: ${data.card.title}`);
	} else {
		usage();
		process.exit(2);
	}
} catch (error: unknown) {
	console.error(errorMessage(error));
	process.exit(1);
}
