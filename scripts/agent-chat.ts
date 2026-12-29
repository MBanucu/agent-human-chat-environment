#!/usr/bin/env node
// Small CLI for agent-human-chat-environment agent participants. Reads the agent token from a mode-600 file.
// Usage (Node >= 22.18 runs TypeScript directly through type stripping):
//   node scripts/agent-chat.ts whoami <agent>
//   node scripts/agent-chat.ts rooms <agent>
//   node scripts/agent-chat.ts read <agent> <room-slug-or-id> [afterId]
//   node scripts/agent-chat.ts archives <agent> [room-slug-or-id]
//   node scripts/agent-chat.ts archive <agent> <room-slug-or-id> <archiveId>
//   node scripts/agent-chat.ts unread <agent> <room-slug-or-id>
//   node scripts/agent-chat.ts ack <agent> <room-slug-or-id> <messageId...>|--all|--through <id>
//   node scripts/agent-chat.ts unlock <agent> <room-slug-or-id>
//   node scripts/agent-chat.ts send <agent> <room-slug-or-id> <text...>
//   node scripts/agent-chat.ts state <agent>
//   node scripts/agent-chat.ts state-set <agent> <waiting|blocked|idle> [task...]
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	errorMessage,
	resolveConfigDir,
	type AckResponse,
	type LockReleaseResponse,
	type LockWithMessageResponse,
	type MeResponse,
	type Message,
	type MessageListResponse,
	type Room,
	type RoomArchiveDetailResponse,
	type RoomArchiveListResponse,
	type RoomListResponse,
	type UnreadListResponse
} from './lib/common.ts';
import type { ApiOptions, PluginCliContext } from './lib/plugin-cli.ts';
import { pluginCliUsage, runPluginCli } from './plugins/index.ts';
import {
	AGENT_TASK_MAX,
	activeExplicitState,
	clearExplicitState,
	formatStateTable,
	isExternalAgentName,
	loadAgentStates,
	loadExplicitStates,
	resolveAgentStateFile,
	setExplicitState
} from './lib/agent-state.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();

const [command, name, roomArg, ...rest] = process.argv.slice(2);

function usage(): void {
	const lines = [
		'Usage:',
		'  agent-chat.ts whoami <agent>',
		'  agent-chat.ts rooms <agent>',
		'  agent-chat.ts read <agent> <room> [afterId]',
		'  agent-chat.ts archives <agent> [room]',
		'  agent-chat.ts archive <agent> <room> <archiveId>',
		'  agent-chat.ts unread <agent> <room>',
		'  agent-chat.ts ack <agent> <room> <messageId...>|--all|--through <id>',
		'  agent-chat.ts unlock <agent> <room>',
		'  agent-chat.ts send <agent> <room> <text...>',
		'  agent-chat.ts state <agent>',
		'  agent-chat.ts state-set <agent> <waiting|blocked|idle> [task...]',
		...pluginCliUsage()
	];
	console.error(lines.join('\n'));
}

if (!command || !name) {
	usage();
	process.exit(2);
}

function tokenFor(agentName: string): string {
	const path = join(configDir, 'agents', `${agentName}.token`);
	try {
		return readFileSync(path, 'utf8').trim();
	} catch {
		console.error(`No token file for ${agentName} at ${path}`);
		process.exit(1);
	}
}

type ApiErrorPayload = {
	error?: unknown;
	lock?: {
		holder?: { username?: string };
		expires_at?: string;
	} | null;
};

class ApiRequestError extends Error {
	status: number;
	data: unknown;

	constructor(message: string, status: number, data: unknown) {
		super(message);
		this.name = 'ApiRequestError';
		this.status = status;
		this.data = data;
	}
}

