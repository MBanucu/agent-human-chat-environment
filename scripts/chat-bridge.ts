#!/usr/bin/env node
// Bridge: watches agent-human-chat-environment rooms for every participant's messages and forwards them to
// herdr agents. Agent replies are posted through scripts/agent-chat.ts using their own bearer token file, or
// automatically from the agent's completed freebuff session transcript when the agent does not post itself.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	errorMessage,
	formatAgentPrompt,
	readAgentToken,
	resolveConfigDir,
	sleep,
	type AckResponse,
	type LockWithMessageResponse,
	type Message,
	type MessageListResponse,
	type Room,
	type RoomListResponse
} from './lib/common.ts';
import { discoverAgentNames, parseExplicitAgentNames } from './lib/agent-discovery.ts';
import {
	NO_REPLY_MARKER,
	readFreebuffTurnResult,
	snapshotFreebuffSession,
	type FreebuffSessionBaseline
} from './lib/freebuff-session.ts';

const BASE = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const CONFIG_DIR = resolveConfigDir();
const FIXED_AGENTS = parseExplicitAgentNames(process.env.CHAT_BRIDGE_AGENTS);
let agents: string[] = [];
const HERDR_BIN = process.env.HERDR_BIN ?? join(homedir(), 'bin', 'herdr');
const STATE_FILE =
	process.env.CHAT_BRIDGE_STATE ??
	join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'bridge-state.json');
const POLL_MS = Number(process.env.CHAT_BRIDGE_POLL_MS ?? 1500);
const PROMPT_TIMEOUT_MS = Number(process.env.CHAT_BRIDGE_PROMPT_TIMEOUT_MS ?? 600000);
const RESET_TIMEOUT_MS = Number(process.env.CHAT_BRIDGE_RESET_TIMEOUT_MS ?? 10000);
const AUTO_POST_ENABLED = process.env.CHAT_BRIDGE_AUTO_POST !== '0';
const AUTO_POST_TIMEOUT_MS = Number(
	process.env.CHAT_BRIDGE_AUTO_POST_TIMEOUT_MS ?? PROMPT_TIMEOUT_MS
);
const AUTO_POST_EMPTY_GRACE_MS = Number(
	process.env.CHAT_BRIDGE_AUTO_POST_EMPTY_GRACE_MS ?? 3000
);
const SESSION_POLL_MS = Number(process.env.CHAT_BRIDGE_SESSION_POLL_MS ?? 1000);
const MAX_CHAT_MESSAGE_LENGTH = 8000;

type QueuedMessage = Message & { roomSlug: string; roomName: string };

type BridgeApiOptions = {
	method?: 'GET' | 'POST';
	token?: string;
	body?: unknown;
};

type ApiErrorPayload = { error?: unknown };

type RunResult = {
	ok: boolean;
	stdout: string;
	stderr: string;
	error: string | null;
};

type AgentListEntry = {
	name?: string;
	agent_name?: string;
	agent?: { name?: string };
	id?: string;
	agent_status?: string;
	status?: string;
	cwd?: string;
	foreground_cwd?: string;
	turn?: { phase?: string };
};

type AgentInfo = {
	status: string;
	cwd: string | null;
};

const queues = new Map<string, QueuedMessage[]>();
const workers = new Set<string>();
const cursors = new Map<string, number>();
const clearMarkers = new Map<string, string | null>();
let rooms: Room[] = [];
let watcherToken = '';

function log(...args: unknown[]): void {
	console.log(new Date().toISOString(), ...args);
}

function tokenFor(name: string): string {
	return readAgentToken(name, join(CONFIG_DIR, 'agents'));
}

function refreshWatcherToken(): void {
	const name = agents[0];
	if (!name) return;
	try {
		watcherToken = tokenFor(name);
	} catch {
		// Keep the last token if the chosen agent's file disappeared mid-cycle.
	}
}

async function api<T>(path: string, options: BridgeApiOptions = {}): Promise<T> {
	const { method = 'GET', token: explicitToken, body } = options;
	let token = explicitToken ?? watcherToken;
	for (let attempt = 0; ; attempt += 1) {
		const response = await fetch(`${BASE}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body ? { 'content-type': 'application/json' } : {})
			},
			body: body ? JSON.stringify(body) : undefined
		});
		if (response.status === 401 && explicitToken === undefined && attempt === 0) {
			const previous = token;
			refreshWatcherToken();
			if (watcherToken && watcherToken !== previous) {
				token = watcherToken;
				continue;
			}
		}
		const data = (await response.json().catch(() => ({}))) as T & ApiErrorPayload;
		if (!response.ok) {
			throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${response.status}`);
		}
		return data;
	}
}

