#!/usr/bin/env node
// End-to-end check: a typed recovery signal rotates one agent, closes only its
// pane, sends a handover, and replays queued room messages exactly once.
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
async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(50);
	}
	console.log(`TIMEOUT ${label}`);
	return false;
}

const root = mkdtempSync(join(tmpdir(), 'bridge-recovery-'));
const configDir = join(root, 'config');
const tokenDir = join(configDir, 'agents');
const stateFile = join(root, 'bridge-state.json');
const recoveryDir = join(root, 'recovery');
const herdrLog = join(root, 'fake-herdr.log');
const herdrControl = join(root, 'fake-herdr-control.json');
const herdrState = join(root, 'fake-herdr-state.json');
const herdrBin = join(root, 'herdr');
const workspaceDir = join(root, 'workspace', agentName);
const projectsDir = join(root, 'projects');

mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
mkdirSync(recoveryDir, { recursive: true, mode: 0o700 });
mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
writeFileSync(join(tokenDir, `${agentName}.token`), `${agentToken}\n`, { mode: 0o600 });
writeFileSync(herdrBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`, { mode: 0o755 });
chmodSync(herdrBin, 0o755);
writeFileSync(herdrControl, '{}', { mode: 0o600 });
writeFileSync(
	herdrState,
	JSON.stringify({
		nextTab: 2,
		nextPane: 2,
		tabs: {
			'tab-1': { username: agentName, paneId: 'pane-1', cwd: workspaceDir, workspaceId: 'wK' }
		},
		agents: [
			{
				name: agentName,
				tabId: 'tab-1',
				paneId: 'pane-1',
				cwd: workspaceDir,
				workspaceId: 'wK',
				model: 'DeepSeek V4.1 Flash'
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
	id: 'room-recovery-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null
};
const messages: StubMessage[] = [];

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
	if (auth !== `Bearer ${agentToken}`) {
		sendJson(response, 401, { error: 'unauthorized' });
		return;
	}
	const url = new URL(request.url ?? '/', 'http://127.0.0.1');
	if (url.pathname === '/api/rooms') {
		sendJson(response, 200, { rooms: [room] });
		return;
	}
	if (url.pathname === '/api/me') {
		sendJson(response, 200, {
			participant: { id: 'agent-1', username: agentName, display_name: 'Freebuff 1', kind: 'agent' }
		});
		return;
	}
	if (url.pathname === `/api/rooms/${room.id}/messages` && request.method === 'GET') {
		const after = Number(url.searchParams.get('after') ?? '0');
		sendJson(response, 200, { messages: messages.filter((message) => message.id > after) });
		return;
	}
	if (url.pathname === `/api/rooms/${room.id}/lock` && request.method === 'POST') {
		await readBody(request);
		sendJson(response, 200, { acquired: true, posted: false, unread: [], lock: null, ttl_seconds: 30 });
		return;
	}
	sendJson(response, 404, { error: 'not_found' });
}

const server = createServer((request, response) => {
	void handleRequest(request, response);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('stub server did not bind');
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
	CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '60000',
	CHAT_BRIDGE_RETRY_BASE_MS: '100',
	CHAT_BRIDGE_RETRY_MAX_MS: '400',
	CHAT_BRIDGE_RECOVERY_DIR: recoveryDir,
	CHAT_BRIDGE_RECOVERY_BACKOFF_BASE_MS: '100',
	CHAT_BRIDGE_RECOVERY_BACKOFF_MAX_MS: '400',
	CHAT_BRIDGE_RECOVERY_WAIT_MS: '1500',
	FREEBUFF_PROJECTS_DIR: projectsDir,
	// Keep recovery model resolution offline and deterministic in the fallback catalog.
	AGENT_HUMAN_CHAT_ENVIRONMENT_FREEBUFF_CREDENTIALS: join(configDir, 'no-credentials.json'),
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

function logLines(): string[] {
	return existsSync(herdrLog) ? readFileSync(herdrLog, 'utf8').split('\n').filter(Boolean) : [];
}
function promptBlocks(): string[] {
	if (!existsSync(herdrLog)) return [];
	return readFileSync(herdrLog, 'utf8')
		.split(/\r?\n(?=agent prompt )/)
		.filter((block) => block.startsWith('agent prompt '));
}
function promptBlocksFor(messageId: number): string[] {
	return promptBlocks().filter((block) => block.includes(`#${messageId} / @`));
}
function readState(): {
	outbox?: Record<string, Record<string, { acceptedAt?: number; probe?: unknown }>>;
	recoveries?: Record<string, unknown>;
} | null {
	try {
		return JSON.parse(readFileSync(stateFile, 'utf8'));
	} catch {
		return null;
	}
}

