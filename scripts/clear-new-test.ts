#!/usr/bin/env node
// Deterministic check for the chat bridge /new reset on room clear.
// Runs chat-bridge.ts against a local HTTP stub and scripts/fake-herdr.ts.
// Uses only temporary files and never touches the live service, DB, herdr or tokens.
import { spawn, type ChildProcess } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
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
const agentNames = ['freebuff-1', 'freebuff-2', 'freebuff-3'];
const tokens = new Map(agentNames.map((name) => [name, `test-token-${name}`]));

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

const root = mkdtempSync(join(tmpdir(), 'bridge-clear-new-'));
const configDir = join(root, 'config');
const tokenDir = join(configDir, 'agents');
const workspaceRoot = join(root, 'workspaces');
const archiveRoot = join(root, 'archives');
const templatesDir = join(scriptDir, '..', 'templates', 'agent-workspace');
const stateFile = join(root, 'bridge-state.json');
const herdrLog = join(root, 'fake-herdr.log');
const herdrControl = join(root, 'fake-herdr-control.json');
const herdrState = join(root, 'fake-herdr-state.json');
const herdrBin = join(root, 'herdr');

mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
for (const name of agentNames) {
	writeFileSync(join(tokenDir, `${name}.token`), `${tokens.get(name)}\n`, { mode: 0o600 });
	const workspacePath = join(workspaceRoot, name);
	mkdirSync(join(workspacePath, 'nested'), { recursive: true, mode: 0o700 });
	writeFileSync(join(workspacePath, 'work.txt'), `work for ${name}\n`, { mode: 0o600 });
	writeFileSync(join(workspacePath, 'nested', 'notes.md'), 'old notes\n', { mode: 0o600 });
}
writeFileSync(
	herdrBin,
	`#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`,
	{ mode: 0o755 }
);
chmodSync(herdrBin, 0o755);

let clearedAt: string | null = null;
const room = {
	id: 'room-clear-new-test',
	slug: 'general',
	name: 'General',
	archived_at: null as string | null
};
let requestCount = 0;

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	requestCount += 1;
	const auth = request.headers.authorization ?? '';
	const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
	if (![...tokens.values()].includes(token)) {
		sendJson(response, 401, { error: 'unauthorized' });
		return;
	}
	const path = (request.url ?? '/').split('?')[0];
	if (path === '/api/rooms') {
		sendJson(response, 200, { rooms: [{ ...room, cleared_at: clearedAt }] });
		return;
	}
	if (path === `/api/rooms/${room.id}/messages`) {
		sendJson(response, 200, { messages: [] });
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
	AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: workspaceRoot,
	AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: archiveRoot,
	AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: templatesDir,
	AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: '/tmp/test-chat-repo',
	CHAT_BRIDGE_STATE: stateFile,
	CHAT_BRIDGE_POLL_MS: '100',
	CHAT_BRIDGE_RESET_TIMEOUT_MS: '2000',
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

function promptCount(name: string): number {
	return promptLines().filter((line) => line.split(' ')[2] === name).length;
}

function archivedWorkspacePath(name: string): string | null {
	if (!existsSync(archiveRoot)) return null;
	for (const stamp of readdirSync(archiveRoot)) {
		const candidate = join(archiveRoot, stamp, name);
		if (existsSync(join(candidate, 'work.txt'))) return candidate;
	}
	return null;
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

	await sleep(400);
	check(
		'initial baseline sends no /new prompt',
		promptLines().length === 0,
		`${promptLines().length} prompt line(s)`
	);

	const firstClear = '2026-12-24T00:00:00.000Z';
	clearedAt = firstClear;
	const firstReset = await waitFor(
		() => agentNames.every((name) => promptCount(name) >= 1),
		5000,
		'first clear /new prompts'
	);
	await sleep(400);
	const firstLines = promptLines();
	check(
		'changed cleared_at sends exactly one /new prompt to every active roster agent',
		firstReset &&
			agentNames.every((name) => promptCount(name) === 1) &&
			firstLines.every((line) => /^agent prompt [a-z0-9_-]+ \/new$/.test(line)),
		firstLines.join('; ')
	);
	check(
		'clear archives each agent workspace before resetting it',
		agentNames.every((name) => {
			const archived = archivedWorkspacePath(name);
			return (
				archived !== null &&
				readFileSync(join(archived, 'work.txt'), 'utf8') === `work for ${name}\n` &&
				readFileSync(join(archived, 'nested', 'notes.md'), 'utf8') === 'old notes\n' &&
				stdout.includes(`archived workspace for ${name} to ${archived}`)
			);
		})
	);
	check(
		'clear reinstalls clean template workspaces with no old files',
		agentNames.every((name) => {
			const workspacePath = join(workspaceRoot, name);
			const agentsFile = join(workspacePath, 'AGENTS.md');
			const chatSkill = join(
				workspacePath,
				'.agents/skills/agent-human-chat-environment-chat/SKILL.md'
			);
			const memorySkill = join(
				workspacePath,
				'.agents/skills/agent-human-chat-environment-memory/SKILL.md'
			);
			return (
				existsSync(agentsFile) &&
				!existsSync(join(workspacePath, 'work.txt')) &&
				!existsSync(join(workspacePath, 'nested')) &&
				!readFileSync(agentsFile, 'utf8').includes('{{') &&
				readFileSync(agentsFile, 'utf8').includes(`Freebuff ${name.split('-')[1]}`) &&
				readFileSync(agentsFile, 'utf8').includes('Generated file') &&
				readFileSync(agentsFile, 'utf8').includes('not authoritative') &&
				readFileSync(agentsFile, 'utf8').includes('/tmp/test-chat-repo/scripts/agent-chat.ts whoami') &&
				existsSync(chatSkill) &&
				existsSync(memorySkill) &&
				(statSync(workspacePath).mode & 0o777) === 0o700 &&
				stdout.includes(`reinstalled clean workspace for ${name}`)
			);
		})
	);

	writeFileSync(
		herdrControl,
		JSON.stringify({ failPromptAgents: ['freebuff-1'] })
	);
	const secondClear = '2026-12-24T00:00:01.000Z';
	clearedAt = secondClear;
	const secondReset = await waitFor(
		() => agentNames.every((name) => promptCount(name) >= 2),
		5000,
		'second clear /new prompts with one failure'
	);
	await sleep(500);
	const requestsBefore = requestCount;
	const stillPolling = await waitFor(
		() => requestCount > requestsBefore,
		3000,
		'bridge keeps polling after a reset failure'
	);
	check(
		'one failed /new prompt does not stop the other agents',
		secondReset &&
			agentNames.every((name) => promptCount(name) === 2) &&
			stdout.includes('reset prompt failed for freebuff-1'),
		`counts ${agentNames.map((name) => `${name}=${promptCount(name)}`).join(', ')}`
	);
	check(
		'bridge keeps running after a failed /new prompt',
		child.exitCode === null && stillPolling,
		`exitCode=${String(child.exitCode)}`
	);
	const output = `${stdout}\n${stderr}`;
	check(
		'bridge output does not contain token contents',
		[...tokens.values()].every((token) => !output.includes(token))
	);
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
	console.error('Clear /new check failed.');
	process.exit(1);
}
console.log('All clear /new checks passed.');
