#!/usr/bin/env node
// Wake Muse when any message from another author appears in a chat room.
// Holds one SSE connection to /api/rooms/:id/events as the muse participant
// and sends every message to Muse's side chat immediately, so a message that
// arrives while a turn is running steers that turn instead of queueing behind
// it. A separate watcher polls the side-chat history and posts every new
// assistant message to the room under the muse participant token, except
// NO_REPLY. Watching history (instead of reading one send's stdout) also
// delivers Muse messages that no wake send produced, such as background
// handoff turns in the same side chat.
//
// Usage: AGENT_HUMAN_CHAT_ENVIRONMENT_URL=... MUSE_WAKE_TOKEN_FILE=... node scripts/muse-wake.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';

type RoomRow = { id: string; slug: string; archived_at?: string | null };
type RoomsResponse = { rooms?: RoomRow[] };
type MessageAuthor = { id?: string; username?: string; kind?: string };
type Message = {
	id: number;
	body: string;
	author?: MessageAuthor;
};
type WakeState = { room_id: string | null; last_id: number; reply_seq: number | null };
type HistoryMessage = {
	seq: number;
	messageId: string;
	text: string;
	updatedAtMs: number | null;
	completed: boolean;
};
type PendingReply = {
	seq: number;
	messageId: string;
	text: string;
	updatedAtMs: number | null;
};

const BASE_URL = (process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084').replace(
	/\/+$/,
	''
);
const ROOM_SLUG = process.env.MUSE_WAKE_ROOM?.trim() || 'general';
const MUSE_SELF = 'muse';
const MUSE_CLI = process.env.MUSE_CLI?.trim() || defaultMuseCli();
const MUSE_THREAD = process.env.MUSE_WAKE_THREAD?.trim() || '';
// Short flush wait only: the send must return while Muse's turn keeps
// running, otherwise later messages cannot steer it. `--wait 0` can return
// before the message persists, so the wait stays above zero.
const MUSE_WAIT_SECONDS = positiveInt(process.env.MUSE_WAKE_WAIT, 2);
const MUSE_WAIT = String(MUSE_WAIT_SECONDS);
const SEND_TIMEOUT_MS = MUSE_WAIT_SECONDS * 1000 + 30_000;
const REPLY_POLL_MS = Math.max(100, positiveInt(process.env.MUSE_WAKE_POLL_MS, 2000));
const HISTORY_LIMIT = 50;

