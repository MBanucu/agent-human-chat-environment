#!/usr/bin/env node
// Automated plugin settings test for agent-human-chat-environment. Run against a scratch service.
import { join } from 'node:path';
import { parseEnvFile, resolveConfigDir, sleep, type Room } from './lib/common.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const envFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
const env = parseEnvFile(envFile);
const agentToken = env.AGENT_TOKEN;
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
type PluginState = {
	id: string;
	name: string;
	description: string;
	order: number;
	enabled: boolean;
};
type PluginListResponse = { plugins?: PluginState[]; error?: string };
type PluginPatchResponse = { plugin?: PluginState; error?: string };
type RoomBoardResponse = { room_id?: string; cards?: { id: number; title: string }[]; error?: string };
type RoomPollsResponse = { room_id?: string; polls?: { id: number; question: string }[]; error?: string };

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

async function setEnabled(id: string, enabled: boolean): Promise<CallResult<PluginPatchResponse>> {
	return call<PluginPatchResponse>(humanHeaders, 'PATCH', `/api/plugins/${id}`, { enabled });
}

// Start from a known baseline so the test is rerunnable and restores a scratch DB.
for (const id of ['board', 'polls', 'agent-state', 'agents', 'herdr']) {
	const baseline = await setEnabled(id, true);
	if (baseline.status !== 200) {
		throw new Error(`could not enable ${id} for settings test: ${baseline.data.error ?? baseline.status}`);
	}
}

const manifestRes = await call<PluginListResponse>({}, 'GET', '/api/plugins');
const manifest = manifestRes.data.plugins ?? [];
check(
	'plugin manifest exposes enable state for every installed plugin',
	manifestRes.status === 200 &&
		manifest.map((plugin) => plugin.id).join(',') === 'board,polls,agent-state,agents,herdr' &&
		manifest.every((plugin) => typeof plugin.enabled === 'boolean' && plugin.enabled === true)
);

const unauthPatch = await call<ErrorResponse>({}, 'PATCH', '/api/plugins/board', { enabled: false });
check(
	'unauthenticated plugin setting change is rejected',
	unauthPatch.status === 401 && unauthPatch.data.error === 'unauthorized'
);

const agentPatch = await call<ErrorResponse>(
	agentHeaders,
	'PATCH',
	'/api/plugins/board',
	{ enabled: false }
);
check(
	'agent cannot change plugin settings',
	agentPatch.status === 403 && agentPatch.data.error === 'humans_only'
);

const unknownPlugin = await call<ErrorResponse>(
	humanHeaders,
	'PATCH',
	'/api/plugins/does-not-exist',
	{ enabled: false }
);
check(
	'unknown plugin setting is rejected with not found',
	unknownPlugin.status === 404 && unknownPlugin.data.error === 'not_found'
);

const missingEnabled = await call<ErrorResponse>(humanHeaders, 'PATCH', '/api/plugins/board', {});
check(
	'missing enabled flag is rejected',
	missingEnabled.status === 400 && missingEnabled.data.error === 'enabled must be a boolean'
);

const stringEnabled = await call<ErrorResponse>(
	humanHeaders,
	'PATCH',
	'/api/plugins/board',
	{ enabled: 'false' }
);
check(
	'non-boolean enabled flag is rejected',
	stringEnabled.status === 400 && stringEnabled.data.error === 'enabled must be a boolean'
);

const stamp = Date.now();
const createdRoom = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	'/api/rooms',
	{ name: `Settings test ${stamp}` }
);
check(
	'human creates an isolated room for settings checks',
	createdRoom.status === 201 && Boolean(createdRoom.data.room?.id),
	createdRoom.data.room?.slug ?? ''
);
const room = createdRoom.data.room;
if (!room) process.exit(1);

const boardBase = `/api/rooms/${room.id}/plugins/board`;
const pollBase = `/api/rooms/${room.id}/plugins/polls`;
const boardCardRes = await call<{ card?: { id: number; title: string }; error?: string }>(
	humanHeaders,
	'POST',
	`${boardBase}/cards`,
	{ title: `Card before disabling ${stamp}` }
);
check(
	'board card exists before the plugin is disabled',
	boardCardRes.status === 201 && boardCardRes.data.card?.id === 1
);
const pollRes = await call<{ poll?: { id: number }; error?: string }>(
	humanHeaders,
	'POST',
	pollBase,
	{ question: 'Poll before disabling?', options: ['Yes', 'No'] }
);
check(
	'poll exists before the plugin is disabled',
	pollRes.status === 201 && pollRes.data.poll?.id === 1
);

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
			if (sseText.includes('event: plugins')) break;
		}
	} catch {
		// AbortController stops the read after the check.
	}
})();
await sleep(250);

