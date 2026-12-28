#!/usr/bin/env node
// Deterministic check for batched intermediate auto-posting in chat-bridge.ts.
// Runs the bridge against a local HTTP stub, fake herdr and scratch freebuff
// transcripts. Uses only temporary files and never touches the live service,
// DB, herdr, tokens or real sessions.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(scriptDir, 'chat-bridge.ts');
const fakeHerdrPath = join(scriptDir, 'fake-herdr.ts');
const agentOne = 'freebuff-1';
const agentTwo = 'freebuff-2';
const tokenOne = 'test-token-freebuff-1';
const tokenTwo = 'test-token-freebuff-2';
// Keep these in sync with CHAT_BRIDGE_INTERMEDIATE_BATCH_MS below.
const BATCH_WINDOW_MS = 900;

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

const root = mkdtempSync(join(tmpdir(), 'bridge-intermediate-batch-'));
const configDir = join(root, 'config');
const tokenDir = join(configDir, 'agents');
const stateFile = join(root, 'bridge-state.json');
const herdrLog = join(root, 'fake-herdr.log');
const herdrControl = join(root, 'fake-herdr-control.json');
const herdrState = join(root, 'fake-herdr-state.json');
const herdrBin = join(root, 'herdr');
const workspaceRoot = join(root, 'workspace');
const projectsDir = join(root, 'projects');

mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
writeFileSync(join(tokenDir, `${agentOne}.token`), `${tokenOne}\n`, { mode: 0o600 });
writeFileSync(join(tokenDir, `${agentTwo}.token`), `${tokenTwo}\n`, { mode: 0o600 });
for (const agent of [agentOne, agentTwo]) {
	mkdirSync(join(workspaceRoot, agent), { recursive: true, mode: 0o700 });
}
writeFileSync(
	herdrBin,
	`#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`,
	{ mode: 0o755 }
);
chmodSync(herdrBin, 0o755);
writeFileSync(
	herdrState,
	JSON.stringify({
		nextTab: 3,
		nextPane: 3,
		tabs: {
			'tab-1': { username: agentOne, paneId: 'pane-1', cwd: join(workspaceRoot, agentOne) },
			'tab-2': { username: agentTwo, paneId: 'pane-2', cwd: join(workspaceRoot, agentTwo) }
		},
		agents: [
			{
				name: agentOne,
				tabId: 'tab-1',
				paneId: 'pane-1',
				cwd: join(workspaceRoot, agentOne),
				status: 'idle'
			},
			{
				name: agentTwo,
				tabId: 'tab-2',
				paneId: 'pane-2',
				cwd: join(workspaceRoot, agentTwo),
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
	posted_at_ms: number;
	author: { id: string; username: string; display_name: string; kind: 'human' | 'agent' };
};

const room = {
	id: 'room-intermediate-batch-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null
};
const messages: StubMessage[] = [];
let nextMessageId = 1;
// When set, lock posts whose body includes this marker answer posted:false.
let failLockFor: string | null = null;

type Transcript = { file: string; entries: unknown[] };
const transcripts: Record<string, Transcript> = {};
for (const agent of [agentOne, agentTwo]) {
	const dir = join(projectsDir, agent, 'chats', 'session-1');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, 'chat-messages.json');
	const entries: unknown[] = [
		{
			id: 'ai-old',
			variant: 'ai',
			content: '',
			isComplete: true,
			blocks: [{ type: 'text', textType: 'text', content: 'old answer' }]
		},
		{ id: 'user-old', variant: 'user', content: 'old prompt' }
	];
	writeFileSync(file, JSON.stringify(entries));
	transcripts[agent] = { file, entries };
}

function addMessage(author: 'michael' | typeof agentOne, body: string): StubMessage {
	const authorInfo =
		author === 'michael'
			? { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' as const }
			: { id: 'agent-1', username: agentOne, display_name: 'Freebuff 1', kind: 'agent' as const };
	const message: StubMessage = {
		id: nextMessageId,
		room_id: room.id,
		body,
		created_at: new Date().toISOString(),
		posted_at_ms: Date.now(),
		author: authorInfo
	};
	nextMessageId += 1;
	messages.push(message);
	return message;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	const auth = request.headers.authorization ?? '';
	const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
	if (token !== tokenOne && token !== tokenTwo) {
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
		let raw = '';
		request.on('data', (chunk: Buffer) => {
			raw += chunk.toString('utf8');
		});
		request.on('end', () => {
			const parsed: unknown = JSON.parse(raw || '{}');
			const text =
				parsed && typeof parsed === 'object' && 'body' in parsed ? parsed.body : undefined;
			if (typeof text !== 'string' || !text.trim() || text.length > 8000) {
				sendJson(response, 400, { error: 'body must be 1-8000 characters' });
				return;
			}
			if (token !== tokenOne) {
				sendJson(response, 403, { error: 'forbidden' });
				return;
			}
			if (failLockFor !== null && text.includes(failLockFor)) {
				sendJson(response, 200, {
					acquired: true,
					posted: false,
					duplicate: false,
					message: null,
					lock: {
						room_id: room.id,
						holder: { id: 'agent-1', username: agentOne, display_name: 'Freebuff 1' },
						acquired_at: new Date().toISOString(),
						expires_at: new Date(Date.now() + 10000).toISOString()
					},
					unread: [],
					ttl_seconds: 10
				});
				return;
			}
			const posted = addMessage(agentOne, text);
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
		sendJson(response, 200, { acknowledged: [], count: 0, unread_count: 0 });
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
	CHAT_BRIDGE_AGENTS: `${agentOne},${agentTwo}`,
	CHAT_BRIDGE_STATE: stateFile,
	CHAT_BRIDGE_POLL_MS: '100',
	CHAT_BRIDGE_SESSION_POLL_MS: '100',
	CHAT_BRIDGE_INTERMEDIATE_BATCH_MS: String(BATCH_WINDOW_MS),
	CHAT_BRIDGE_AUTO_POST_TIMEOUT_MS: '4000',
	CHAT_BRIDGE_AUTO_POST_EMPTY_GRACE_MS: '1000',
	CHAT_BRIDGE_RESET_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_RETRY_BASE_MS: '100',
	CHAT_BRIDGE_RETRY_MAX_MS: '500',
	FREEBUFF_PROJECTS_DIR: projectsDir,
	AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: workspaceRoot,
	AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: join(root, 'archive'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: join(scriptDir, '..', 'templates', 'agent-workspace'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: join(root, 'repo'),
	HERDR_BIN: herdrBin,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG: herdrLog,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL: herdrControl,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE: herdrState
};

let child: ChildProcess | null = null;
let stdout = '';
let stderr = '';

function promptBlocks(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split(/\r?\n(?=agent prompt )/)
		.filter((block) => block.startsWith('agent prompt '));
}

const echoedPrompts: Record<string, number> = {};
function echoPrompts(): void {
	const blocks = promptBlocks();
	let changed = false;
	for (const agent of [agentOne, agentTwo]) {
		const prefix = `agent prompt ${agent} `;
		const agentBlocks = blocks.filter((block) => block.startsWith(prefix));
		while ((echoedPrompts[agent] ?? 0) < agentBlocks.length) {
			const index = echoedPrompts[agent] ?? 0;
			const block = agentBlocks[index] ?? '';
			echoedPrompts[agent] = index + 1;
			const text = block.startsWith(prefix) ? block.slice(prefix.length) : block;
			// Reset prompts are not conversation text.
			if (text.trim() === '/new') continue;
			transcripts[agent]?.entries.push({
				id: `user-${agent}-${Date.now()}-${echoedPrompts[agent]}`,
				variant: 'user',
				content: text
			});
			changed = true;
		}
	}
	if (changed) {
		for (const agent of [agentOne, agentTwo]) {
			const transcript = transcripts[agent];
			if (transcript) writeFileSync(transcript.file, JSON.stringify(transcript.entries));
		}
	}
}

function promptsFor(agent: string, messageId: number): string[] {
	return promptBlocks().filter(
		(block) =>
			block.startsWith(`agent prompt ${agent} `) && block.includes(`#${messageId} / @`)
	);
}

async function startTurn(body: string): Promise<number> {
	const message = addMessage('michael', body);
	const prompted = await waitFor(
		() => promptsFor(agentOne, message.id).length > 0,
		5000,
		`prompt for ${agentOne} on message ${message.id}`
	);
	check(`bridge prompts ${agentOne} for "${body}"`, prompted);
	if (prompted) echoPrompts();
	return message.id;
}

function agentOneMessages(): StubMessage[] {
	return messages.filter((message) => message.author.username === agentOne);
}

function queuedBlocks(): number {
	return (stdout.match(/queued intermediate block \S+ for freebuff-1 in #general/g) ?? []).length;
}

function writeAgentOneTranscript(): void {
	writeFileSync(transcripts[agentOne]!.file, JSON.stringify(transcripts[agentOne]!.entries));
}

let turnCounter = 0;
type TurnEntry = { id: string; isComplete: boolean; blocks: unknown[] };
function startAiTurn(blocks: unknown[]): TurnEntry {
	turnCounter += 1;
	const entry: TurnEntry = {
		id: `ai-batch-turn-${turnCounter}`,
		isComplete: false,
		blocks
	};
	transcripts[agentOne]!.entries.push({
		id: entry.id,
		variant: 'ai',
		content: '',
		isComplete: false,
		blocks
	});
	writeAgentOneTranscript();
	return entry;
}

function writeFinal(entry: TurnEntry, finalText: string): void {
	entry.isComplete = true;
	entry.blocks.push({ type: 'text', textType: 'text', content: finalText });
	const stored = transcripts[agentOne]!.entries.find(
		(candidate): candidate is { id: string; isComplete: boolean; blocks: unknown[] } =>
			typeof candidate === 'object' &&
			candidate !== null &&
			'id' in candidate &&
			candidate.id === entry.id
	);
	if (stored) stored.isComplete = true;
	writeAgentOneTranscript();
}

function isoStamps(text: string): number {
	return (text.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g) ?? []).length;
}

// The bridge writes bridge-state.json in scheduleAutoPost's finally block, so
// callers must poll this after a job settles instead of reading it once.
function persistedPendingJob(): unknown {
	try {
		const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
			pendingAutoPosts?: Record<string, unknown>;
		};
		return persisted.pendingAutoPosts?.[agentOne] ?? null;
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

	// 1. Several blocks inside one window become one labelled, routed message.
	await startTurn('Turn 1: batch window');
	const queuedBefore1 = queuedBlocks();
	const before1 = agentOneMessages().length;
	const turn1 = startAiTurn([
		{ type: 'text', textType: 'reasoning', content: 'hidden reasoning block' },
		{ type: 'text', textType: 'text', content: 'first routine step' },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'text', content: 'second routine step' },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'reasoning', content: 'more hidden reasoning' }
	]);
	const queued1 = await waitFor(
		() => queuedBlocks() >= queuedBefore1 + 2,
		3000,
		'two blocks queued in turn 1'
	);
	await sleep(BATCH_WINDOW_MS / 2 - 50);
	check(
		'blocks wait for the batch window before the intermediate message posts',
		queued1 && agentOneMessages().length === before1,
		`posted=${agentOneMessages().length - before1} before ${BATCH_WINDOW_MS}ms`
	);
	const batch1Posted = await waitFor(
		() => agentOneMessages().length >= before1 + 1,
		4000,
		'batched intermediate message for turn 1'
	);
	const batch1 = agentOneMessages()[before1];
	const body1 = batch1?.body ?? '';
	check(
		'several blocks in one window become one labelled intermediate message in order with timestamps',
		queued1 &&
			batch1Posted &&
			agentOneMessages().length === before1 + 1 &&
			body1.includes('[intermediate progress update — 2 blocks]') &&
			body1.indexOf('first routine step') !== -1 &&
			body1.indexOf('first routine step') < body1.indexOf('second routine step') &&
			isoStamps(body1) >= 2 &&
			!body1.includes('hidden reasoning'),
		body1.slice(0, 180).replace(/\n/g, '\\n')
	);

	const routedToTwo = await waitFor(
		() =>
			promptsFor(agentTwo, batch1?.id ?? 0).length > 0,
		3000,
		'batch routed to the other agent'
	);
	echoPrompts();
	const routedConfirmed = await waitFor(
		() => stdout.includes(`prompt confirmed for ${agentTwo} with message id ${batch1?.id}`),
		3000,
		'batch prompt confirmed for the other agent'
	);
	await sleep(300);
	const routedPrompts = promptsFor(agentTwo, batch1?.id ?? 0);
	const routedBlock = routedPrompts[0] ?? '';
	check(
		'one batched message is routed as one prompt to another agent',
		routedToTwo &&
			routedConfirmed &&
			routedPrompts.length === 1 &&
			routedBlock.includes('first routine step') &&
			routedBlock.includes('second routine step'),
		`prompts=${routedPrompts.length}`
	);

	writeFinal(turn1, 'Final after batch window');
	const final1Posted = await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after batch window'),
		3000,
		'final answer after batch window'
	);
	const messages1 = agentOneMessages();
	check(
		'final answer follows the batched intermediate message',
		final1Posted &&
			messages1.length === before1 + 2 &&
			messages1[before1 + 1]?.body === 'Final after batch window',
		JSON.stringify(messages1.map((message) => message.body.slice(0, 40)))
	);

	// 2. The timer starts at the first queued block and is not extended by newer blocks.
	await startTurn('Turn 2: timer start');
	const queuedBefore2 = queuedBlocks();
	const before2 = agentOneMessages().length;
	const turn2 = startAiTurn([
		{ type: 'text', textType: 'text', content: 'alpha step' },
		{ type: 'tool', content: '' }
	]);
	await waitFor(() => queuedBlocks() >= queuedBefore2 + 1, 3000, 'alpha step queued');
	const alphaQueuedAt = Date.now();
	await sleep(450);
	turn2.blocks.push(
		{ type: 'text', textType: 'text', content: 'beta step' },
		{ type: 'tool', content: '' }
	);
	writeAgentOneTranscript();
	await waitFor(() => queuedBlocks() >= queuedBefore2 + 2, 3000, 'beta step queued');
	const betaQueuedAt = Date.now();
	const batch2Posted = await waitFor(
		() => agentOneMessages().length >= before2 + 1,
		4000,
		'batch with alpha and beta posted'
	);
	const batch2At = Date.now();
	const batch2 = agentOneMessages()[before2];
	const body2 = batch2?.body ?? '';
	const fromAlpha = batch2At - alphaQueuedAt;
	const fromBeta = batch2At - betaQueuedAt;
	check(
		'the batch timer is not postponed by new blocks and keeps block order',
		batch2Posted &&
			body2.includes('[intermediate progress update — 2 blocks]') &&
			body2.indexOf('alpha step') !== -1 &&
			body2.indexOf('alpha step') < body2.indexOf('beta step') &&
			fromAlpha >= 650 &&
			fromBeta <= 700,
		`fromAlpha=${fromAlpha}ms fromBeta=${fromBeta}ms`
	);
	writeFinal(turn2, 'Final after timer turn');
	await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after timer turn'),
		3000,
		'final answer after timer turn'
	);

	// 3a. An explicit @mention flushes the pending batch immediately.
	await startTurn('Turn 3a: mention');
	const queuedBefore3a = queuedBlocks();
	const before3a = agentOneMessages().length;
	const mentionWrittenAt = Date.now();
	const turn3a = startAiTurn([
		{ type: 'text', textType: 'text', content: 'Routine work before the mention' },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'text', content: 'Please review the plan, @hermes' },
		{ type: 'tool', content: '' }
	]);
	const mentionPosted = await waitFor(
		() => agentOneMessages().length >= before3a + 1,
		3000,
		'mentioned batch posted without waiting'
	);
	const mentionMessage = agentOneMessages()[before3a];
	const mentionBody = mentionMessage?.body ?? '';
	check(
		'an explicit @mention flushes the batch immediately in order',
		mentionPosted &&
			queuedBlocks() >= queuedBefore3a + 2 &&
			(mentionMessage?.posted_at_ms ?? 0) - mentionWrittenAt < 800 &&
			mentionBody.includes('[intermediate progress update — 2 blocks]') &&
			mentionBody.indexOf('Routine work before the mention') <
				mentionBody.indexOf('Please review the plan, @hermes'),
		`posted after ${(mentionMessage?.posted_at_ms ?? 0) - mentionWrittenAt}ms`
	);
	writeFinal(turn3a, 'Final after mention turn');
	await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after mention turn'),
		3000,
		'final answer after mention turn'
	);

	// 3b. An error, blocker or risky step flushes the pending batch immediately.
	await startTurn('Turn 3b: error blocker');
	const queuedBefore3b = queuedBlocks();
	const before3b = agentOneMessages().length;
	const errorWrittenAt = Date.now();
	const turn3b = startAiTurn([
		{ type: 'text', textType: 'text', content: 'Running the checks now' },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'text', content: 'Error: tests failed and the merge is blocked' },
		{ type: 'tool', content: '' }
	]);
	const errorPosted = await waitFor(
		() => agentOneMessages().length >= before3b + 1,
		3000,
		'error batch posted without waiting'
	);
	const errorMessage = agentOneMessages()[before3b];
	const errorBody = errorMessage?.body ?? '';
	check(
		'an error or blocker flushes the batch immediately in order',
		errorPosted &&
			queuedBlocks() >= queuedBefore3b + 2 &&
			(errorMessage?.posted_at_ms ?? 0) - errorWrittenAt < 800 &&
			errorBody.includes('[intermediate progress update — 2 blocks]') &&
			errorBody.indexOf('Running the checks now') <
				errorBody.indexOf('Error: tests failed and the merge is blocked'),
		`posted after ${(errorMessage?.posted_at_ms ?? 0) - errorWrittenAt}ms`
	);
	writeFinal(turn3b, 'Final after error turn');
	await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after error turn'),
		3000,
		'final answer after error turn'
	);

	// 4. Growing past the room limit flushes the current batch early; each
	// posted body stays under 8,000 characters and block order is kept.
	await startTurn('Turn 4: size cap early flush');
	const before4 = agentOneMessages().length;
	const blockA = `BLOCK-A-START ${'a'.repeat(2980)} BLOCK-A-END`;
	const blockB = `BLOCK-B-START ${'b'.repeat(2980)} BLOCK-B-END`;
	const blockC = `BLOCK-C-START ${'c'.repeat(2980)} BLOCK-C-END`;
	const sizeCapWrittenAt = Date.now();
	const turn4 = startAiTurn([
		{ type: 'text', textType: 'text', content: blockA },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'text', content: blockB },
		{ type: 'tool', content: '' },
		{ type: 'text', textType: 'text', content: blockC },
		{ type: 'tool', content: '' }
	]);
	const earlyPosted = await waitFor(
		() => agentOneMessages().length >= before4 + 1,
		4000,
		'early flush before the room limit'
	);
	const earlyMessage = agentOneMessages()[before4];
	const earlyBody = earlyMessage?.body ?? '';
	check(
		'adding a block past the room limit flushes the earlier blocks early without splitting them across the overflow',
		earlyPosted &&
			earlyMessage !== undefined &&
			earlyMessage.posted_at_ms - sizeCapWrittenAt < 800 &&
			earlyMessage.body.length <= 8000 &&
			earlyBody.includes('BLOCK-A-START') &&
			earlyBody.includes('BLOCK-A-END') &&
			earlyBody.includes('BLOCK-B-START') &&
			earlyBody.includes('BLOCK-B-END') &&
			!earlyBody.includes('BLOCK-C-START'),
		`len=${earlyBody.length} after ${(earlyMessage?.posted_at_ms ?? 0) - sizeCapWrittenAt}ms`
	);
	const remainderPosted = await waitFor(
		() => agentOneMessages().length >= before4 + 2,
		4000,
		'remaining block flushed after the timer'
	);
	const remainderMessage = agentOneMessages()[before4 + 1];
	const remainderBody = remainderMessage?.body ?? '';
	check(
		'the block that did not fit posts separately and in order under the room limit',
		remainderPosted &&
			remainderMessage !== undefined &&
			remainderMessage.id > (earlyMessage?.id ?? 0) &&
			remainderMessage.body.length <= 8000 &&
			remainderBody.includes('BLOCK-C-START') &&
			remainderBody.includes('BLOCK-C-END'),
		`len=${remainderBody.length}`
	);
	writeFinal(turn4, 'Final after size cap turn');
	await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after size cap turn'),
		3000,
		'final answer after size cap turn'
	);

	// 5. A single oversized block is split into ordered chunks below the room limit.
	await startTurn('Turn 5: oversized block');
	const before5 = agentOneMessages().length;
	const bigBlock = `BIG-START ${'x'.repeat(9000)} BIG-END`;
	const turn5 = startAiTurn([
		{ type: 'text', textType: 'text', content: bigBlock },
		{ type: 'tool', content: '' }
	]);
	const bigPosted = await waitFor(
		() => agentOneMessages().length >= before5 + 2,
		5000,
		'oversized block split into chunks'
	);
	const bigMessages = agentOneMessages().slice(before5);
	check(
		'an oversized single block is split into ordered chunks of at most 8,000 characters',
		bigPosted &&
			bigMessages.length === 2 &&
			bigMessages.every((message) => message.body.length <= 8000) &&
			bigMessages[0]!.body.includes('BIG-START') &&
			!bigMessages[0]!.body.includes('BIG-END') &&
			bigMessages[1]!.body.includes('BIG-END') &&
			bigMessages[1]!.id > bigMessages[0]!.id,
		JSON.stringify(bigMessages.map((message) => message.body.length))
	);
	writeFinal(turn5, 'Final after big block turn');
	const final5Posted = await waitFor(
		() => agentOneMessages().some((message) => message.body === 'Final after big block turn'),
		3000,
		'final answer after big block turn'
	);
	const afterFinal5 = agentOneMessages();
	check(
		'final answer posts after the split chunks',
		final5Posted && afterFinal5.at(-1)?.body === 'Final after big block turn',
		JSON.stringify(afterFinal5.map((message) => message.body.slice(0, 24)))
	);

	// 6. The final answer flushes pending progress immediately instead of
	// waiting for the batch window.
	await startTurn('Turn 6: final flush');
	const queuedBefore6 = queuedBlocks();
	const before6 = agentOneMessages().length;
	const turn6 = startAiTurn([
		{ type: 'text', textType: 'text', content: 'Step before the final answer' },
		{ type: 'tool', content: '' }
	]);
	await waitFor(() => queuedBlocks() >= queuedBefore6 + 1, 3000, 'turn 6 block queued');
	const finalWrittenAt = Date.now();
	writeFinal(turn6, 'Final right after queued progress');
	const finalFlushed = await waitFor(
		() => agentOneMessages().length >= before6 + 2,
		3000,
		'final flush posted both progress and answer'
	);
	const flushMessages = agentOneMessages().slice(before6);
	const progressMessage = flushMessages[0];
	const answerMessage = flushMessages[1];
	check(
		'final answer flushes pending progress first and without waiting for the batch window',
		finalFlushed &&
			flushMessages.length === 2 &&
			progressMessage?.body.includes('Step before the final answer') === true &&
			answerMessage?.body === 'Final right after queued progress' &&
			answerMessage.id > (progressMessage?.id ?? 0) &&
			(progressMessage?.posted_at_ms ?? 0) - finalWrittenAt < 600 &&
			(answerMessage?.posted_at_ms ?? 0) - finalWrittenAt < 700,
		`progress after ${(progressMessage?.posted_at_ms ?? 0) - finalWrittenAt}ms, answer after ${(answerMessage?.posted_at_ms ?? 0) - finalWrittenAt}ms`
	);

	// 7. A failed final-answer flush keeps the job pending instead of
	// silently dropping the pending progress and posting the answer anyway.
	const failMarker = 'PROGRESS-FLUSH-MUST-RETRY';
	const failTurnMessageId = await startTurn('Turn 7: failed final flush stays pending');
	const queuedBeforeFail = queuedBlocks();
	const beforeFail = agentOneMessages().length;
	failLockFor = failMarker;
	const turnFail = startAiTurn([
		{ type: 'text', textType: 'text', content: `${failMarker} before the final answer` },
		{ type: 'tool', content: '' }
	]);
	await waitFor(() => queuedBlocks() >= queuedBeforeFail + 1, 3000, 'turn 7 block queued');
	writeFinal(turnFail, 'Final answer after failed flush');
	const keptPending = await waitFor(
		() =>
			stdout.includes(
				`kept auto-post job pending for ${agentOne} in #general: final-answer flush failed`
			),
		3000,
		'final-answer flush failure kept the job pending'
	);
	const pendingKept = await waitFor(
		() => {
			const pending = persistedPendingJob();
			return (
				pending !== null &&
				typeof pending === 'object' &&
				(pending as { afterMessageId?: unknown }).afterMessageId === failTurnMessageId
			);
		},
		3000,
		'pending job persisted in bridge state after failed final flush'
	);
	await sleep(300);
	check(
		'a failed final-answer flush is logged and keeps the job pending without posting the answer early',
		keptPending &&
			pendingKept &&
			agentOneMessages().length === beforeFail &&
			!messages.some(
				(message) => message.body === 'Final answer after failed flush'
			) &&
			persistedPendingJob() !== null,
		`posted=${agentOneMessages().length - beforeFail} pending=${JSON.stringify(persistedPendingJob())}`
	);

	// Resume the bridge with the lock working again: the preserved progress
	// must flush before the final answer and the pending job then clears.
	failLockFor = null;
	const startsBeforeRetry = (stdout.match(/bridge started/g) ?? []).length;
	await stopBridge(child);
	child = null;
	child = startBridge();
	const restartedForRetry = await waitFor(
		() => (stdout.match(/bridge started/g) ?? []).length > startsBeforeRetry,
		10000,
		'bridge restart after failed final flush'
	);
	const resumedForRetry = await waitFor(
		() =>
			stdout.includes(
				`resuming pending auto-post for ${agentOne} in #general after message ${failTurnMessageId}`
			),
		5000,
		'pending job resumed after restart'
	);
	const retried = await waitFor(
		() => agentOneMessages().length >= beforeFail + 2,
		5000,
		'resumed job posted preserved progress and final answer'
	);
	const retryMessages = agentOneMessages().slice(beforeFail);
	const retryProgress = retryMessages[0];
	const retryFinal = retryMessages[1];
	check(
		'a restart resumes the kept job and flushes the preserved progress before the final answer',
		restartedForRetry &&
			resumedForRetry &&
			retried &&
			retryMessages.length === 2 &&
			retryProgress?.body.includes(failMarker) === true &&
			!retryProgress.body.includes('Final answer after failed flush') &&
			retryFinal?.body === 'Final answer after failed flush' &&
			retryFinal.id > (retryProgress?.id ?? 0),
		JSON.stringify(retryMessages.map((message) => message.body.slice(0, 40)))
	);
	const pendingCleared = await waitFor(
		() => persistedPendingJob() === null,
		3000,
		'pending job cleared from bridge state after the resumed flush and answer'
	);
	check(
		'the pending job clears after the resumed flush and final answer post',
		retried && pendingCleared,
		JSON.stringify(persistedPendingJob())
	);

	// 8. A room clear drops a pending batch instead of posting stale progress.
	await startTurn('Turn 8: room clear');
	const queuedBefore7 = queuedBlocks();
	startAiTurn([
		{ type: 'text', textType: 'text', content: 'Stale progress that must not be posted' },
		{ type: 'tool', content: '' }
	]);
	await waitFor(() => queuedBlocks() >= queuedBefore7 + 1, 3000, 'turn 7 block queued');
	room.cleared_at = new Date().toISOString();
	messages.length = 0;
	nextMessageId = 1;
	const dropped = await waitFor(
		() =>
			stdout.includes(
				`dropped 1 pending intermediate block(s) for ${agentOne} in #general: room was cleared`
			),
		3000,
		'pending batch dropped on room clear'
	);
	await sleep(BATCH_WINDOW_MS + 300);
	check(
		'a room clear drops the pending batch and posts no stale progress',
		dropped &&
			!messages.some((message) => message.body.includes('Stale progress that must not be posted')),
		JSON.stringify(messages.map((message) => message.body.slice(0, 40)))
	);

	const output = `${stdout}\n${stderr}`;
	check(
		'bridge output does not contain token contents',
		!output.includes(tokenOne) && !output.includes(tokenTwo)
	);
} finally {
	if (child) await stopBridge(child);
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('Intermediate batch check failed.');
	process.exit(1);
}
console.log('All intermediate batch checks passed.');