function positiveInt(value: string | undefined, fallback: number): number {
	if (value === undefined || value.trim() === '') return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function expandHome(path: string): string {
	return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

function defaultMuseCli(): string {
	const local = join(homedir(), '.local', 'bin', 'muse-cli');
	return existsSync(local) ? local : 'muse-cli';
}

const TOKEN_FILE = expandHome(
	process.env.MUSE_WAKE_TOKEN_FILE?.trim() ||
		join(homedir(), '.config', 'agent-human-chat-environment', 'muse', 'muse.token')
);
const STATE_FILE = expandHome(
	process.env.MUSE_WAKE_STATE?.trim() || join(homedir(), '.local', 'state', 'muse-wake', 'state.json')
);
const AGENT_STATE_FILE = expandHome(
	process.env.CHAT_AGENT_STATE?.trim() ||
		(process.env.CHAT_BRIDGE_STATE?.trim()
			? join(dirname(expandHome(process.env.CHAT_BRIDGE_STATE.trim())), 'agent-state.json')
			: join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'agent-state.json'))
);
const AGENT_SIGNAL_FILE = join(
	dirname(AGENT_STATE_FILE),
	`${basename(AGENT_STATE_FILE).replace(/\.json$/i, '')}-signals`,
	'muse.json'
);
let publishedSignal: 'idle' | 'working' | null = null;

function publishMuseSignal(state: 'idle' | 'working'): void {
	if (publishedSignal === state) return;
	try {
		mkdirSync(dirname(AGENT_SIGNAL_FILE), { recursive: true, mode: 0o700 });
		writeFileSync(
			AGENT_SIGNAL_FILE,
			`${JSON.stringify({
				state,
				task: state === 'working' ? 'processing a chat turn' : '',
				updated_at: new Date().toISOString()
			})}\n`,
			{ mode: 0o600 }
		);
		publishedSignal = state;
	} catch (error: unknown) {
		log('agent signal write failed:', error instanceof Error ? error.message : String(error));
	}
}

function log(...args: unknown[]): void {
	console.log(new Date().toISOString(), ...args);
}

function readToken(): string {
	const token = readFileSync(TOKEN_FILE, 'utf8').trim();
	if (!token) throw new Error(`empty token file: ${TOKEN_FILE}`);
	return token;
}

function loadState(): WakeState {
	try {
		const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Partial<WakeState>;
		const lastId = typeof parsed.last_id === 'number' && parsed.last_id >= 0 ? parsed.last_id : 0;
		const replySeq =
			typeof parsed.reply_seq === 'number' && parsed.reply_seq >= 0 ? parsed.reply_seq : null;
		return {
			room_id: typeof parsed.room_id === 'string' ? parsed.room_id : null,
			last_id: lastId,
			reply_seq: replySeq
		};
	} catch {
		return { room_id: null, last_id: 0, reply_seq: null };
	}
}

function saveState(state: WakeState): void {
	try {
		mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
		writeFileSync(STATE_FILE, `${JSON.stringify(state)}\n`, { mode: 0o600 });
	} catch (error: unknown) {
		log('state save failed:', error instanceof Error ? error.message : String(error));
	}
}

async function findRoomId(token: string): Promise<string> {
	const response = await fetch(`${BASE_URL}/api/rooms`, {
		headers: { authorization: `Bearer ${token}` }
	});
	if (!response.ok) throw new Error(`GET /api/rooms failed: HTTP ${response.status}`);
	const data = (await response.json()) as RoomsResponse;
	const room = (data.rooms ?? []).find((entry) => entry.slug === ROOM_SLUG);
	if (!room) throw new Error(`room #${ROOM_SLUG} not found for the muse participant`);
	return room.id;
}

async function fetchLatestMessageId(roomId: string, token: string): Promise<number> {
	const response = await fetch(
		`${BASE_URL}/api/rooms/${encodeURIComponent(roomId)}/messages`,
		{ headers: { authorization: `Bearer ${token}` } }
	);
	if (!response.ok) throw new Error(`GET room messages failed: HTTP ${response.status}`);
	const data = (await response.json()) as { messages?: { id: number }[] };
	let latest = 0;
	for (const message of data.messages ?? []) {
		if (Number.isFinite(message.id) && message.id > latest) latest = message.id;
	}
	return latest;
}

function qualifies(message: Message): boolean {
	const author = (message.author?.username ?? '').toLowerCase();
	if (!author || author === MUSE_SELF) return false;
	return true;
}

let ROOM_ID = '';
let roomGeneration = 0;
const MAX_REPLY_CHARS = 8000;

function buildPrompt(message: Message): string {
	const author = message.author?.username ?? 'unknown';
	return [
		`New message #${message.id} in #${ROOM_SLUG} from @${author}:`,
		message.body ?? '',
		'',
		`Answer in this side chat with one complete final message; do not send progress acknowledgements and do not call post_message. Every final message you write in this side chat is posted automatically to #${ROOM_SLUG} as ${MUSE_SELF}, except NO_REPLY. Messages may arrive while you are already working; incorporate them into the running turn and cover them in your reply instead of answering each one separately. Use the Agent Group Chat connector only to read or ack messages if needed. If no reply is needed, reply with NO_REPLY.`
	].join('\n');
}

function isNoReply(text: string): boolean {
	const normalized = text.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/[\s-]+/g, '_');
	return normalized === '' || normalized === 'no_reply';
}

function splitReply(text: string): string[] {
	const chunks: string[] = [];
	let rest = text.trim();
	while (rest.length > MAX_REPLY_CHARS) {
		let cut = rest.lastIndexOf('\n', MAX_REPLY_CHARS);
		if (cut < MAX_REPLY_CHARS / 2) cut = rest.lastIndexOf(' ', MAX_REPLY_CHARS);
		if (cut < MAX_REPLY_CHARS / 2) cut = MAX_REPLY_CHARS;
		const head = rest.slice(0, cut).trimEnd();
		if (head !== '') chunks.push(head);
		rest = rest.slice(cut).trimStart();
	}
	if (rest !== '') chunks.push(rest);
	return chunks;
}

