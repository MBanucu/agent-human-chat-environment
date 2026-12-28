#!/usr/bin/env node
// Checks for scripts/muse-wake.ts against a local SSE stub and a fake muse-cli:
// first-start baseline, wake-on-all policy, self-skip, per-message queueing,
// reply posting, no-reply suppression, replay, reconnect, clear, shutdown child
// kill and config validation.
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
else if (prompt.includes('slowclear')) await sleep(3000);
else if (prompt.includes('sleepy')) await sleep(600);
const body = prompt.split('\\n')[1] ?? '';
const ids = (prompt.match(/#\\d+/g) ?? []).join(',');
let text;
if (body.includes('noreply')) text = 'NO_REPLY';
else if (body.includes('longreply')) text = 'A'.repeat(8000) + ' ' + 'B'.repeat(5000);
else text = 'reply to ' + ids;
process.stdout.write(JSON.stringify({ reply: { text } }) + '\\n');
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
const postedBodies: string[] = [];
const server = createServer((req, res) => {
	const url = new URL(req.url ?? '/', 'http://127.0.0.1');
	if (url.pathname === '/api/rooms') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ rooms: [{ id: 'r1', slug: 'general' }] }));
		return;
	}
	if (url.pathname === '/api/rooms/r1/messages') {
		res.writeHead(200, { 'content-type': 'application/json' });
		// Emulate the room API: `after=0` is capped at 200 rows, while the recent
		// messages endpoint returns the actual tail. Baseline must use the tail.
		const messages = url.searchParams.has('after')
			? Array.from({ length: 200 }, (_, index) => ({
					id: index + 1,
					body: `capped ${index + 1}`,
					author: { username: 'michael' }
				}))
			: [
					{ id: 10, body: 'history one', author: { username: 'michael' } },
					{ id: 11, body: 'history two', author: { username: 'michael' } }
				];
		res.end(JSON.stringify({ messages }));
		return;
	}
	if (url.pathname === '/api/rooms/r1/lock') {
		if (req.method === 'DELETE') {
			res.writeHead(204);
			res.end();
			return;
		}
		let raw = '';
		req.on('data', (chunk: Buffer) => {
			raw += chunk.toString('utf8');
		});
		req.on('end', () => {
			let text = '';
			try {
				text = (JSON.parse(raw) as { body?: string }).body ?? '';
			} catch {
				// keep empty text for a malformed body
			}
			postedBodies.push(text);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ posted: true, message: { id: 100 + postedBodies.length, body: text } }));
		});
		return;
	}
	if (url.pathname === '/api/rooms/r1/acks') {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ acknowledged: [] }));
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

	check('reply posted to the room under the muse token', await waitFor(() => postedBodies.length === 1, 3000) && postedBodies[0] === 'reply to #12', JSON.stringify(postedBodies));

	// Wake on every message from another author; muse's own messages are skipped.
	writeEvent(messageEvent(13, 'hermes', 'no mention here'));
	writeEvent(messageEvent(14, 'muse', 'my own reply'));
	check('wakes for a message from another agent without a mention', await waitFor(() => cliCalls().length === 2, 3000));
	check('agent prompt has id 13', idsIn(cliCalls()[1]?.prompt ?? '') === '#13', idsIn(cliCalls()[1]?.prompt ?? ''));
	writeEvent(messageEvent(15, 'guest', 'hello all'));
	check('wakes for a human message without a mention', await waitFor(() => cliCalls().length === 3, 3000));
	check('human prompt has id 15', idsIn(cliCalls()[2]?.prompt ?? '') === '#15', idsIn(cliCalls()[2]?.prompt ?? ''));
	check('self message is never sent to muse-cli', !cliCalls().some((call) => idsIn(call.prompt) === '#14'));
	check('prompt carries the full message body', (cliCalls()[2]?.prompt ?? '').includes('hello all'));
	check('prompt asks for one complete reply and forbids post_message', (cliCalls()[2]?.prompt ?? '').includes('one complete final message') && (cliCalls()[2]?.prompt ?? '').includes('do not call post_message'));
	writeEvent(messageEvent(16, 'freebuff-24', 'a message from an agent'));
	check('wakes on a later agent message', await waitFor(() => cliCalls().length === 4, 3000));
	check('later prompt has id 16', idsIn(cliCalls()[3]?.prompt ?? '') === '#16', idsIn(cliCalls()[3]?.prompt ?? ''));
	check('each reply is posted to the room', await waitFor(() => postedBodies.length === 4, 4000), JSON.stringify(postedBodies));

	// Reconnect: replay at or below the cursor is ignored; every queued message runs separately.
	endStream();
	check('reconnects after the stream ends', await waitFor(() => afterValues.length === 2, 5000));
	check('reconnect resumes after cursor 16', afterValues[1] === '16', JSON.stringify(afterValues));
	writeEvent(messageEvent(16, 'freebuff-24', 'a message from an agent'));
	writeEvent(messageEvent(17, 'michael', 'sleepy one'));
	writeEvent(messageEvent(18, 'michael', 'sleepy two'));
	writeEvent(messageEvent(19, 'michael', 'sleepy three'));
	check('every message in a burst gets its own turn', await waitFor(() => cliCalls().length === 7, 6000));
	check(
		'per-message prompts keep ids separate',
		idsIn(cliCalls()[4]?.prompt ?? '') === '#17' && idsIn(cliCalls()[5]?.prompt ?? '') === '#18' && idsIn(cliCalls()[6]?.prompt ?? '') === '#19',
		[4, 5, 6].map((i) => idsIn(cliCalls()[i]?.prompt ?? '')).join('|')
	);
	const calls = cliCalls();
	check(
		'single-flight: each queued turn starts after the previous finishes',
		calls.length >= 7 && [4, 5, 6].every((i) => calls[i] !== undefined && calls[i - 1] !== undefined && calls[i].start >= (calls[i - 1].end ?? Infinity)),
		calls.slice(3).map((call) => `${call.start}-${call.end}`).join(' ')
	);
	check('sleepy replies posted in order', await waitFor(() => postedBodies.length === 7, 4000) && postedBodies.slice(4).join('|') === 'reply to #17|reply to #18|reply to #19', JSON.stringify(postedBodies));

	// Clear resets the cursor and a new message with id 1 wakes.
	endStream();
	check('reconnects again', await waitFor(() => afterValues.length === 3, 5000));
	check('cursor persisted at 19', afterValues[2] === '19', JSON.stringify(afterValues));
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":1}\n\n');
	await sleep(100);
	writeEvent(messageEvent(1, 'michael', 'after clear'));
	check('clear resets the cursor so id 1 wakes', await waitFor(() => cliCalls().length === 8, 3000));
	check('post-clear call has id 1', idsIn(cliCalls()[7]?.prompt ?? '') === '#1', idsIn(cliCalls()[7]?.prompt ?? ''));
	check('post-clear reply posted', await waitFor(() => postedBodies.length === 8, 3000));

	// NO_REPLY suppression: the turn runs but nothing is posted.
	writeEvent(messageEvent(2, 'michael', 'noreply please'));
	check('noreply message still wakes muse', await waitFor(() => cliCalls().length === 9, 3000));
	check('noreply turn finishes', await waitFor(() => cliRecords().filter((record) => record.phase === 'end').length === 9, 3000));
	await sleep(150);
	check(
		'NO_REPLY reply is not posted',
		postedBodies.length === 8 && !postedBodies.some((body) => body.includes('NO_REPLY')),
		JSON.stringify(postedBodies)
	);

	// Long replies are split into chunks of at most 8000 characters and posted in order.
	writeEvent(messageEvent(3, 'michael', 'longreply please'));
	check('longreply message wakes muse', await waitFor(() => cliCalls().length === 10, 3000));
	check(
		'long reply posted in two chunks of at most 8000 chars',
		await waitFor(() => postedBodies.length === 10, 4000) &&
			postedBodies[8] === 'A'.repeat(8000) &&
			postedBodies[9] === 'B'.repeat(5000),
		`${postedBodies[8]?.length}/${postedBodies[9]?.length}`
	);

	// Clear cancels an in-flight Muse turn and drops its reply.
	writeEvent(messageEvent(4, 'michael', 'slowclear task'));
	check(
		'slowclear turn started',
		await waitFor(() => cliRecords().some((record) => record.phase === 'start' && record.args[record.args.length - 1]?.includes('slowclear')), 3000)
	);
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":2}\n\n');
	await sleep(400);
	check(
		'in-flight turn is cancelled on clear',
		!cliRecords().some((record) => record.phase === 'end' && record.args[record.args.length - 1]?.includes('slowclear'))
	);
	check('reply of cleared in-flight turn is not posted', postedBodies.length === 10, JSON.stringify(postedBodies));
	writeEvent(messageEvent(1, 'michael', 'after clear again'));
	check('message after clear wakes muse', await waitFor(() => cliCalls().length === 12, 3000));
	check(
		'post-clear-again reply posted',
		await waitFor(() => postedBodies.length === 11, 3000) && postedBodies[10] === 'reply to #1',
		JSON.stringify(postedBodies.slice(10))
	);

	// Shutdown kills an in-flight muse-cli child.
	endStream();
	check('reconnects before shutdown check', await waitFor(() => afterValues.length === 4, 5000));
	writeEvent(messageEvent(3, 'michael', 'slowsleeper task'));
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
