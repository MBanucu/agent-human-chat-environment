#!/usr/bin/env node
// Deterministic check for the agent-chat whoami command. Runs the CLI against a
// local HTTP stub with scratch token files and never touches the live service.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliPath = join(scriptDir, 'agent-chat.ts');

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const identities: Record<string, { id: string; username: string; display_name: string; kind: string }> = {
	'token-for-one': { id: 'p1', username: 'freebuff-1', display_name: 'Freebuff 1', kind: 'agent' },
	'token-for-two': { id: 'p2', username: 'freebuff-2', display_name: 'Freebuff 2', kind: 'agent' }
};

const server = createServer((request: IncomingMessage, response: ServerResponse) => {
	const url = new URL(request.url ?? '/', 'http://127.0.0.1');
	if (url.pathname !== '/api/me') {
		response.writeHead(404, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ error: 'not found' }));
		return;
	}
	const header = request.headers.authorization ?? '';
	const token = header.startsWith('Bearer ') ? header.slice(7) : '';
	const participant = identities[token];
	if (!participant) {
		response.writeHead(401, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ error: 'unauthorized' }));
		return;
	}
	response.writeHead(200, { 'content-type': 'application/json' });
	response.end(JSON.stringify({ participant, via: 'bearer_token' }));
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('stub server did not bind');
const base = `http://127.0.0.1:${address.port}`;

const root = mkdtempSync(join(tmpdir(), 'whoami-test-'));
const configDir = join(root, 'config');
mkdirSync(join(configDir, 'agents'), { recursive: true, mode: 0o700 });
writeFileSync(join(configDir, 'agents', 'freebuff-1.token'), 'token-for-one\n', { mode: 0o600 });
writeFileSync(join(configDir, 'agents', 'mislabeled.token'), 'token-for-two\n', { mode: 0o600 });
writeFileSync(join(configDir, 'agents', 'ghost.token'), 'token-unknown\n', { mode: 0o600 });

type RunResult = { status: number | null; stdout: string; stderr: string };
function runWhoami(agent: string): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [cliPath, 'whoami', agent], {
			env: {
				...process.env,
				AGENT_HUMAN_CHAT_ENVIRONMENT_URL: base,
				AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir
			}
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('error', reject);
		child.on('close', (status) => resolve({ status, stdout, stderr }));
	});
}

try {
	const match = await runWhoami('freebuff-1');
	check(
		'whoami prints the token identity when the name matches',
		match.status === 0 && match.stdout.includes('You are @freebuff-1'),
		`exit ${match.status}; ${match.stdout.trim()} ${match.stderr.trim()}`
	);

	const mismatch = await runWhoami('mislabeled');
	check(
		'whoami stops with an identity mismatch when the token belongs to another agent',
		mismatch.status === 1 &&
			mismatch.stderr.includes('identity mismatch: token belongs to @freebuff-2, not @mislabeled'),
		`exit ${mismatch.status}; ${mismatch.stderr.trim()}`
	);
	check('whoami mismatch prints nothing on stdout', mismatch.stdout.trim() === '', mismatch.stdout.trim());

	const unauthorized = await runWhoami('ghost');
	check(
		'whoami fails when the token is not accepted',
		unauthorized.status === 1 && unauthorized.stderr.includes('unauthorized'),
		`exit ${unauthorized.status}; ${unauthorized.stderr.trim()}`
	);
} finally {
	server.close();
	server.closeAllConnections?.();
	rmSync(root, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log('whoami tests passed');