async function postChunk(text: string, generation: number): Promise<boolean> {
	if (generation !== roomGeneration || stopping) {
		log('room cleared; reply dropped');
		return false;
	}
	if (!ROOM_ID) {
		log('no room id for reply post');
		return false;
	}
	const token = readToken();
	const rid = encodeURIComponent(ROOM_ID);
	const auth = { authorization: `Bearer ${token}` };
	const lockUrl = `${BASE_URL}/api/rooms/${rid}/lock`;
	const ackUrl = `${BASE_URL}/api/rooms/${rid}/acks`;
	const clientMessageId = randomUUID();
	for (let attempt = 0; attempt < 4; attempt++) {
		if (generation !== roomGeneration || stopping) {
			log('room cleared; reply dropped');
			return false;
		}
		const lock = await fetch(lockUrl, {
			method: 'POST',
			headers: { ...auth, 'content-type': 'application/json' },
			body: JSON.stringify({ body: text, client_message_id: clientMessageId, wait_seconds: 10 })
		});
		if (lock.status === 409) {
			log('room archived or unavailable; reply not posted');
			return false;
		}
		if (!lock.ok) {
			log(`post lock failed: HTTP ${lock.status}`);
			return false;
		}
		const data = (await lock.json()) as { posted?: boolean; unread?: { id?: number }[] };
		if (data.posted) return true;
		const unread = Array.isArray(data.unread) ? data.unread : [];
		await fetch(lockUrl, { method: 'DELETE', headers: auth }).catch(() => {});
		if (unread.length > 0) {
			const through = unread.reduce((max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max), 0);
			try {
				await fetch(ackUrl, {
					method: 'POST',
					headers: { ...auth, 'content-type': 'application/json' },
					body: JSON.stringify(through > 0 ? { through_id: through } : { all: true })
				});
			} catch {
				// best effort ack; retry lock will report unread again if it failed
			}
			log(`acked ${unread.length} unread message(s) before posting reply`);
		}
	}
	log('muse reply not posted after retries');
	return false;
}

async function postReply(text: string, generation: number): Promise<boolean> {
	if (isNoReply(text)) {
		log('muse replied NO_REPLY; nothing posted');
		return true;
	}
	const chunks = splitReply(text);
	for (let index = 0; index < chunks.length; index++) {
		const posted = await postChunk(chunks[index], generation);
		if (!posted) return false;
		if (index < chunks.length - 1) log(`muse reply part ${index + 1}/${chunks.length} posted`);
	}
	if (chunks.length > 1) log(`muse reply posted in ${chunks.length} parts`);
	else log('muse reply posted');
	return true;
}

const activeChildren = new Set<ReturnType<typeof spawn>>();
let sendChain: Promise<void> = Promise.resolve();
let sendsSinceReply = 0;
let suppressNextReply = false;
let suppressUntil = 0;
const CLEAR_SUPPRESS_MS = 60_000;
let wakeState: WakeState | null = null;

function runCli(args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(MUSE_CLI, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (error: unknown) {
			log('muse-cli spawn failed:', error instanceof Error ? error.message : String(error));
			resolve({ code: null, stdout: '' });
			return;
		}
		activeChildren.add(child);
		let stdout = '';
		child.stdout?.on('data', (chunk: Buffer) => {
			if (stdout.length < 1_000_000) stdout += chunk.toString('utf8');
		});
		child.stderr?.on('data', () => {});
		const timer = setTimeout(() => {
			log('muse-cli timed out; killing child');
			child.kill('SIGTERM');
		}, timeoutMs);
		let settled = false;
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			activeChildren.delete(child);
			resolve({ code, stdout });
		};
		child.on('error', (error) => {
			log('muse-cli spawn failed:', error.message);
			finish(null);
		});
		child.on('close', (code) => finish(code));
		if (stopping) child.kill('SIGTERM');
	});
}

async function sendPrompt(message: Message, generation: number): Promise<void> {
	for (let attempt = 1; attempt <= 3; attempt++) {
		if (generation !== roomGeneration || stopping) {
			log(`room cleared; message #${message.id} not sent`);
			return;
		}
		log(`waking muse for message #${message.id}`);
		publishMuseSignal('working');
		const code = (await runCli(
			['send', '--thread', MUSE_THREAD, '--wait', MUSE_WAIT, buildPrompt(message)],
			SEND_TIMEOUT_MS
		)).code;
		if (code === 0) {
			sendsSinceReply += 1;
			log(`muse woke for message #${message.id}`);
			return;
		}
		log(`muse-cli send for message #${message.id} exited ${code} (attempt ${attempt}/3)`);
		if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
	}
	log(`muse-cli send for message #${message.id} failed after retries`);
	if (sendsSinceReply === 0) publishMuseSignal('idle');
}

function enqueue(message: Message): void {
	// Sends are serialized only to preserve message order; each send returns
	// after the short flush wait, so a running turn is steered in near
	// realtime instead of waiting for the previous turn to finish.
	const generation = roomGeneration;
	sendChain = sendChain.then(() => sendPrompt(message, generation)).catch((error: unknown) =>
		log('send failed:', error instanceof Error ? error.message : String(error))
	);
}