function loadState(): void {
	try {
		const raw: unknown = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
		if (!raw || typeof raw !== 'object') return;
		const state = raw as { cursors?: unknown; cleared?: unknown };
		if (state.cursors && typeof state.cursors === 'object') {
			for (const [roomId, cursor] of Object.entries(state.cursors as Record<string, unknown>)) {
				if (Number.isInteger(cursor)) cursors.set(roomId, cursor as number);
			}
		}
		if (state.cleared && typeof state.cleared === 'object') {
			for (const [roomId, clearedAt] of Object.entries(state.cleared as Record<string, unknown>)) {
				if (clearedAt === null || typeof clearedAt === 'string') {
					clearMarkers.set(roomId, clearedAt);
				}
			}
		}
	} catch {
		// first run
	}
}

function saveState(): void {
	mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
	writeFileSync(
		STATE_FILE,
		JSON.stringify(
			{
				cursors: Object.fromEntries(cursors),
				cleared: Object.fromEntries(clearMarkers),
				updatedAt: new Date().toISOString()
			},
			null,
			2
		),
		{ mode: 0o600 }
	);
}

function targetsFor(message: Message): string[] {
	const author = String(message.author.username).toLowerCase();
	return agents.filter((agent) => agent.toLowerCase() !== author);
}

function startWorker(name: string): void {
	if (workers.has(name)) return;
	workers.add(name);
	void worker(name);
}

function refreshAgents(): void {
	if (FIXED_AGENTS !== null) return;
	const discovered = discoverAgentNames(CONFIG_DIR);
	const previous = agents;
	agents = discovered;
	for (const name of previous) {
		if (!discovered.includes(name)) {
			const dropped = queues.get(name)?.length ?? 0;
			queues.delete(name);
			log(
				dropped > 0
					? `agent ${name} no longer active; dropped ${dropped} queued message(s)`
					: `agent ${name} no longer active`
			);
		}
	}
	for (const name of discovered) {
		if (!queues.has(name)) queues.set(name, []);
		if (!previous.includes(name)) {
			log(`discovered new agent ${name}`);
			startWorker(name);
		}
	}
	refreshWatcherToken();
}

function run(cmd: string, args: string[], timeout: number): Promise<RunResult> {
	return new Promise((resolve) => {
		execFile(
			cmd,
			args,
			{
				timeout,
				maxBuffer: 8 * 1024 * 1024,
				env: { ...process.env, PATH: `${join(homedir(), 'bin')}:${process.env.PATH ?? ''}` }
			},
			(error, stdout, stderr) => {
				resolve({
					ok: !error,
					stdout: String(stdout ?? ''),
					stderr: String(stderr ?? ''),
					error: error?.message ?? null
				});
			}
		);
	});
}

async function agentInfo(name: string): Promise<AgentInfo | null> {
	const result = await run(HERDR_BIN, ['agent', 'list'], 10000);
	if (!result.ok) return null;
	try {
		const parsed = JSON.parse(result.stdout) as {
			result?: { agents?: AgentListEntry[] };
			agents?: AgentListEntry[];
		};
		const list = parsed.result?.agents ?? parsed.agents ?? [];
		const agent = list.find(
			(entry) =>
				entry.name === name ||
				entry.agent_name === name ||
				entry.agent?.name === name ||
				entry.id === name
		);
		if (!agent) return { status: 'missing', cwd: null };
		const cwd =
			typeof agent.cwd === 'string'
				? agent.cwd
				: typeof agent.foreground_cwd === 'string'
					? agent.foreground_cwd
					: null;
		return {
			status: agent.agent_status ?? agent.status ?? agent.turn?.phase ?? 'unknown',
			cwd
		};
	} catch {
		return null;
	}
}

function chatBody(text: string): string {
	if (text.length <= MAX_CHAT_MESSAGE_LENGTH) return text;
	return `${text.slice(0, MAX_CHAT_MESSAGE_LENGTH - 16)}\n[truncated]`;
}

