#!/usr/bin/env node
// Automated per-room board test for agent-human-chat-environment. Run against a scratch service.
import { join } from 'node:path';
import {
	parseEnvFile,
	resolveConfigDir,
	sleep,
	type MessagePostResponse,
	type Room,
	type UnreadListResponse
} from './lib/common.ts';
import type { BoardCardResponse, RoomBoardResponse } from './plugins/board.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const envFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
const env = parseEnvFile(envFile);
const agentToken = env.AGENT_TOKEN;
const agentName = env.AGENT_USERNAME ?? 'hermes';
const humanUsername = env.HUMAN_USERNAME;
const humanPassword = env.HUMAN_PASSWORD;
if (!agentToken || !humanUsername || !humanPassword) {
	throw new Error(`Missing AGENT_TOKEN, HUMAN_USERNAME or HUMAN_PASSWORD in ${envFile}`);
}

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

type CallResult<T> = { status: number; ok: boolean; data: T };

async function call<T>(
	headers: Record<string, string>,
	method: string,
	path: string,
	body?: unknown
): Promise<CallResult<T>> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			...headers,
			...(body !== undefined ? { 'content-type': 'application/json' } : {})
		},
		body: body !== undefined ? JSON.stringify(body) : undefined
	});
	const data = (await response.json().catch(() => ({}))) as T;
	return { status: response.status, ok: response.ok, data };
}

type ErrorResponse = { error?: string };

const loginRes = await fetch(`${base}/api/auth/login`, {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ username: humanUsername, password: humanPassword })
});
const loginData = (await loginRes.json().catch(() => ({}))) as {
	participant?: { username: string };
	error?: string;
};
const loginCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
if (!loginRes.ok || !loginCookie.startsWith('chatroom_session=')) {
	throw new Error(`human login failed: ${loginData.error ?? loginRes.status}`);
}
const humanHeaders: Record<string, string> = { cookie: loginCookie };
const agentHeaders: Record<string, string> = { authorization: `Bearer ${agentToken}` };

const stamp = Date.now();
const createdRoom = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	'/api/rooms',
	{ name: `Board test ${stamp}` }
);
check(
	'human creates an isolated room for board checks',
	createdRoom.status === 201 && Boolean(createdRoom.data.room?.id),
	createdRoom.data.room?.slug ?? ''
);
const room = createdRoom.data.room;
if (!room) process.exit(1);

const unauthBoard = await call<ErrorResponse>({}, 'GET', `/api/rooms/${room.id}/plugins/board`);
check(
	'unauthenticated board request is rejected',
	unauthBoard.status === 401,
	`status ${unauthBoard.status}`
);

const emptyBoard = await call<RoomBoardResponse>(
	agentHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'new room has an empty board visible to the agent',
	emptyBoard.status === 200 &&
		emptyBoard.data.room_id === room.id &&
		emptyBoard.data.cards?.length === 0
);

const chatPost = await call<MessagePostResponse>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/messages`,
	{ body: 'board planning context from Michael' }
);
check('human posts a chat message (creates unread for the agent)', chatPost.status === 201);

const unreadBefore = await call<UnreadListResponse>(
	agentHeaders,
	'GET',
	`/api/rooms/${room.id}/unread`
);
check(
	'agent has unread chat messages before touching the board',
	unreadBefore.status === 200 && unreadBefore.data.count === 1
);

const humanCardRes = await call<BoardCardResponse>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/plugins/board/cards`,
	{
		title: `Collect requirements ${stamp}`,
		details: 'line one\nline two',
		owner: 'freebuff-1'
	}
);
const humanCard = humanCardRes.data.card;
check(
	'human adds a card with details and an owner',
	humanCardRes.status === 201 &&
		humanCard?.id === 1 &&
		humanCard.room_id === room.id &&
		humanCard.title === `Collect requirements ${stamp}` &&
		humanCard.details === 'line one\nline two' &&
		humanCard.owner === 'freebuff-1' &&
		humanCard.status === 'todo' &&
		humanCard.position === 0 &&
		humanCard.created_by?.username === humanUsername &&
		Number.isFinite(Date.parse(humanCard.created_at)) &&
		humanCard.updated_at === humanCard.created_at,
	`card #${humanCard?.id ?? 'none'}`
);

const agentCardRes = await call<BoardCardResponse>(
	agentHeaders,
	'POST',
	`/api/rooms/${room.id}/plugins/board/cards`,
	{ title: 'Draft plan', owner: agentName, status: 'doing' }
);
const agentCard = agentCardRes.data.card;
check(
	'agent adds a card without a chat lock even while it has unread messages',
	agentCardRes.status === 201 &&
		agentCard?.id === 2 &&
		agentCard.owner === agentName &&
		agentCard.status === 'doing' &&
		agentCard.position === 0 &&
		agentCard.created_by?.username === agentName,
	`status ${agentCardRes.status}, card #${agentCard?.id ?? 'none'}`
);