async function fetchHistory(): Promise<HistoryMessage[] | null> {
	const { code, stdout } = await runCli(
		['history', '--raw', '--thread', MUSE_THREAD, '--limit', String(HISTORY_LIMIT)],
		30_000
	);
	if (code !== 0) {
		log(`muse-cli history exited ${code}`);
		return null;
	}
	try {
		const parsed = JSON.parse(stdout) as unknown;
		if (!parsed || typeof parsed !== 'object') {
			log('muse-cli raw history response is malformed');
			return null;
		}
		const events = (parsed as { chat_events?: unknown }).chat_events;
		if (!Array.isArray(events)) {
			log('muse-cli raw history response is malformed');
			return null;
		}
		const messages: HistoryMessage[] = [];
		for (const item of events) {
			if (!item || typeof item !== 'object') continue;
			const event = item as { seq?: unknown; event_name?: unknown; payload?: unknown };
			if (typeof event.seq !== 'number' || !event.payload || typeof event.payload !== 'object') continue;
			// Phase 2 presentation cards (browser tasks, tool cards) are also
			// projected with role assistant, but carry delta.* event names and
			// never get status=completed. They are not chat replies and must not
			// block later assistant messages behind them.
			if (typeof event.event_name === 'string' && event.event_name !== 'message.assistant') continue;
				const payload = event.payload as {
				role?: unknown;
				kind?: unknown;
				message_id?: unknown;
				status?: unknown;
				display_text_ready?: unknown;
				display_text?: unknown;
				display_text_updated_at_ms?: unknown;
				content?: unknown;
			};
			if (payload.role !== 'assistant') continue;
			if (typeof payload.kind === 'string' && payload.kind !== 'message') continue;
			const text =
				typeof payload.display_text === 'string'
					? payload.display_text
					: typeof payload.content === 'string'
						? payload.content
						: '';
			const completed = payload.status === 'completed' && payload.display_text_ready === true;
			messages.push({
				seq: event.seq,
				messageId: typeof payload.message_id === 'string' ? payload.message_id : '',
				text,
				updatedAtMs:
					typeof payload.display_text_updated_at_ms === 'number'
						? payload.display_text_updated_at_ms
						: null,
				completed
			});
		}
		return messages.sort((a, b) => a.seq - b.seq);
	} catch {
		log('muse-cli raw history response is not JSON');
		return null;
	}
}

// Completed projection rows can still expose a streaming prefix for a short
// time after they are marked ready. A reply is posted only after two
// consecutive raw-history reads return the same row identity, text and
// updated timestamp.
let pendingReply: PendingReply | null = null;

function samePendingReply(previous: PendingReply | null, next: PendingReply): boolean {
	return (
		previous !== null &&
		previous.seq === next.seq &&
		previous.messageId === next.messageId &&
		previous.text === next.text &&
		previous.updatedAtMs === next.updatedAtMs
	);
}

async function watchReplies(): Promise<void> {
	while (!stopping) {
		try {
			const state = wakeState;
			if (state) {
				const history = await fetchHistory();
				if (!history) {
					// A failed read breaks the run of consecutive reads.
					pendingReply = null;
				} else if (state.reply_seq === null) {
					// First start: baseline at the newest assistant message so
					// side-chat history from before this service is not posted.
					state.reply_seq = history.reduce((max, m) => Math.max(max, m.seq), 0);
					saveState(state);
					publishMuseSignal('idle');
					log(`reply baseline at assistant seq ${state.reply_seq}`);
				} else {
					let nextPending: PendingReply | null = null;
					for (let index = 0; index < history.length; index++) {
						const message = history[index];
						if (stopping || message.seq <= state.reply_seq) continue;
						// A streaming row can be exposed for many seconds and then
						// complete at the same seq; raw payload status is authoritative.
						if (!message.completed) break;
						const candidate: PendingReply = {
							seq: message.seq,
							messageId: message.messageId,
							text: message.text,
							updatedAtMs: message.updatedAtMs
						};
						if (!samePendingReply(pendingReply, candidate)) {
							// First sighting, or the row changed since the last read:
							// keep it pending and wait for the next raw-history read.
							nextPending = candidate;
							break;
						}
						pendingReply = null;
						const generation = roomGeneration;
						if (suppressNextReply && Date.now() <= suppressUntil) {
							suppressNextReply = false;
							sendsSinceReply = 0;
							state.reply_seq = message.seq;
							saveState(state);
							publishMuseSignal('idle');
							log('reply of cleared room suppressed');
							continue;
						}
						suppressNextReply = false;
						const posted = await postReply(message.text, generation);
						if (!posted) {
							// Posting can be retried, but Muse itself finished the turn.
							publishMuseSignal('idle');
							break;
						}
						sendsSinceReply = 0;
						state.reply_seq = message.seq;
						saveState(state);
						publishMuseSignal('idle');
					}
					pendingReply = nextPending;
				}
			}
		} catch (error: unknown) {
			log('reply watcher error:', error instanceof Error ? error.message : String(error));
		}
		await new Promise((resolve) => setTimeout(resolve, REPLY_POLL_MS));
	}
}

