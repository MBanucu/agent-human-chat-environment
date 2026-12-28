#!/usr/bin/env node
// Deterministic check for automatic posting of freebuff session final answers.
// Runs chat-bridge.ts against a local HTTP stub, fake herdr and a scratch freebuff chat directory.
// Uses only temporary files and never touches the live service, DB, herdr, tokens or real sessions.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';
import {
	readFreebuffIntermediateMessages,
	readFreebuffTurnResult,
	snapshotFreebuffSession
} from './lib/freebuff-session.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(scriptDir, 'chat-bridge.ts');
const fakeHerdrPath = join(scriptDir, 'fake-herdr.ts');
const agentName = 'freebuff-1';
const agentToken = 'test-token-freebuff-1';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs: number,
	label: string
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(50);
	}
	console.log(`TIMEOUT ${label}`);
	return false;
}

const root = mkdtempSync(join(tmpdir(), 'bridge-auto-post-'));
const configDir = join(root, 'config');
const tokenDir = join(configDir, 'agents');
const stateFile = join(root, 'bridge-state.json');
const herdrLog = join(root, 'fake-herdr.log');
const herdrControl = join(root, 'fake-herdr-control.json');
const herdrState = join(root, 'fake-herdr-state.json');
const herdrBin = join(root, 'herdr');
const workspaceDir = join(root, 'workspace', agentName);
const projectsDir = join(root, 'projects');
const sessionDir = join(projectsDir, agentName, 'chats', 'session-1');
const sessionMessagesFile = join(sessionDir, 'chat-messages.json');

mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
writeFileSync(join(tokenDir, `${agentName}.token`), `${agentToken}\n`, { mode: 0o600 });
writeFileSync(
	herdrBin,
	`#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`,
	{ mode: 0o755 }
);
chmodSync(herdrBin, 0o755);
writeFileSync(
	herdrState,
	JSON.stringify({
		nextTab: 2,
		nextPane: 2,
		tabs: { 'tab-1': { username: agentName, paneId: 'pane-1', cwd: workspaceDir } },
		agents: [
			{
				name: agentName,
				tabId: 'tab-1',
				paneId: 'pane-1',
				cwd: workspaceDir,
				status: 'idle'
			}
		]
	}),
	{ mode: 0o600 }
);

type StubMessage = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: { id: string; username: string; display_name: string; kind: 'human' | 'agent' };
};

const room = {
	id: 'room-auto-post-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null
};
const messages: StubMessage[] = [];
const unreadByAgent = new Set<number>();
let nextMessageId = 1;
let lockCalls = 0;
let ackCalls = 0;
let autoPostMessages = 0;
let heldLockBody: string | null = null;
let heldLockGate: Promise<void> | null = null;

const chatMessages: unknown[] = [
	{
		id: 'ai-old',
		variant: 'ai',
		content: '',
		isComplete: true,
		blocks: [{ type: 'text', textType: 'text', content: 'old answer' }]
	}
];
writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));

process.env.FREEBUFF_PROJECTS_DIR = projectsDir;
const missingAgent = 'freebuff-2';
const missingSessionDir = join(projectsDir, missingAgent, 'chats', 'session-new');
rmSync(join(projectsDir, missingAgent), { recursive: true, force: true });
const missingBaseline = snapshotFreebuffSession(missingAgent, null);
check(
	'snapshot creates an empty baseline when the first prompt has no transcript yet',
	missingBaseline.sessionDir === null &&
		missingBaseline.aiMessageIds.size === 0 &&
		missingBaseline.postedTextBlocks.size === 0,
	JSON.stringify({
		sessionDir: missingBaseline.sessionDir,
		aiMessageIds: [...missingBaseline.aiMessageIds]
	})
);
check(
	'first prompt result stays pending until the transcript exists',
	readFreebuffTurnResult(missingAgent, null, missingBaseline).status === 'pending'
);
mkdirSync(missingSessionDir, { recursive: true, mode: 0o700 });
const missingMessagesFile = join(missingSessionDir, 'chat-messages.json');
const firstTranscriptEntry = {
	id: 'ai-first-turn',
	variant: 'ai',
	content: '',
	isComplete: false,
	blocks: [
		{ type: 'text', textType: 'text', content: 'First transcript working note' },
		{ type: 'tool', content: '' }
	]
};
writeFileSync(missingMessagesFile, JSON.stringify([firstTranscriptEntry]));
const firstIntermediates = readFreebuffIntermediateMessages(missingAgent, null, missingBaseline);
check(
	'auto-post reads intermediate text from a transcript created after the baseline',
	firstIntermediates.length === 1 &&
		firstIntermediates[0]?.text === 'First transcript working note' &&
		readFreebuffTurnResult(missingAgent, null, missingBaseline).status === 'pending',
	JSON.stringify(firstIntermediates)
);
firstTranscriptEntry.isComplete = true;
firstTranscriptEntry.blocks.push({
	type: 'text',
	textType: 'text',
	content: 'First transcript final answer'
});
writeFileSync(missingMessagesFile, JSON.stringify([firstTranscriptEntry]));
const firstResult = readFreebuffTurnResult(missingAgent, null, missingBaseline);
check(
	'auto-post reads the final answer from the transcript created after the baseline',
	firstResult.status === 'answer' && firstResult.text === 'First transcript final answer',
	JSON.stringify(firstResult)
);

