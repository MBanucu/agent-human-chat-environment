#!/usr/bin/env node
// Automated poll-plugin test for agent-human-chat-environment. Run against a scratch service.
import { join } from 'node:path';
import { parseEnvFile, resolveConfigDir, sleep, type Room } from './lib/common.ts';
import type { Poll, PollResponse, RoomPollsResponse } from './plugins/polls.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const envFile = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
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
type PluginListResponse = {
	plugins?: { id: string; name: string; description: string; order: number }[];
	error?: string;
};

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

const plugins = await call<PluginListResponse>({}, 'GET', '/api/plugins');
check(
	'plugin manifest lists board, polls, agent-state, agents and herdr in order',
	plugins.status === 200 &&
		plugins.data.plugins?.map((plugin) => plugin.id).join(',') === 'board,polls,agent-state,agents,herdr' &&
		plugins.data.plugins.every(
			(plugin) =>
				Boolean(plugin.name) && Boolean(plugin.description) && Number.isFinite(plugin.order)
		),
	plugins.data.plugins?.map((plugin) => plugin.id).join(',') ?? ''
);

const stamp = Date.now();
const createdRoom = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	'/api/rooms',
	{ name: `Poll test ${stamp}` }
);
check(
	'human creates an isolated room for poll checks',
	createdRoom.status === 201 && Boolean(createdRoom.data.room?.id),
	createdRoom.data.room?.slug ?? ''
);
const room = createdRoom.data.room;
if (!room) process.exit(1);

const pollBase = `/api/rooms/${room.id}/plugins/polls`;

const unauthPolls = await call<ErrorResponse>({}, 'GET', pollBase);
check('unauthenticated poll request is rejected', unauthPolls.status === 401);

const unknownPlugin = await call<ErrorResponse>(
	humanHeaders,
	'GET',
	`/api/rooms/${room.id}/plugins/does-not-exist`
);
check('unknown plugin is rejected with not found', unknownPlugin.status === 404);

const emptyPolls = await call<RoomPollsResponse>(agentHeaders, 'GET', pollBase);
check(
	'new room has no polls visible to the agent',
	emptyPolls.status === 200 &&
		emptyPolls.data.room_id === room.id &&
		emptyPolls.data.polls?.length === 0
);

const blankQuestion = await call<ErrorResponse>(humanHeaders, 'POST', pollBase, {
	question: '   ',
	options: ['A', 'B']
});
check(
	'blank poll question is rejected',
	blankQuestion.status === 400 &&
		blankQuestion.data.error === 'question must be 1-240 characters'
);

const tooFewOptions = await call<ErrorResponse>(humanHeaders, 'POST', pollBase, {
	question: 'Pick one',
	options: ['Only one']
});
check(
	'poll with fewer than two options is rejected',
	tooFewOptions.status === 400 &&
		tooFewOptions.data.error === 'options must be an array of 2-10 strings'
);

const duplicateOptions = await call<ErrorResponse>(humanHeaders, 'POST', pollBase, {
	question: 'Pick one',
	options: ['Yes', 'yes']
});
check(
	'duplicate poll options are rejected',
	duplicateOptions.status === 400 && duplicateOptions.data.error === 'options must be unique'
);

const blankOption = await call<ErrorResponse>(humanHeaders, 'POST', pollBase, {
	question: 'Pick one',
	options: ['Yes', '   ']
});
check(
	'blank poll option is rejected',
	blankOption.status === 400 && blankOption.data.error === 'option must be 1-120 characters'
);

const humanPollRes = await call<PollResponse>(humanHeaders, 'POST', pollBase, {
	question: '  Which day works?  ',
	options: ['  Monday  ', 'Tuesday']
});
const humanPoll = humanPollRes.data.poll;
check(
	'human creates a poll with trimmed question and options',
	humanPollRes.status === 201 &&
		humanPoll?.id === 1 &&
		humanPoll.room_id === room.id &&
		humanPoll.question === 'Which day works?' &&
		humanPoll.options.map((option) => option.label).join(',') === 'Monday,Tuesday' &&
		humanPoll.options.every((option) => option.votes === 0) &&
		humanPoll.total_votes === 0 &&
		humanPoll.my_vote === null &&
		humanPoll.created_by.username === humanUsername,
	`poll #${humanPoll?.id ?? 'none'}`
);

const agentPollRes = await call<PollResponse>(agentHeaders, 'POST', pollBase, {
	question: 'Which approach?',
	options: ['Small steps', 'Big bang']
});
const agentPoll = agentPollRes.data.poll;
check(
	'agent can create a poll as any room member',
	agentPollRes.status === 201 &&
		agentPoll?.id === 2 &&
		agentPoll.created_by.username === agentName,
	`poll #${agentPoll?.id ?? 'none'}`
);

const listedForAgent = await call<RoomPollsResponse>(agentHeaders, 'GET', pollBase);
check(
	'polls are listed newest first with per-viewer my_vote',
	listedForAgent.status === 200 &&
		listedForAgent.data.polls?.map((poll) => poll.id).join(',') === '2,1' &&
		listedForAgent.data.polls.every((poll) => poll.my_vote === null)
);

