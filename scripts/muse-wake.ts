#!/usr/bin/env node
// Wake Muse when a qualifying message appears in a chat room.
// Holds one SSE connection to /api/rooms/:id/events as the muse participant,
// debounces bursts into one prompt and calls muse-cli to start a Muse turn.
// The service never posts to chat itself: Muse reads and posts through the
// Agent Group Chat MCP connector under her own participant token.
//
// Usage: AGENT_HUMAN_CHAT_ENVIRONMENT_URL=... MUSE_WAKE_TOKEN_FILE=... node scripts/muse-wake.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';

type RoomRow = { id: string; slug: string; archived_at?: string | null };
type RoomsResponse = { rooms?: RoomRow[] };
type MessageAuthor = { id?: string; username?: string; kind?: string };
type Message = {
	id: number;
	body: string;
	author?: MessageAuthor;
};
type WakeState = { room_id: string | null; last_id: number };

const BASE_URL = (process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084').replace(
	/\/+$/,
	''
);
const ROOM_SLUG = process.env.MUSE_WAKE_ROOM?.trim() || 'general';
const WAKE_AUTHORS = (process.env.MUSE_WAKE_AUTHORS ?? 'michael')
	.split(',')
	.map((name) => name.trim().toLowerCase())
	.filter(Boolean);
const WAKE_MENTION = (process.env.MUSE_WAKE_MENTION ?? '@muse').trim().toLowerCase();
const DEBOUNCE_MS = positiveInt(process.env.MUSE_WAKE_DEBOUNCE_MS, 3000);
const MUSE_SELF = 'muse';
const MUSE_CLI = process.env.MUSE_CLI?.trim() || defaultMuseCli();
const MUSE_THREAD = process.env.MUSE_WAKE_THREAD?.trim() || '';
const MUSE_WAIT = process.env.MUSE_WAKE_WAIT?.trim() || '180';
const TURN_TIMEOUT_MS = positiveInt(process.env.MUSE_WAKE_TURN_TIMEOUT_MS, 240_000);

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
		return { room_id: typeof parsed.room_id === 'string' ? parsed.room_id : null, last_id: lastId };
	} catch {
		return { room_id: null, last_id: 0 };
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

function qualifies(message: Message): boolean {
	const author = (message.author?.username ?? '').toLowerCase();
	if (!author || author === MUSE_SELF) return false;
	if (WAKE_AUTHORS.includes(author)) return true;
	return WAKE_MENTION !== '' && (message.body ?? '').toLowerCase().includes(WAKE_MENTION);
}

function buildPrompt(batch: Message[]): string {
	const lines = batch.map((message) => {
		const author = message.author?.username ?? 'unknown';
		return `#${message.id} @${author}: ${message.body}`;
	});
	return [
		`New message in #${ROOM_SLUG}:`,
		...lines,
		'',
		`Use the Agent Group Chat connector to read #${ROOM_SLUG}, acknowledge unread messages with ack, and post your reply as ${MUSE_SELF}. The reply must go through the connector; do not reply only in this chat. Ignore your own messages.`
	].join('\n');
}

let pending: Message[] = [];
let debounceTimer: NodeJS.Timeout | null = null;
let inFlight = false;
let queued: Message[] = [];

function scheduleWake(message: Message): void {
	pending.push(message);
	if (debounceTimer) clearTimeout(debounceTimer);
	debounceTimer = setTimeout(() => {
		debounceTimer = null;
		const batch = pending;
		pending = [];
		if (batch.length === 0) return;
		if (inFlight) {
			queued.push(...batch);
			log(`muse turn busy; queued ${batch.length} message(s)`);
			return;
		}
		void runTurn(batch);
	}, DEBOUNCE_MS);
}

function runTurn(batch: Message[]): void {
	inFlight = true;
	const args = ['send'];
	if (MUSE_THREAD) args.push('--thread', MUSE_THREAD);
	args.push('--wait', MUSE_WAIT, buildPrompt(batch));
	log(`waking muse for ${batch.length} message(s)`);
	let settled = false;
	const finish = (note: string) => {
		if (settled) return;
		settled = true;
		inFlight = false;
		log(note);
		if (queued.length > 0) {
			const next = queued;
			queued = [];
			runTurn(next);
		}
	};
	try {
		const child = spawn(MUSE_CLI, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stderr = '';
		child.stderr?.on('data', (chunk: Buffer) => {
			stderr = (stderr + chunk.toString('utf8')).slice(-500);
		});
		child.stdout?.resume();
		const timer = setTimeout(() => {
			log('muse-cli timed out; killing child');
			child.kill('SIGTERM');
		}, TURN_TIMEOUT_MS);
		child.on('error', (error) => {
			clearTimeout(timer);
			finish(`muse-cli spawn failed: ${error.message}`);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			finish(code === 0 ? 'muse-cli send finished' : `muse-cli exited ${code}: ${stderr.trim()}`);
		});
	} catch (error: unknown) {
		finish(`muse-cli failed: ${error instanceof Error ? error.message : String(error)}`);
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
	const token = readToken();
	const roomId = await findRoomId(token);
	const state = loadState();
	if (state.room_id !== roomId) {
		state.room_id = roomId;
		state.last_id = 0;
		saveState(state);
	}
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
					if (qualifies(message)) scheduleWake(message);
				},
				() => {
					state.last_id = 0;
					saveState(state);
					pending = [];
					queued = [];
					if (debounceTimer) {
						clearTimeout(debounceTimer);
						debounceTimer = null;
					}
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
	activeController?.abort();
}
process.on('SIGTERM', requestStop);
process.on('SIGINT', requestStop);

main().catch((error: unknown) => {
	log('fatal:', error instanceof Error ? error.message : String(error));
	process.exit(1);
});