const disableBoard = await setEnabled('board', false);
check(
	'human disables the board plugin',
	disableBoard.status === 200 &&
		disableBoard.data.plugin?.id === 'board' &&
		disableBoard.data.plugin.enabled === false
);
await Promise.race([reading, sleep(2500)]);
sseAbort.abort();
check(
	'plugin setting changes broadcast SSE plugins invalidation',
	sseText.includes('event: plugins') && sseText.includes('"changed":true')
);

const afterBoardDisabled = await call<PluginListResponse>({}, 'GET', '/api/plugins');
const disabledBoard = afterBoardDisabled.data.plugins?.find((plugin) => plugin.id === 'board');
const enabledPoll = afterBoardDisabled.data.plugins?.find((plugin) => plugin.id === 'polls');
check(
	'manifest reports board disabled while polls stays enabled',
	afterBoardDisabled.status === 200 &&
		disabledBoard?.enabled === false &&
		enabledPoll?.enabled === true
);

const blockedBoardRead = await call<ErrorResponse>(agentHeaders, 'GET', boardBase);
check(
	'disabled plugin rejects board reads',
	blockedBoardRead.status === 403 && blockedBoardRead.data.error === 'plugin_disabled'
);

const blockedBoardWrite = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${boardBase}/cards`,
	{ title: 'Should not be created' }
);
check(
	'disabled plugin rejects board writes',
	blockedBoardWrite.status === 403 && blockedBoardWrite.data.error === 'plugin_disabled'
);

const pollsStillWork = await call<RoomPollsResponse>(agentHeaders, 'GET', pollBase);
check(
	'disabling board leaves the polls plugin available',
	pollsStillWork.status === 200 && pollsStillWork.data.polls?.length === 1
);

const chatStillWorks = await call<{ message?: { id: number }; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/messages`,
	{ body: 'core chat should still work while plugins are disabled' }
);
check('core chat keeps working when a plugin is disabled', chatStillWorks.status === 201);

const disablePolls = await setEnabled('polls', false);
const disabledManifest = await call<PluginListResponse>({}, 'GET', '/api/plugins');
const disabledBoardAfterPolls = disabledManifest.data.plugins?.find((plugin) => plugin.id === 'board');
const disabledPollsAfterPolls = disabledManifest.data.plugins?.find((plugin) => plugin.id === 'polls');
const enabledHerdrAfterPolls = disabledManifest.data.plugins?.find((plugin) => plugin.id === 'herdr');
check(
	'human disables polls and board/polls report disabled while herdr stays enabled',
	disablePolls.status === 200 &&
		disablePolls.data.plugin?.enabled === false &&
		disabledBoardAfterPolls?.enabled === false &&
		disabledPollsAfterPolls?.enabled === false &&
		enabledHerdrAfterPolls?.enabled === true
);
const blockedPolls = await call<ErrorResponse>(agentHeaders, 'GET', pollBase);
check(
	'disabled polls plugin rejects poll reads',
	blockedPolls.status === 403 && blockedPolls.data.error === 'plugin_disabled'
);

const enableBoard = await setEnabled('board', true);
const boardAfterEnable = await call<RoomBoardResponse>(agentHeaders, 'GET', boardBase);
check(
	're-enabling board restores its API and keeps existing cards',
	enableBoard.status === 200 &&
		enableBoard.data.plugin?.enabled === true &&
		boardAfterEnable.status === 200 &&
		boardAfterEnable.data.cards?.length === 1 &&
		boardAfterEnable.data.cards[0]?.title === `Card before disabling ${stamp}`
);

const enablePolls = await setEnabled('polls', true);
const pollsAfterEnable = await call<RoomPollsResponse>(agentHeaders, 'GET', pollBase);
check(
	're-enabling polls restores its API and keeps existing polls',
	enablePolls.status === 200 &&
		enablePolls.data.plugin?.enabled === true &&
		pollsAfterEnable.status === 200 &&
		pollsAfterEnable.data.polls?.length === 1 &&
		pollsAfterEnable.data.polls[0]?.question === 'Poll before disabling?'
);

const idempotentEnable = await setEnabled('board', true);
check(
	'enabling an already enabled plugin is idempotent',
	idempotentEnable.status === 200 && idempotentEnable.data.plugin?.enabled === true
);

if (failed) {
	console.error('Settings test failed.');
	process.exit(1);
}