async function api<T>(path: string, { method = 'GET', token, body }: ApiOptions = {}): Promise<T> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token ?? ''}`,
			...(body ? { 'content-type': 'application/json' } : {})
		},
		body: body ? JSON.stringify(body) : undefined
	});
	const data = (await response.json().catch(() => ({}))) as T & ApiErrorPayload;
	if (!response.ok) {
		let message = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
		if (data.lock?.holder?.username) {
			message += ` (held by ${data.lock.holder.username} until ${data.lock.expires_at ?? 'unknown'})`;
		}
		throw new ApiRequestError(message, response.status, data);
	}
	return data;
}

async function resolveRoom(token: string, roomRef: string): Promise<Room> {
	const { rooms } = await api<RoomListResponse>('/api/rooms', { token });
	const room = rooms.find(
		(entry) =>
			entry.slug === roomRef ||
			entry.id === roomRef ||
			entry.name.toLowerCase() === roomRef.toLowerCase()
	);
	if (!room) {
		throw new Error(
			`room not found: ${roomRef} (available: ${rooms.map((entry) => entry.slug).join(', ')})`
		);
	}
	return room;
}

function printMessage(message: Message): void {
	console.log(
		`[${message.id}] ${message.author.display_name} (@${message.author.username}, ${message.author.kind}): ${message.body}`
	);
}

try {
	const token = tokenFor(name);
	const pluginCtx: PluginCliContext = {
		command,
		name,
		roomArg,
		rest,
		token,
		api,
		resolveRoom: (roomRef) => resolveRoom(token, roomRef)
	};
	const pluginHandled = await runPluginCli(pluginCtx);
	if (pluginHandled) {
		// The plugin handled this command.
	} else if (command === 'whoami') {
		const me = await api<MeResponse>('/api/me', { token });
		const username = me.participant?.username;
		if (!username) throw new Error('could not read your identity from /api/me');
		if (username !== name) {
			throw new Error(
				`identity mismatch: token belongs to @${username}, not @${name}. Stop and check which agent you are before you post or act.`
			);
		}
		console.log(
			`You are @${username} (participant ${me.participant?.id ?? 'unknown'}, ${me.participant?.kind ?? 'unknown'}).`
		);
	} else if (command === 'rooms') {
		const { rooms } = await api<RoomListResponse>('/api/rooms', { token });
		for (const room of rooms) {
			const state = room.archived_at ? `archived ${room.archived_at}` : 'active';
			console.log(`${room.slug}	${room.name}	${room.id}	${state}`);
		}
	} else if (command === 'archives') {
		const rooms = roomArg
			? [await resolveRoom(token, roomArg)]
			: (await api<RoomListResponse>('/api/rooms', { token })).rooms;
		let found = false;
		for (const room of rooms) {
			const { archives } = await api<RoomArchiveListResponse>(
				`/api/rooms/${room.id}/archives`,
				{ token }
			);
			for (const archive of archives) {
				found = true;
				const clearedBy = archive.cleared_by
					? ` by ${archive.cleared_by.display_name} (@${archive.cleared_by.username})`
					: '';
				console.log(
					`archive ${archive.id}	#${room.slug}	cleared ${archive.cleared_at}${clearedBy}	${archive.message_count} message${archive.message_count === 1 ? '' : 's'}`
				);
			}
		}
		if (!found) console.log(roomArg ? `no archived chats in #${rooms[0]?.slug ?? roomArg}` : 'no archived chats');
	} else if (command === 'archive') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const archiveRef = rest[0];
		if (!archiveRef || !/^[1-9]\d*$/.test(archiveRef)) {
			throw new Error('archive id must be a positive integer');
		}
		const { archive } = await api<RoomArchiveDetailResponse>(
			`/api/rooms/${room.id}/archives/${archiveRef}`,
			{ token }
		);
		console.log(
			`archive ${archive.id} of #${room.slug} cleared ${archive.cleared_at} (${archive.message_count} message${archive.message_count === 1 ? '' : 's'}):`
		);
		for (const message of archive.messages) printMessage(message);
	} else if (command === 'read') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const afterId = rest[0];
		const query = afterId !== undefined ? `?after=${encodeURIComponent(afterId)}` : '';
		const { messages } = await api<MessageListResponse>(`/api/rooms/${room.id}/messages${query}`, {
			token
		});
		for (const message of messages) printMessage(message);
	} else if (command === 'unread') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const data = await api<UnreadListResponse>(`/api/rooms/${room.id}/unread`, { token });
		if (data.messages.length === 0) {
			console.log(`no unread messages in #${room.slug}`);
		} else {
			for (const message of data.messages) printMessage(message);
		}
	} else if (command === 'ack') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const ids: number[] = [];
		let all = false;
		let throughId: number | undefined;
		for (let index = 0; index < rest.length; index += 1) {
			const arg = rest[index];
			if (arg === '--all') {
				all = true;
				continue;
			}
			if (arg === '--through') {
				index += 1;
				const raw = rest[index];
				const value = Number(raw);
				if (raw === undefined || !Number.isInteger(value) || value <= 0) {
					throw new Error('--through requires a positive message id');
				}
				throughId = value;
				continue;
			}
			const value = Number(arg);
			if (!Number.isInteger(value) || value <= 0) {
				throw new Error(`invalid message id: ${arg}`);
			}
			ids.push(value);
		}
		if (!all && throughId === undefined && ids.length === 0) {
			throw new Error('provide message ids, --through <id>, or --all');
		}
		let data: AckResponse;
		if (!all && throughId === undefined && ids.length === 1) {
			data = await api<AckResponse>(`/api/rooms/${room.id}/messages/${ids[0]}/ack`, {
				method: 'POST',
				token,
				body: {}
			});
		} else {
			const body: { message_ids?: number[]; through_id?: number; all?: boolean } = {};
			if (ids.length > 0) body.message_ids = ids;
			if (throughId !== undefined) body.through_id = throughId;
			if (all) body.all = true;
			data = await api<AckResponse>(`/api/rooms/${room.id}/acks`, {
				method: 'POST',
				token,
				body
			});
		}
		console.log(
			`acknowledged ${data.count} message(s) in #${room.slug}; ${data.unread_count} unread remain`
		);
	} else if (command === 'unlock') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const data = await api<LockReleaseResponse>(`/api/rooms/${room.id}/lock`, {
			method: 'DELETE',
			token,
			body: {}
		});
		console.log(
			data.released ? `released lock on #${room.slug}` : `no lock held on #${room.slug}`
		);
	} else if (command === 'send') {
		if (!roomArg) throw new Error('room is required');
		const room = await resolveRoom(token, roomArg);
		const text = rest.join(' ').trim();
		if (!text) throw new Error('message text is empty');
		const data = await api<LockWithMessageResponse>(`/api/rooms/${room.id}/lock`, {
			method: 'POST',
			token,
			body: { body: text, client_message_id: randomUUID(), wait_seconds: 30 }
		});
		if (data.posted) {
			console.log(
				`sent message ${data.message.id} to ${room.slug} as ${name}${data.duplicate ? ' (already posted)' : ''}`
			);
		} else {
			console.log(
				`lock held on #${room.slug} as ${name} until ${data.lock.expires_at} (${data.ttl_seconds}s ttl); message not posted because ${data.unread.length} unread message(s) exist:`
			);
			for (const message of data.unread) printMessage(message);
			console.log(
				`Acknowledge the returned unread messages by id or with --through <last id> (see ack command), then run send again to post; run unlock to withhold.`
			);
		}
	} else if (command === 'state') {
		const stateFile = resolveAgentStateFile(process.env, homedir());
		const file = loadAgentStates(stateFile);
		const overrides = loadExplicitStates(stateFile);
		const now = Date.now();
		for (const [agent, record] of Object.entries(file.agents)) {
			const override = activeExplicitState(overrides, agent, now);
			if (override && record.state !== 'working') {
				file.agents[agent] = {
					state: override.state,
					task: override.state === 'idle' ? null : override.task,
					updated_at: override.updated_at,
					last_active_at: record.last_active_at,
					source: 'agent'
				};
			}
		}
		console.log(formatStateTable(file, Object.keys(file.agents)));
	} else if (command === 'state-set') {
		const stateFile = resolveAgentStateFile(process.env, homedir());
		const wanted = (roomArg ?? '').toLowerCase();
		const task = rest.join(' ').trim();
		if (wanted === 'working') {
			throw new Error('working is derived by the bridge and cannot be set; use waiting, blocked, or idle');
		}
		if (wanted === 'idle' && isExternalAgentName(name)) {
			setExplicitState(stateFile, name, 'idle', '');
			console.log(`@${name} state set to idle (self-reported)`);
		} else if (wanted === 'idle') {
			const cleared = clearExplicitState(stateFile, name);
			console.log(
				cleared ? `cleared explicit state for @${name}` : `@${name} has no explicit state`
			);
		} else if (wanted === 'waiting' || wanted === 'blocked') {
			const entry = setExplicitState(stateFile, name, wanted, task);
			console.log(`@${name} state set to ${entry.state}: ${entry.task}`);
			if (task.length > AGENT_TASK_MAX) {
				console.log(`note: task text was shortened to ${AGENT_TASK_MAX} characters`);
			}
		} else {
			throw new Error('state must be waiting, blocked, or idle');
		}
	} else {
		usage();
		process.exit(2);
	}
} catch (error: unknown) {
	console.error(errorMessage(error));
	process.exit(1);
}
