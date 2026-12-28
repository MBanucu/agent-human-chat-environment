#!/usr/bin/env node
// Deterministic check for the bridge fresh-session reminder.
// Runs chat-bridge.ts against a local HTTP stub, fake herdr and scratch
// Freebuff session logs and transcripts. Uses only temporary files and never
// touches the live service, DB, herdr, tokens or real sessions.
import { spawn, type ChildProcess } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import {
	FRESH_SESSION_COMPACTION_THRESHOLD
} from './context-status.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(scriptDir, 'chat-bridge.ts');
const fakeHerdrPath = join(scriptDir, 'fake-herdr.ts');
const agentName = 'freebuff-1';
const agentToken = 'test-token-freebuff-1';
const threshold = FRESH_SESSION_COMPACTION_THRESHOLD;
const reminderMarker = '[context] Fresh-session reminder:';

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

const root = mkdtempSync(join(tmpdir(), 'bridge-fresh-session-'));
const configDir = join(root, 'config');
const tokenDir = join(configDir, 'agents');
const stateFile = join(root, 'bridge-state.json');
const herdrLog = join(root, 'fake-herdr.log');
const herdrControl = join(root, 'fake-herdr-control.json');
const herdrState = join(root, 'fake-herdr-state.json');
const herdrBin = join(root, 'herdr');
const workspaceRoot = join(root, 'workspace');
const workspaceDir = join(workspaceRoot, agentName);
const projectsDir = join(root, 'projects');
const firstSessionDir = join(projectsDir, agentName, 'chats', 'session-1');
const secondSessionDir = join(projectsDir, agentName, 'chats', 'session-2');

mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
mkdirSync(firstSessionDir, { recursive: true, mode: 0o700 });
mkdirSync(secondSessionDir, { recursive: true, mode: 0o700 });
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

function writeSessionLog(sessionDir: string, compactions: number, tokens: number): void {
	const lines = [
		JSON.stringify({
			level: 'DEBUG',
			timestamp: '2026-12-28T04:00:00.000Z',
			data: { contextTokenCount: tokens }
		})
	];
	for (let index = 0; index < compactions; index += 1) {
		lines.push(
			JSON.stringify({
				level: 'INFO',
				timestamp: `2026-12-28T04:${String(index).padStart(2, '0')}:00.000Z`,
				data: {
					axiomEvent: 'context_compaction_completed',
					compaction_id: `compaction-${index + 1}`
				}
			})
		);
	}
	writeFileSync(join(sessionDir, 'log.jsonl'), `${lines.join('\n')}\n`);
}

type TranscriptEntry = {
	id: string;
	variant: 'user' | 'ai';
	content?: string;
	isComplete?: boolean;
	blocks?: unknown[];
};

function writeTranscript(sessionDir: string, entries: TranscriptEntry[]): void {
	writeFileSync(join(sessionDir, 'chat-messages.json'), JSON.stringify(entries));
}

function completedAnswer(id: string, content: string): TranscriptEntry {
	return {
		id,
		variant: 'ai',
		content: '',
		isComplete: true,
		blocks: [{ type: 'text', textType: 'text', content }]
	};
}

function setSessionTimes(sessionDir: string, iso: string): void {
	const time = new Date(iso);
	for (const file of ['log.jsonl', 'chat-messages.json']) {
		utimesSync(join(sessionDir, file), time, time);
	}
}

writeSessionLog(firstSessionDir, 2, 42000);
const transcript: TranscriptEntry[] = [completedAnswer('ai-1', 'Previous task finished')];
writeTranscript(firstSessionDir, transcript);
setSessionTimes(firstSessionDir, '2026-12-28T04:10:00.000Z');

type StubMessage = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: { id: string; username: string; display_name: string; kind: 'human' | 'agent' };
};

const room = {
	id: 'room-fresh-session-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null,
	forked_message_count: 0
};
const messages: StubMessage[] = [];
let nextMessageId = 1;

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

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	const auth = request.headers.authorization ?? '';
	const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
	if (token !== agentToken) {
		sendJson(response, 401, { error: 'unauthorized' });
		return;
	}
	const url = new URL(request.url ?? '/', 'http://127.0.0.1');
	if (url.pathname === '/api/rooms') {
		sendJson(response, 200, { rooms: [room] });
		return;
	}
	if (url.pathname === `/api/rooms/${room.id}/messages`) {
		const after = Number(url.searchParams.get('after') ?? '0');
		sendJson(response, 200, {
			messages: messages.filter((message) => message.id > after)
		});
		return;
	}
	sendJson(response, 404, { error: 'not_found' });
}

const server = createServer(handleRequest);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('stub server did not bind');
const base = `http://127.0.0.1:${address.port}`;

