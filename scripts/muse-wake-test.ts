#!/usr/bin/env node
// Checks for scripts/muse-wake.ts against a local SSE stub and a fake muse-cli:
// first-start baseline, wake-on-all policy, self-skip, debounce, single-flight, replay,
// reconnect, clear, shutdown child kill and config validation.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const repoDir = join(import.meta.dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'muse-wake-test-'));
const tokenFile = join(workDir, 'muse.token');
const stateFile = join(workDir, 'state.json');
const cliLog = join(workDir, 'cli.jsonl');
const fakeCli = join(workDir, 'fake-muse-cli');
writeFileSync(tokenFile, 'test-token\n');

writeFileSync(
	fakeCli,
	`#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const prompt = args[args.length - 1] ?? '';
const log = (o) => appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(o) + '\\n');
log({ phase: 'start', t: Date.now(), args });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (prompt.includes('slowsleeper')) await sleep(15000);
else if (prompt.includes('sleepy')) await sleep(600);
log({ phase: 'end', t: Date.now(), args });
`
);
chmodSync(fakeCli, 0o755);

type CliRecord = { phase: 'start' | 'end'; t: number; args: string[] };
function cliRecords(): CliRecord[] {
	try {
		return readFileSync(cliLog, 'utf8')
			.trim()
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as CliRecord);
	} catch {
		return [];
	}
}
function cliCalls(): { args: string[]; prompt: string; start: number; end: number | null }[] {
	const starts = cliRecords().filter((record) => record.phase === 'start');
	const ends = cliRecords().filter((record) => record.phase === 'end');
	return starts.map((record, index) => ({
		args: record.args,
		prompt: record.args[record.args.length - 1] ?? '',
		start: record.t,
		end: ends[index]?.t ?? null
	}));
}
function idsIn(prompt: string): string {
	return (prompt.match(/#\d+/g) ?? []).join(',');
}

const messageEvent = (id: number, username: string, body: string): string =>
	`id: ${id}\nevent: message\ndata: ${JSON.stringify({ id, body, author: { username } })}\n\n`;

let currentStream: ServerResponse | null = null;
function writeEvent(text: string): void {
	currentStream?.write(text);
}
function endStream(): void {
	currentStream?.end();
}
const afterValues: string[] = [];
const server = createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://127.0.0.1');
	if (url.pathname === '/api/rooms') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ rooms: [{ id: 'r1', slug: 'general' }] }));
		return;
	}
	if (url.pathname === '/api/rooms/r1/messages') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(
			JSON.stringify({
				messages: [
					{ id: 10, body: 'history one', author: { username: 'michael' } },
					{ id: 11, body: 'history two', author: { username: 'michael' } }
				]
			})
		);
		return;
	}
	if (url.pathname === '/api/rooms/r1/events') {
		afterValues.push(url.searchParams.get('after') ?? '');
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
		res.write('event: ready\ndata: {}\n\n');
		currentStream = res;
		res.on('close', () => {
			if (currentStream === res) currentStream = null;
		});
		return;
	}
	res.writeHead(404);
	res.end('{}');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await sleep(25);
	}
	return condition();
}

const baseEnv: NodeJS.ProcessEnv = {
	...process.env,
	AGENT_HUMAN_CHAT_ENVIRONMENT_URL: `http://127.0.0.1:${port}`,
	MUSE_WAKE_TOKEN_FILE: tokenFile,
	MUSE_WAKE_STATE: stateFile,
	MUSE_WAKE_DEBOUNCE_MS: '150',
	MUSE_WAKE_WAIT: '1',
	MUSE_WAKE_THREAD: 'thread-1',
	MUSE_CLI: fakeCli,
	FAKE_CLI_LOG: cliLog
};