async function agentAlreadyReplied(name: string, roomId: string, afterId: number): Promise<boolean> {
	const data = await api<MessageListResponse>(`/api/rooms/${roomId}/messages?after=${afterId}`, {
		token: watcherToken
	});
	const author = name.toLowerCase();
	return (data.messages ?? []).some(
		(message) => message.author.username.toLowerCase() === author
	);
}

async function postAgentMessage(
	name: string,
	roomId: string,
	roomSlug: string,
	text: string
): Promise<void> {
	const token = tokenFor(name);
	const clientMessageId = randomUUID();
	const body = chatBody(text);
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const result = await api<LockWithMessageResponse>(`/api/rooms/${roomId}/lock`, {
			method: 'POST',
			token,
			body: { body, client_message_id: clientMessageId, wait_seconds: 30 }
		});
		if (result.posted) {
			log(
				`auto-posted ${name} message ${result.message.id} in #${roomSlug} from freebuff session transcript`
			);
			return;
		}
		const unread = result.unread ?? [];
		if (!unread.length) {
			log(`auto-post for ${name} in #${roomSlug} was not posted and returned no unread messages`);
			return;
		}
		await api<AckResponse>(`/api/rooms/${roomId}/acks`, {
			method: 'POST',
			token,
			body: { message_ids: unread.map((message) => message.id) }
		});
	}
	log(`auto-post for ${name} in #${roomSlug} failed after acknowledging unread messages`);
}

async function autoPostAnswer(
	name: string,
	roomId: string,
	roomSlug: string,
	cwd: string | null,
	baseline: FreebuffSessionBaseline | null,
	afterMessageId: number
): Promise<void> {
	if (!AUTO_POST_ENABLED || !baseline) return;
	const deadline = Date.now() + AUTO_POST_TIMEOUT_MS;
	let emptySince: number | null = null;
	for (;;) {
		const result = readFreebuffTurnResult(name, cwd, baseline);
		if (result.status === 'answer') {
			if (await agentAlreadyReplied(name, roomId, afterMessageId)) {
				log(
					`skipped auto-post for ${name} in #${roomSlug}: agent already replied after message ${afterMessageId}`
				);
				return;
			}
			await postAgentMessage(name, roomId, roomSlug, result.text);
			return;
		}
		if (result.status === 'error') {
			log(
				`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} ended with an error`
			);
			return;
		}
		if (result.status === 'empty') {
			if (emptySince === null) emptySince = Date.now();
			if (Date.now() - emptySince >= AUTO_POST_EMPTY_GRACE_MS) {
				log(
					`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} has no final text`
				);
				return;
			}
			await sleep(SESSION_POLL_MS);
			continue;
		}
		if (result.status === 'no-reply') {
			log(
				`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} marked no-reply`
			);
			return;
		}
		if (Date.now() >= deadline) {
			log(`auto-post timed out waiting for ${name} in #${roomSlug}`);
			return;
		}
		await sleep(SESSION_POLL_MS);
	}
}

async function pollRoom(room: Room): Promise<void> {
	const cursor = cursors.get(room.id) ?? 0;
	const data = await api<MessageListResponse>(`/api/rooms/${room.id}/messages?after=${cursor}`, {
		token: watcherToken
	});
	const messages = data.messages ?? [];
	if (!messages.length) return;
	let changed = false;
	for (const message of messages) {
		if (message.id > (cursors.get(room.id) ?? 0)) {
			cursors.set(room.id, message.id);
			changed = true;
		}
		const targets = targetsFor(message);
		if (targets.length === 0) {
			log(
				`message ${message.id} in #${room.slug} from ${message.author.username} has no other connected agent; ignored`
			);
			continue;
		}
		const entry: QueuedMessage = { ...message, roomSlug: room.slug, roomName: room.name };
		for (const target of targets) {
			const queue = queues.get(target);
			if (
				queue &&
				!queue.some((queued) => queued.id === message.id && queued.roomSlug === room.slug)
			) {
				queue.push(entry);
			}
		}
		log(
			`routed message ${message.id} in #${room.slug} from ${message.author.username} to ${targets.join(',')}`
		);
	}
	if (changed) saveState();
}