try {
	child = spawn(process.execPath, [bridgePath], { env: bridgeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
	child.stdout?.on('data', (chunk: Buffer) => { stdout += String(chunk); });
	child.stderr?.on('data', (chunk: Buffer) => { stderr += String(chunk); });
	const started = await waitFor(() => stdout.includes('bridge started'), 10000, 'bridge startup');
	check('bridge starts with recovery enabled', started, started ? '' : stdout || stderr);
	if (!started) throw new Error('bridge did not start');

	const queued: StubMessage = {
		id: 1,
		room_id: room.id,
		body: 'Queued room message for recovery',
		created_at: new Date().toISOString(),
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	};
	messages.push(queued);
	const prompted = await waitFor(() => promptBlocksFor(1).length === 1, 5000, 'initial prompt');
	const accepted = await waitFor(
		() => typeof readState()?.outbox?.[agentName]?.['1']?.acceptedAt === 'number',
		5000,
		'initial prompt persisted'
	);
	const firstAcceptedAt = readState()?.outbox?.[agentName]?.['1']?.acceptedAt ?? 0;
	check('queued message is pending before recovery', prompted && accepted && firstAcceptedAt > 0);
	await sleep(30);

	const signalPath = join(recoveryDir, 'pane-1.json');
	writeFileSync(
		signalPath,
		JSON.stringify({
			version: 1,
			paneId: 'pane-1',
			kind: 'released',
			event: 'released_session',
			sessionId: 'old-session',
			model: 'DeepSeek V4.1 Flash',
			cwd: workspaceDir,
			seq: 2,
			updatedAt: new Date().toISOString()
		}),
		{ mode: 0o600 }
	);
	const recovered = await waitFor(
		() => stdout.includes('recovery complete for freebuff-1 (released)'),
		8000,
		'released recovery'
	);
	check('released signal rotates the agent once', recovered, stdout.slice(-1000));
	const lines = logLines();
	check(
		'only the released pane is closed',
		lines.includes('pane close pane-1') && !lines.includes('pane close pane-2'),
		lines.join(' | ')
	);
	check(
		'fresh tab is created in the preserved herdr workspace and workspace directory',
		lines.some(
			(line) =>
				line ===
				`tab create --workspace wK --cwd ${workspaceDir} --label ${agentName} --no-focus`
		),
		lines.find((line) => line.startsWith('tab create ')) ?? ''
	);
	check(
		'fresh session keeps the agent name and model',
		lines.includes(
			`agent start ${agentName} --kind freebuff --pane pane-2 --timeout 120000 -- --model DeepSeek V4.1 Flash`
		),
		lines.find((line) => line.startsWith('agent start ')) ?? ''
	);
	const handover = promptBlocks().find((block) => block.includes('HANDOVER for @freebuff-1'));
	check(
		'fresh session receives the handover with queued ids',
		!!handover && handover.includes('Automatic recovery: released') && handover.includes('ids: 1'),
		handover?.slice(0, 300) ?? ''
	);
	const replayed = await waitFor(() => promptBlocksFor(1).length >= 2, 5000, 'queued replay');
	await sleep(500);
	check(
		'queued message is replayed exactly once after the handover',
		replayed && promptBlocksFor(1).length === 2,
		`prompt blocks for message 1: ${promptBlocksFor(1).length}`
	);
	const replayedAcceptedAt = readState()?.outbox?.[agentName]?.['1']?.acceptedAt ?? 0;
	check(
		'message stays in the outbox with a fresh acceptedAt until delivery is confirmed',
		replayedAcceptedAt > firstAcceptedAt
	);
	const finalHerdrState = JSON.parse(readFileSync(herdrState, 'utf8')) as {
		agents: Array<{ name: string; paneId: string }>;
	};
	check(
		'fresh agent is the only listed instance and runs on the new pane',
		finalHerdrState.agents.length === 1 &&
			finalHerdrState.agents[0].name === agentName &&
			finalHerdrState.agents[0].paneId === 'pane-2'
	);
	check(
		'success clears the signal file and recovery retry state',
		!existsSync(signalPath) && Object.keys(readState()?.recoveries ?? {}).length === 0
	);
} finally {
	if (child && child.exitCode === null) {
		child.kill('SIGTERM');
		await Promise.race([
			new Promise<void>((resolve) => child?.once('exit', () => resolve())),
			sleep(2000)
		]);
		if (child.exitCode === null) child.kill('SIGKILL');
	}
	server.close();
}

if (failed) {
	console.log('RECOVERY BRIDGE TEST FAILED');
	process.exit(1);
}
console.log('RECOVERY BRIDGE TEST PASSED');
rmSync(root, { recursive: true, force: true });
