#!/usr/bin/env node
// Checks for scripts/browsermcp.ts: wait unit parsing (`wait 20s`, `wait 1500ms`,
// `wait 1m`, bare `wait 20000`), rejection of a bare wait under 1000 ms before
// any SSH call, condition waits passing through unchanged, the echoed wait time,
// the MCP client name (agent tab group name) from --name, BROWSERMCP_AGENT
// or the agent workspace directory, and the one-tab-per-agent rule (a saved tab
// is selected at the start of each call, a dead saved tab is dropped, a second
// `tab new` is refused or explained).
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
// FAKE_SSH_TABS answers `tab list`; FAKE_SSH_MISSING_TAB makes `tab select <id>` fail for that id;
// FAKE_SSH_CLOSE_ERROR makes `tab close` fail the way Browser MCP does for a tab another call opened.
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
		const commands = message.params?.arguments?.commands ?? '';
		appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ commands, clientName }) + '\\n');
		let text = '✓ ok';
		let isError = false;
		const missing = process.env.FAKE_SSH_MISSING_TAB;
		if (missing && commands.startsWith('tab select ' + missing)) {
			text = 'There\\'s no tab ' + missing + '. Run tab list';
			isError = true;
		} else if (commands === 'tab list' && process.env.FAKE_SSH_TABS) {
			text = process.env.FAKE_SSH_TABS;
		} else if (process.env.FAKE_SSH_CLOSE_ERROR && commands.includes('tab close')) {
			text = 'step 1: tab close — Tab 4242 isn\\'t one you opened, so it stays open. Switch away with tab select <id>';
			isError = true;
		}
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) } }) + '\\n');
	}
});
rl.on('close', () => process.exit(0));
`
);
chmodSync(fakeSsh, 0o755);

type RunOptions = { args?: string[]; env?: Record<string, string>; cwd?: string };

let stateDirCounter = 0;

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
		// Each call gets its own tab-id directory unless the test passes one to keep state across calls.
		BROWSERMCP_STATE_DIR: join(workDir, `state-${++stateDirCounter}`),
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

{
	// One tab per agent: the first goto saves the opened tab; the next batch selects it.
	const stateDir = join(workDir, 'state-one-tab');
	const first = run('goto https://example.com', {
		args: ['--name', 'agent-one'],
		env: {
			BROWSERMCP_STATE_DIR: stateDir,
			FAKE_SSH_TABS: '* 4242 "Example" — https://example.com (yours, active)'
		}
	});
	check('a first goto sends the batch unchanged', first.status === 0 && first.sent[0] === 'goto https://example.com', JSON.stringify(first.sent));
	check('after a goto the wrapper reads tab list to remember the tab', first.sent[1] === 'tab list', JSON.stringify(first.sent));
	check(
		'the opened tab id is saved for the agent',
		readFileSync(join(stateDir, 'agent-one.json'), 'utf8').includes('4242'),
		first.stderr.trim()
	);
	const second = run('goto https://example.org', {
		args: ['--name', 'agent-one'],
		env: {
			BROWSERMCP_STATE_DIR: stateDir,
			FAKE_SSH_TABS: '* 4242 "Example" — https://example.org (yours, active)'
		}
	});
	check(
		'a later goto selects the saved tab first',
		second.status === 0 && second.sent[0] === 'tab select 4242\ngoto https://example.org',
		JSON.stringify(second.sent)
	);
	check('the internal tab list is not printed to the caller', !second.stdout.includes('Example'), second.stdout.trim());
	const read = run('get text', {
		args: ['--name', 'agent-one'],
		env: { BROWSERMCP_STATE_DIR: stateDir }
	});
	check('a later read batch also uses the saved tab', read.status === 0 && read.sent[0] === 'tab select 4242\nget text', JSON.stringify(read.sent));
	check('a read batch does not run an extra tab list', read.sent.length === 1, JSON.stringify(read.sent));
}
{
	// A tab closed between calls: the saved id is dropped and the batch runs again without the select.
	const stateDir = join(workDir, 'state-stale-tab');
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, 'agent-stale.json'), '{"tabId":9999}\n');
	const r = run('goto https://example.com', {
		args: ['--name', 'agent-stale'],
		env: {
			BROWSERMCP_STATE_DIR: stateDir,
			FAKE_SSH_MISSING_TAB: '9999',
			FAKE_SSH_TABS: '* 7777 "New" — https://example.com (yours, active)'
		}
	});
	check(
		'a missing saved tab makes the wrapper retry the batch without the select',
		r.status === 0 && r.sent[0] === 'tab select 9999\ngoto https://example.com' && r.sent[1] === 'goto https://example.com',
		JSON.stringify(r.sent)
	);
	check('the retry replaces the dead saved tab', readFileSync(join(stateDir, 'agent-stale.json'), 'utf8').includes('7777'), r.stderr.trim());
}
{
	// "tab new" is refused while the agent's saved tab is still open.
	const stateDir = join(workDir, 'state-tab-new');
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, 'agent-two.json'), '{"tabId":4242}\n');
	const r = run('tab new https://example.com', {
		args: ['--name', 'agent-two'],
		env: { BROWSERMCP_STATE_DIR: stateDir, FAKE_SSH_TABS: '* 4242 "Mine" — https://example.com (yours, active)' }
	});
	check(
		'tab new is refused while the agent tab is open',
		r.status === 1 && r.stderr.includes('would open a second tab'),
		`status ${r.status} ${r.stderr.trim()}`
	);
	check('the refused tab new is not sent to the browser', r.sent.length === 1 && r.sent[0] === 'tab list', JSON.stringify(r.sent));
}
{
	// If the saved tab is gone, "tab new" is allowed again.
	const stateDir = join(workDir, 'state-tab-new-gone');
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, 'agent-three.json'), '{"tabId":4242}\n');
	const r = run('tab new https://example.com', {
		args: ['--name', 'agent-three'],
		env: { BROWSERMCP_STATE_DIR: stateDir, FAKE_SSH_TABS: '* 5555 "New" — https://example.com (yours, active)' }
	});
	check(
		'tab new is allowed when the saved tab is gone',
		r.status === 0 && r.sent.some((line) => line === 'tab new https://example.com'),
		JSON.stringify(r.sent)
	);
}
{
	const r = run('tab new https://a.example\ntab new https://b.example');
	check('a batch with two tab new commands is rejected', r.status === 2 && r.sent.length === 0, `status ${r.status} sent ${r.sent.length}`);
	const m = run('goto https://a.example\ntab new https://b.example');
	check(
		'a batch mixing goto and tab new is rejected',
		m.status === 2 && m.sent.length === 0 && /open only one new tab/.test(m.stderr),
		m.stderr.trim()
	);
}
{
	// Closing a tab opened by an earlier call fails, with a clear note about the ownership rule.
	const stateDir = join(workDir, 'state-close');
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(stateDir, 'agent-four.json'), '{"tabId":4242}\n');
	const r = run('tab close 4242', {
		args: ['--name', 'agent-four'],
		env: { BROWSERMCP_STATE_DIR: stateDir, FAKE_SSH_CLOSE_ERROR: '1' }
	});
	check(
		'a close from a later call exits with the browser error',
		r.status === 1 && r.sent[0] === 'tab select 4242\ntab close 4242',
		JSON.stringify(r.sent)
	);
	check(
		'the close error explains why a later call cannot close the tab',
		r.stderr.includes('opened by an earlier call') && r.stderr.includes('Close it in Chrome'),
		r.stderr.trim()
	);
}

rmSync(workDir, { recursive: true, force: true });
if (failed) {
	console.error('browsermcp test failed.');
	process.exit(1);
}