function addMessage(
	author: 'michael' | typeof agentName | 'hermes',
	body: string
): StubMessage {
	const authorInfo =
		author === 'michael'
			? { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' as const }
			: author === 'hermes'
				? { id: 'p-hermes-1', username: 'hermes', display_name: 'Hermes', kind: 'agent' as const }
				: { id: 'p-agent-1', username: agentName, display_name: 'Freebuff 1', kind: 'agent' as const };
	const message: StubMessage = {
		id: nextMessageId,
		room_id: room.id,
		body,
		created_at: new Date().toISOString(),
		author: authorInfo
	};
	nextMessageId += 1;
	messages.push(message);
	if (author === 'michael') unreadByAgent.add(message.id);
	return message;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	const auth = request.headers.authorization ?? '';
	const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
	if (token !== agentToken) {
		sendJson(response, 401, { error: 'unauthorized' });
		return;
	}
	const url = new URL(request.url ?? '/', 'http://127.0.0.1');
	const path = url.pathname;
	if (path === '/api/rooms') {
		sendJson(response, 200, { rooms: [room] });
		return;
	}
	if (path === `/api/rooms/${room.id}/messages` && request.method === 'GET') {
		const after = Number(url.searchParams.get('after') ?? '0');
		sendJson(response, 200, { messages: messages.filter((message) => message.id > after) });
		return;
	}
	if (path === `/api/rooms/${room.id}/lock` && request.method === 'POST') {
		lockCalls += 1;
		let body = '';
		request.on('data', (chunk: Buffer) => {
			body += chunk.toString('utf8');
		});
		request.on('end', async () => {
			const parsed: unknown = JSON.parse(body || '{}');
			const text =
				parsed && typeof parsed === 'object' && 'body' in parsed ? parsed.body : undefined;
			if (typeof text !== 'string' || !text.trim() || text.length > 8000) {
				sendJson(response, 400, { error: 'body must be 1-8000 characters' });
				return;
			}
			if (heldLockBody !== null && text.includes(heldLockBody) && heldLockGate) {
				await heldLockGate;
			}
			const unread = messages.filter((message) => unreadByAgent.has(message.id));
			if (unread.length > 0) {
				sendJson(response, 200, {
					acquired: true,
					posted: false,
					message: null,
					lock: {
						room_id: room.id,
						holder: { id: 'p-agent-1', username: agentName, display_name: 'Freebuff 1' },
						acquired_at: new Date().toISOString(),
						expires_at: new Date(Date.now() + 10000).toISOString()
					},
					unread,
					ttl_seconds: 10
				});
				return;
			}
			const posted = addMessage(agentName, text);
			autoPostMessages += 1;
			unreadByAgent.delete(posted.id);
			sendJson(response, 201, {
				acquired: true,
				posted: true,
				duplicate: false,
				message: posted,
				lock: null,
				unread: [],
				ttl_seconds: 10
			});
		});
		return;
	}
	if (path === `/api/rooms/${room.id}/acks` && request.method === 'POST') {
		ackCalls += 1;
		let body = '';
		request.on('data', (chunk: Buffer) => {
			body += chunk.toString('utf8');
		});
		request.on('end', () => {
			const parsed: unknown = JSON.parse(body || '{}');
			const rawIds =
				parsed && typeof parsed === 'object' && 'message_ids' in parsed
					? parsed.message_ids
					: [];
			const ids = Array.isArray(rawIds)
				? rawIds.filter((id): id is number => typeof id === 'number')
				: [];
			for (const id of ids) unreadByAgent.delete(id);
			sendJson(response, 200, {
				acknowledged: ids,
				count: ids.length,
				unread_count: unreadByAgent.size
			});
		});
		return;
	}
	sendJson(response, 404, { error: 'not_found' });
}

const server = createServer(handleRequest);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('stub server did not bind a port');
const base = `http://127.0.0.1:${address.port}`;

const bridgeEnv: NodeJS.ProcessEnv = {
	...process.env,
	AGENT_HUMAN_CHAT_ENVIRONMENT_URL: base,
	AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
	CHAT_BRIDGE_STATE: stateFile,
	CHAT_BRIDGE_POLL_MS: '100',
	CHAT_BRIDGE_SESSION_POLL_MS: '100',
	CHAT_BRIDGE_INTERMEDIATE_BATCH_MS: '200',
	CHAT_BRIDGE_AUTO_POST_TIMEOUT_MS: '5000',
	CHAT_BRIDGE_AUTO_POST_EMPTY_GRACE_MS: '1500',
	CHAT_BRIDGE_RESET_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_RETRY_BASE_MS: '100',
	CHAT_BRIDGE_RETRY_MAX_MS: '500',
	FREEBUFF_PROJECTS_DIR: projectsDir,
	HERDR_BIN: herdrBin,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG: herdrLog,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL: herdrControl,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE: herdrState
};
delete bridgeEnv.CHAT_BRIDGE_AGENTS;

let child: ChildProcess | null = null;
let stdout = '';
let stderr = '';

function promptLines(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split('\n')
		.filter((line) => line.startsWith('agent prompt '));
}

function promptBlocks(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split(/\r?\n(?=agent prompt )/)
		.filter((block) => block.startsWith('agent prompt '));
}

function writeAssistantMessage(id: string, blocks: unknown[]): void {
	chatMessages.push({ id, variant: 'ai', content: '', isComplete: true, blocks });
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
}

// Freebuff records the submitted prompt as a user message once it starts the
// turn. The bridge now requires that transcript evidence before it treats a
// prompt as delivered. Mirror every observed prompt into the scratch
// transcript so the auto-post checks exercise the real delivery path.
let echoedPrompts = 0;
function echoObservedPrompts(): void {
	const blocks = promptBlocks();
	const prefix = `agent prompt ${agentName} `;
	let changed = false;
	while (echoedPrompts < blocks.length) {
		const block = blocks[echoedPrompts] ?? '';
		echoedPrompts += 1;
		chatMessages.push({
			id: `user-${Date.now()}-${echoedPrompts}`,
			variant: 'user',
			content: block.startsWith(prefix) ? block.slice(prefix.length) : block
		});
		changed = true;
	}
	if (changed) writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
}

async function waitForPrompts(count: number, label: string, timeoutMs = 5000): Promise<boolean> {
	const ok = await waitFor(() => promptBlocks().length >= count, timeoutMs, label);
	if (ok) echoObservedPrompts();
	return ok;
}

// The bridge writes bridge-state.json in scheduleAutoPost's finally block, so
// callers must poll this after a job settles instead of reading it once.
function persistedPendingJob(name: string): unknown {
	try {
		const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
			pendingAutoPosts?: Record<string, unknown>;
		};
		return persisted.pendingAutoPosts?.[name] ?? null;
	} catch {
		return null;
	}
}

