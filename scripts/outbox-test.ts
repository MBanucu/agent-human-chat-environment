#!/usr/bin/env node
// Deterministic check for the chat bridge pending outbox and delivery proof.
// Runs chat-bridge.ts against a local HTTP stub, fake herdr and scratch files.
// Never touches the live service, DB, herdr, real tokens or real sessions.
import { spawn, type ChildProcess } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';
import { episodeIdFor } from './lib/tool-broker.ts';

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

const root = mkdtempSync(join(tmpdir(), 'bridge-outbox-'));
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
const session2Dir = join(projectsDir, agentName, 'chats', 'session-2');
const session2MessagesFile = join(session2Dir, 'chat-messages.json');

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
	id: 'room-outbox-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null
};
const postedMessages: StubMessage[] = [];
const messages: StubMessage[] = [];
let nextMessageId = 1;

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

function addMessage(body: string): StubMessage {
	const message: StubMessage = {
		id: nextMessageId,
		room_id: room.id,
		body,
		created_at: new Date().toISOString(),
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	};
	nextMessageId += 1;
	messages.push(message);
	return message;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
	});
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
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
		const parsed = JSON.parse((await readBody(request)) || '{}') as { body?: unknown };
		const posted: StubMessage = {
			id: nextMessageId,
			room_id: room.id,
			body: typeof parsed.body === 'string' ? parsed.body : '',
			created_at: new Date().toISOString(),
			author: { id: 'agent-1', username: agentName, display_name: 'Freebuff 1', kind: 'agent' }
		};
		nextMessageId += 1;
		postedMessages.push(posted);
		messages.push(posted);
		sendJson(response, 200, {
			acquired: true,
			posted: true,
			duplicate: false,
			message: posted,
			lock: null,
			unread: [],
			ttl_seconds: 30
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
	CHAT_BRIDGE_AUTO_POST: '0',
	CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '800',
	CHAT_BRIDGE_RETRY_BASE_MS: '100',
	CHAT_BRIDGE_RETRY_MAX_MS: '400',
	FREEBUFF_PROJECTS_DIR: projectsDir,
	AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: join(root, 'workspace'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: join(root, 'archive'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: join(scriptDir, '..', 'templates', 'agent-workspace'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: '/tmp/test-chat-repo',
	HERDR_BIN: herdrBin,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG: herdrLog,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL: herdrControl,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE: herdrState
};
delete bridgeEnv.CHAT_BRIDGE_AGENTS;

let child: ChildProcess | null = null;
let stdout = '';
let stderr = '';

function promptBlocks(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split(/\r?\n(?=agent prompt )/)
		.filter((block) => block.startsWith('agent prompt '));
}

function promptBlocksFor(messageId: number): string[] {
	return promptBlocks().filter((block) => block.includes(`#${messageId} / @`));
}

function promptTextFor(messageId: number): string | null {
	const block = promptBlocksFor(messageId).at(-1);
	if (!block) return null;
	const prefix = `agent prompt ${agentName} `;
	return block.startsWith(prefix) ? block.slice(prefix.length) : block;
}

const activeSession: { file: string; messages: unknown[] } = {
	file: sessionMessagesFile,
	messages: chatMessages
};

let userEchoCount = 0;
function echoPromptToTranscript(messageId: number): boolean {
	const text = promptTextFor(messageId);
	if (!text) return false;
	activeSession.messages.push({
		id: `user-${Date.now()}-${userEchoCount}`,
		variant: 'user',
		content: text
	});
	userEchoCount += 1;
	writeFileSync(activeSession.file, JSON.stringify(activeSession.messages));
	return true;
}

function setHerdrAgentStatus(status: string): void {
	const parsed = JSON.parse(readFileSync(herdrState, 'utf8')) as {
		agents: Array<{ status?: string }>;
	};
	if (parsed.agents[0]) parsed.agents[0].status = status;
	writeFileSync(herdrState, JSON.stringify(parsed), { mode: 0o600 });
}

function writeControl(control: Record<string, unknown>): void {
	writeFileSync(herdrControl, JSON.stringify(control), { mode: 0o600 });
}

type OutboxProbe = {
	mode?: string;
	sessionDir?: string | null;
	matchCount?: number;
};

type OutboxEntryShape = {
	attempts?: number;
	acceptedAt?: number;
	lastError?: string;
	probe?: OutboxProbe;
};

type StateShape = {
	cursors?: Record<string, number>;
	outbox?: Record<string, Record<string, OutboxEntryShape>>;
	autoPost?: Record<string, { sessionDir?: string | null; aiMessageIds?: string[] }>;
};
function readState(): StateShape | null {
	try {
		return JSON.parse(readFileSync(stateFile, 'utf8')) as StateShape;
	} catch {
		return null;
	}
}

function readEpisodes(): Array<Record<string, unknown>> {
	const episodeLog = join(root, 'episodes.jsonl');
	if (!existsSync(episodeLog)) return [];
	return readFileSync(episodeLog, 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function outboxEntry(messageId: number): OutboxEntryShape | undefined {
	return readState()?.outbox?.[agentName]?.[String(messageId)];
}

async function startBridge(): Promise<void> {
	stdout = '';
	stderr = '';
	child = spawn(process.execPath, [bridgePath], {
		env: bridgeEnv,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	child.stdout?.on('data', (chunk: Buffer) => {
		stdout += String(chunk);
	});
	child.stderr?.on('data', (chunk: Buffer) => {
		stderr += String(chunk);
	});
	child.on('error', (error) => {
		stderr += `${error.message}\n`;
	});
	const started = await waitFor(
		() => stdout.includes('bridge started'),
		10000,
		'bridge startup'
	);
	check('bridge starts against the local stub and fake herdr', started, started ? '' : stdout || stderr);
	if (!started) throw new Error('bridge did not start');
}

async function stopBridge(): Promise<void> {
	if (!child) return;
	if (child.exitCode === null) {
		child.kill('SIGTERM');
		await Promise.race([
			new Promise<void>((resolve) => child?.once('exit', () => resolve())),
			sleep(2000)
		]);
		if (child.exitCode === null) child.kill('SIGKILL');
	}
	child = null;
}

try {
	await startBridge();

	// 1. An accepted prompt without transcript evidence stays pending, backs off,
	// then is confirmed and removed once the transcript records the user prompt.
	const first = addMessage('Outbox first');
	const firstPrompted = await waitFor(
		() => promptBlocksFor(first.id).length >= 1,
		5000,
		'first prompt'
	);
	check('bridge prompts for the new room message', firstPrompted);
	const firstAccepted = await waitFor(
		() => stdout.includes(`prompt accepted for ${agentName} with message id ${first.id}; awaiting delivery confirmation`),
		3000,
		'first prompt accepted'
	);
	check('bridge keeps an accepted prompt pending until delivery evidence exists', firstAccepted);
	// The turn ends without transcript evidence; the agent is idle again, so the
	// bridge may retry the unconfirmed prompt.
	setHerdrAgentStatus('idle');
	const firstPersisted = await waitFor(
		() => outboxEntry(first.id) !== undefined && readState()?.cursors?.[room.id] === first.id,
		3000,
		'pending outbox entry persisted with cursor advanced'
	);
	const firstEntry = outboxEntry(first.id);
	check(
		'outbox entry is persisted in bridge-state.json after the cursor advanced',
		firstPersisted && typeof firstEntry?.acceptedAt === 'number',
		JSON.stringify({ entry: firstEntry, cursor: readState()?.cursors?.[room.id] })
	);

	const retried = await waitFor(
		() => stdout.includes(`prompt not confirmed for ${agentName} with message id ${first.id}; kept pending and will retry`),
		3000,
		'unconfirmed prompt retry'
	);
	const retryPrompted = await waitFor(
		() => promptBlocksFor(first.id).length >= 2,
		3000,
		'retry prompt after confirmation timeout'
	);
	check(
		'an accepted prompt without evidence is not marked delivered and retries with backoff',
		retried && retryPrompted && outboxEntry(first.id) !== undefined,
		`attempts=${promptBlocksFor(first.id).length}`
	);
	check('bridge echoes the prompt to the transcript', echoPromptToTranscript(first.id));
	const firstConfirmed = await waitFor(
		() =>
			stdout.includes(`prompt confirmed for ${agentName} with message id ${first.id}`) &&
			outboxEntry(first.id) === undefined,
		5000,
		'first prompt confirmed'
	);
	check(
		'prompt is delivered only after the transcript has the user prompt',
		firstConfirmed && readState()?.cursors?.[room.id] === first.id
	);

	// 2. agent_prompt_stalled is not treated as delivered.
	writeControl({ promptStallAgents: [agentName] });
	const stalled = addMessage('Outbox stalled');
	const stalledSeen = await waitFor(
		() => stdout.includes(`prompt stalled for ${agentName} with message id ${stalled.id}; not delivered, kept pending`),
		5000,
		'stalled prompt log'
	);
	check(
		'bridge does not treat agent_prompt_stalled as delivered',
		stalledSeen &&
			!stdout.includes(`prompt accepted for ${agentName} with message id ${stalled.id}`) &&
			outboxEntry(stalled.id) !== undefined &&
			typeof outboxEntry(stalled.id)?.acceptedAt !== 'number',
		JSON.stringify(outboxEntry(stalled.id))
	);
	writeControl({});
	const stalledRetried = await waitFor(
		() => promptBlocksFor(stalled.id).length >= 2,
		5000,
		'stalled prompt retry after control cleared'
	);
	check('a stalled prompt stays pending and retries after backoff', stalledRetried);
	const stalledAccepted = await waitFor(
		() => stdout.includes(`prompt accepted for ${agentName} with message id ${stalled.id}; awaiting delivery confirmation`),
		5000,
		'stalled prompt accepted after retry'
	);
	check('stalled prompt is accepted on a later retry', stalledAccepted);
	echoPromptToTranscript(stalled.id);
	const stalledConfirmed = await waitFor(
		() =>
			stdout.includes(`prompt confirmed for ${agentName} with message id ${stalled.id}`) &&
			outboxEntry(stalled.id) === undefined,
		5000,
		'stalled prompt confirmed'
	);
	check('retried stalled prompt is confirmed after transcript evidence', stalledConfirmed);

	// 3. agent_not_found stays pending instead of being dropped.
	writeControl({ agentNotFoundAgents: [agentName] });
	const notFound = addMessage('Outbox not found');
	const notFoundSeen = await waitFor(
		() => stdout.includes(`prompt failed for ${agentName} with message id ${notFound.id}: agent_not_found; kept pending`),
		5000,
		'agent_not_found pending log'
	);
	check(
		'bridge keeps an agent_not_found message pending rather than dropping it',
		notFoundSeen &&
			outboxEntry(notFound.id) !== undefined &&
			!stdout.includes(`dropped message ${notFound.id}`),
		JSON.stringify(outboxEntry(notFound.id))
	);
	writeControl({});
	const notFoundAccepted = await waitFor(
		() => stdout.includes(`prompt accepted for ${agentName} with message id ${notFound.id}; awaiting delivery confirmation`),
		5000,
		'agent_not_found prompt accepted after retry'
	);
	check('agent_not_found prompt is delivered when the agent returns', notFoundAccepted);
	echoPromptToTranscript(notFound.id);
	const notFoundConfirmed = await waitFor(
		() =>
			stdout.includes(`prompt confirmed for ${agentName} with message id ${notFound.id}`) &&
			outboxEntry(notFound.id) === undefined,
		5000,
		'agent_not_found prompt confirmed'
	);
	check('agent_not_found retry is confirmed after transcript evidence', notFoundConfirmed);

	// 4. A pending accepted entry survives a bridge restart.
	const persisted = addMessage('Outbox restart');
	const persistedPrompted = await waitFor(
		() => promptBlocksFor(persisted.id).length >= 1,
		5000,
		'restart test prompt'
	);
	const persistedAccepted = await waitFor(
		() => stdout.includes(`prompt accepted for ${agentName} with message id ${persisted.id}; awaiting delivery confirmation`),
		3000,
		'restart test prompt accepted'
	);
	const persistedState = outboxEntry(persisted.id);
	check(
		'accepted prompt is in the outbox before the bridge stops',
		persistedPrompted && persistedAccepted && persistedState !== undefined,
		JSON.stringify(persistedState)
	);
	await stopBridge();
	check(
		'outbox entry remains on disk after the bridge stops',
		outboxEntry(persisted.id) !== undefined && readState()?.cursors?.[room.id] === persisted.id
	);
	await startBridge();
	check(
		'bridge loads the pending outbox entry on restart',
		outboxEntry(persisted.id) !== undefined
	);
	check('restart echo written to transcript', echoPromptToTranscript(persisted.id));
	const persistedConfirmed = await waitFor(
		() =>
			stdout.includes(`prompt confirmed for ${agentName} with message id ${persisted.id}`) &&
			outboxEntry(persisted.id) === undefined,
		5000,
		'restarted prompt confirmed'
	);
	check(
		'restarted bridge confirms the persisted prompt after transcript evidence',
		persistedConfirmed
	);

	// 5. A stale transcript header from before a room clear must not confirm a
	// new message with the same id; only a new occurrence or a new session does.
	room.cleared_at = new Date().toISOString();
	messages.length = 0;
	nextMessageId = 1;
	const cleared = addMessage('Outbox cleared reuse');
	const clearedBaselinePrompts = promptBlocksFor(cleared.id).length;
	const clearedPrompted = await waitFor(
		() => promptBlocksFor(cleared.id).length > clearedBaselinePrompts,
		5000,
		'cleared message prompt'
	);
	const clearedAccepted = await waitFor(
		() =>
			outboxEntry(cleared.id) !== undefined &&
			typeof outboxEntry(cleared.id)?.acceptedAt === 'number',
		5000,
		'cleared message accepted'
	);
			const clearedProbe: OutboxProbe | undefined = outboxEntry(cleared.id)?.probe;
	check(
		'cleared-room prompt records a transcript baseline in the persisted probe',
		clearedPrompted &&
			clearedAccepted &&
			clearedProbe?.mode === 'transcript' &&
			clearedProbe.sessionDir === sessionDir &&
			clearedProbe.matchCount === 1,
		JSON.stringify(clearedProbe)
	);
	await sleep(1400);
	check(
		'a stale #1 header in the old transcript does not confirm the reused id',
		outboxEntry(cleared.id) !== undefined && !existsSync(session2MessagesFile),
		JSON.stringify(outboxEntry(cleared.id)?.probe)
	);
	mkdirSync(session2Dir, { recursive: true, mode: 0o700 });
	writeFileSync(session2MessagesFile, JSON.stringify([]));
	activeSession.file = session2MessagesFile;
	activeSession.messages = [];
	const clearedEchoed = echoPromptToTranscript(cleared.id);
	const clearedConfirmed = await waitFor(
		() => clearedEchoed && outboxEntry(cleared.id) === undefined,
		5000,
		'cleared message confirmed in new session'
	);
	check(
		'a new session transcript with the prompt header confirms the reused id',
		clearedConfirmed
	);

	// 6. A queued prompt behind a long turn must not be resent after the
	// confirm timeout while herdr still reports the agent working.
	for (const status of ['working', 'blocked']) {
		setHerdrAgentStatus(status);
		const busyBaselinePrompts = promptBlocksFor(nextMessageId).length;
		const busy = addMessage(`Outbox ${status} agent`);
		const busyPrompted = await waitFor(
			() => promptBlocksFor(busy.id).length > busyBaselinePrompts,
			5000,
			`${status} agent prompt`
		);
		const busyAccepted = await waitFor(
			() =>
				outboxEntry(busy.id) !== undefined &&
				typeof outboxEntry(busy.id)?.acceptedAt === 'number',
			5000,
			`${status} agent accepted`
		);
		await sleep(1600);
		check(
			`a ${status} agent is not sent the prompt twice past the confirm timeout`,
			busyPrompted &&
				busyAccepted &&
				promptBlocksFor(busy.id).length === busyBaselinePrompts + 1 &&
				outboxEntry(busy.id) !== undefined &&
				typeof outboxEntry(busy.id)?.acceptedAt === 'number',
			`prompts=${promptBlocksFor(busy.id).length - busyBaselinePrompts} entry=${JSON.stringify(outboxEntry(busy.id)?.acceptedAt)}`
		);
		echoPromptToTranscript(busy.id);
		const busyConfirmed = await waitFor(
			() => outboxEntry(busy.id) === undefined,
			5000,
			`${status} agent prompt confirmed`
		);
		setHerdrAgentStatus('idle');
		check(
			`queued prompt behind a ${status} agent is confirmed once the transcript has the header`,
			busyConfirmed
		);
	}

	// 6b. An accepted prompt with no transcript match is retried after the
	// confirm timeout when herdr reports the agent as idle or done. herdr uses
	// 'done' for an idle agent, so 'done' must trigger the retry too.
	for (const status of ['idle', 'done']) {
		setHerdrAgentStatus(status);
		const retryBaselinePrompts = promptBlocksFor(nextMessageId).length;
		const retried = addMessage(`Outbox ${status} agent retry`);
		const retriedPrompted = await waitFor(
			() => promptBlocksFor(retried.id).length > retryBaselinePrompts,
			5000,
			`${status} agent first prompt`
		);
		const retriedAccepted = await waitFor(
			() =>
				outboxEntry(retried.id) !== undefined &&
				typeof outboxEntry(retried.id)?.acceptedAt === 'number',
			5000,
			`${status} agent first accept`
		);
		// The fake herdr marks an agent working on prompt; set the reported
		// status back to idle/done, as herdr does when a prompt is accepted but
		// not taken, so the retry gate sees the agent as idle.
		if (retriedAccepted) setHerdrAgentStatus(status);
		const retriedAgain = await waitFor(
			() => promptBlocksFor(retried.id).length > retryBaselinePrompts + 1,
			5000,
			`${status} agent retry prompt`
		);
		check(
			`an agent reported ${status} gets the prompt again after the confirm timeout`,
			retriedPrompted && retriedAccepted && retriedAgain,
			`prompts=${promptBlocksFor(retried.id).length - retryBaselinePrompts}`
		);
		echoPromptToTranscript(retried.id);
		const retriedConfirmed = await waitFor(
			() => outboxEntry(retried.id) === undefined,
			5000,
			`${status} agent retry confirmed`
		);
		setHerdrAgentStatus('idle');
		check(
			`the retried prompt for an agent reported ${status} is confirmed once the transcript has the header`,
			retriedConfirmed
		);
	}

	// 7. Accepted entry confirmed after a restart must still auto-post the reply.
	await stopBridge();
	bridgeEnv.CHAT_BRIDGE_AUTO_POST = '1';
	await startBridge();
	const autoBaselinePrompts = promptBlocksFor(nextMessageId).length;
	const autoPosted = addMessage('Outbox auto post restart');
	const autoPrompted = await waitFor(
		() => promptBlocksFor(autoPosted.id).length > autoBaselinePrompts,
		5000,
		'auto-post restart prompt'
	);
	const autoAccepted = await waitFor(
		() =>
			outboxEntry(autoPosted.id) !== undefined &&
			typeof outboxEntry(autoPosted.id)?.acceptedAt === 'number' &&
			readState()?.autoPost?.[agentName]?.aiMessageIds !== undefined,
		5000,
		'auto-post restart accepted'
	);
	const savedBaseline = readState()?.autoPost?.[agentName];
	check(
		'auto-post baseline is persisted with the accepted outbox entry',
		autoPrompted &&
			autoAccepted &&
			savedBaseline?.sessionDir === session2Dir &&
			Array.isArray(savedBaseline?.aiMessageIds),
		JSON.stringify(savedBaseline)
	);
	await stopBridge();
	echoPromptToTranscript(autoPosted.id);
	const replyId = `ai-restart-${Date.now()}`;
	activeSession.messages.push({
		id: replyId,
		variant: 'ai',
		content: '',
		isComplete: true,
		blocks: [{ type: 'text', textType: 'text', content: 'Auto-posted after restart reply' }]
	});
	writeFileSync(activeSession.file, JSON.stringify(activeSession.messages));
	await startBridge();
	const replyPosted = await waitFor(
		() =>
			postedMessages.some(
				(message) => message.body === 'Auto-posted after restart reply'
			) && outboxEntry(autoPosted.id) === undefined,
		5000,
		'restarted auto-post reply'
	);
	const replyBaselineSaved = await waitFor(
		() => readState()?.autoPost?.[agentName]?.aiMessageIds?.includes(replyId) === true,
		3000,
		'processed reply persisted in auto-post baseline'
	);
	check(
		'accepted entry confirmed after restart auto-posts the reply',
		replyPosted,
		`posted=${JSON.stringify(postedMessages.map((message) => message.body))}`
	);
	check(
		'auto-post baseline persists the processed reply id after posting',
		replyBaselineSaved,
		JSON.stringify(readState()?.autoPost?.[agentName])
	);
	const episodes = readEpisodes();
	const replyMessage = postedMessages.find(
		(message) => message.body === 'Auto-posted after restart reply'
	);
	const episode = episodes.find((entry) => entry.replyMessageId === replyMessage?.id);
	check(
		'shadow episode capture writes one episode line for the posted reply',
		episode !== undefined &&
			episode.shadow === true &&
			episode.id === episodeIdFor(agentName, autoPosted.id) &&
			episode.agent === agentName &&
			episode.roomId === room.id &&
			episode.promptMessageId === autoPosted.id &&
			episode.sessionDir === session2Dir &&
			episode.result === 'unknown' &&
			Array.isArray(episode.memoryIdsUsed) &&
			typeof episode.ts === 'string',
		JSON.stringify(episode)
	);
	// An error turn writes a failure episode with no reply message.
	const errorBaselinePrompts = promptBlocksFor(nextMessageId).length;
	const errorMessage = addMessage('Outbox turn error');
	const errorPrompted = await waitFor(
		() => promptBlocksFor(errorMessage.id).length > errorBaselinePrompts,
		5000,
		'error turn prompt'
	);
	const errorAccepted = await waitFor(
		() =>
			outboxEntry(errorMessage.id) !== undefined &&
			typeof outboxEntry(errorMessage.id)?.acceptedAt === 'number',
		5000,
		'error turn accepted'
	);
	echoPromptToTranscript(errorMessage.id);
	const errorConfirmed = await waitFor(
		() => outboxEntry(errorMessage.id) === undefined,
		5000,
		'error turn prompt confirmed'
	);
	const errorTranscriptId = `ai-error-${Date.now()}`;
	activeSession.messages.push({
		id: errorTranscriptId,
		variant: 'ai',
		content: '',
		isComplete: true,
		userError: true,
		blocks: []
	});
	writeFileSync(activeSession.file, JSON.stringify(activeSession.messages));
	const errorEpisodeFound = await waitFor(
		() =>
			readEpisodes().some(
				(entry) =>
					entry.promptMessageId === errorMessage.id &&
					entry.transcriptMessageId === errorTranscriptId
			),
		5000,
		'failure episode written'
	);
	const failureEpisode = readEpisodes().find(
		(entry) => entry.promptMessageId === errorMessage.id
	);
	check(
				'a turn error writes a failure episode with no reply message',
		errorPrompted &&
		errorAccepted &&
		errorConfirmed &&
		errorEpisodeFound &&
			failureEpisode?.result === 'failure' &&
			failureEpisode?.replyMessageId === null &&
			failureEpisode?.agent === agentName,
		JSON.stringify(failureEpisode)
	);

	const output = `${stdout}\n${stderr}`;
	check('bridge never logs a dropped message for the outbox cases', !output.includes('dropped message '));
	check('bridge output does not contain token contents', !output.includes(agentToken));
} finally {
	await stopBridge();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('Outbox check failed.');
	process.exit(1);
}
console.log('All outbox checks passed.');