async function worker(name: string): Promise<void> {
	log(`worker ready for ${name}`);
	try {
		for (;;) {
			if (!agents.includes(name)) {
				log(`worker for ${name} stopping; agent no longer active`);
				return;
			}
			const queue = queues.get(name);
			if (!queue) {
				log(`worker for ${name} stopping; queue removed`);
				return;
			}
			if (!queue.length) {
				await sleep(POLL_MS);
				continue;
			}
			const info = await agentInfo(name);
			if (!agents.includes(name)) {
				log(`worker for ${name} stopping; agent no longer active`);
				return;
			}
			const status = info?.status ?? null;
			if (status === 'missing') {
				await sleep(5000);
				continue;
			}
			if (status === 'working' || status === 'blocked') {
				await sleep(POLL_MS);
				continue;
			}
			if (status !== 'idle' && status !== 'done' && status !== 'unknown') {
				await sleep(POLL_MS);
				continue;
			}
			const first = queue[0];
			if (!first) continue;
			const roomSlug = first.roomSlug;
			const roomId = first.room_id;
			const batch: QueuedMessage[] = [];
			while (queue.length && batch.length < 3 && queue[0]?.roomSlug === roomSlug) {
				const next = queue.shift();
				if (next) batch.push(next);
			}
			const prompt = `${formatAgentPrompt(batch)}\n\n[bridge] Your final answer is posted to the chat automatically. If no reply belongs in the chat, end with a final line containing exactly ${NO_REPLY_MARKER}.`;
			const baseline = AUTO_POST_ENABLED ? snapshotFreebuffSession(name, info?.cwd ?? null) : null;
			const afterMessageId = Math.max(...batch.map((message) => message.id));
			log(
				`prompting ${name} in #${roomSlug} with message ids ${batch.map((message) => message.id).join(',')} (status ${status})`
			);
			const result = await run(
				HERDR_BIN,
				['agent', 'prompt', name, prompt, '--wait', '--timeout', String(PROMPT_TIMEOUT_MS)],
				PROMPT_TIMEOUT_MS + 30000
			);
			if (!result.ok) {
				const output = `${result.stderr}\n${result.stdout}`;
				if (output.includes('agent_prompt_stalled')) {
					log(
						`prompt accepted for ${name}; herdr reported agent_prompt_stalled (treated as delivered)`
					);
				} else {
					log(`prompt failed for ${name}: ${result.error ?? ''} ${result.stderr.slice(0, 300)}`);
					queue.unshift(...batch);
					await sleep(5000);
					continue;
				}
			} else {
				log(`prompt finished for ${name}`);
			}
			try {
				await autoPostAnswer(
					name,
					roomId,
					roomSlug,
					info?.cwd ?? null,
					baseline,
					afterMessageId
				);
			} catch (error: unknown) {
				log(`auto-post error for ${name} in #${roomSlug}: ${errorMessage(error)}`);
			}
			await sleep(500);
		}
	} finally {
		workers.delete(name);
	}
}

function resetAgentsForClear(roomSlug: string): void {
	const roster = agents.slice();
	log(`room #${roomSlug} cleared; resetting ${roster.length} agent(s) with /new`);
	void Promise.allSettled(
		roster.map(async (name) => {
			const result = await run(HERDR_BIN, ['agent', 'prompt', name, '/new'], RESET_TIMEOUT_MS);
			if (!result.ok) {
				const reason = result.error?.split('\n')[0] ?? 'herdr error';
				log(`reset prompt failed for ${name}: ${reason}`);
				return;
			}
			log(`reset prompt sent to ${name}`);
		})
	);
}

async function reconcileClearMarkers(): Promise<void> {
	for (const room of rooms) {
		if (room.archived_at || clearMarkers.has(room.id)) continue;
		const nextClear = room.cleared_at ?? null;
		const cursor = cursors.get(room.id) ?? 0;
		if (nextClear !== null && cursor > 0) {
			try {
				const data = await api<MessageListResponse>(`/api/rooms/${room.id}/messages?after=0`, {
					token: watcherToken
				});
				const latest = Math.max(0, ...(data.messages ?? []).map((message) => message.id));
				if (latest < cursor) {
					cursors.set(room.id, 0);
					log(
						`room #${room.slug} cursor ${cursor} exceeds latest message id ${latest}; reset to 0`
					);
				}
			} catch (error: unknown) {
				log(`cursor check for #${room.slug} failed: ${errorMessage(error)}`);
			}
		}
		clearMarkers.set(room.id, nextClear);
	}
	saveState();
}

