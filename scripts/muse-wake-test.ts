#!/usr/bin/env node
// Checks for scripts/muse-wake.ts against a local SSE stub and a fake muse-cli:
// first-start baseline, wake-on-all policy, self-skip, realtime steering sends,
// history-watched reply posting (including replies no wake send produced),
// no-reply suppression, replay, reconnect, clear, shutdown and config
// validation.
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
const historyFile = join(workDir, 'history.json');
writeFileSync(historyFile, JSON.stringify([{ seq: 1, role: 'assistant', message_id: 'old-1', text: 'old reply before baseline' }]));
const fakeCli = join(workDir, 'fake-muse-cli');
writeFileSync(tokenFile, 'test-token\n');

writeFileSync(
	fakeCli,
	`#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const log = (o) => appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(o) + '\\n');
if (args[0] === 'history') {
	const rows = JSON.parse(readFileSync(process.env.FAKE_HISTORY, 'utf8'));
	if (args.includes('--raw')) {
		let mutated = false;
		const chatEvents = rows.map((row) => {
			let text = row.text;
			let updatedAt = row.updated_at_ms ?? row.seq * 1000;
			if (typeof row.full_text === 'string') {
				if ((row.prefix_reads ?? 0) > 0) {
					row.prefix_reads -= 1;
					mutated = true;
				} else {
					text = row.full_text;
					updatedAt = row.full_updated_at_ms ?? updatedAt + 1;
				}
			}
			return {
				seq: row.seq,
				event_name: row.event_name ?? 'message.' + row.role,
				payload: {
					role: row.role,
					...(row.kind ? { kind: row.kind } : {}),
					message_id: row.message_id,
					status: row.status === undefined ? 'completed' : row.status,
					display_text_ready: row.ready ?? true,
					display_text: text,
					display_text_updated_at_ms: updatedAt,
					content: text
				}
			};
		});
		if (mutated) writeFileSync(process.env.FAKE_HISTORY, JSON.stringify(rows));
		process.stdout.write(JSON.stringify({ chat_events: chatEvents }));
	} else {
		process.stdout.write(JSON.stringify(rows));
	}
	process.exit(0);
}
const prompt = args[args.length - 1] ?? '';
log({ phase: 'start', t: Date.now(), args });
const body = prompt.split('\\n')[1] ?? '';
const ids = (prompt.match(/#\\d+/g) ?? []).join(',');
let text;
if (body.includes('noreply')) text = 'NO_REPLY';
else if (body.includes('longreply')) text = 'A'.repeat(8000) + ' ' + 'B'.repeat(5000);
else text = 'reply to ' + ids;
	const isNokill = body.trim() === 'nokill task';
	const delay = isNokill ? 5000 : body.includes('slowsleeper') ? 15000 : body.includes('slowclear') ? 3000 : body.includes('sleepy') ? 600 : 50;
// The reply lands in history later, after send has already returned, like a
// real turn that keeps running (and can be steered) after the flush wait.
if (!isNokill) {
	process.stdout.write(JSON.stringify({ reply: { text: '' } }) + '\\n');
	const appender = spawn(process.execPath, ['-e', \`
	const fs = require('node:fs');
	setTimeout(() => {
		const file = process.env.FAKE_HISTORY;
		const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
		const seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({ seq, role: 'assistant', message_id: 'fake-' + seq, text: process.env.FAKE_REPLY_TEXT });
		fs.writeFileSync(file, JSON.stringify(rows));
	}, Number(process.env.FAKE_REPLY_DELAY));
\`], { detached: true, stdio: 'ignore', env: { ...process.env, FAKE_REPLY_TEXT: text, FAKE_REPLY_DELAY: String(delay) } });
	appender.unref();
	log({ phase: 'end', t: Date.now(), args });
} else {
	// nokill: block without writing stdout or spawning an appender.
	// runCli resolves only when the child is killed, so sendsSinceReply
	// stays 0 and clear kills an in-flight child with no late reply.
	await new Promise((r) => setTimeout(r, delay));
}
`
);
chmodSync(fakeCli, 0o755);