const unreadAfter = await call<UnreadListResponse>(
	agentHeaders,
	'GET',
	`/api/rooms/${room.id}/unread`
);
check(
	'board work does not acknowledge unread chat messages',
	unreadAfter.status === 200 && unreadAfter.data.count === 1
);

const listed = await call<RoomBoardResponse>(
	agentHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'board lists cards grouped by column order',
	listed.status === 200 &&
		listed.data.cards?.length === 2 &&
		listed.data.cards[0]?.id === 1 &&
		listed.data.cards[0]?.status === 'todo' &&
		listed.data.cards[1]?.id === 2 &&
		listed.data.cards[1]?.status === 'doing'
);

const updatedCardRes = await call<BoardCardResponse>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{
		title: 'Collect updated requirements',
		details: 'updated details',
		status: 'blocked'
	}
);
const updatedCard = updatedCardRes.data.card;
check(
	'agent edits a card and moves it to another column without claiming it',
	updatedCardRes.status === 200 &&
		updatedCard?.title === 'Collect updated requirements' &&
		updatedCard.details === 'updated details' &&
		updatedCard.owner === 'freebuff-1' &&
		updatedCard.status === 'blocked' &&
		updatedCard.position === 0 &&
		Date.parse(updatedCard.updated_at) >= Date.parse(updatedCard.created_at),
	`status ${updatedCardRes.status}`
);

const ownerConflict = await call<ErrorResponse & { owner?: string }>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{ owner: 'freebuff-2' }
);
check(
	'second claim by another agent name is refused',
	ownerConflict.status === 409 &&
		ownerConflict.data.error === 'owner_conflict' &&
		ownerConflict.data.owner === 'freebuff-1',
	`status ${ownerConflict.status}`
);

const ownerClearConflict = await call<ErrorResponse & { owner?: string }>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{ owner: null }
);
check(
	'another agent name cannot clear an existing owner',
	ownerClearConflict.status === 409 && ownerClearConflict.data.error === 'owner_conflict'
);

const humanOwnerConflict = await call<ErrorResponse & { owner?: string }>(
	humanHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{ owner: 'freebuff-2' }
);
check(
	'a different human name cannot overwrite an existing owner',
	humanOwnerConflict.status === 409 && humanOwnerConflict.data.error === 'owner_conflict'
);

const ownerStillFirstClaim = await call<RoomBoardResponse>(
	humanHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'refused claims leave the first owner in place',
	ownerStillFirstClaim.status === 200 &&
		ownerStillFirstClaim.data.cards.find((card) => card.id === 1)?.owner === 'freebuff-1'
);

const ownerHandoff = await call<BoardCardResponse>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/2`,
	{ owner: 'freebuff-2' }
);
check(
	'the current owner can hand the card to another name',
	ownerHandoff.status === 200 && ownerHandoff.data.card?.owner === 'freebuff-2',
	`status ${ownerHandoff.status}`
);

const reordered = await call<RoomBoardResponse>(
	humanHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'moved card appears in its new column order',
	reordered.status === 200 &&
		reordered.data.cards?.map((card) => card.id).join(',') === '2,1'
);

const invalidStatus = await call<ErrorResponse>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{ status: 'invalid-column' }
);
check(
	'invalid board status is rejected',
	invalidStatus.status === 400 && invalidStatus.data.error === 'status must be todo, doing, blocked or done'
);

const blankTitle = await call<ErrorResponse>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/plugins/board/cards`,
	{ title: '   ' }
);
check(
	'blank card title is rejected',
	blankTitle.status === 400 && blankTitle.data.error === 'title must be 1-160 characters'
);

const noFields = await call<ErrorResponse>(
	humanHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{}
);
check('empty card update is rejected', noFields.status === 400 && noFields.data.error === 'no_fields');

const badCardId = await call<ErrorResponse>(
	humanHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/0`,
	{ title: 'Nope' }
);
check(
	'non-positive card id is rejected',
	badCardId.status === 400 && badCardId.data.error === 'cardId must be a positive integer'
);

const missingCard = await call<ErrorResponse>(
	humanHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/9999`,
	{ title: 'Nope' }
);
check('updating a missing card returns not found', missingCard.status === 404);

const sseTitle = `SSE card ${stamp}`;
const sseAbort = new AbortController();
const sseRes = await fetch(`${base}/api/rooms/${room.id}/events`, {
	headers: { ...humanHeaders, accept: 'text/event-stream' },
	signal: sseAbort.signal
});
let sseText = '';
const decoder = new TextDecoder();
const reading = (async (): Promise<void> => {
	const streamBody = sseRes.body;
	if (!streamBody) return;
	try {
		const reader = streamBody.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value) sseText += decoder.decode(value, { stream: true });
			if (sseText.includes('event: plugin') && sseText.includes('"plugin":"board"')) break;
		}
	} catch {
		// AbortController stops the read after the check.
	}
})();
await sleep(250);

