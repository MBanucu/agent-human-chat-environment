#!/usr/bin/env node
// Checks for scripts/browsermcp.ts: wait unit parsing (`wait 20s`, `wait 1500ms`,
// `wait 1m`, bare `wait 20000`), rejection of a bare wait under 1000 ms before
// any SSH call, condition waits passing through unchanged, the echoed wait time,
// and the MCP client name (agent tab group name) from --name, BROWSERMCP_AGENT
// or the agent workspace directory.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const repoDir = join(import.meta.dirname, '..');
const wrapper = join(repoDir, 'scripts', 'browsermcp.ts');
const workDir = mkdtempSync(join(tmpdir(), 'browsermcp-test-'));
const logFile = join(workDir, 'calls.jsonl');
const fakeSsh = join(workDir, 'ssh');

// Fake ssh: answers the MCP handshake, records the `commands` string it receives, prints one success line.
writeFileSync(
	fakeSsh,
	`#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let clientName = null;
rl.on('line', (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.method === 'initialize') {
		clientName = message.params?.clientInfo?.name ?? null;
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } }) + '\\n');
	} else if (message.method === 'tools/call') {
		appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ commands: message.params?.arguments?.commands, clientName }) + '\\n');
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '✓ ok' }] } }) + '\\n');
	}
});
rl.on('close', () => process.exit(0));
`
);
chmodSync(fakeSsh, 0o755);

type RunOptions = { args?: string[]; env?: Record<string, string>; cwd?: string };

function run(
	batch: string,
	options: RunOptions = {}
): { status: number | null; stdout: string; stderr: string; sent: string[]; clientNames: string[] } {
	writeFileSync(logFile, '');
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${workDir}:${process.env.PATH ?? ''}`,
		BROWSERMCP_HOST: 'fake-host',
		FAKE_SSH_LOG: logFile,
		...options.env
	};
	if (options.env?.BROWSERMCP_AGENT === undefined) delete env.BROWSERMCP_AGENT;
	const argv = options.args ? [wrapper, ...options.args, batch] : [wrapper, batch];
	const result = spawnSync(process.execPath, argv, {
		env,
		cwd: options.cwd,
		encoding: 'utf8',
		timeout: 30_000
	});
	const lines = readFileSync(logFile, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { commands: string; clientName: string | null });
	return {
		status: result.status,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
		sent: lines.map((line) => line.commands),
		clientNames: lines.map((line) => line.clientName ?? '')
	};
}

{
	const r = run('goto https://example.com\nwait 20s');
	check('wait 20s is sent as wait 20000', r.status === 0 && r.sent[0] === 'goto https://example.com\nwait 20000', JSON.stringify(r.sent));
	check('wait 20s echoes the real duration', r.stdout.includes('waited 20000 ms (20 s) for "wait 20s"'), r.stdout.trim());
}
{
	const r = run('goto https://example.com\nwait 1500ms');
	check('wait 1500ms is sent as wait 1500', r.status === 0 && r.sent[0]?.endsWith('wait 1500'), JSON.stringify(r.sent));
	check('wait 1500ms echoes the real duration', r.stdout.includes('waited 1500 ms (1.5 s)'), r.stdout.trim());
}
{
	const r = run('wait 1m');
	check('wait 1m is sent as wait 60000', r.status === 0 && r.sent[0] === 'wait 60000', JSON.stringify(r.sent));
	check('wait 1m echoes the real duration', r.stdout.includes('waited 60000 ms (60 s) for "wait 1m"'), r.stdout.trim());
}
{
	const r = run('goto https://example.com\nwait 20000\nwait 1500');
	check('bare waits of 1000 ms or more pass through', r.status === 0 && r.sent[0] === 'goto https://example.com\nwait 20000\nwait 1500', JSON.stringify(r.sent));
	check('bare waits echo their real duration', r.stdout.includes('waited 20000 ms (20 s)') && r.stdout.includes('waited 1500 ms (1.5 s)'), r.stdout.trim());
}
{
	const r = run('goto https://example.com\nwait 20');
	check('bare wait 20 is rejected', r.status === 2, `status ${r.status}`);
	check('rejection names the unit and suggests wait 20s', /wait takes milliseconds/.test(r.stderr) && r.stderr.includes('"wait 20s"'), r.stderr.trim());
	check('rejected batch does not call ssh', r.sent.length === 0, JSON.stringify(r.sent));
}
{
	const r = run('goto https://example.com\nwait 20\nwait 45');
	check('a batch with one bad wait is rejected as a whole', r.status === 2 && r.sent.length === 0, `status ${r.status}, sent ${r.sent.length}`);
}
{
	const r = run('goto https://example.com\nwait --text "Submit Application"\nwait --url https://example.com/apply');
	check(
		'condition waits pass through unchanged',
		r.status === 0 && r.sent[0] === 'goto https://example.com\nwait --text "Submit Application"\nwait --url https://example.com/apply',
		JSON.stringify(r.sent)
	);
	check('condition waits print no fixed-time note', !r.stdout.includes('waited '), r.stdout.trim());
}
{
	const r = run('wait 20s\nwait 300ms');
	check('waits with explicit units under 1000 ms are accepted', r.status === 0 && r.sent[0] === 'wait 20000\nwait 300', JSON.stringify(r.sent));
}

{
	// Run from a directory outside the agents workspace, so no agent name applies.
	const r = run('tab list', { cwd: workDir });
	check('without an agent name the client name keeps the old default', r.status === 0 && r.clientNames[0] === 'agent-human-chat-environment', JSON.stringify(r.clientNames));
	const workspace = join(workDir, 'agent-human-chat-environment-agents', 'freebuff-27', 'wt', 'task');
	mkdirSync(workspace, { recursive: true });
	const nested = run('tab list', { cwd: workspace });
	check('a workspace below the agent directory still names the agent', nested.status === 0 && nested.clientNames[0] === 'freebuff-27', JSON.stringify(nested.clientNames));
}
{
	const r = run('tab list', { args: ['--name', 'freebuff-27'] });
	check('--name sets the MCP client name for the tab group', r.status === 0 && r.clientNames[0] === 'freebuff-27', JSON.stringify(r.clientNames));
	check('--name leaves the browser command unchanged', r.sent[0] === 'tab list', JSON.stringify(r.sent));
}
{
	const r = run('tab list', { env: { BROWSERMCP_AGENT: 'hermes' } });
	check('BROWSERMCP_AGENT sets the MCP client name', r.status === 0 && r.clientNames[0] === 'hermes', JSON.stringify(r.clientNames));
}
{
	const r = run('tab list', { env: { BROWSERMCP_AGENT: 'hermes' }, args: ['--name', 'freebuff-26'] });
	check('--name wins over BROWSERMCP_AGENT', r.status === 0 && r.clientNames[0] === 'freebuff-26', JSON.stringify(r.clientNames));
}
{
	const workspace = join(workDir, 'agent-human-chat-environment-agents', 'freebuff-26');
	mkdirSync(workspace, { recursive: true });
	const r = run('tab list', { cwd: workspace });
	check('the agent workspace directory names the tab group', r.status === 0 && r.clientNames[0] === 'freebuff-26', JSON.stringify(r.clientNames));
}
{
	const r = run('', { args: ['--name'] });
	check('--name without a value is rejected before ssh', r.status === 2 && r.sent.length === 0, `status ${r.status}, sent ${r.sent.length}`);
	check('rejection explains the --name value', r.stderr.includes('--name needs an agent name'), r.stderr.trim());
}

rmSync(workDir, { recursive: true, force: true });
if (failed) {
	console.error('browsermcp test failed.');
	process.exit(1);
}