function startBridge(): ChildProcess {
	const next = spawn(process.execPath, [bridgePath], {
		env: bridgeEnv,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	next.stdout?.on('data', (chunk: Buffer) => {
		stdout += String(chunk);
	});
	next.stderr?.on('data', (chunk: Buffer) => {
		stderr += String(chunk);
	});
	next.on('error', (error) => {
		stderr += `${error.message}\n`;
	});
	return next;
}

async function stopBridge(proc: ChildProcess): Promise<void> {
	if (proc.exitCode !== null) return;
	proc.kill('SIGTERM');
	await Promise.race([
		new Promise<void>((resolve) => proc.once('exit', () => resolve())),
		sleep(2000)
	]);
	if (proc.exitCode === null) {
		proc.kill('SIGKILL');
		await Promise.race([
			new Promise<void>((resolve) => proc.once('exit', () => resolve())),
			sleep(1000)
		]);
	}
}

try {
	child = startBridge();

	const started = await waitFor(
		() => stdout.includes('bridge started'),
		10000,
		'bridge startup'
	);
	check('bridge starts against the local stub and fake herdr', started, started ? '' : stdout || stderr);
	if (!started) throw new Error('bridge did not start');

	addMessage('michael', 'Please answer automatically');
	const prompted = await waitForPrompts(1, 'first prompt');
	check('bridge prompts the agent for the new room message', prompted, promptLines().join('; '));
	const firstPrompt = promptBlocks()[0] ?? '';
	check(
		'bridge prompt names the recipient agent',
		firstPrompt.includes(`You are @${agentName} in this chat room. Act and reply as @${agentName}.`),
		firstPrompt.slice(0, 160)
	);

	chatMessages.push({
		id: 'ai-new-1',
		variant: 'ai',
		content: '',
		blocks: [
			{ type: 'text', textType: 'reasoning', content: 'planning' },
			{ type: 'text', textType: 'text', content: 'intermediate working note' },
			{ type: 'tool', content: '' },
			{ type: 'text', textType: 'text', content: 'second intermediate note' },
			{ type: 'tool', content: '' },
			{ type: 'text', textType: 'reasoning', content: 'done' }
		]
	});
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));

	const intermediatePosted = await waitFor(
		() =>
			messages.filter((message) => message.author.username === agentName).length >= 1,
		5000,
		'batched intermediate message while the turn is streaming'
	);
	const afterIntermediates = messages.filter((message) => message.author.username === agentName);
	const batchedBody = afterIntermediates[0]?.body ?? '';
	check(
		'bridge batches intermediate text in one labelled message before the turn completes, in order, without reasoning',
		intermediatePosted &&
			afterIntermediates.length === 1 &&
			batchedBody.includes('[intermediate progress update — 2 blocks]') &&
			batchedBody.indexOf('intermediate working note') !== -1 &&
			batchedBody.indexOf('intermediate working note') < batchedBody.indexOf('second intermediate note') &&
			!batchedBody.includes('planning') &&
			!batchedBody.includes('done'),
		JSON.stringify(afterIntermediates.map((message) => message.body))
	);

	const firstAi = chatMessages.find(
		(entry): entry is { id: string; isComplete?: boolean; blocks: unknown[] } =>
			typeof entry === 'object' &&
			entry !== null &&
			'id' in entry &&
			entry.id === 'ai-new-1' &&
			'blocks' in entry &&
			Array.isArray(entry.blocks)
	);
	if (!firstAi) throw new Error('first assistant message missing from transcript');
	firstAi.isComplete = true;
	firstAi.blocks.push({ type: 'text', textType: 'text', content: 'Final automatic answer' });
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));

	const posted = await waitFor(
		() =>
			messages.some(
				(message) => message.author.username === agentName && message.body === 'Final automatic answer'
			),
		5000,
		'auto-posted transcript answer'
	);
	const autoPostsFirstTurn = messages.filter((message) => message.author.username === agentName);
	check(
		'bridge posts the final text after the last tool block when the turn completes',
		posted &&
			autoPostsFirstTurn.length === 2 &&
			autoPostsFirstTurn[0]?.body === batchedBody &&
			autoPostsFirstTurn[1]?.body === 'Final automatic answer',
		JSON.stringify(autoPostsFirstTurn.map((message) => message.body))
	);
	check(
		'auto-post acknowledges unread messages and retries the room lock',
		lockCalls >= 3 && ackCalls === 1,
		`locks=${lockCalls} acks=${ackCalls}`
	);

	addMessage('michael', 'Second question');
	const secondPrompted = await waitForPrompts(2, 'second prompt');
	check('bridge prompts again for a later message', secondPrompted);

	const toolReplyId = nextMessageId;
	addMessage(agentName, 'Tool posted answer');
	unreadByAgent.delete(toolReplyId);
	writeAssistantMessage('ai-new-2', [
		{ type: 'text', textType: 'text', content: 'Tool posted answer' }
	]);

	const skipped = await waitFor(
		() => stdout.includes('skipped auto-post for freebuff-1 in #general: agent already replied'),
		5000,
		'dedupe skip after tool reply'
	);
	const agentMessages = messages.filter((message) => message.author.username === agentName);
	check(
		'bridge skips auto-post when the agent already posted via the chat tool',
		skipped && autoPostMessages === 2 && agentMessages.length === 3,
		`auto posts=${autoPostMessages} agent messages=${agentMessages.length} bodies=${JSON.stringify(agentMessages.map((m) => m.body))}`
	);

	addMessage('michael', 'Third question');
	const thirdPrompted = await waitForPrompts(3, 'third prompt');
	check('bridge prompts again for the third message', thirdPrompted);
	writeAssistantMessage('ai-new-3', [
		{ type: 'text', textType: 'text', content: 'Trailing marker answer. [no-reply]' }
	]);
	const trailingMarkerStripped = await waitFor(
		() =>
			autoPostMessages === 3 && messages.some((message) => message.body === 'Trailing marker answer.'),
		5000,
		'trailing inline no-reply marker on a real answer'
	);
	check(
		'bridge strips a trailing no-reply marker and posts the rest of the answer',
		trailingMarkerStripped && !messages.some((message) => message.body.includes('[no-reply]')),
		`auto posts=${autoPostMessages}`
	);

	addMessage('michael', 'Fourth question');
	const fourthPrompted = await waitForPrompts(4, 'fourth prompt');
	check('bridge prompts again for the fourth message', fourthPrompted);
	writeAssistantMessage('ai-new-4', [
		{ type: 'text', textType: 'reasoning', content: 'still working' }
	]);
	await sleep(400);
	const inProgress = chatMessages.find(
		(entry): entry is { id: string; blocks: unknown[] } =>
			typeof entry === 'object' &&
			entry !== null &&
			'id' in entry &&
			entry.id === 'ai-new-4' &&
			'blocks' in entry &&
			Array.isArray(entry.blocks)
	);
	inProgress?.blocks.push({ type: 'text', textType: 'text', content: 'Late final answer' });
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
	const latePosted = await waitFor(
		() => autoPostMessages === 4 && messages.some((message) => message.body === 'Late final answer'),
		5000,
		'late final text in transcript'
	);
	check(
		'bridge waits for a final text block that appears after an empty completion',
		latePosted,
		`auto posts=${autoPostMessages}`
	);

	addMessage('michael', 'Fifth question');
	const fifthPrompted = await waitForPrompts(5, 'fifth prompt');
	check('bridge prompts again for the fifth message', fifthPrompted);
	chatMessages.push({
		id: 'ai-new-5',
		variant: 'ai',
		content: '',
		blocks: [{ type: 'text', textType: 'reasoning', content: 'still working while streaming' }]
	});
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
	await sleep(2000);
	const streaming = chatMessages.find(
		(entry): entry is { id: string; isComplete?: boolean; blocks: unknown[] } =>
			typeof entry === 'object' &&
			entry !== null &&
			'id' in entry &&
			entry.id === 'ai-new-5' &&
			'blocks' in entry &&
			Array.isArray(entry.blocks)
	);
	if (!streaming) throw new Error('streaming message missing from transcript');
	streaming.isComplete = true;
	streaming.blocks.push({ type: 'text', textType: 'text', content: 'Final answer after streaming' });
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
	const streamedPosted = await waitFor(
		() =>
			autoPostMessages === 5 &&
			messages.some((message) => message.body === 'Final answer after streaming'),
		5000,
		'streamed final answer after isComplete'
	);
	check(
		'bridge treats a transcript message without isComplete as pending and posts it when complete',
		streamedPosted && !stdout.includes('ai-new-5 has no final text'),
		`auto posts=${autoPostMessages}`
	);

	addMessage('michael', 'Sixth question');
	const sixthPrompted = await waitForPrompts(6, 'sixth prompt');
	check('bridge prompts again for the sixth message', sixthPrompted);
	writeAssistantMessage('ai-new-6', [
		{ type: 'text', textType: 'text', content: 'Real answer before marker block' },
		{ type: 'text', textType: 'reasoning', content: 'Nothing else to add. [no-reply]' },
		{ type: 'text', textType: 'text', content: '[no-reply]' }
	]);
	const trailingMarkerPosted = await waitFor(
		() =>
			autoPostMessages === 6 &&
			messages.some((message) => message.body === 'Real answer before marker block'),
		5000,
		'answer before trailing marker block'
	);
	check(
		'bridge drops a trailing marker-only text block and still posts the real answer',
		trailingMarkerPosted && !messages.some((message) => message.body.includes('[no-reply]')),
		`auto posts=${autoPostMessages}`
	);

	addMessage('michael', 'Seventh question');
	const seventhPrompted = await waitForPrompts(7, 'seventh prompt');
	check('bridge prompts again for the seventh message', seventhPrompted);
	writeAssistantMessage('ai-new-7', [
		{ type: 'text', textType: 'text', content: '[no-reply][no-reply]' }
	]);
	const repeatedNoReply = await waitFor(
		() =>
			stdout.includes(
				'skipped auto-post for freebuff-1 in #general: session message ai-new-7 marked no-reply'
			),
		5000,
		'repeated no-reply marker'
	);
	check(
		'bridge treats a final answer made only of repeated markers as no-reply',
		repeatedNoReply && autoPostMessages === 6,
		`auto posts=${autoPostMessages}`
	);

	const promptBlocksBeforeImmediate = promptBlocks().length;
	const stateData = JSON.parse(readFileSync(herdrState, 'utf8')) as {
		agents: { status?: string }[];
	};
	const stateAgent = stateData.agents[0];
	if (stateAgent) stateAgent.status = 'working';
	writeFileSync(herdrState, JSON.stringify(stateData), { mode: 0o600 });

	addMessage('michael', 'Immediate while working one');
	addMessage('michael', 'Immediate while working two');
	const immediatePrompts = await waitForPrompts(
		promptBlocksBeforeImmediate + 2,
		'immediate prompts while agent is working',
		1500
	);
	const immediateBlocks = promptBlocks().slice(
		promptBlocksBeforeImmediate,
		promptBlocksBeforeImmediate + 2
	);
	check(
		'bridge prompts the agent immediately while it is still working',
		immediatePrompts,
		`${immediateBlocks.length} new prompt block(s)`
	);
	check(
		'bridge sends each incoming message as its own prompt without batching',
		immediateBlocks.length === 2 &&
			immediateBlocks.every((block) => (block.match(/#\d+ \/ @/g) ?? []).length === 1) &&
			immediateBlocks[0]?.includes('Immediate while working one') === true &&
			immediateBlocks[1]?.includes('Immediate while working two') === true &&
			!immediateBlocks.some((block) => block.includes('--wait')),
		immediateBlocks.map((block) => block.split('\n')[0]).join(' | ')
	);

	const blocksBeforeNotices = promptBlocks().length;
	const hermesNotices = [
		'(no reply needed — no action from Hermes on this checkpoint)',
		'[no-reply]',
		'💾 Self-improvement review: Skill test patched',
		'↪ Redirected current run (iteration 4). I will adjust.',
		'Stopped before this turn started. Your message was not processed.',
		'⚡ Interrupting current task (iteration 1). I will respond shortly.',
		'⏩ Steered into current run (iteration 2, running: terminal). Your message arrives after the next tool call.',
		'⏳ Queued for the next turn (iteration 2). I will respond once the current task finishes.',
		'⏳ Subagent working (2 min elapsed) — your message is queued for when it finishes (use /stop to cancel everything).',
		'⏳ Working — 3 min — iteration 9, terminal',
		'⏳ Compressing context (1 min elapsed, iteration 6) — your message is queued for when it finishes (use /stop to cancel everything).',
		'✅ Background task finished — `for u in https://example.org` (20s)',
		'⚠️ Your message was interrupted before processing started (likely by a recent /stop). Please send it again.',
		'⚠️ Hermes already received a different message under this message id, so this version was not saved. Send it again as a new message to continue.'
	];
	const firstNoticeId = nextMessageId;
	for (const notice of hermesNotices) addMessage('hermes', notice);
	await sleep(600);
	check(
		'bridge ignores Hermes gateway notices and does not prompt agents for them',
		promptBlocks().length === blocksBeforeNotices &&
			hermesNotices.every((_, index) =>
				stdout.includes(`ignored message ${firstNoticeId + index} in #general from hermes`)
			),
		`${promptBlocks().length - blocksBeforeNotices} prompt(s) for ${hermesNotices.length} notice(s)`
	);
	addMessage('hermes', 'Verified facts for the runbook: adapter lines 66-74 use a namespaced id.');
	const substantivePrompted = await waitForPrompts(
		blocksBeforeNotices + 1,
		'substantive Hermes prompt',
		3000
	);
	check(
		'bridge still prompts agents for substantive Hermes messages',
		substantivePrompted &&
			(promptBlocks().at(-1)?.includes('Verified facts for the runbook') ?? false),
		promptBlocks().at(-1)?.split('\n')[0] ?? 'no prompt'
	);

	// Regression: a restart during an active turn must not leave the finished
	// answer unposted until some later room message arrives.
	const promptsBeforeRestart = promptBlocks().length;
	const restartMessage = addMessage('michael', 'Question while the bridge restarts');
	const restartPrompted = await waitForPrompts(
		promptsBeforeRestart + 1,
		'prompt for the restart regression message'
	);
	const restartConfirmed = await waitFor(
		() => stdout.includes(`prompt confirmed for ${agentName} with message id ${restartMessage.id}`),
		5000,
		'prompt delivery confirmation before restart'
	);
	let persistedPending: unknown = null;
	try {
		const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
			pendingAutoPosts?: Record<string, unknown>;
		};
		persistedPending = persisted.pendingAutoPosts?.[agentName] ?? null;
	} catch {
		persistedPending = null;
	}
	check(
		'bridge persists the pending auto-post job when the prompt is confirmed',
		restartPrompted &&
			restartConfirmed &&
			persistedPending !== null &&
			typeof persistedPending === 'object' &&
			(persistedPending as { afterMessageId?: unknown }).afterMessageId === restartMessage.id,
		JSON.stringify(persistedPending)
	);

	// Stop the bridge while the turn is still running, write the final answer
	// while it is down, then start it again without sending a new room message.
	await stopBridge(child);
	child = null;
	writeAssistantMessage('ai-restart-answer', [
		{ type: 'text', textType: 'text', content: 'Answer completed while the bridge was down' }
	]);
	const autoPostMessagesBeforeRestart = autoPostMessages;
	const startsBeforeRestart = (stdout.match(/bridge started/g) ?? []).length;
	child = startBridge();
	const restarted = await waitFor(
		() => (stdout.match(/bridge started/g) ?? []).length > startsBeforeRestart,
		10000,
		'bridge restart'
	);
	const resumed = await waitFor(
		() => stdout.includes(`resuming pending auto-post for ${agentName} in #general`),
		5000,
		'pending auto-post resumption on startup'
	);
	const restartAutoPosted = await waitFor(
		() =>
			messages.some(
				(message) =>
					message.author.username === agentName &&
					message.body === 'Answer completed while the bridge was down'
			),
		8000,
		'auto-posted answer after restart during an active turn'
	);
	check(
		'bridge posts the completed answer after a restart during an active turn without a new room message',
		restarted && resumed && restartAutoPosted && autoPostMessages === autoPostMessagesBeforeRestart + 1,
		`restarted=${restarted} resumed=${resumed} posted=${restartAutoPosted} auto posts=${autoPostMessages}`
	);
	const pendingCleared = await waitFor(
		() => persistedPendingJob(agentName) === null,
		3000,
		'pending auto-post job cleared from bridge state after the answer post'
	);
	check(
		'bridge clears the pending auto-post job after posting the answer',
		pendingCleared,
		JSON.stringify(persistedPendingJob(agentName))
	);

	// Regression: message ids reset after a room clear. An old-epoch job that
	// settles after the clear must not delete a new-epoch pending job that has
	// the same roomId and afterMessageId.
	// First clear so the old epoch's message also gets id 1.
	const clearsBeforeFirst = (stdout.match(/room #general cleared/g) ?? []).length;
	room.cleared_at = new Date().toISOString();
	messages.length = 0;
	unreadByAgent.clear();
	nextMessageId = 1;
	const firstClearSeen = await waitFor(
		() => (stdout.match(/room #general cleared/g) ?? []).length > clearsBeforeFirst,
		5000,
		'first room clear before the old epoch'
	);
	const confirmationsForOneBeforeOld = (
		stdout.match(/prompt confirmed for freebuff-1 with message id 1\b/g) ?? []
	).length;
	const oldEpochMessage = addMessage('michael', 'Old epoch question');
	const oldEpochPromptSeen = await waitFor(
		() => promptBlocks().some((block) => block.includes(oldEpochMessage.body)),
		5000,
		'old epoch prompt block'
	);
	if (oldEpochPromptSeen) echoObservedPrompts();
	const oldEpochConfirmed = await waitFor(
		() =>
			(stdout.match(/prompt confirmed for freebuff-1 with message id 1\b/g) ?? []).length >
			confirmationsForOneBeforeOld,
		5000,
		'old epoch prompt confirmation'
	);
	check(
		'old epoch prompt for message id 1 is confirmed before the second room clear',
		firstClearSeen && oldEpochMessage.id === 1 && oldEpochPromptSeen && oldEpochConfirmed
	);

	// Hold the old-epoch job inside its intermediate auto-post HTTP call while
	// the room is cleared and the new epoch's message reuses id 1.
	const heldLock: { release: (() => void) | null } = { release: null };
	heldLockGate = new Promise<void>((resolve) => {
		heldLock.release = resolve;
	});
	heldLockBody = 'Old epoch intermediate';
	const lockCallsBeforeHeld = lockCalls;
	chatMessages.push({
		id: 'ai-old-epoch',
		variant: 'ai',
		content: '',
		isComplete: false,
		blocks: [
			{ type: 'text', textType: 'text', content: 'Old epoch intermediate' },
			{ type: 'tool', content: '' }
		]
	});
	writeFileSync(sessionMessagesFile, JSON.stringify(chatMessages));
	const oldEpochHeld = await waitFor(
		() => lockCalls > lockCallsBeforeHeld,
		5000,
		'old epoch job held in an intermediate post'
	);

	const clearsBeforeSecond = (stdout.match(/room #general cleared/g) ?? []).length;
	const clearTimestamp = new Date().toISOString();
	room.cleared_at = clearTimestamp;
	messages.length = 0;
	unreadByAgent.clear();
	nextMessageId = 1;
	const clearedSeen = await waitFor(
		() => (stdout.match(/room #general cleared/g) ?? []).length > clearsBeforeSecond,
		5000,
		'second room clear handled by the bridge'
	);
	const newEpochPromptsBefore = promptBlocks().length;
	const confirmationsForOneBefore = (
		stdout.match(/prompt confirmed for freebuff-1 with message id 1\b/g) ?? []
	).length;
	const newEpochMessage = addMessage('michael', 'New epoch question');
	const newEpochPromptSeen = await waitFor(
		() =>
			promptBlocks()
				.slice(newEpochPromptsBefore)
				.some((block) => block.includes(newEpochMessage.body)),
		5000,
		'new epoch prompt block'
	);
	if (newEpochPromptSeen) echoObservedPrompts();
	const newEpochConfirmed = await waitFor(
		() =>
			(stdout.match(/prompt confirmed for freebuff-1 with message id 1\b/g) ?? []).length >
			confirmationsForOneBefore,
		5000,
		'new epoch prompt confirmed with reused id 1'
	);
	let newEpochPending: unknown = null;
	try {
		const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
			pendingAutoPosts?: Record<string, unknown>;
		};
		newEpochPending = persisted.pendingAutoPosts?.[agentName] ?? null;
	} catch {
		newEpochPending = null;
	}
	check(
		'new epoch pending job for reused id 1 is stored while the old epoch job is still running',
		oldEpochHeld &&
			clearedSeen &&
			newEpochMessage.id === 1 &&
			newEpochPromptSeen &&
			newEpochConfirmed &&
			newEpochPending !== null &&
			typeof newEpochPending === 'object' &&
			(newEpochPending as { afterMessageId?: unknown }).afterMessageId === 1 &&
			(newEpochPending as { roomClearedAt?: unknown }).roomClearedAt === clearTimestamp,
		JSON.stringify(newEpochPending)
	);

	// Let the old-epoch job finish; it sees the clear and settles true. The
	// newer pending job must stay in state because its roomClearedAt differs.
	heldLock.release?.();
	heldLockBody = null;
	heldLockGate = null;
	const oldEpochSettled = await waitFor(
		() => stdout.includes(`skipped auto-post for ${agentName} in #general: room was cleared`),
		5000,
		'old epoch job settled after room clear'
	);
	const newEpochStillPending = await waitFor(
		() => {
			const pending = persistedPendingJob(agentName);
			return (
				pending !== null &&
				typeof pending === 'object' &&
				(pending as { roomClearedAt?: unknown }).roomClearedAt === clearTimestamp
			);
		},
		3000,
		'new epoch pending job still in state after the old epoch job settles'
	);
	check(
		'old epoch job settling after a clear does not delete the new epoch pending job with the same message id',
		oldEpochSettled && newEpochStillPending,
		JSON.stringify(persistedPendingJob(agentName))
	);

	// Stop the bridge, finish the new-epoch turn while it is down, restart it,
	// and check that the new-epoch answer is posted from the surviving job.
	await stopBridge(child);
	child = null;
	writeAssistantMessage('ai-new-epoch-answer', [
		{ type: 'text', textType: 'text', content: 'New epoch answer after clear' }
	]);
	const startsBeforeClearRestart = (stdout.match(/bridge started/g) ?? []).length;
	child = startBridge();
	const restartedAfterClear = await waitFor(
		() => (stdout.match(/bridge started/g) ?? []).length > startsBeforeClearRestart,
		10000,
		'bridge restart after clear'
	);
	const newEpochPosted = await waitFor(
		() =>
			messages.some(
				(message) =>
					message.author.username === agentName && message.body === 'New epoch answer after clear'
			),
		8000,
		'auto-posted new epoch answer after clear'
	);
	check(
		'bridge still auto-posts the new epoch answer after the old epoch job settles',
		restartedAfterClear && newEpochPosted,
		JSON.stringify(messages.map((message) => message.body))
	);

	const output = `${stdout}\n${stderr}`;
	check(
		'bridge output does not contain token contents',
		!output.includes(agentToken)
	);
} finally {
	if (child) await stopBridge(child);
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('Auto-post check failed.');
	process.exit(1);
}
console.log('All auto-post checks passed.');