const sseCardRes = await call<BoardCardResponse>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/plugins/board/cards`,
	{ title: sseTitle, owner: 'freebuff-1' }
);
const sseCard = sseCardRes.data.card;
check(
	'human adds another card for SSE and clear checks',
	sseCardRes.status === 201 && sseCard?.id === 3 && sseCard.status === 'todo',
	`card #${sseCard?.id ?? 'none'}`
);
await Promise.race([reading, sleep(2500)]);
sseAbort.abort();
check(
	'board changes are broadcast over SSE as generic plugin invalidations',
	sseText.includes('event: plugin') &&
		sseText.includes('"plugin":"board"') &&
		sseText.includes(room.id)
);

const clearRes = await call<{ cleared?: number; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/clear`,
	{}
);
check('human clears the chat for the board persistence check', clearRes.status === 200);
const boardAfterClear = await call<RoomBoardResponse>(
	humanHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'clearing chat messages leaves the room board intact',
	boardAfterClear.status === 200 &&
		boardAfterClear.data.cards?.length === 3 &&
		boardAfterClear.data.cards.some((card) => card.id === 1) &&
		boardAfterClear.data.cards.some((card) => card.id === 3)
);

const archiveRes = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/archive`,
	{}
);
check(
	'human archives the room for read-only board checks',
	archiveRes.status === 200 && Boolean(archiveRes.data.room?.archived_at)
);

const archivedCreate = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`/api/rooms/${room.id}/plugins/board/cards`,
	{ title: 'Should not be created' }
);
check(
	'archived room rejects new board cards',
	archivedCreate.status === 409 && archivedCreate.data.error === 'room_archived'
);
const archivedUpdate = await call<ErrorResponse>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/1`,
	{ status: 'done' }
);
check(
	'archived room rejects board card updates',
	archivedUpdate.status === 409 && archivedUpdate.data.error === 'room_archived'
);
const archivedDelete = await call<ErrorResponse>(
	agentHeaders,
	'DELETE',
	`/api/rooms/${room.id}/plugins/board/cards/3`,
	{}
);
check(
	'archived room rejects board card deletion',
	archivedDelete.status === 409 && archivedDelete.data.error === 'room_archived'
);
const boardWhileArchived = await call<RoomBoardResponse>(
	agentHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'archived room board remains readable and unchanged',
	boardWhileArchived.status === 200 &&
		boardWhileArchived.data.cards?.length === 3 &&
		boardWhileArchived.data.cards.find((card) => card.id === 1)?.status === 'blocked'
);

const unarchiveRes = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'DELETE',
	`/api/rooms/${room.id}/archive`,
	{}
);
check('human unarchives the room', unarchiveRes.status === 200);

const movedAfterUnarchive = await call<BoardCardResponse>(
	agentHeaders,
	'PATCH',
	`/api/rooms/${room.id}/plugins/board/cards/3`,
	{ status: 'done' }
);
check(
	'board is writable again after unarchive',
	movedAfterUnarchive.status === 200 && movedAfterUnarchive.data.card?.status === 'done'
);

const deleteRes = await call<BoardCardResponse>(
	agentHeaders,
	'DELETE',
	`/api/rooms/${room.id}/plugins/board/cards/2`,
	{}
);
check(
	'agent deletes a board card',
	deleteRes.status === 200 &&
		deleteRes.data.deleted === true &&
		deleteRes.data.card?.id === 2,
	`status ${deleteRes.status}`
);
const deleteMissing = await call<ErrorResponse>(
	agentHeaders,
	'DELETE',
	`/api/rooms/${room.id}/plugins/board/cards/2`,
	{}
);
check('deleting a missing card returns not found', deleteMissing.status === 404);
const boardAfterDeletes = await call<RoomBoardResponse>(
	humanHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/board`
);
check(
	'deleted card is removed from the board',
	boardAfterDeletes.status === 200 &&
		boardAfterDeletes.data.cards?.map((card) => card.id).join(',') === '1,3'
);

for (const id of [1, 3]) {
	await call<BoardCardResponse>(humanHeaders, 'DELETE', `/api/rooms/${room.id}/plugins/board/cards/${id}`, {});
}
const finalBoard = await call<RoomBoardResponse>(humanHeaders, 'GET', `/api/rooms/${room.id}/plugins/board`);
check(
	'board is empty after deleting the test cards',
	finalBoard.status === 200 && finalBoard.data.cards?.length === 0
);

if (failed) {
	console.error('Board test failed.');
	process.exit(1);
}
console.log('All board checks passed.');