type CliRecord = { phase: 'start' | 'end'; t: number; args: string[] };
type HistoryRow = {
	seq: number;
	role: string;
	message_id: string;
	text: string;
	event_name?: string;
	kind?: string;
	status?: string | null;
	ready?: boolean;
	updated_at_ms?: number;
	full_text?: string;
	full_updated_at_ms?: number;
	prefix_reads?: number;
};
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
	CHAT_AGENT_STATE: join(workDir, 'agent-state.json'),
	MUSE_WAKE_WAIT: '1',
	MUSE_WAKE_THREAD: 'thread-1',
	MUSE_CLI: fakeCli,
	FAKE_CLI_LOG: cliLog,
	FAKE_HISTORY: historyFile,
	MUSE_WAKE_POLL_MS: '100',
	MUSE_WAKE_STABLE_MS: '150'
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
	check('pre-baseline assistant history is not posted', !postedBodies.includes('old reply before baseline'));

	// A Muse message no wake send produced (background handoff turn) is still
	// delivered from history, except NO_REPLY.
	{
		const rows = JSON.parse(readFileSync(historyFile, 'utf8')) as { seq: number; role: string; message_id: string; text: string }[];
		const seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({ seq, role: 'assistant', message_id: `orphan-${seq}`, text: 'handoff reply with no wake send' });
		writeFileSync(historyFile, JSON.stringify(rows));
	}
	check('handoff reply is posted from history', await waitFor(() => postedBodies.length === 2, 3000) && postedBodies[1] === 'handoff reply with no wake send', JSON.stringify(postedBodies));

	// A streaming row must wait for raw payload status=completed even when its
	// text is unchanged for longer than the old stability window. The fake
	// history also serves the old simplified shape, so the old watcher would
	// post the partial text here.
	{
		const rows = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		const seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({
			seq,
			role: 'assistant',
			message_id: `paused-${seq}`,
			text: 'Excellent. Please',
			status: 'streaming',
			ready: false
		});
		writeFileSync(historyFile, JSON.stringify(rows));
		await sleep(350);
		check('paused streaming text is not posted before completion', postedBodies.length === 2, JSON.stringify(postedBodies));
		const updated = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		updated[updated.length - 1].text =
			'Excellent. Please start implementation now in parallel with the complete reply.';
		updated[updated.length - 1].status = 'completed';
		updated[updated.length - 1].ready = true;
		writeFileSync(historyFile, JSON.stringify(updated));
	}
	check(
		'paused stream posts once at completion with the full text',
		await waitFor(() => postedBodies.length === 3, 3000) &&
			postedBodies[2] === 'Excellent. Please start implementation now in parallel with the complete reply.',
		JSON.stringify(postedBodies)
	);

	// A still-streaming assistant message must not be posted as a fragment:
	// history first shows a partial text, then the completed NO_REPLY.
	{
		const rows = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		const seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({
			seq,
			role: 'assistant',
			message_id: `partial-${seq}`,
			text: 'NO_RE',
			status: 'streaming',
			ready: false
		});
		writeFileSync(historyFile, JSON.stringify(rows));
		await sleep(120);
		const updated = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		updated[updated.length - 1].text = 'NO_REPLY';
		updated[updated.length - 1].status = 'completed';
		updated[updated.length - 1].ready = true;
		writeFileSync(historyFile, JSON.stringify(updated));
	}
	await sleep(600);
	check('streaming fragment is not posted and completed NO_REPLY is suppressed', postedBodies.length === 3, JSON.stringify(postedBodies));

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
	check('each reply is posted to the room', await waitFor(() => postedBodies.length === 6, 4000), JSON.stringify(postedBodies));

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
		'steering: burst sends go out immediately, not after previous replies',
		calls.length >= 7 && calls[5] !== undefined && calls[4] !== undefined && calls[5].start - calls[4].start < 550,
		calls.slice(4, 7).map((call) => `${call.start}`).join(' ')
	);
	check('sleepy replies posted in order', await waitFor(() => postedBodies.length === 9, 4000) && postedBodies.slice(6).join('|') === 'reply to #17|reply to #18|reply to #19', JSON.stringify(postedBodies));

	// Clear resets the cursor and a new message with id 1 wakes.
	endStream();
	check('reconnects again', await waitFor(() => afterValues.length === 3, 5000));
	check('cursor persisted at 19', afterValues[2] === '19', JSON.stringify(afterValues));
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":1}\n\n');
	await sleep(100);
	writeEvent(messageEvent(1, 'michael', 'after clear'));
	check('clear resets the cursor so id 1 wakes', await waitFor(() => cliCalls().length === 8, 3000));
	check('post-clear call has id 1', idsIn(cliCalls()[7]?.prompt ?? '') === '#1', idsIn(cliCalls()[7]?.prompt ?? ''));
	check('post-clear reply posted', await waitFor(() => postedBodies.length === 10, 3000));

	// NO_REPLY suppression: the turn runs but nothing is posted.
	writeEvent(messageEvent(2, 'michael', 'noreply please'));
	check('noreply message still wakes muse', await waitFor(() => cliCalls().length === 9, 3000));
	check('noreply turn finishes', await waitFor(() => cliRecords().filter((record) => record.phase === 'end').length === 9, 3000));
	await sleep(400);
	check(
		'NO_REPLY reply is not posted',
		postedBodies.length === 10 && !postedBodies.some((body) => body.includes('NO_REPLY')),
		JSON.stringify(postedBodies)
	);

	// Long replies are split into chunks of at most 8000 characters and posted in order.
	writeEvent(messageEvent(3, 'michael', 'longreply please'));
	check('longreply message wakes muse', await waitFor(() => cliCalls().length === 10, 3000));
	check(
		'long reply posted in two chunks of at most 8000 chars',
		await waitFor(() => postedBodies.length === 12, 4000) &&
			postedBodies[10] === 'A'.repeat(8000) &&
			postedBodies[11] === 'B'.repeat(5000),
		`${postedBodies[10]?.length}/${postedBodies[11]?.length}`
	);

	// Clear cancels an in-flight Muse turn and drops its reply.
	writeEvent(messageEvent(4, 'michael', 'slowclear task'));
	check(
		'slowclear turn started',
		await waitFor(() => cliRecords().some((record) => record.phase === 'start' && record.args[record.args.length - 1]?.includes('slowclear')), 3000)
	);
	// Wait for the send to complete (muse woke log) before clearing so
	// sendsSinceReply > 0 and suppression is armed. The detached appender
	// still writes the late reply, which the watcher must then suppress.
	await waitFor(() => wakeOut.includes('muse woke for message #4'), 5000);
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":2}\n\n');
	// The slowclear reply lands in history about 3s after its send; the watcher
	// must suppress it instead of posting it into the cleared room.
	await sleep(3600);
	check('reply of cleared in-flight turn is not posted', postedBodies.length === 12, JSON.stringify(postedBodies));
	writeEvent(messageEvent(1, 'michael', 'after clear again'));
	check('message after clear wakes muse', await waitFor(() => cliCalls().length === 12, 3000));
	check('post-clear-again reply posted',
		await waitFor(() => postedBodies.length === 13, 3000) && postedBodies[12] === 'reply to #1',
		JSON.stringify(postedBodies.slice(12))
	);

	// Regression: a child killed on clear with no detached appender must not
	// leave suppressNextReply armed, and the next turn's reply must post.
	// The fake CLI logs start then blocks without writing stdout or spawning
	// an appender, so runCli stays unresolved (sendsSinceReply === 0) until
	// clear kills the child. On the old condition (sendsInFlight > 0) clear
	// would arm suppression and the new reply would be swallowed, so this
	// test fails on the old code.
	writeEvent(messageEvent(5, 'michael', 'nokill task'));
	check(
		'nokill turn started',
		await waitFor(() => cliRecords().some((record) => record.phase === 'start' && record.args[record.args.length - 1]?.includes('nokill')), 3000)
	);
	// Write clear while the child is still in-flight (runCli not resolved,
	// sendsSinceReply still 0). clear kills the child; runCli resolves with
	// code === null, sendPrompt logs "room cleared; message #5 not sent"
	// (the generation check stops the retry), no suppression is armed, and
	// the next message's reply posts.
	writeEvent('id: 0\nevent: clear\ndata: {"archive_id":2}\n\n');
	// Wait for the killed child to exit (runCli resolves with code === null)
	// so the reply watcher has run and the generation check has fired.
	await waitFor(() => wakeOut.includes('muse-cli send for message #5 exited null'), 8000);
	check(
		'killed in-flight turn: no reply for killed message',
		postedBodies.length === 13,
		JSON.stringify(postedBodies)
	);
	writeEvent(messageEvent(1, 'michael', 'after nokill clear'));
	check('message after nokill clear wakes muse', await waitFor(() => cliCalls().length === 14, 3000));
	check(
		'post-nokill-clear reply posted',
		await waitFor(() => postedBodies.length === 14, 3000) && postedBodies[13] === 'reply to #1',
		JSON.stringify(postedBodies.slice(13))
	);

	// Regression: a completed row can still expose a 10-character streaming
	// prefix on its first raw-history read before the full text lands at the
	// same seq. The watcher must not post the prefix; it waits for two reads
	// that agree on the full text and updated timestamp.
	{
		const rows = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		const seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({
			seq,
			role: 'assistant',
			message_id: `prefix-${seq}`,
			text: 'Michael, I',
			status: 'completed',
			ready: true,
			updated_at_ms: 1_700_000_000_000,
			full_text: 'I checked the housing records, and the full reply lands at the same sequence.',
			full_updated_at_ms: 1_700_000_000_500,
			prefix_reads: 1
		});
		writeFileSync(historyFile, JSON.stringify(rows));
	}
	check(
		'completed 10-char prefix is held and the full text at the same seq is posted',
		await waitFor(() => postedBodies.length === 15, 3000) &&
			postedBodies[14] === 'I checked the housing records, and the full reply lands at the same sequence.' &&
			!postedBodies.includes('Michael, I'),
		JSON.stringify(postedBodies.slice(13))
	);
	await sleep(300);
	check(
		'prefix regression posts exactly one message',
		postedBodies.length === 15,
		JSON.stringify(postedBodies.slice(13))
	);

	// Regression: a phase 2 presentation card (browser-task card) is projected
	// with role assistant but no completed status and a delta.* event name.
	// The watcher must ignore it instead of blocking every later reply.
	{
		const rows = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
		let seq = rows.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
		rows.push({
			seq: seq++,
			role: 'assistant',
			event_name: 'delta.presentation',
			kind: 'browser_task',
			message_id: 'browser-task:tombstone:card:1',
			text: 'Inspect Muse bridge delivery',
			status: null,
			ready: true,
			updated_at_ms: 1_700_000_001_000
		});
		rows.push({
			seq,
			role: 'assistant',
			message_id: `after-card-${seq}`,
			text: 'reply after presentation card',
			status: 'completed',
			ready: true,
			updated_at_ms: 1_700_000_001_500
		});
		writeFileSync(historyFile, JSON.stringify(rows));
	}
	check(
		'presentation card does not block later completed assistant messages',
		await waitFor(() => postedBodies.length === 16, 3000) &&
			postedBodies[15] === 'reply after presentation card',
		JSON.stringify(postedBodies.slice(13))
	);

	// Shutdown exits promptly even while a Muse turn is still running.
	endStream();
	check('reconnects before shutdown check', await waitFor(() => afterValues.length === 4, 5000));
	writeEvent(messageEvent(3, 'michael', 'slowsleeper task'));
	check(
		'slow muse-cli turn started',
		await waitFor(() => cliRecords().some((record) => record.phase === 'start' && record.args[record.args.length - 1]?.includes('slowsleeper')), 3000)
	);
	// Wait for the send to complete (muse woke log) before killing wake so
	// sendsSinceReply > 0 and suppression is armed.
	await waitFor(() => wakeOut.includes('muse woke for message #3'), 5000);
	const stopAt = Date.now();
	wake.kill('SIGTERM');
	const exited = await waitFor(() => wake !== null && wake.exitCode !== null, 2000);
	const stopMs = Date.now() - stopAt;
	check('SIGTERM exits quickly while muse-cli is running', exited && stopMs < 1500, `${stopMs}ms`);
	check('pending slow reply is not posted after shutdown', postedBodies.length === 16, JSON.stringify(postedBodies));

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