const agentVote = await call<PollResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/1/votes`,
	{ option_index: 0 }
);
check(
	'agent votes on the human poll',
	agentVote.status === 200 &&
		agentVote.data.poll?.my_vote === 0 &&
		agentVote.data.poll.total_votes === 1 &&
		agentVote.data.poll.options[0]?.votes === 1 &&
		agentVote.data.poll.options[1]?.votes === 0
);

const humanVote = await call<PollResponse>(
	humanHeaders,
	'POST',
	`${pollBase}/1/votes`,
	{ option_index: 1 }
);
check(
	'human votes on the human poll and both counts appear',
	humanVote.status === 200 &&
		humanVote.data.poll?.my_vote === 1 &&
		humanVote.data.poll.total_votes === 2 &&
		humanVote.data.poll.options[0]?.votes === 1 &&
		humanVote.data.poll.options[1]?.votes === 1
);

const changedVote = await call<PollResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/1/votes`,
	{ option_index: 1 }
);
check(
	'agent can change its vote without increasing total votes',
	changedVote.status === 200 &&
		changedVote.data.poll?.my_vote === 1 &&
		changedVote.data.poll.total_votes === 2 &&
		changedVote.data.poll.options[0]?.votes === 0 &&
		changedVote.data.poll.options[1]?.votes === 2
);

const humanAfterVotes = await call<RoomPollsResponse>(humanHeaders, 'GET', pollBase);
const humanPollAfter = humanAfterVotes.data.polls?.find((poll) => poll.id === 1);
const agentPollAfter = humanAfterVotes.data.polls?.find((poll) => poll.id === 2);
check(
	'poll results are shared while my_vote is viewer-specific',
	humanAfterVotes.status === 200 &&
		humanPollAfter?.my_vote === 1 &&
		humanPollAfter.total_votes === 2 &&
		agentPollAfter?.my_vote === null &&
		agentPollAfter.total_votes === 0
);

const missingPoll = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/9999/votes`,
	{ option_index: 0 }
);
check('voting on a missing poll returns not found', missingPoll.status === 404);

const badPollId = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/0/votes`,
	{ option_index: 0 }
);
check(
	'non-positive poll id is rejected',
	badPollId.status === 400 && badPollId.data.error === 'pollId must be a positive integer'
);

const badOptionType = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/1/votes`,
	{ option_index: -1 }
);
check(
	'negative option index is rejected',
	badOptionType.status === 400 &&
		badOptionType.data.error === 'option_index must be a non-negative integer'
);

const outOfRangeOption = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/1/votes`,
	{ option_index: 99 }
);
check(
	'out-of-range option index is rejected',
	outOfRangeOption.status === 400 &&
		outOfRangeOption.data.error === 'option_index must be a valid option'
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
			if (sseText.includes('event: plugin') && sseText.includes('"plugin":"polls"')) break;
		}
	} catch {
		// AbortController stops the read after the check.
	}
})();
await sleep(250);

const sseVote = await call<PollResponse>(
	humanHeaders,
	'POST',
	`${pollBase}/2/votes`,
	{ option_index: 0 }
);
check(
	'human votes on the agent poll',
	sseVote.status === 200 && sseVote.data.poll?.my_vote === 0 && sseVote.data.poll.total_votes === 1
);
await Promise.race([reading, sleep(2500)]);
sseAbort.abort();
check(
	'poll changes are broadcast over SSE as generic plugin invalidations',
	sseText.includes('event: plugin') &&
		sseText.includes('"plugin":"polls"') &&
		sseText.includes(room.id)
);

const chatPost = await call<{ message?: { id: number }; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/messages`,
	{ body: 'chat message before clearing polls' }
);
check('human posts a chat message before the clear check', chatPost.status === 201);

const clearRes = await call<{ cleared?: number; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/clear`,
	{}
);
check(
	'clearing chat succeeds',
	clearRes.status === 200 && (clearRes.data.cleared ?? 0) >= 1
);
const pollsAfterClear = await call<RoomPollsResponse>(humanHeaders, 'GET', pollBase);
const clearPoll = pollsAfterClear.data.polls?.find((poll) => poll.id === 1) as Poll | undefined;
check(
	'clearing chat messages leaves polls and votes intact',
	pollsAfterClear.status === 200 &&
		pollsAfterClear.data.polls?.length === 2 &&
		clearPoll?.total_votes === 2 &&
		clearPoll?.my_vote === 1
);

const archiveRes = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	`/api/rooms/${room.id}/archive`,
	{}
);
check(
	'human archives the room for read-only poll checks',
	archiveRes.status === 200 && Boolean(archiveRes.data.room?.archived_at)
);

const pollsWhileArchived = await call<RoomPollsResponse>(agentHeaders, 'GET', pollBase);
check(
	'archived room polls remain readable',
	pollsWhileArchived.status === 200 && pollsWhileArchived.data.polls?.length === 2
);

const archivedCreate = await call<ErrorResponse>(agentHeaders, 'POST', pollBase, {
	question: 'Should not be created',
	options: ['A', 'B']
});
check(
	'archived room rejects new polls',
	archivedCreate.status === 409 && archivedCreate.data.error === 'room_archived'
);

const archivedVote = await call<ErrorResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/2/votes`,
	{ option_index: 1 }
);
check(
	'archived room rejects votes',
	archivedVote.status === 409 && archivedVote.data.error === 'room_archived'
);

const unarchiveRes = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'DELETE',
	`/api/rooms/${room.id}/archive`,
	{}
);
check('human unarchives the room', unarchiveRes.status === 200);

const voteAfterUnarchive = await call<PollResponse>(
	agentHeaders,
	'POST',
	`${pollBase}/2/votes`,
	{ option_index: 1 }
);
check(
	'polls are writable again after unarchive',
	voteAfterUnarchive.status === 200 &&
		voteAfterUnarchive.data.poll?.my_vote === 1 &&
		voteAfterUnarchive.data.poll.total_votes === 2
);

if (failed) {
	console.error('Poll test failed.');
	process.exit(1);
}
console.log('All poll checks passed.');
