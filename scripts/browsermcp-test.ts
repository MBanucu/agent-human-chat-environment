#!/usr/bin/env node
// Checks for scripts/browsermcp.ts: wait unit parsing (`wait 20s`, `wait 1500ms`,
// `wait 1m`, bare `wait 20000`), rejection of a bare wait under 1000 ms before
// any SSH call, condition waits passing through unchanged, and the echoed wait time.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
rl.on('line', (line) => {
	let message;
	try { message = JSON.parse(line); } catch { return; }
	if (message.method === 'initialize') {
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '0' } } }) + '\\n');
	} else if (message.method === 'tools/call') {
		appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ commands: message.params?.arguments?.commands }) + '\\n');
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '✓ ok' }] } }) + '\\n');
	}
});
rl.on('close', () => process.exit(0));
`
);
chmodSync(fakeSsh, 0o755);

function run(batch: string): { status: number | null; stdout: string; stderr: string; sent: string[] } {
	writeFileSync(logFile, '');
	const result = spawnSync(process.execPath, [wrapper, batch], {
		env: {
			...process.env,
			PATH: `${workDir}:${process.env.PATH ?? ''}`,
			BROWSERMCP_HOST: 'fake-host',
			FAKE_SSH_LOG: logFile
		},
		encoding: 'utf8',
		timeout: 30_000
	});
	const sent = readFileSync(logFile, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { commands: string }).commands);
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', sent };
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

rmSync(workDir, { recursive: true, force: true });
if (failed) {
	console.error('browsermcp test failed.');
	process.exit(1);
}
