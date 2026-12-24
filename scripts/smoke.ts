#!/usr/bin/env node
// End-to-end smoke test for agent-human-chat-environment. Run against a live service:
//   npm run smoke
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverAgentNames } from './lib/agent-discovery.ts';
import {
	parseEnvFile,
	readAgentToken,
	resolveConfigDir,
	sleep,
	type AckResponse,
	type HealthResponse,
	type LockQueueEntry,
	type LoginResponse,
	type MeResponse,
	type Message,
	type MessageListResponse,
	type MessagePostResponse,
	type Participant,
	type Room,
	type RoomCreateResponse,
	type RoomListResponse,
	type RoomLock,
	type UnreadListResponse
} from './lib/common.ts';

type ErrorFields = {
	error?: string;
	lock?: RoomLock | null;
	queue?: LockQueueEntry[];
	unread?: Message[];
	message_ids?: number[];
};

type SmokeHealth = HealthResponse;
type SmokeMe = MeResponse;
type SmokeLogin = LoginResponse;
type SmokeRooms = Partial<RoomListResponse>;
type SmokeMessagePost = MessagePostResponse;
type SmokeLock = {
	acquired?: boolean;
	posted?: boolean;
	duplicate?: boolean;
	message?: Message | null;
	lock?: RoomLock | null;
	unread?: Message[];
	ttl_seconds?: number;
} & ErrorFields;
type SmokeLockState = {
	lock?: RoomLock | null;
	queue?: LockQueueEntry[];
} & ErrorFields;
type SmokeRoomCreate = RoomCreateResponse;
type SmokeClear = {
	cleared?: number;
	archive?: {
		id: number;
		room_id: string;
		cleared_at: string;
		message_count: number;
		cleared_by?: { username?: string; display_name?: string } | null;
	};
	error?: string;
};
type SmokeArchives = {
	archives?: {
		id: number;
		room_id: string;
		cleared_at: string;
		message_count: number;
	}[];
	error?: string;
};
type SmokeArchiveDetail = {
	archive?: {
		id: number;
		cleared_at: string;
		message_count: number;
		messages?: Message[];
	};
	error?: string;
};
type SmokeAgent = { participant?: Participant };
type SmokeRoomArchive = {
	room?: Room & {
		archived_at?: string | null;
		forked_from_room_id?: string | null;
		forked_from_archive_id?: number | null;
		forked_message_count?: number;
	};
	error?: string;
};
type SmokeFork = {
	room?: NonNullable<SmokeRoomArchive['room']>;
	loaded_messages?: number;
	error?: string;
};

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const envFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');

async function readJson<T>(response: Response): Promise<T> {
	return (await response.json().catch(() => ({}))) as T;
}

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