let activeController: AbortController | null = null;
async function consumeStream(
	roomId: string,
	token: string,
	state: WakeState,
	onMessage: (message: Message) => void,
	onClear: () => void
): Promise<void> {
	const url = `${BASE_URL}/api/rooms/${encodeURIComponent(roomId)}/events?after=${state.last_id}`;
	const controller = new AbortController();
	activeController = controller;
	const response = await fetch(url, {
		headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
		signal: controller.signal
	});
	if (!response.ok || !response.body) {
		controller.abort();
		throw new Error(`SSE connect failed: HTTP ${response.status}`);
	}
	log(`connected to #${ROOM_SLUG} events after id ${state.last_id}`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let index = buffer.indexOf('\n\n');
			while (index !== -1) {
				const raw = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				index = buffer.indexOf('\n\n');
				let event = 'message';
				let data = '';
				for (const line of raw.split('\n')) {
					if (line.startsWith('event:')) event = line.slice(6).trim();
					else if (line.startsWith('data:')) data += line.slice(5).trim();
				}
				if (!data) continue;
				if (event === 'message') {
					try {
						onMessage(JSON.parse(data) as Message);
					} catch {
						log('ignored malformed message event');
					}
				} else if (event === 'clear') {
					onClear();
				}
			}
		}
	} finally {
		controller.abort();
		if (activeController === controller) activeController = null;
	}
}

let stopping = false;
async function main(): Promise<void> {
	if (!MUSE_THREAD) throw new Error('MUSE_WAKE_THREAD is required: create a side chat with muse-cli session-start first');
	if (MUSE_WAIT_SECONDS <= 0) throw new Error('MUSE_WAKE_WAIT must be greater than 0');
	const token = readToken();
	const roomId = await findRoomId(token);
	ROOM_ID = roomId;
	const state = loadState();
	wakeState = state;
	if (state.room_id !== roomId) {
		// First start for this room: treat the current room history as the baseline so
		// old messages do not wake Muse. Later reconnects reuse the saved cursor.
		state.room_id = roomId;
		state.reply_seq = null;
		state.last_id = await fetchLatestMessageId(roomId, token);
		saveState(state);
		log(`new state for #${ROOM_SLUG}: baseline at id ${state.last_id}`);
	}
	publishMuseSignal('idle');
	void watchReplies();
	let retryDelay = 1000;
	while (!stopping) {
		try {
			await consumeStream(
				roomId,
				token,
				state,
				(message) => {
					if (!Number.isFinite(message.id) || message.id <= state.last_id) return;
					state.last_id = message.id;
					saveState(state);
					if (qualifies(message)) enqueue(message);
				},
				() => {
					state.last_id = 0;
					saveState(state);
					roomGeneration += 1;
					// Set suppression only when a completed send is awaiting a
					// background reply that may still arrive after the clear.
					// A child that clear itself kills cannot produce a late reply,
					// so in-flight sends (sendsSinceReply === 0) must not set
					// suppression.
					if (sendsSinceReply > 0) {
						suppressNextReply = true;
						suppressUntil = Date.now() + CLEAR_SUPPRESS_MS;
					}
					for (const child of activeChildren) child.kill('SIGTERM');
					log('room cleared; cursor reset');
				}
			);
			retryDelay = 1000;
			if (!stopping) log('event stream ended; reconnecting');
		} catch (error: unknown) {
			if (stopping) break;
			log(`event stream error: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (stopping) break;
		await new Promise((resolve) => setTimeout(resolve, retryDelay));
		retryDelay = Math.min(retryDelay * 2, 30_000);
	}
}

function requestStop(): void {
	stopping = true;
	publishMuseSignal('idle');
	activeController?.abort();
	for (const child of activeChildren) child.kill('SIGTERM');
}
process.on('SIGTERM', requestStop);
process.on('SIGINT', requestStop);

main().catch((error: unknown) => {
	log('fatal:', error instanceof Error ? error.message : String(error));
	process.exit(1);
});