let wakeOut = '';
let wake: ChildProcess | null = null;
function startWake(extraEnv: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawn(process.execPath, [join(repoDir, 'scripts', 'muse-wake.ts')], {
		env: { ...baseEnv, ...extraEnv },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	child.stdout?.on('data', (chunk: Buffer) => {
		wakeOut += chunk.toString('utf8');
	});
	child.stderr?.on('data', (chunk: Buffer) => {
		wakeOut += chunk.toString('utf8');
	});
	return child;
}

try {
	// Config validation.
	let result = spawnSync(process.execPath, [join(repoDir, 'scripts', 'muse-wake.ts')], {
		env: { ...baseEnv, MUSE_WAKE_THREAD: '' },
		encoding: 'utf8'
	});
	check(
		'missing MUSE_WAKE_THREAD exits 1',
		result.status === 1 && (result.stdout + result.stderr).includes('MUSE_WAKE_THREAD')
	);
	result = spawnSync(process.execPath, [join(repoDir, 'scripts', 'muse-wake.ts')], {
		env: { ...baseEnv, MUSE_WAKE_WAIT: '0' },
		encoding: 'utf8'
	});
	check(
		'MUSE_WAKE_WAIT 0 exits 1',
		result.status === 1 && (result.stdout + result.stderr).includes('MUSE_WAKE_WAIT')
	);

	// First start: baseline at latest history id, no wake for old history.
	wake = startWake();
	check('connects to the event stream', await waitFor(() => currentStream !== null, 5000));
	check('first start baselines at latest history id 11', afterValues[0] === '11', JSON.stringify(afterValues));
	writeEvent(messageEvent(11, 'michael', 'history two'));
	writeEvent(messageEvent(12, 'michael', 'new hello'));
	check('wakes on a new message from michael', await waitFor(() => cliCalls().length === 1, 3000));
	check(
		'prompt has the new id and not the replayed baseline',
		idsIn(cliCalls()[0]?.prompt ?? '') === '#12',
		idsIn(cliCalls()[0]?.prompt ?? '')
	);
	const firstArgs = cliCalls()[0]?.args ?? [];
	check(
		'muse-cli gets send --thread <id> --wait <n> <prompt>',
		JSON.stringify(firstArgs.slice(0, 5)) === JSON.stringify(['send', '--thread', 'thread-1', '--wait', '1']) &&
			firstArgs.length === 6,
		JSON.stringify(firstArgs.slice(0, 5))
	);

	// Wake on every message from another author; muse's own messages are skipped.
	writeEvent(messageEvent(13, 'hermes', 'no mention here'));
	writeEvent(messageEvent(14, 'muse', 'my own reply'));
	writeEvent(messageEvent(15, 'guest', 'hello all'));
	check(
		'wakes for every other author (human or agent) and skips muse itself',
		await waitFor(() => cliCalls().length === 2, 3000) && idsIn(cliCalls()[1]?.prompt ?? '') === '#13,#15',
		idsIn(cliCalls()[1]?.prompt ?? '')
	);
	writeEvent(messageEvent(16, 'freebuff-24', 'a message from an agent'));
	check('wakes on a message from an agent without a mention', await waitFor(() => cliCalls().length === 3, 3000));
	check('agent prompt has id 16', idsIn(cliCalls()[2]?.prompt ?? '') === '#16', idsIn(cliCalls()[2]?.prompt ?? ''));

	// Reconnect: replay at or below the cursor is ignored, new burst coalesces and serialises.
	endStream();
	check('reconnects after the stream ends', await waitFor(() => afterValues.length === 2, 5000));
	check('reconnect resumes after cursor 16', afterValues[1] === '16', JSON.stringify(afterValues));
	writeEvent(messageEvent(16, 'freebuff-24', 'hey @MUSE please look'));
	writeEvent(messageEvent(17, 'michael', 'sleepy one'));
	await sleep(80);
	writeEvent(messageEvent(18, 'michael', 'sleepy two'));
	check(
		'burst of qualifying messages is coalesced into one call',
		await waitFor(() => cliCalls().length === 4, 3000) && idsIn(cliCalls()[3]?.prompt ?? '') === '#17,#18',
		idsIn(cliCalls()[3]?.prompt ?? '')
	);
	writeEvent(messageEvent(19, 'michael', 'sleepy three'));
	check('second batch is queued while a turn is in flight', await waitFor(() => cliCalls().length === 5, 4000));
	const calls = cliCalls();
	check(
		'single-flight: queued call starts after the first finishes',
		calls.length >= 5 && calls[3] !== undefined && calls[4] !== undefined && calls[3].end !== null && calls[4].start >= (calls[3].end ?? Infinity),
		`end3=${calls[3]?.end} start4=${calls[4]?.start}`
	);
	check('queued call has id 19', idsIn(cliCalls()[4]?.prompt ?? '') === '#19', idsIn(cliCalls()[4]?.prompt ?? ''));

	// Clear resets the cursor and a new message with id 1 wakes.
	endStream();
	check('reconnects again', await waitFor(() => afterValues.length === 3, 5000));
	check('cursor persisted at 19', afterValues[2] === '19', JSON.stringify(afterValues));
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":1}\n\n');
	await sleep(100);
	writeEvent(messageEvent(1, 'michael', 'after clear'));
	check('clear resets the cursor so id 1 wakes', await waitFor(() => cliCalls().length === 6, 3000));
	check('post-clear call has id 1', idsIn(cliCalls()[5]?.prompt ?? '') === '#1', idsIn(cliCalls()[5]?.prompt ?? ''));

	// Shutdown kills an in-flight muse-cli child.
	endStream();
	check('reconnects before shutdown check', await waitFor(() => afterValues.length === 4, 5000));
	writeEvent(messageEvent(2, 'michael', 'slowsleeper task'));
	check(
		'slow muse-cli turn started',
		await waitFor(() => cliRecords().some((record) => record.phase === 'start' && record.args[record.args.length - 1]?.includes('slowsleeper')), 3000)
	);
	const stopAt = Date.now();
	wake.kill('SIGTERM');
	const exited = await waitFor(() => wake !== null && wake.exitCode !== null, 2000);
	const stopMs = Date.now() - stopAt;
	check('SIGTERM exits quickly while muse-cli is running', exited && stopMs < 1500, `${stopMs}ms`);
	check(
		'in-flight muse-cli child was terminated',
		!cliRecords().some((record) => record.phase === 'end' && record.args[record.args.length - 1]?.includes('slowsleeper'))
	);

	if (failed) {
		console.error('Muse wake check failed.');
		if (wakeOut) console.error(wakeOut.slice(-2000));
		process.exit(1);
	}
	console.log('All muse wake checks passed.');
} finally {
	try {
		wake?.kill('SIGKILL');
	} catch {
		// already gone
	}
	server.close();
	rmSync(workDir, { recursive: true, force: true });
}