const bridgeEnv: NodeJS.ProcessEnv = {
	...process.env,
	AGENT_HUMAN_CHAT_ENVIRONMENT_URL: base,
	AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
	AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: workspaceRoot,
	AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: join(root, 'archive'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: join(scriptDir, '..', 'templates', 'agent-workspace'),
	AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: '/tmp/test-chat-repo',
	CHAT_BRIDGE_STATE: stateFile,
	CHAT_BRIDGE_POLL_MS: '100',
	CHAT_BRIDGE_AUTO_POST: '0',
	CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS: '2000',
	CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '60000',
	CHAT_BRIDGE_RETRY_BASE_MS: '100',
	CHAT_BRIDGE_RETRY_MAX_MS: '400',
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

function promptBlocks(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split(/\r?\n(?=agent prompt )/)
		.filter((block) => block.startsWith('agent prompt '));
}

async function promptFor(messageId: number, label: string): Promise<string | null> {
	const prefix = `agent prompt ${agentName} `;
	const ok = await waitFor(
		() => promptBlocks().some((block) => block.includes(`#${messageId} / @michael`)),
		5000,
		label
	);
	if (!ok) return null;
	const block = promptBlocks().find((item) => item.includes(`#${messageId} / @michael`));
	if (!block) return null;
	return block.startsWith(prefix) ? block.slice(prefix.length) : block;
}

try {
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

	const first = addMessage('First task in a session below the threshold');
	const firstPrompt = await promptFor(first.id, 'prompt below the threshold');
	check(
		'a session below the compaction threshold gets no fresh-session reminder',
		firstPrompt !== null &&
			firstPrompt.includes(`You are @${agentName} in this chat room.`) &&
			!firstPrompt.includes(reminderMarker),
		firstPrompt?.slice(-240) ?? 'no prompt'
	);

	writeSessionLog(firstSessionDir, threshold, 48000);
	const second = addMessage('Task in a session at the compaction threshold');
	const secondPrompt = await promptFor(second.id, 'prompt at the threshold');
	check(
		'a session at the threshold gets the reminder at a task boundary',
		secondPrompt !== null &&
			secondPrompt.includes(reminderMarker) &&
			secondPrompt.includes(`${threshold} context compactions`) &&
			secondPrompt.includes(`threshold of ${threshold}`) &&
			secondPrompt.includes('start a fresh session before the next unrelated task') &&
			secondPrompt.includes('close this session and start a fresh one under the same identity') &&
			!secondPrompt.includes('/new'),
		secondPrompt?.slice(-320) ?? 'no prompt'
	);

	transcript.push({
		id: 'ai-working',
		variant: 'ai',
		content: '',
		isComplete: false,
		blocks: [
			{ type: 'text', textType: 'text', content: 'Working on the current task' },
			{ type: 'tool', content: '' }
		]
	});
	writeTranscript(firstSessionDir, transcript);
	const third = addMessage('Follow-up while the turn is still running');
	const thirdPrompt = await promptFor(third.id, 'prompt mid-turn');
	check(
		'a message injected into a running turn gets no reminder',
		thirdPrompt !== null && !thirdPrompt.includes(reminderMarker),
		thirdPrompt?.slice(-240) ?? 'no prompt'
	);

	transcript.push({
		id: 'user-pending',
		variant: 'user',
		content: 'A prompt with no assistant answer yet'
	});
	writeTranscript(firstSessionDir, transcript);
	const fourth = addMessage('Second follow-up while the turn is still running');
	const fourthPrompt = await promptFor(fourth.id, 'prompt during a pending turn');
	check(
		'a prompt without an assistant answer yet gets no reminder',
		fourthPrompt !== null && !fourthPrompt.includes(reminderMarker),
		fourthPrompt?.slice(-240) ?? 'no prompt'
	);

	const working = transcript.find((entry) => entry.id === 'ai-working');
	if (working) working.isComplete = true;
	transcript.push(completedAnswer('ai-2', 'Current task finished'));
	writeTranscript(firstSessionDir, transcript);
	const fifth = addMessage('Next task after the turn finished');
	const fifthPrompt = await promptFor(fifth.id, 'prompt at the next boundary');
	check(
		'the reminder returns once the turn has finished',
		fifthPrompt !== null && fifthPrompt.includes(reminderMarker),
		fifthPrompt?.slice(-240) ?? 'no prompt'
	);
	// Write session-2's log.jsonl now so its mtime is newer than session-1's
	// log.jsonl (last written during the second prompt check). The bridge picks
	// the session with the newest log.jsonl, so this makes it pick session-2.
	writeSessionLog(secondSessionDir, 1, 12000);
	writeTranscript(secondSessionDir, [completedAnswer('ai-fresh', 'Fresh session answer')]);
	setSessionTimes(firstSessionDir, '2026-12-28T04:10:00.000Z');
	setSessionTimes(secondSessionDir, '2026-12-28T05:00:00.000Z');
	const sixth = addMessage('First task after a fresh session');
	const sixthPrompt = await promptFor(sixth.id, 'prompt in the fresh session');
	check(
		'a newer session below the threshold clears the reminder',
		sixthPrompt !== null && !sixthPrompt.includes(reminderMarker),
		sixthPrompt?.slice(-240) ?? 'no prompt'
	);

	check(
		'bridge logs each added reminder with the compaction count',
		stdout.includes(
			`added fresh-session reminder for ${agentName} (${threshold} context compactions)`
		),
		stdout.split('\n').filter((line) => line.includes('fresh-session reminder')).join(' | ')
	);
	check('bridge output does not contain token contents', !`${stdout}\n${stderr}`.includes(agentToken));


} finally {
	if (child) {
		if (child.exitCode === null) {
			child.kill('SIGTERM');
			await Promise.race([
				new Promise<void>((resolve) => child?.once('exit', () => resolve())),
				sleep(2000)
			]);
			if (child.exitCode === null) child.kill('SIGKILL');
		}
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('Fresh-session reminder check failed.');
	process.exit(1);
}
console.log('All fresh-session reminder checks passed.');