// Pure discovery checks use temporary directories and never read live token files.
function runAgentDiscoveryChecks(): void {
	const root = mkdtempSync(join(tmpdir(), 'agent-discovery-smoke-'));
	try {
		const config = join(root, 'config');
		const agentsDir = join(config, 'agents');
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(join(agentsDir, 'freebuff-1.token'), '');
		writeFileSync(join(agentsDir, 'freebuff-2.token'), '');
		writeFileSync(join(agentsDir, 'freebuff-10.token'), '');
		writeFileSync(join(agentsDir, '.hidden.token'), '');
		writeFileSync(join(agentsDir, 'notes.txt'), '');
		writeFileSync(join(agentsDir, 'Bad.token'), '');
		writeFileSync(join(agentsDir, 'a.token'), '');
		mkdirSync(join(agentsDir, 'dir.token'));
		try {
			symlinkSync(join(agentsDir, 'freebuff-1.token'), join(agentsDir, 'linked.token'));
		} catch {
			// optional symlink check; skip if the filesystem forbids symlinks
		}

		const explicit = discoverAgentNames(config, ' zeta-1,alpha-2, zeta-1 , bad name!, alpha-2 ');
		check(
			'agent discovery: explicit env override keeps order and dedupes, ignoring token files',
			explicit.join(',') === 'zeta-1,alpha-2',
			explicit.join(',') || 'none'
		);

		const whitespace = discoverAgentNames(config, '   ');
		check(
			'agent discovery: whitespace-only env behaves like unset',
			whitespace.join(',') === 'freebuff-1,freebuff-2,freebuff-10',
			whitespace.join(',') || 'none'
		);

		const discovered = discoverAgentNames(config, '');
		check(
			'agent discovery: unset env discovers valid tokens with natural sort',
			discovered.join(',') === 'freebuff-1,freebuff-2,freebuff-10',
			discovered.join(',') || 'none'
		);
		check(
			'agent discovery: hidden, non-token, directories, symlinks and invalid names ignored',
			!discovered.includes('.hidden') &&
				!discovered.includes('notes') &&
				!discovered.includes('dir') &&
				!discovered.includes('Bad') &&
				!discovered.includes('a') &&
				!discovered.includes('linked')
		);

		writeFileSync(join(agentsDir, 'freebuff-3.token'), '');
		const afterAdd = discoverAgentNames(config);
		check(
			'agent discovery: new token appears on the next discovery call',
			afterAdd.join(',') === 'freebuff-1,freebuff-2,freebuff-3,freebuff-10',
			afterAdd.join(',') || 'none'
		);

		const missing = discoverAgentNames(join(root, 'missing'), '');
		check('agent discovery: missing directory returns an empty list', missing.length === 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

runAgentDiscoveryChecks();

const env = parseEnvFile(envFile);
const agentToken = env.AGENT_TOKEN;
const humanUsername = env.HUMAN_USERNAME;
const humanPassword = env.HUMAN_PASSWORD;
if (!agentToken || !humanUsername || !humanPassword) {
	console.error(`Missing AGENT_TOKEN, HUMAN_USERNAME or HUMAN_PASSWORD in ${envFile}`);
	process.exit(1);
}

const healthRes = await fetch(`${base}/api/health`);
const health = await readJson<SmokeHealth>(healthRes);
check('health', healthRes.ok && health.ok === true, `rooms=${health.rooms} messages=${health.messages}`);

const agentHeaders: Record<string, string> = { authorization: `Bearer ${agentToken}` };
const agentMeRes = await fetch(`${base}/api/me`, { headers: agentHeaders });
const agentMe = await readJson<SmokeAgent & SmokeMe>(agentMeRes);
check(
	'agent bearer token /api/me',
	agentMeRes.ok && agentMe.participant?.kind === 'agent' && agentMe.via === 'bearer',
	agentMe.participant?.display_name ?? ''
);

const loginRes = await fetch(`${base}/api/auth/login`, {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ username: humanUsername, password: humanPassword })
});
const login = await readJson<SmokeLogin>(loginRes);
const setCookie = loginRes.headers.get('set-cookie') ?? '';
const cookie = setCookie.split(';')[0] ?? '';
check(
	'human login',
	loginRes.ok && cookie.startsWith('chatroom_session=') && login.participant?.kind === 'human',
	cookie ? 'session cookie set' : 'no cookie'
);

const cookieHeaders: Record<string, string> = { cookie };
const meRes = await fetch(`${base}/api/me`, { headers: cookieHeaders });
const me = await readJson<SmokeMe>(meRes);
check(
	'human session /api/me',
	meRes.ok && me.participant?.username === humanUsername,
	me.participant?.display_name ?? ''
);

const roomsRes = await fetch(`${base}/api/rooms`, { headers: cookieHeaders });
const rooms = await readJson<SmokeRooms>(roomsRes);
const room: Room | undefined =
	rooms.rooms?.find((entry) => entry.slug === 'general') ?? rooms.rooms?.[0];
check('rooms listed for human', roomsRes.ok && Boolean(room), room?.name ?? 'none');
if (!room) {
	console.error('Smoke test failed: no accessible room.');
	process.exit(1);
}

const agentRoomRes = await fetch(`${base}/api/rooms`, { headers: agentHeaders });
const agentRooms = await readJson<SmokeRooms>(agentRoomRes);
check(
	'rooms listed for agent',
	agentRoomRes.ok && Boolean(agentRooms.rooms?.some((entry) => entry.id === room.id)),
	`${agentRooms.rooms?.length ?? 0} room(s)`
);

const unauthorizedRes = await fetch(`${base}/api/rooms`);
check('unauthenticated request rejected', unauthorizedRes.status === 401);

const unreadUnauthorizedRes = await fetch(`${base}/api/rooms/${room.id}/unread`);
check('unauthenticated unread request rejected', unreadUnauthorizedRes.status === 401);

const baselineAckRes = await fetch(`${base}/api/rooms/${room.id}/acks`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ all: true })
});
const baselineAck = await readJson<AckResponse>(baselineAckRes);
check(
	'bulk ack clears pre-existing unread messages',
	baselineAckRes.ok && baselineAck.unread_count === 0,
	`${baselineAck.count} acknowledged`
);

const baselineUnreadRes = await fetch(`${base}/api/rooms/${room.id}/unread`, {
	headers: agentHeaders
});
const baselineUnread = await readJson<UnreadListResponse>(baselineUnreadRes);
check(
	'agent has no unread messages after bulk ack',
	baselineUnreadRes.ok && baselineUnread.count === 0 && baselineUnread.messages.length === 0
);

