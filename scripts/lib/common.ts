// Shared types and small helpers for chatroom-eval's TypeScript CLI scripts.
// Node runs these scripts directly through built-in TypeScript type stripping.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type ParticipantKind = 'human' | 'agent';

export type Participant = {
	id: string;
	username: string;
	display_name: string;
	kind: ParticipantKind;
};

export type Room = {
	id: string;
	slug: string;
	name: string;
	created_at?: string;
	last_message_id?: number | null;
	cleared_at?: string | null;
	archived_at?: string | null;
	forked_from_room_id?: string | null;
	forked_from_archive_id?: number | null;
	forked_message_count?: number;
};

export type Message = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: Participant;
};

export type RoomLock = {
	room_id: string;
	holder: Pick<Participant, 'id' | 'username' | 'display_name'>;
	acquired_at: string;
	expires_at: string;
};

export type LockQueueEntry = {
	position: number;
	participant: Pick<Participant, 'id' | 'username' | 'display_name'>;
};

export type LockState = {
	lock: RoomLock | null;
	queue: LockQueueEntry[];
};

export type RoomListResponse = { rooms: Room[] };
export type MessageListResponse = { messages: Message[] };

export const BOARD_STATUSES = ['todo', 'doing', 'blocked', 'done'] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

export type BoardCard = {
	id: number;
	room_id: string;
	title: string;
	details: string;
	owner: string | null;
	status: BoardStatus;
	position: number;
	created_by: Participant;
	created_at: string;
	updated_at: string;
};

export type RoomBoard = {
	room_id: string;
	cards: BoardCard[];
};

export type RoomBoardResponse = RoomBoard & { error?: string };
export type BoardCardResponse = {
	card?: BoardCard;
	deleted?: boolean;
	error?: string;
};

export type RoomArchiveSummary = {
	id: number;
	room_id: string;
	cleared_at: string;
	cleared_by: Pick<Participant, 'id' | 'username' | 'display_name'> | null;
	message_count: number;
};

export type RoomArchiveDetail = RoomArchiveSummary & {
	messages: Message[];
};

export type RoomArchiveListResponse = {
	archives: RoomArchiveSummary[];
};

export type RoomArchiveDetailResponse = {
	archive: RoomArchiveDetail;
};

export type LockWithMessageResponse =
	| {
			acquired: true;
			posted: true;
			duplicate: boolean;
			message: Message;
			lock: null;
			unread: [];
			ttl_seconds: number;
	  }
	| {
			acquired: true;
			posted: false;
			message: null;
			lock: RoomLock;
			unread: Message[];
			ttl_seconds: number;
	  };

export type UnreadListResponse = {
	messages: Message[];
	count: number;
};

export type AckResponse = {
	acknowledged: number[];
	count: number;
	unread_count: number;
};

export type LockReleaseResponse = {
	released: boolean;
	reason?: 'no_lock' | 'not_holder';
	error?: string;
	lock?: RoomLock | null;
};

export type MessagePostResponse = {
	message?: Message;
	duplicate?: boolean;
	error?: string;
	lock?: RoomLock | null;
	unread?: Message[];
};

export type HealthResponse = {
	ok: boolean;
	service?: string;
	rooms: number;
	messages: number;
	time?: string;
};

export type MeResponse = {
	participant?: Participant;
	via?: string;
	error?: string;
};

export type LoginResponse = {
	participant?: Participant;
	expires_at?: string;
	error?: string;
};

export type RoomCreateResponse = {
	room?: Room;
	error?: string;
};

export function resolveConfigDir(): string {
	return process.env.CHATROOM_EVAL_CONFIG_DIR ?? join(homedir(), '.config', 'chatroom-eval');
}

export function parseEnvFile(path: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
		const index = trimmed.indexOf('=');
		env[trimmed.slice(0, index)] = trimmed.slice(index + 1);
	}
	return env;
}

export function readAgentToken(agentName: string, tokenDir?: string): string {
	const directory = tokenDir ?? join(resolveConfigDir(), 'agents');
	return readFileSync(join(directory, `${agentName}.token`), 'utf8').trim();
}

export function formatAgentPrompt(messages: Pick<Message, 'id' | 'author' | 'body'>[]): string {
	return messages
		.map(
			(message) =>
				`#${message.id} / @${message.author.username}\n---\n\n${message.body}`
		)
		.join('\n\n');
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