async function main(): Promise<void> {
	if (FIXED_AGENTS !== null) {
		agents = FIXED_AGENTS.slice();
	} else {
		agents = discoverAgentNames(CONFIG_DIR);
	}
	if (!agents.length) {
		throw new Error(
			FIXED_AGENTS !== null
				? 'no agent tokens found: CHAT_BRIDGE_AGENTS has no valid agent names'
				: `no agent tokens found in ${join(CONFIG_DIR, 'agents')}`
		);
	}
	for (const name of agents) queues.set(name, []);
	watcherToken = tokenFor(agents[0] ?? '');
	const roomData = await api<RoomListResponse>('/api/rooms', { token: watcherToken });
	rooms = roomData.rooms ?? [];
	if (!rooms.length) throw new Error('no accessible rooms');
	loadState();
	for (const room of rooms) {
		if (!cursors.has(room.id)) {
			const data = await api<MessageListResponse>(`/api/rooms/${room.id}/messages`, {
				token: watcherToken
			});
			const latest = Math.max(0, ...(data.messages ?? []).map((message) => message.id));
			cursors.set(room.id, latest);
			log(`baseline #${room.slug} message id ${latest}`);
		}
	}
	await reconcileClearMarkers();
	saveState();
	clearForRooms(rooms);
	log(`bridge started rooms=${rooms.map((room) => `#${room.slug}`).join(',')} agents=${agents.join(',')}`);
	for (const name of agents) startWorker(name);
	for (;;) {
		refreshAgents();
		refreshWatcherToken();
		try {
			await refreshRooms();
		} catch (error: unknown) {
			log(`room refresh error: ${errorMessage(error)}`);
		}
		for (const room of rooms) {
			try {
				await pollRoom(room);
			} catch (error: unknown) {
				log(`poll #${room.slug} error: ${errorMessage(error)}`);
			}
		}
		await sleep(POLL_MS);
	}
}

function clearForRooms(fresh: Room[]): void {
	const activeFresh = fresh.filter((room) => !room.archived_at);
	for (const room of activeFresh) {
		const nextClear = room.cleared_at ?? null;
		let dirty = false;
		if (!cursors.has(room.id)) {
			const imported = room.forked_message_count ?? 0;
			cursors.set(room.id, imported);
			dirty = true;
			log(
				imported > 0
					? `watching new fork room #${room.slug} (${room.id}) with ${imported} imported archived message(s) as read`
					: `watching new room #${room.slug} (${room.id})`
			);
		} else if (clearMarkers.has(room.id) && clearMarkers.get(room.id) !== nextClear) {
			cursors.set(room.id, 0);
			dirty = true;
			let dropped = 0;
			for (const [name, queue] of queues) {
				const kept = queue.filter((entry) => entry.room_id !== room.id);
				dropped += queue.length - kept.length;
				if (kept.length !== queue.length) queues.set(name, kept);
			}
			log(
				`room #${room.slug} cleared; reset cursor to 0, dropped ${dropped} queued message(s)`
			);
			if (nextClear !== null) resetAgentsForClear(room.slug);
		}
		if (!clearMarkers.has(room.id) || clearMarkers.get(room.id) !== nextClear) {
			clearMarkers.set(room.id, nextClear);
			dirty = true;
		}
		if (dirty) saveState();
	}
	const activeIds = new Set(activeFresh.map((room) => room.id));
	for (const [name, queue] of queues) {
		const kept = queue.filter((entry) => activeIds.has(entry.room_id));
		if (kept.length !== queue.length) {
			queues.set(name, kept);
			log(`dropped ${queue.length - kept.length} queued message(s) for archived room(s) for ${name}`);
		}
	}
	rooms = activeFresh;
}

async function refreshRooms(): Promise<void> {
	const fresh = (await api<RoomListResponse>('/api/rooms', { token: watcherToken })).rooms ?? [];
	clearForRooms(fresh);
}

main().catch((error: unknown) => {
	console.error('bridge fatal:', errorMessage(error));
	process.exit(1);
});