// SSE: human opens a live stream, agent posts later, human stream must receive it.
const sseAbort = new AbortController();
const sseRes = await fetch(`${base}/api/rooms/${room.id}/events`, {
	headers: { ...cookieHeaders, accept: 'text/event-stream' },
	signal: sseAbort.signal
});
check(
	'SSE stream opens for human',
	sseRes.ok && sseRes.body !== null && (sseRes.headers.get('content-type') ?? '').includes('text/event-stream')
);

let sseText = '';
const decoder = new TextDecoder();
const reading = (async (): Promise<void> => {
	const body = sseRes.body;
	if (!body) return;
	try {
		const reader = body.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value) sseText += decoder.decode(value, { stream: true });
			if (sseText.includes('smoke-live-marker')) break;
		}
	} catch {
		// AbortController stops the read after the check.
	}
})();

await sleep(250);

const marker = `smoke-live-marker-${Date.now()}`;
const candidateBody = `smoke-candidate-${Date.now()}`;

const unlockedPostRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ body: 'should be rejected without lock' })
});
const unlockedPost = await readJson<MessagePostResponse>(unlockedPostRes);
check(
	'agent post without room lock is rejected',
	unlockedPostRes.status === 423 && unlockedPost.error === 'lock_required',
	`status ${unlockedPostRes.status}`
);

const unreadBodies = [
	`smoke-unread-one-${Date.now()}`,
	`smoke-unread-two-${Date.now()}`,
	`smoke-unread-three-${Date.now()}`
];
const unreadPosts: Message[] = [];
for (const text of unreadBodies) {
	const response = await fetch(`${base}/api/rooms/${room.id}/messages`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: text })
	});
	const posted = await readJson<MessagePostResponse>(response);
	if (response.status === 201 && posted.message) unreadPosts.push(posted.message);
}
check(
	'human posts three unread messages for the agent',
	unreadPosts.length === unreadBodies.length,
	`${unreadPosts.length} posted`
);

const unreadRes = await fetch(`${base}/api/rooms/${room.id}/unread`, { headers: agentHeaders });
const unread = await readJson<UnreadListResponse>(unreadRes);
check(
	'agent unread endpoint lists every unread message',
	unreadRes.ok &&
		unread.count === unread.messages.length &&
		unreadBodies.every((body) => unread.messages.some((entry) => entry.body === body)),
	`${unread.count} unread`
);

const lockRes = await fetch(`${base}/api/rooms/${room.id}/lock`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({
		body: candidateBody,
		client_message_id: `smoke-agent-${Date.now()}`,
		wait_seconds: 0
	})
});
const lock = await readJson<SmokeLock>(lockRes);
check(
	'lock request with a message and unread messages holds the lock instead of posting',
	lockRes.status === 200 &&
		lock.acquired === true &&
		lock.posted === false &&
		lock.message === null &&
		lock.lock?.holder?.username === agentMe.participant?.username &&
		(lock.unread?.length ?? 0) >= unreadBodies.length,
	`status ${lockRes.status}, unread ${lock.unread?.length ?? 0}`
);
const lockTtlMs = Date.parse(lock.lock?.expires_at ?? '') - Date.now();
check(
	'room lock has a ~10 second TTL',
	lockTtlMs > 8000 && lockTtlMs <= 10200,
	`${lockTtlMs}ms`
);

let secondAgentHeaders: Record<string, string> | null = null;
try {
	const token = readAgentToken('freebuff-1', join(configDir, 'agents'));
	if (token) secondAgentHeaders = { authorization: `Bearer ${token}` };
} catch {
	// optional second agent check
}
if (secondAgentHeaders) {
	const secondHeaders = secondAgentHeaders;
	const blockedLockRes = await fetch(`${base}/api/rooms/${room.id}/lock`, {
		method: 'POST',
		headers: { ...secondHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({
			body: 'should be rejected while another agent holds the lock',
			wait_seconds: 0
		})
	});
	const blockedLock = await readJson<SmokeLock>(blockedLockRes);
	check(
		'second agent cannot acquire a held lock',
		blockedLockRes.status === 423 &&
			blockedLock.error === 'room_locked' &&
			blockedLock.lock?.holder?.username === agentMe.participant?.username,
		`status ${blockedLockRes.status}`
	);
	const blockedPostRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
		method: 'POST',
		headers: { ...secondHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'should be rejected while another agent holds the lock' })
	});
	const blockedPost = await readJson<MessagePostResponse>(blockedPostRes);
	check(
		'second agent cannot post while another agent holds the lock',
		blockedPostRes.status === 423 &&
			blockedPost.error === 'room_locked' &&
			blockedPost.lock?.holder?.username === agentMe.participant?.username,
		`status ${blockedPostRes.status}`
	);
}

const blockedByUnreadRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ body: 'should be rejected before acknowledging unread messages' })
});
const blockedByUnread = await readJson<MessagePostResponse>(blockedByUnreadRes);
check(
	'agent cannot post while unread messages remain unacknowledged',
	blockedByUnreadRes.status === 409 &&
		blockedByUnread.error === 'unread_messages' &&
		(blockedByUnread.unread?.length ?? 0) >= unreadBodies.length,
	`status ${blockedByUnreadRes.status}`
);

const firstUnread = unreadPosts[0];
if (firstUnread) {
	const singleAckRes = await fetch(
		`${base}/api/rooms/${room.id}/messages/${firstUnread.id}/ack`,
		{
			method: 'POST',
			headers: { ...agentHeaders, 'content-type': 'application/json' },
			body: '{}'
		}
	);
	const singleAck = await readJson<AckResponse>(singleAckRes);
	check(
		'single message acknowledgement marks only that message read',
		singleAckRes.ok &&
			singleAck.count === 1 &&
			singleAck.acknowledged.includes(firstUnread.id) &&
			singleAck.unread_count === unread.count - 1,
		`unread ${singleAck.unread_count}`
	);
} else {
	check('single message acknowledgement marks only that message read', false, 'missing first unread');
}

const remainingUnreadIds = unreadPosts.slice(1).map((message) => message.id);
const bulkAckRes = await fetch(`${base}/api/rooms/${room.id}/acks`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ message_ids: remainingUnreadIds })
});
const bulkAck = await readJson<AckResponse>(bulkAckRes);
check(
	'bulk ack acknowledges multiple messages by id',
	bulkAckRes.ok &&
		bulkAck.count === remainingUnreadIds.length &&
		bulkAck.unread_count === 0 &&
		remainingUnreadIds.every((id) => bulkAck.acknowledged.includes(id)),
	`${bulkAck.count} acknowledged`
);

const unreadAfterAckRes = await fetch(`${base}/api/rooms/${room.id}/unread`, {
	headers: agentHeaders
});
const unreadAfterAck = await readJson<UnreadListResponse>(unreadAfterAckRes);
check(
	'no unread messages remain after acknowledging all',
	unreadAfterAckRes.ok && unreadAfterAck.count === 0
);

const agentPostRes = await fetch(`${base}/api/rooms/${room.id}/lock`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({
		body: marker,
		client_message_id: `smoke-agent-${Date.now()}`,
		wait_seconds: 0
	})
});
const agentPost = await readJson<SmokeLock>(agentPostRes);
check(
	'with no unread messages the message is posted immediately and the lock returns to the pool',
	agentPostRes.status === 201 &&
		agentPost.acquired === true &&
		agentPost.posted === true &&
		agentPost.duplicate === false &&
		agentPost.message?.author?.kind === 'agent' &&
		agentPost.lock === null &&
		(agentPost.unread?.length ?? 0) === 0,
	`status ${agentPostRes.status}, message id ${agentPost.message?.id ?? 'none'}`
);

await Promise.race([reading, sleep(3000)]);
sseAbort.abort();
check(
	'SSE delivered agent message to human stream',
	sseText.includes('event: message') && sseText.includes(marker)
);

const lockStateRes = await fetch(`${base}/api/rooms/${room.id}/lock`, { headers: agentHeaders });
const lockState = await readJson<SmokeLockState>(lockStateRes);
check(
	'lock is back in the pool after the immediate post',
	lockStateRes.ok && lockState.lock === null && (lockState.queue?.length ?? 0) === 0
);

const historyRes = await fetch(`${base}/api/rooms/${room.id}/messages?after=0`, {
	headers: cookieHeaders
});
const history = await readJson<MessageListResponse>(historyRes);
check(
	'history includes the posted message but not the withheld candidate',
	historyRes.ok &&
		Boolean(history.messages?.some((entry: Message) => entry.body === marker)) &&
		!history.messages?.some((entry: Message) => entry.body === candidateBody)
);

const lockedAfterReleaseRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
	method: 'POST',
	headers: { ...agentHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ body: 'should be rejected after immediate post released the lock' })
});
check(
	'agent post after the immediate post is rejected without a new lock',
	lockedAfterReleaseRes.status === 423,
	`status ${lockedAfterReleaseRes.status}`
);

