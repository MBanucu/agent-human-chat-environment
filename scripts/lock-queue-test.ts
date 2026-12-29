#!/usr/bin/env node
// Automated FIFO lock-queue and expiry test for agent-human-chat-environment.
// Requires a running service with the seeded agent plus a second provisioned agent token.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	parseEnvFile,
	resolveConfigDir,
	sleep,
	type LockQueueEntry,
	type LockReleaseResponse,
	type Message,
	type Room,
	type RoomLock
} from './lib/common.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const tokenDir = join(configDir, 'agents');
const envFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
const env = parseEnvFile(envFile);
const seededName = env.AGENT_USERNAME ?? 'hermes';
const seededToken = env.AGENT_TOKEN;
const humanUsername = env.HUMAN_USERNAME;
const humanPassword = env.HUMAN_PASSWORD;
if (!seededToken || !humanUsername || !humanPassword) {
	throw new Error(`Missing AGENT_TOKEN, HUMAN_USERNAME or HUMAN_PASSWORD in ${envFile}`);
}

const agentA = seededName;
const agentB = readdirSync(tokenDir)
	.filter((entry) => entry.endsWith('.token'))
	.map((entry) => entry.slice(0, -'.token'.length))
	.find((name) => name !== agentA);
if (!agentB) {
	throw new Error(`need a second provisioned agent token in ${tokenDir}`);
}
const tokens = new Map<string, string>([
	[agentA, seededToken],
	[agentB, readFileSync(join(tokenDir, `${agentB}.token`), 'utf8').trim()]
]);

let failed = false;

type LockResponse = {
	acquired?: boolean;
	posted?: boolean;
	duplicate?: boolean;
	message?: Message | null;
	lock?: RoomLock | null;
	unread?: Message[];
	ttl_seconds?: number;
	error?: string;
	queue?: LockQueueEntry[];
};

type LockStateResponse = {
	lock?: RoomLock | null;
	queue?: LockQueueEntry[];
	error?: string;
};

type CallResult<T> = { status: number; ok: boolean; data: T };

function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

function headersFor(agent: string): Record<string, string> {
	const token = tokens.get(agent);
	if (!token) throw new Error(`no token for ${agent}`);
	return { authorization: `Bearer ${token}` };
}

async function call<T>(
	agent: string,
	method: string,
	path: string,
	body?: unknown
): Promise<CallResult<T>> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			...headersFor(agent),
			...(body !== undefined ? { 'content-type': 'application/json' } : {})
		},
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = (await response.json().catch(() => ({}))) as T;
	return { status: response.status, ok: response.ok, data };
}

async function humanPost(path: string, body: unknown): Promise<Response> {
	return fetch(`${base}${path}`, {
		method: 'POST',
		headers: { ...humanHeaders, 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

const loginRes = await fetch(`${base}/api/auth/login`, {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ username: humanUsername, password: humanPassword })
});
const loginData = (await loginRes.json().catch(() => ({}))) as { participant?: unknown; error?: string };
const loginCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
if (!loginRes.ok || !loginCookie.startsWith('chatroom_session=')) {
	throw new Error(`human login failed: ${loginData.error ?? loginRes.status}`);
}
const humanHeaders: Record<string, string> = { cookie: loginCookie };

const roomRes = await humanPost('/api/rooms', { name: `Lock queue test ${Date.now()}` });
const roomData = (await roomRes.json().catch(() => ({}))) as { room?: Room; error?: string };
const room = roomData.room;
check(
	'human creates an isolated room for lock checks',
	roomRes.status === 201 && Boolean(room?.id),
	room?.slug ?? ''
);
if (!room) process.exit(1);

const lock = (agent: string, message: string, waitSeconds: number) =>
	call<LockResponse>(agent, 'POST', `/api/rooms/${room.id}/lock`, {
		body: message,
		wait_seconds: waitSeconds
	});
const unlock = (agent: string) =>
	call<LockReleaseResponse>(agent, 'DELETE', `/api/rooms/${room.id}/lock`, {});
const lockState = (agent: string) =>
	call<LockStateResponse>(agent, 'GET', `/api/rooms/${room.id}/lock`);
const clearUnread = (agent: string) =>
	call<unknown>(agent, 'POST', `/api/rooms/${room.id}/acks`, { all: true });

try {
	await clearUnread(agentA);
	await clearUnread(agentB);

	const unreadOne = await humanPost(`/api/rooms/${room.id}/messages`, {
		body: `queue-unread-one-${Date.now()}`
	});
	check('human message creates unread messages for agents', unreadOne.status === 201);

	const first = await lock(agentA, 'first queue candidate', 0);
	check(
		'first agent gets the free room lock and receives unread messages',
		first.status === 200 &&
			first.data.lock?.holder?.username === agentA &&
			first.data.posted === false &&
			(first.data.unread?.length ?? 0) >= 1,
		`status ${first.status}, unread ${first.data.unread?.length ?? 0}`
	);

	const waiter = lock(agentB, 'second queue candidate', 10);
	await sleep(250);
	const queued = await lockState(agentA);
	check(
		'second agent waits in the FIFO queue',
		queued.data.queue?.length === 1 &&
			queued.data.queue[0]?.participant?.username === agentB,
		JSON.stringify(queued.data.queue?.map((entry) => entry.participant.username))
	);

	await unlock(agentA);
	const second = await waiter;
	check(
		'release hands the lock to the queued agent (still holding because it has unread messages)',
		second.status === 200 &&
			second.data.lock?.holder?.username === agentB &&
			second.data.posted === false &&
			(second.data.unread?.length ?? 0) >= 1,
		`status ${second.status}, unread ${second.data.unread?.length ?? 0}`
	);
	const afterHandover = await lockState(agentA);
	check(
		'queue is empty after handover',
		afterHandover.data.queue?.length === 0,
		JSON.stringify(afterHandover.data.queue?.map((entry) => entry.participant.username))
	);
	await unlock(agentB);

	const unreadTwo = await humanPost(`/api/rooms/${room.id}/messages`, {
		body: `queue-unread-two-${Date.now()}`
	});
	check('second human message creates new unread messages', unreadTwo.status === 201);

	const expiring = await lock(agentA, 'expiry candidate', 0);
	check(
		'agent A reacquires lock for expiry test',
		expiring.status === 200 && expiring.data.lock?.holder?.username === agentA
	);
	const expiryWaitStart = Date.now();
	const expiryWaiter = lock(agentB, 'expiry waiter candidate', 15);
	const expiryHandover = await expiryWaiter;
	const expiryElapsed = Date.now() - expiryWaitStart;
	check(
		'expired 10-second lock is handed to the queued waiter',
		expiryHandover.status === 200 &&
			expiryHandover.data.lock?.holder?.username === agentB &&
			expiryElapsed >= 9000 &&
			expiryElapsed <= 15000,
		`acquired after ${expiryElapsed}ms`
	);
	await unlock(agentB);

	const finalState = await lockState(agentA);
	check(
		'no lock or queue remains',
		finalState.data.lock === null && finalState.data.queue?.length === 0
	);
} finally {
	for (const agent of [agentA, agentB]) {
		await unlock(agent).catch(() => undefined);
	}
}

if (failed) process.exit(1);
console.log('All lock queue checks passed.');