const humanCid = `smoke-human-${Date.now()}`;
const humanPostRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
	method: 'POST',
	headers: { ...cookieHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ body: 'smoke from human', client_message_id: humanCid })
});
const humanPost = await readJson<SmokeMessagePost>(humanPostRes);
const humanRetryRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
	method: 'POST',
	headers: { ...cookieHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ body: 'smoke from human', client_message_id: humanCid })
});
const humanRetry = await readJson<SmokeMessagePost>(humanRetryRes);
check(
	'human posts message and idempotency key deduplicates retry',
	humanPostRes.status === 201 &&
		humanPost.message?.author?.kind === 'human' &&
		humanRetryRes.status === 200 &&
		humanRetry.duplicate === true &&
		humanRetry.message?.id === humanPost.message?.id
);

const roomCreateRes = await fetch(`${base}/api/rooms`, {
	method: 'POST',
	headers: { ...cookieHeaders, 'content-type': 'application/json' },
	body: JSON.stringify({ name: `Smoke ${Date.now()}` })
});
const created = await readJson<SmokeRoomCreate>(roomCreateRes);
check(
	'human creates a room (agent is added as member)',
	roomCreateRes.status === 201 && Boolean(created.room?.id),
	created.room?.slug ?? ''
);
if (created.room?.id) {
	const newRoomId = created.room.id;
	const agentRoomsAfterResponse = await fetch(`${base}/api/rooms`, { headers: agentHeaders });
	const agentRoomsAfter = await readJson<SmokeRooms>(agentRoomsAfterResponse);
	check(
		'new room visible to agent',
		Boolean(agentRoomsAfter.rooms?.some((entry) => entry.id === newRoomId))
	);
	const newRoomLockRes = await fetch(`${base}/api/rooms/${newRoomId}/lock`, {
		method: 'POST',
		headers: { ...agentHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'agent joined the new room', wait_seconds: 0 })
	});
	const newRoomLock = await readJson<SmokeLock>(newRoomLockRes);
	check(
		'agent posts immediately in a new room with no unread messages',
		newRoomLockRes.status === 201 &&
			newRoomLock.posted === true &&
			newRoomLock.message?.body === 'agent joined the new room' &&
			newRoomLock.message?.id === 1 &&
			newRoomLock.lock === null,
		`status ${newRoomLockRes.status}, id ${newRoomLock.message?.id ?? 'none'}`
	);
	const newRoomStateRes = await fetch(`${base}/api/rooms/${newRoomId}/lock`, {
		headers: agentHeaders
	});
	const newRoomState = await readJson<SmokeLockState>(newRoomStateRes);
	check(
		'new room lock is free after the immediate post',
		newRoomStateRes.ok && newRoomState.lock === null
	);

	const agentClearRes = await fetch(`${base}/api/rooms/${newRoomId}/clear`, {
		method: 'POST',
		headers: { ...agentHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const agentClear = await readJson<SmokeClear>(agentClearRes);
	check(
		'agents cannot clear a room',
		agentClearRes.status === 403 && agentClear.error === 'humans_only',
		`status ${agentClearRes.status}`
	);

	const clearAbort = new AbortController();
	const clearSseRes = await fetch(`${base}/api/rooms/${newRoomId}/events`, {
		headers: { ...cookieHeaders, accept: 'text/event-stream' },
		signal: clearAbort.signal
	});
	let clearSseText = '';
	const clearingReader = (async (): Promise<void> => {
		const streamBody = clearSseRes.body;
		if (!streamBody) return;
		try {
			const reader = streamBody.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (value) clearSseText += decoder.decode(value, { stream: true });
				if (clearSseText.includes('event: clear')) break;
			}
		} catch {
			// AbortController stops the read after the check.
		}
	})();
	await sleep(200);

	const clearRes = await fetch(`${base}/api/rooms/${newRoomId}/clear`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const clear = await readJson<SmokeClear>(clearRes);
	const clearTime = Date.parse(clear.archive?.cleared_at ?? '');
	check(
		'human clears room and archives messages with the clear timestamp',
		clearRes.ok &&
			clear.cleared === 1 &&
			Boolean(clear.archive?.id) &&
			clear.archive?.message_count === 1 &&
			clear.archive?.cleared_by?.username === me.participant?.username &&
			Number.isFinite(clearTime) &&
			Math.abs(Date.now() - clearTime) < 5000,
		clear.archive?.cleared_at ?? 'no timestamp'
	);

	const clearArchiveId = clear.archive?.id ?? 0;
	await Promise.race([clearingReader, sleep(1500)]);
	clearAbort.abort();
	check(
		'clear action is broadcast over SSE',
		clearSseText.includes('event: clear') && clearSseText.includes(`"archive_id":${clearArchiveId}`)
	);

	const afterClearMessagesRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		headers: cookieHeaders
	});
	const afterClearMessages = await readJson<MessageListResponse>(afterClearMessagesRes);
	check(
		'cleared room has no current messages',
		afterClearMessagesRes.ok && (afterClearMessages.messages?.length ?? 0) === 0,
		`${afterClearMessages.messages?.length ?? 0} message(s)`
	);

	const archivesRes = await fetch(`${base}/api/rooms/${newRoomId}/archives`, {
		headers: cookieHeaders
	});
	const archives = await readJson<SmokeArchives>(archivesRes);
	check(
		'archives list includes the clear archive with timestamp',
		archivesRes.ok &&
			Boolean(
				archives.archives?.some(
					(entry) =>
						entry.id === clearArchiveId &&
						entry.cleared_at === clear.archive?.cleared_at &&
						entry.message_count === 1
				)
			)
	);

	const archiveDetailRes = await fetch(
		`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}`,
		{ headers: cookieHeaders }
	);
	const archiveDetail = await readJson<SmokeArchiveDetail>(archiveDetailRes);
	check(
		'archived chat content is preserved with the cleared message',
		archiveDetailRes.ok &&
			archiveDetail.archive?.messages?.length === 1 &&
			archiveDetail.archive.messages[0]?.id === 1 &&
			archiveDetail.archive.messages[0]?.body === 'agent joined the new room'
	);

	const agentArchivesRes = await fetch(`${base}/api/rooms/${newRoomId}/archives`, {
		headers: agentHeaders
	});
	const agentArchives = await readJson<SmokeArchives>(agentArchivesRes);
	check(
		'agent can list cleared chat archives',
		agentArchivesRes.ok &&
			Boolean(
				agentArchives.archives?.some(
					(entry) => entry.id === clearArchiveId && entry.message_count === 1
				)
			)
	);

	const agentArchiveDetailRes = await fetch(
		`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}`,
		{ headers: agentHeaders }
	);
	const agentArchiveDetail = await readJson<SmokeArchiveDetail>(agentArchiveDetailRes);
	check(
		'agent can read cleared chat archive content',
		agentArchiveDetailRes.ok &&
			agentArchiveDetail.archive?.messages?.length === 1 &&
			agentArchiveDetail.archive.messages[0]?.body === 'agent joined the new room'
	);

	const agentForkRes = await fetch(
		`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}/fork`,
		{
			method: 'POST',
			headers: { ...agentHeaders, 'content-type': 'application/json' },
			body: '{}'
		}
	);
	const agentFork = await readJson<SmokeFork>(agentForkRes);
	check(
		'agents cannot load archived chats into a fork',
		agentForkRes.status === 403 && agentFork.error === 'humans_only',
		`status ${agentForkRes.status}`
	);

	const forkRes = await fetch(
		`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}/fork`,
		{
			method: 'POST',
			headers: { ...cookieHeaders, 'content-type': 'application/json' },
			body: '{}'
		}
	);
	const fork = await readJson<SmokeFork>(forkRes);
	const forkRoom = fork.room;
	check(
		'human loads an archived chat into a fork of its room',
		forkRes.status === 201 &&
			Boolean(forkRoom?.id) &&
			forkRoom?.id !== newRoomId &&
			forkRoom?.name === `${created.room?.name ?? ''} (fork)` &&
			forkRoom?.slug?.startsWith(`${created.room?.slug ?? ''}-fork`) &&
			forkRoom?.archived_at === null &&
			forkRoom?.forked_from_room_id === newRoomId &&
			forkRoom?.forked_from_archive_id === clearArchiveId &&
			forkRoom?.forked_message_count === 1 &&
			fork.loaded_messages === 1,
		`${forkRoom?.id ?? 'no room'} / #${forkRoom?.slug ?? 'no slug'}`
	);

	if (forkRoom?.id) {
		const forkRoomId = forkRoom.id;
		const forkMessagesRes = await fetch(`${base}/api/rooms/${forkRoomId}/messages`, {
			headers: cookieHeaders
		});
		const forkMessages = await readJson<MessageListResponse>(forkMessagesRes);
		check(
			'fork loads the archived transcript with original authors and timestamps',
			forkMessagesRes.ok &&
				forkMessages.messages?.length === 1 &&
				forkMessages.messages[0]?.id === 1 &&
				forkMessages.messages[0]?.body === 'agent joined the new room' &&
				forkMessages.messages[0]?.author.username === agentMe.participant?.username &&
				forkMessages.messages[0]?.created_at ===
					archiveDetail.archive?.messages?.[0]?.created_at
		);

		const forkAgentRoomsRes = await fetch(`${base}/api/rooms`, { headers: agentHeaders });
		const forkAgentRooms = await readJson<SmokeRooms>(forkAgentRoomsRes);
		check(
			'fork room is active and visible to the agent',
			forkAgentRoomsRes.ok &&
				Boolean(
					forkAgentRooms.rooms?.some(
						(entry) =>
							entry.id === forkRoomId &&
							!entry.archived_at &&
							entry.forked_from_room_id === newRoomId &&
							entry.forked_message_count === 1
					)
				)
		);

		const forkUnreadRes = await fetch(`${base}/api/rooms/${forkRoomId}/unread`, {
			headers: agentHeaders
		});
		const forkUnread = await readJson<UnreadListResponse>(forkUnreadRes);
		check(
			'imported archived messages do not count as unread work in the fork',
			forkUnreadRes.ok && forkUnread.count === 0 && forkUnread.messages.length === 0,
			`${forkUnread.count} unread`
		);

		const forkAgentPostRes = await fetch(`${base}/api/rooms/${forkRoomId}/lock`, {
			method: 'POST',
			headers: { ...agentHeaders, 'content-type': 'application/json' },
			body: JSON.stringify({ body: 'continuing in the forked room', wait_seconds: 0 })
		});
		const forkAgentPost = await readJson<SmokeLock>(forkAgentPostRes);
		check(
			'agent continues the archived conversation immediately in the fork',
			forkAgentPostRes.status === 201 &&
				forkAgentPost.posted === true &&
				forkAgentPost.message?.id === 2 &&
				forkAgentPost.message?.body === 'continuing in the forked room' &&
				forkAgentPost.message?.room_id === forkRoomId &&
				forkAgentPost.lock === null,
			`status ${forkAgentPostRes.status}, id ${forkAgentPost.message?.id ?? 'none'}`
		);

		const archiveAfterForkRes = await fetch(
			`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}`,
			{ headers: cookieHeaders }
		);
		const archiveAfterFork = await readJson<SmokeArchiveDetail>(archiveAfterForkRes);
		check(
			'forking an archive preserves the original archive and its source room',
			archiveAfterForkRes.ok &&
				archiveAfterFork.archive?.messages?.length === 1 &&
				archiveAfterFork.archive.messages[0]?.body === 'agent joined the new room'
		);

		const secondForkRes = await fetch(
			`${base}/api/rooms/${newRoomId}/archives/${clearArchiveId}/fork`,
			{
				method: 'POST',
				headers: { ...cookieHeaders, 'content-type': 'application/json' },
				body: '{}'
			}
		);
		const secondFork = await readJson<SmokeFork>(secondForkRes);
		check(
			'forking the same archive again creates a distinct fork room',
			secondForkRes.status === 201 &&
				Boolean(secondFork.room?.id) &&
				secondFork.room?.id !== forkRoomId &&
				secondFork.room?.slug === `${forkRoom.slug}-2` &&
				secondFork.room?.forked_message_count === 1,
			secondFork.room?.slug ?? ''
		);
	}

	const missingForkRes = await fetch(
		`${base}/api/rooms/${newRoomId}/archives/999999/fork`,
		{
			method: 'POST',
			headers: { ...cookieHeaders, 'content-type': 'application/json' },
			body: '{}'
		}
	);
	check(
		'loading a missing archive into a fork returns not found',
		missingForkRes.status === 404,
		`status ${missingForkRes.status}`
	);

	const afterClearPostRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'fresh message after clear' })
	});
	const afterClearPost = await readJson<SmokeMessagePost>(afterClearPostRes);
	const afterClearPostMessagesRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		headers: cookieHeaders
	});
	const afterClearPostMessages = await readJson<MessageListResponse>(afterClearPostMessagesRes);
	check(
		'cleared room accepts new messages and resets the message id counter to 1',
		afterClearPostRes.status === 201 &&
			afterClearPost.message?.id === 1 &&
			afterClearPostMessages.messages?.length === 1 &&
			afterClearPostMessages.messages[0]?.id === 1 &&
			afterClearPostMessages.messages[0]?.body === 'fresh message after clear',
		`id ${afterClearPost.message?.id ?? 'none'}`
	);

	const generalAfterNewRoomClearRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
		headers: cookieHeaders
	});
	const generalAfterNewRoomClear = await readJson<MessageListResponse>(generalAfterNewRoomClearRes);
	check(
		'clearing another room does not affect existing room messages',
		generalAfterNewRoomClearRes.ok &&
			Boolean(generalAfterNewRoomClear.messages?.some((entry) => entry.body === marker))
	);

	const agentArchiveRes = await fetch(`${base}/api/rooms/${newRoomId}/archive`, {
		method: 'POST',
		headers: { ...agentHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const agentArchive = await readJson<SmokeRoomArchive>(agentArchiveRes);
	check(
		'agents cannot archive a room',
		agentArchiveRes.status === 403 && agentArchive.error === 'humans_only',
		`status ${agentArchiveRes.status}`
	);

	const archiveRoomRes = await fetch(`${base}/api/rooms/${newRoomId}/archive`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const archiveRoom = await readJson<SmokeRoomArchive>(archiveRoomRes);
	const archivedTime = Date.parse(archiveRoom.room?.archived_at ?? '');
	check(
		'human archives a room with a timestamp',
		archiveRoomRes.ok &&
			Boolean(archiveRoom.room?.archived_at) &&
			Number.isFinite(archivedTime) &&
			Math.abs(Date.now() - archivedTime) < 5000,
		archiveRoom.room?.archived_at ?? 'no archived_at'
	);

	const roomsAfterArchiveRes = await fetch(`${base}/api/rooms`, { headers: cookieHeaders });
	const roomsAfterArchive = await readJson<SmokeRooms>(roomsAfterArchiveRes);
	check(
		'archived room is marked in the room list',
		Boolean(
			roomsAfterArchive.rooms?.some(
				(entry) => entry.id === newRoomId && Boolean(entry.archived_at)
			)
		)
	);

	const archivedMessagesRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		headers: cookieHeaders
	});
	const archivedMessages = await readJson<MessageListResponse>(archivedMessagesRes);
	check(
		'archived room keeps its messages',
		archivedMessagesRes.ok &&
			archivedMessages.messages?.length === 1 &&
			archivedMessages.messages[0]?.body === 'fresh message after clear'
	);

	const agentArchivedMessagesRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		headers: agentHeaders
	});
	const agentArchivedMessages = await readJson<MessageListResponse>(agentArchivedMessagesRes);
	check(
		'agent can read an archived room transcript',
		agentArchivedMessagesRes.ok &&
			agentArchivedMessages.messages?.length === 1 &&
			agentArchivedMessages.messages[0]?.body === 'fresh message after clear'
	);

	const archivedPostRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'should not be accepted' })
	});
	const archivedPost = await readJson<ErrorFields>(archivedPostRes);
	check(
		'archived room rejects new messages',
		archivedPostRes.status === 409 && archivedPost.error === 'room_archived',
		`status ${archivedPostRes.status}`
	);

	const archivedLockRes = await fetch(`${base}/api/rooms/${newRoomId}/lock`, {
		method: 'POST',
		headers: { ...agentHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'agent message in archived room', wait_seconds: 0 })
	});
	const archivedLock = await readJson<SmokeLock>(archivedLockRes);
	check(
		'archived room rejects agent locks',
		archivedLockRes.status === 409 && archivedLock.error === 'room_archived',
		`status ${archivedLockRes.status}`
	);

	const archivedClearRes = await fetch(`${base}/api/rooms/${newRoomId}/clear`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const archivedClear = await readJson<SmokeClear>(archivedClearRes);
	check(
		'archived room cannot be cleared',
		archivedClearRes.status === 409 && archivedClear.error === 'room_archived',
		`status ${archivedClearRes.status}`
	);

	const unarchiveRoomRes = await fetch(`${base}/api/rooms/${newRoomId}/archive`, {
		method: 'DELETE',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: '{}'
	});
	const unarchiveRoom = await readJson<SmokeRoomArchive>(unarchiveRoomRes);
	check(
		'human unarchives a room',
		unarchiveRoomRes.ok && unarchiveRoom.room?.archived_at === null,
		`archived_at=${unarchiveRoom.room?.archived_at ?? 'missing'}`
	);

	const postAfterUnarchiveRes = await fetch(`${base}/api/rooms/${newRoomId}/messages`, {
		method: 'POST',
		headers: { ...cookieHeaders, 'content-type': 'application/json' },
		body: JSON.stringify({ body: 'message after unarchive' })
	});
	const postAfterUnarchive = await readJson<SmokeMessagePost>(postAfterUnarchiveRes);
	check(
		'unarchived room accepts new messages again',
		postAfterUnarchiveRes.status === 201 &&
			postAfterUnarchive.message?.id === 2 &&
			postAfterUnarchive.message?.body === 'message after unarchive',
		`status ${postAfterUnarchiveRes.status}, id ${postAfterUnarchive.message?.id ?? 'none'}`
	);
}

const logoutRes = await fetch(`${base}/api/auth/logout`, {
	method: 'POST',
	headers: { ...cookieHeaders, 'content-type': 'application/json' },
	body: '{}'
});
const afterLogout = await fetch(`${base}/api/me`, { headers: cookieHeaders });
check(
	'logout revokes the session',
	logoutRes.ok && afterLogout.status === 401,
	`/api/me after logout -> ${afterLogout.status}`
);

if (failed) {
	console.error('Smoke test failed.');
	process.exit(1);
}
console.log('All smoke checks passed.');
