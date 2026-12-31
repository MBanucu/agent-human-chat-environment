#!/usr/bin/env node
// Bridge: watches agent-human-chat-environment rooms for every participant's messages and forwards them to
// herdr agents. Agent replies are posted through scripts/agent-chat.ts using their own bearer token file, or
// automatically from the agent's completed freebuff session transcript when the agent does not post itself.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	populateWorkspaceFromTemplates,
	resolveRepoDir,
	resolveTemplatesDir,
	resolveWorkspaceRoot
} from '../src/lib/server/agent-provisioning.ts';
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
	type MeResponse,
	type Room,
	type RoomListResponse
} from './lib/common.ts';
import { discoverAgentNames, parseExplicitAgentNames } from './lib/agent-discovery.ts';
import {
	parseEpisodeMemoryCandidates,
	type EpisodeMemoryCandidate
} from './lib/episode-candidates.ts';
import {
	freshSessionReminder,
	readContextStatus,
	resolveProjectsDir
} from './context-status.ts';
import {
	findFreebuffChatDir,
	freebuffTurnInProgress,
	hasFreebuffPrompt,
	hasNewFreebuffPrompt,
	NO_REPLY_MARKER,
	readFreebuffIntermediateMessages,
	readFreebuffTurnResult,
	snapshotFreebuffPrompt,
	snapshotFreebuffSession,
	type FreebuffPromptBaseline,
	type FreebuffSessionBaseline
} from './lib/freebuff-session.ts';
import {
	freebuffAgentActivity,
	HerdrStateSubscription,
	normalizeHerdrStatus,
	parseHerdrAgentList,
	resolveHerdrSocketPath,
	type HerdrAgentSnapshot
} from './lib/herdr-state.ts';
import {
	RecoveryManager,
	resolveRecoveryDir,
	resolveRecoveryModel
} from './lib/session-recovery.ts';
import { listFreebuffModelOptions } from '../src/lib/plugins/agents/freebuff-models.ts';
import {
	activeExplicitState,
	allAgentsIdle,
	decideIdlePoll,
	effectiveAgentState,
	idlePollPayload,
	isPollOpen,
	loadAgentSignals,
	loadAgentStates,
	loadExplicitStates,
	saveAgentStates,
	type AgentActivityState,
	type AgentStateRecord
} from './lib/agent-state.ts';
import { episodeIdFor } from './lib/tool-broker.ts';
import {
	buildContextForPrompt,
	contextRecallBudgetTokens,
	contextRecallModeFor
} from './lib/context-orchestrator.ts';

const BASE = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const CONFIG_DIR = resolveConfigDir();
const WORKSPACE_ROOT = resolveWorkspaceRoot();
const TEMPLATES_DIR = resolveTemplatesDir();
const REPO_DIR = resolveRepoDir();
const WORKSPACE_ARCHIVE_ROOT =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT?.trim() ||
	join(dirname(WORKSPACE_ROOT), 'agent-human-chat-environment-agent-archives');
const FIXED_AGENTS = parseExplicitAgentNames(process.env.CHAT_BRIDGE_AGENTS);
let agents: string[] = [];
const HERDR_BIN = process.env.HERDR_BIN ?? join(homedir(), 'bin', 'herdr');
const STATE_FILE =
	process.env.CHAT_BRIDGE_STATE ??
	join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'bridge-state.json');
const EPISODE_LOG =
	process.env.CHAT_BRIDGE_EPISODE_LOG?.trim() || join(dirname(STATE_FILE), 'episodes.jsonl');
const CONTEXT_MANIFEST_LOG =
	process.env.CHAT_BRIDGE_CONTEXT_MANIFEST_LOG?.trim() ||
	join(dirname(STATE_FILE), 'context-manifests.jsonl');
const POLL_MS = Number(process.env.CHAT_BRIDGE_POLL_MS ?? 1500);
const PROMPT_TIMEOUT_MS = Number(process.env.CHAT_BRIDGE_PROMPT_TIMEOUT_MS ?? 600000);
const PROMPT_SUBMIT_TIMEOUT_MS = Number(
	process.env.CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS ?? 30000
);
const RESET_TIMEOUT_MS = Number(process.env.CHAT_BRIDGE_RESET_TIMEOUT_MS ?? 10000);
const AUTO_POST_ENABLED = process.env.CHAT_BRIDGE_AUTO_POST !== '0';
const AUTO_POST_TIMEOUT_MS = Number(
	process.env.CHAT_BRIDGE_AUTO_POST_TIMEOUT_MS ?? PROMPT_TIMEOUT_MS
);
const AUTO_POST_EMPTY_GRACE_MS = Number(
	process.env.CHAT_BRIDGE_AUTO_POST_EMPTY_GRACE_MS ?? 3000
);
const SESSION_POLL_MS = Number(process.env.CHAT_BRIDGE_SESSION_POLL_MS ?? 1000);
const RECOVERY_ENABLED = process.env.CHAT_BRIDGE_RECOVERY !== '0';
const RECOVERY_DIR = resolveRecoveryDir(process.env, homedir());
const RECOVERY_MAX_ATTEMPTS = Number(process.env.CHAT_BRIDGE_RECOVERY_MAX_ATTEMPTS ?? 3);
const RECOVERY_BACKOFF_BASE_MS = Number(process.env.CHAT_BRIDGE_RECOVERY_BACKOFF_BASE_MS ?? 5000);
const RECOVERY_BACKOFF_MAX_MS = Number(process.env.CHAT_BRIDGE_RECOVERY_BACKOFF_MAX_MS ?? 60000);
const RECOVERY_WAIT_MS = Number(process.env.CHAT_BRIDGE_RECOVERY_WAIT_MS ?? 5000);
const RECOVERY_MAX_SIGNAL_AGE_MS = Number(process.env.CHAT_BRIDGE_RECOVERY_MAX_SIGNAL_AGE_MS ?? 300000);
const RECOVERY_MAX_FRESH_RUNS = Number(process.env.CHAT_BRIDGE_RECOVERY_MAX_FRESH_RUNS ?? 1);
const AGENT_STATE_FILE =
	process.env.CHAT_AGENT_STATE?.trim() || join(dirname(STATE_FILE), 'agent-state.json');
// herdr is the runtime-state authority for the managed freebuff agents: the
// label is working while herdr shows the agent working/running and idle while
// herdr shows it idle/ready. Bridge bookkeeping is only the fallback when herdr
// has no entry or no readable status.
const HERDR_STATE_ENABLED = process.env.CHAT_BRIDGE_HERDR_STATE !== '0';
// Fallback snapshot refresh interval; the event subscription keeps state live.
const HERDR_STATE_POLL_MS = Number(process.env.CHAT_BRIDGE_HERDR_STATE_POLL_MS ?? 2000);
const IDLE_POLL_ENABLED = process.env.CHAT_BRIDGE_IDLE_POLL !== '0';
const IDLE_POLL_MS = Number(process.env.CHAT_BRIDGE_IDLE_POLL_MS ?? 300000);
const IDLE_POLL_COOLDOWN_MS = Number(process.env.CHAT_BRIDGE_IDLE_POLL_COOLDOWN_MS ?? 6 * 60 * 60 * 1000);
const IDLE_POLL_OPEN_WINDOW_MS = Number(
	process.env.CHAT_BRIDGE_IDLE_POLL_OPEN_WINDOW_MS ?? 24 * 60 * 60 * 1000
);
const IDLE_POLL_ROOM_SLUG = process.env.CHAT_BRIDGE_IDLE_POLL_ROOM?.trim() || 'general';
// Agents that participate in the room but are not managed by this bridge
// (no herdr pane here). They are listed in the state file so the all-idle
// check uses the full room roster. The bridge has no measurement of their
// work: a room message can be read without starting a turn, and a turn can
// end without a room post, so a guess from messages is wrong in both
// directions. They stay `unknown` until the agent reports itself with
// `agent-chat.ts state-set <agent> idle|waiting|blocked`. `unknown` never
// counts as idle, so the all-idle poll stays safe.
const EXTRA_AGENTS =
	parseExplicitAgentNames(process.env.CHAT_BRIDGE_EXTRA_AGENTS ?? 'hermes,muse') ?? [];
// Intermediate transcript blocks are batched per agent: the window starts at the
// first queued block of a batch and is not extended by newer blocks.
const INTERMEDIATE_BATCH_MS = (() => {
	const raw = process.env.CHAT_BRIDGE_INTERMEDIATE_BATCH_MS;
	if (raw === undefined || raw.trim() === '') return 30_000;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 30_000;
})();
// Intermediate blocks that mention another participant or report an error,
// blocker, or risky/irreversible step flush at once instead of waiting for the
// batch window. A false positive only flushes a batch early.
const INTERMEDIATE_URGENT_PATTERN =
	/\b(?:error|errors|failed|failing|failure|blocker|blocked|exception|traceback|irreversible|destructive|risk|risky|force[- ]?push(?:ed|ing)?|delete|deleting|deleted|drop\s+table|truncate|overwrite|overwriting|deploy|deploying|deployed|deployment|merge|merging|merged|rollback|revert|reverting|reverted)\b/i;
const RETRY_BASE_MS = Number(process.env.CHAT_BRIDGE_RETRY_BASE_MS ?? 2000);
const RETRY_MAX_MS = Number(process.env.CHAT_BRIDGE_RETRY_MAX_MS ?? 60000);
const CONFIRM_TIMEOUT_MS = Number(process.env.CHAT_BRIDGE_CONFIRM_TIMEOUT_MS ?? 300000);
const MAX_CHAT_MESSAGE_LENGTH = 8000;
const BRIDGE_PROMPT_FOOTER = `[bridge] Text you write during a turn is posted to the chat automatically as it appears, and your final answer is posted when the turn completes. Use ${NO_REPLY_MARKER} only for a turn where nothing should be posted: then the whole final answer must be exactly ${NO_REPLY_MARKER} and the turn must contain no other text. Never add ${NO_REPLY_MARKER} after a real answer. Team rule: everyone may research, plan and review in chat; for repo changes prefer a GitHub branch and pull request in one dedicated workspace per task inside your own working directory; code used on the system but not on GitHub needs a chat proposal for integrating it into GitHub; start a system action task only after the chat has clearly named you as its single owner. If this turn produced a durable fact or lesson for future sessions, end your final answer with up to three lines: MEMORY: <kind> | <confidence 0-1> | <one-sentence text> | source: <file, PR, commit or message id>, where kind is fact, preference, rule, lesson or observation. Extracted MEMORY lines stay non-recallable candidates until owner approval.`;

type RoutedMessage = Message & {
	roomSlug: string;
	roomName: string;
	roomClearedAt: string | null;
};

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

type AutoPostJob = {
	roomId: string;
	roomSlug: string;
	roomClearedAt: string | null;
	baseline: FreebuffSessionBaseline;
	afterMessageId: number;
};

type PendingAutoPost = Omit<AutoPostJob, 'baseline'>;

type HerdrStateSnapshot = {
	kind: string;
	status: string;
	stateSeq: number;
	revision: number;
	turnSeq: number;
};

type DeliveryProbe =
	| { mode: 'transcript'; sessionDir: string | null; matchCount: number }
	| { mode: 'herdr'; before: HerdrStateSnapshot | null };

type OutboxEntry = {
	messageId: number;
	roomId: string;
	roomSlug: string;
	roomName: string;
	roomClearedAt: string | null;
	message: Message;
	attempts: number;
	nextAttemptAt: number;
	acceptedAt?: number;
	lastError?: string;
	probe?: DeliveryProbe;
};

const outbox = new Map<string, Map<number, OutboxEntry>>();
const pumpChains = new Map<string, Promise<void>>();
const autoPostChains = new Map<string, Promise<void>>();
const autoPostBaselines = new Map<string, FreebuffSessionBaseline>();
const pendingAutoPosts = new Map<string, PendingAutoPost>();
const cursors = new Map<string, number>();
const clearMarkers = new Map<string, string | null>();
const lastDeliveredMessageIds = new Map<string, number>();
const lastRooms = new Map<string, { roomId: string; roomSlug: string }>();
const activeAutoPosts = new Set<string>();
const agentLastActive = new Map<string, string>();
const effectiveStates: Record<string, AgentStateRecord> = {};
// Latest herdr snapshot per pane id, refreshed from `herdr agent list` and kept
// current by the events.subscribe stream.
let herdrSnapshots = new Map<string, HerdrAgentSnapshot>();
let herdrSubscription: HerdrStateSubscription | null = null;
let herdrSubscribedPanes = '';
let herdrRefreshInFlight = false;
const roomActivity = new Map<string, { lastHumanMessageId: number; lastAgentMessageId: number }>();
const lastIdlePollAt = new Map<string, number>();
const idleSinceByRoom = new Map<string, number | null>();
let idlePollArmed = true;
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

function loadOutboxEntry(raw: unknown): OutboxEntry | null {
	if (!raw || typeof raw !== 'object') return null;
	const entry = raw as Record<string, unknown>;
	if (typeof entry.messageId !== 'number' || !Number.isInteger(entry.messageId)) return null;
	const message = entry.message;
	if (!message || typeof message !== 'object') return null;
	const record = message as Record<string, unknown>;
	if (typeof record.id !== 'number' || typeof record.body !== 'string') return null;
	const author = record.author;
	if (!author || typeof author !== 'object') return null;
	const authorName = (author as Record<string, unknown>).username;
	if (typeof authorName !== 'string') return null;
	if (typeof entry.roomId !== 'string' || typeof entry.roomSlug !== 'string') return null;
	const loaded: OutboxEntry = {
		messageId: entry.messageId,
		roomId: entry.roomId,
		roomSlug: entry.roomSlug,
		roomName: typeof entry.roomName === 'string' ? entry.roomName : entry.roomSlug,
		roomClearedAt: entry.roomClearedAt === null || typeof entry.roomClearedAt === 'string' ? entry.roomClearedAt : null,
		message: message as Message,
		attempts: typeof entry.attempts === 'number' && Number.isFinite(entry.attempts) && entry.attempts >= 0 ? Math.floor(entry.attempts) : 0,
		nextAttemptAt: typeof entry.nextAttemptAt === 'number' && Number.isFinite(entry.nextAttemptAt) ? entry.nextAttemptAt : 0
	};
	if (typeof entry.acceptedAt === 'number' && Number.isFinite(entry.acceptedAt)) {
		loaded.acceptedAt = entry.acceptedAt;
	}
	if (typeof entry.lastError === 'string') loaded.lastError = entry.lastError;
	const probe = entry.probe;
	if (probe && typeof probe === 'object') {
		const candidate = probe as {
			mode?: unknown;
			before?: unknown;
			sessionDir?: unknown;
			matchCount?: unknown;
		};
		const before = candidate.before;
		const validBefore =
			before && typeof before === 'object' &&
			typeof (before as Record<string, unknown>).kind === 'string' &&
			typeof (before as Record<string, unknown>).status === 'string'
				? ({
					kind: String((before as Record<string, unknown>).kind),
					status: String((before as Record<string, unknown>).status),
					stateSeq: Number((before as Record<string, unknown>).stateSeq ?? 0),
					revision: Number((before as Record<string, unknown>).revision ?? 0),
					turnSeq: Number((before as Record<string, unknown>).turnSeq ?? 0)
				} as HerdrStateSnapshot)
				: null;
		if (candidate.mode === 'transcript') {
			const matchCount = candidate.matchCount;
			loaded.probe = {
				mode: 'transcript',
				sessionDir: typeof candidate.sessionDir === 'string' ? candidate.sessionDir : null,
				matchCount:
					typeof matchCount === 'number' && Number.isFinite(matchCount) && matchCount >= 0
						? Math.floor(matchCount)
						: 0
			};
		} else if (candidate.mode === 'herdr') loaded.probe = { mode: 'herdr', before: validBefore };
	}
	return loaded;
}

function loadState(): void {
	try {
		const raw: unknown = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
		if (!raw || typeof raw !== 'object') return;
		const state = raw as {
			cursors?: unknown;
			cleared?: unknown;
			outbox?: unknown;
			autoPost?: unknown;
			pendingAutoPosts?: unknown;
			recoveries?: unknown;
			lastDelivered?: unknown;
			lastRooms?: unknown;
			activity?: unknown;
			idlePolls?: unknown;
		};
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
		if (state.outbox && typeof state.outbox === 'object') {
			for (const [agentName, entries] of Object.entries(state.outbox as Record<string, unknown>)) {
				if (!entries || typeof entries !== 'object') continue;
				const pending = new Map<number, OutboxEntry>();
				for (const rawEntry of Object.values(entries as Record<string, unknown>)) {
					const parsed = loadOutboxEntry(rawEntry);
					if (parsed) pending.set(parsed.messageId, parsed);
				}
				if (pending.size > 0) outbox.set(agentName, pending);
			}
		}
		loadAutoPostBaselines(state.autoPost);
		loadPendingAutoPosts(state.pendingAutoPosts);
		if (state.lastDelivered && typeof state.lastDelivered === 'object') {
			for (const [name, id] of Object.entries(state.lastDelivered as Record<string, unknown>)) {
				if (typeof id === 'number' && Number.isInteger(id)) lastDeliveredMessageIds.set(name, id);
			}
		}
		if (state.lastRooms && typeof state.lastRooms === 'object') {
			for (const [name, value] of Object.entries(state.lastRooms as Record<string, unknown>)) {
				if (!value || typeof value !== 'object') continue;
				const room = value as Record<string, unknown>;
				if (typeof room.roomId === 'string' && typeof room.roomSlug === 'string') {
					lastRooms.set(name, { roomId: room.roomId, roomSlug: room.roomSlug });
				}
			}
		}
		if (state.activity && typeof state.activity === 'object') {
			for (const [roomId, value] of Object.entries(state.activity as Record<string, unknown>)) {
				if (!value || typeof value !== 'object') continue;
				const record = value as Record<string, unknown>;
				const human = record.lastHumanMessageId;
				const agent = record.lastAgentMessageId;
				if (Number.isInteger(human) && Number.isInteger(agent)) {
					roomActivity.set(roomId, {
						lastHumanMessageId: human as number,
						lastAgentMessageId: agent as number
					});
				}
			}
		}
		if (state.idlePolls && typeof state.idlePolls === 'object') {
			for (const [roomId, value] of Object.entries(state.idlePolls as Record<string, unknown>)) {
				if (typeof value === 'number' && Number.isFinite(value)) lastIdlePollAt.set(roomId, value);
			}
		}
		recoveryManager.load(state.recoveries);
	} catch {
		// first run
	}
}

function loadPendingAutoPosts(raw: unknown): void {
	if (!raw || typeof raw !== 'object') return;
	for (const [agentName, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== 'object') continue;
		const record = value as Record<string, unknown>;
		if (
			typeof record.roomId !== 'string' ||
			typeof record.roomSlug !== 'string' ||
			!Number.isInteger(record.afterMessageId)
		) {
			continue;
		}
		const roomClearedAt =
			record.roomClearedAt === null || typeof record.roomClearedAt === 'string'
				? record.roomClearedAt
				: null;
		pendingAutoPosts.set(agentName, {
			roomId: record.roomId,
			roomSlug: record.roomSlug,
			roomClearedAt,
			afterMessageId: record.afterMessageId as number
		});
	}
}

function loadAutoPostBaselines(raw: unknown): void {
	if (!raw || typeof raw !== 'object') return;
	for (const [agentName, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== 'object') continue;
		const record = value as Record<string, unknown>;
		const ids = (list: unknown): Set<string> =>
			new Set(
				Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []
			);
		autoPostBaselines.set(agentName, {
			sessionDir: typeof record.sessionDir === 'string' ? record.sessionDir : null,
			aiMessageIds: ids(record.aiMessageIds),
			postedTextBlocks: ids(record.postedTextBlocks)
		});
	}
}

function serializeAutoPostBaselines(): Record<string, unknown> {
	return Object.fromEntries(
		[...autoPostBaselines.entries()].map(([agentName, baseline]) => [
			agentName,
			{
				sessionDir: baseline.sessionDir,
				aiMessageIds: [...baseline.aiMessageIds],
				postedTextBlocks: [...baseline.postedTextBlocks]
			}
		])
	);
}

function currentFreshSession(name: string): {
	sessionId: string | null;
	model: string | null;
	runs: number;
} {
	const projectsDir = resolveProjectsDir();
	const status = readContextStatus(projectsDir, name);
	let model: string | null = null;
	if (status.session) {
		try {
			const logPath = join(projectsDir, name, 'chats', status.session, 'log.jsonl');
			for (const line of readFileSync(logPath, 'utf8').split('\n')) {
				if (!line.trim()) continue;
				try {
					const parsed = JSON.parse(line) as { data?: { model?: unknown } };
					const found = parsed.data?.model;
					if (typeof found === 'string' && found.trim()) model = found.trim();
				} catch {
					// Ignore a malformed log line.
				}
			}
		} catch {
			// The fresh session log can still be appearing.
		}
	}
	return { sessionId: status.session, model, runs: status.runs };
}

function saveState(): void {
	mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 });
	const tempFile = `${STATE_FILE}.${process.pid}.tmp`;
	const data = JSON.stringify(
		{
			cursors: Object.fromEntries(cursors),
			cleared: Object.fromEntries(clearMarkers),
			outbox: Object.fromEntries(
				[...outbox.entries()].map(([agentName, pending]) => [
					agentName,
					Object.fromEntries([...pending.entries()].map(([messageId, entry]) => [String(messageId), entry]))
				])
			),
			autoPost: serializeAutoPostBaselines(),
			pendingAutoPosts: Object.fromEntries(pendingAutoPosts),
			recoveries: recoveryManager.serialize(),
			lastDelivered: Object.fromEntries(lastDeliveredMessageIds),
			lastRooms: Object.fromEntries(lastRooms),
			activity: Object.fromEntries(roomActivity),
			idlePolls: Object.fromEntries(lastIdlePollAt),
			updatedAt: new Date().toISOString()
		},
		null,
		2
	);
	// Atomic replace keeps a concurrent reader (or a crash) from seeing a
	// truncated state file, which used to flake the outbox timing check.
	try {
		writeFileSync(tempFile, data, { mode: 0o600 });
		renameSync(tempFile, STATE_FILE);
	} catch (error) {
		try {
			rmSync(tempFile, { force: true });
		} catch {
			// Best-effort cleanup of the temp file.
		}
		throw error;
	}
}

function targetsFor(message: Message): string[] {
	const author = String(message.author.username).toLowerCase();
	return agents.filter((agent) => agent.toLowerCase() !== author);
}

function isHermesAdapterNotice(message: Message): boolean {
	if (message.author.username.toLowerCase() !== 'hermes') return false;
	const body = message.body.trim();
	return (
		/^\(no reply needed\b/i.test(body) ||
		/^\[no-reply\]\s*$/i.test(body) ||
		/^💾\s*Self-improvement review\b/i.test(body) ||
		/^↪\s*Redirected current run\b/i.test(body) ||
		/^Stopped before this turn started\b/i.test(body) ||
		/^⚡\s*Interrupting current task\b/i.test(body) ||
		/^⏩\s*Steered into current run\b/i.test(body) ||
		/^⏳\s*(?:Queued for the next turn|Subagent working)\b/i.test(body) ||
		/^⏳\s*Working\s+—/i.test(body) ||
		/^⏳\s*Compressing context\b/i.test(body) ||
		/^✅\s*Background task finished\b/i.test(body) ||
		/^⚠️?\s*Your message was interrupted before processing started\b/i.test(body) ||
		/^⚠️?\s*Hermes already received a different message under this message id\b/i.test(body)
	);
}

function refreshAgents(): void {
	if (FIXED_AGENTS !== null) return;
	const discovered = discoverAgentNames(CONFIG_DIR);
	const previous = agents;
	agents = discovered;
	for (const name of previous) {
		if (!discovered.includes(name)) {
			autoPostChains.delete(name);
			autoPostBaselines.delete(name);
			log(`agent ${name} no longer active`);
		}
	}
	for (const name of discovered) {
		if (!previous.includes(name)) {
			log(`discovered new agent ${name}`);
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

function chatBody(text: string): string {
	if (text.length <= MAX_CHAT_MESSAGE_LENGTH) return text;
	return `${text.slice(0, MAX_CHAT_MESSAGE_LENGTH - 16)}\n[truncated]`;
}

async function agentAlreadyReplied(
	name: string,
	roomId: string,
	afterId: number,
	text: string
): Promise<boolean> {
	const data = await api<MessageListResponse>(`/api/rooms/${roomId}/messages?after=${afterId}`, {
		token: watcherToken
	});
	const author = name.toLowerCase();
	const body = chatBody(text);
	return (data.messages ?? []).some(
		(message) =>
			message.author.username.toLowerCase() === author &&
			(message.body === text || message.body === body)
	);
}

type EpisodeRecord = {
	id: string;
	agent: string;
	roomId: string;
	roomSlug: string;
	promptMessageId: number;
	replyMessageId: number | null;
	transcriptMessageId: string | null;
	sessionDir: string | null;
	// 'unknown' until an objective score exists; 'failure' for a turn error.
	result: 'unknown' | 'failure';
	memoryIdsUsed: string[];
	memoryCandidates?: EpisodeMemoryCandidate[];
};

// Shadow-mode learning capture: append one episode line per auto-posted final
// answer. Nothing is injected into prompts, and a write failure never affects
// posting.
function recordEpisode(episode: EpisodeRecord): void {
	try {
		mkdirSync(dirname(EPISODE_LOG), { recursive: true, mode: 0o700 });
		appendFileSync(
			EPISODE_LOG,
			JSON.stringify({ ts: new Date().toISOString(), shadow: true, ...episode }) + '\n',
			{ mode: 0o600 }
		);
	} catch (error: unknown) {
		log(
			`episode capture error for ${episode.agent} in #${episode.roomSlug}: ${errorMessage(error)}`
		);
	}
}

async function postAgentMessage(
	name: string,
	roomId: string,
	roomSlug: string,
	text: string,
	kind: 'final' | 'intermediate' = 'final'
): Promise<number | null> {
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
				kind === 'intermediate'
					? `auto-posted intermediate ${name} message ${result.message.id} in #${roomSlug} from freebuff session transcript`
					: `auto-posted ${name} message ${result.message.id} in #${roomSlug} from freebuff session transcript`
			);
			return result.message.id;
		}
		const unread = result.unread ?? [];
		if (!unread.length) {
			log(`auto-post for ${name} in #${roomSlug} was not posted and returned no unread messages`);
			return null;
		}
		await api<AckResponse>(`/api/rooms/${roomId}/acks`, {
			method: 'POST',
			token,
			body: { message_ids: unread.map((message) => message.id) }
		});
	}
	log(`auto-post for ${name} in #${roomSlug} failed after acknowledging unread messages`);
	return null;
}

const recoveryManager = new RecoveryManager(
	{
		runHerdr: (args, timeout) => run(HERDR_BIN, args, timeout),
		pendingFor: (name) =>
			[...(outbox.get(name)?.values() ?? [])].map((entry) => ({
				messageId: entry.messageId,
				roomId: entry.roomId,
				roomSlug: entry.roomSlug,
				roomClearedAt: entry.roomClearedAt
			})),
		resetPendingFor: (name, minMessageIdExclusive) => {
			const pending = outbox.get(name);
			let reset = 0;
			if (pending) {
				for (const entry of [...pending.values()]) {
					if (minMessageIdExclusive !== null && entry.messageId <= minMessageIdExclusive) {
						pending.delete(entry.messageId);
						log(`dropped already delivered message ${entry.messageId} for ${name} after recovery`);
						continue;
					}
					entry.acceptedAt = undefined;
					entry.probe = undefined;
					entry.lastError = undefined;
					entry.nextAttemptAt = Date.now();
					reset += 1;
				}
				if (pending.size === 0) outbox.delete(name);
			}
			// A recovered session has a new transcript and answer baseline.
			autoPostBaselines.delete(name);
			pendingAutoPosts.delete(name);
			log(`reset ${reset} queued message(s) for ${name} to replay once after recovery`);
		},
		lastDeliveredMessageId: (name) => lastDeliveredMessageIds.get(name) ?? null,
		lastRoom: (name) => lastRooms.get(name) ?? null,
		freshSessionFor: (name) => currentFreshSession(name),
		resolveModel: async (model) => {
			try {
				return resolveRecoveryModel(model, await listFreebuffModelOptions());
			} catch {
				// A catalog outage must not block recovery of an accepted model value.
				return { launch: model, accepted: [model] };
			}
		},
		verifyIdentity: async (name) => {
			try {
				const token = readAgentToken(name);
				const me = await api<MeResponse>('/api/me', { token });
				const username = me.participant?.username;
				if (!username) return { ok: false, detail: 'whoami could not read an identity' };
				if (username !== name) return { ok: false, detail: `token belongs to @${username}` };
				return { ok: true, detail: `@${username}` };
			} catch (error: unknown) {
				return { ok: false, detail: errorMessage(error) };
			}
		},
		postNotice: async (text) => {
			const sender = agents[0];
			const room = rooms.find((entry) => entry.slug === 'general') ?? rooms[0];
			if (!sender || !room) {
				log('recovery notice could not be posted: no sender or room');
				return;
			}
			await postAgentMessage(sender, room.id, room.slug, text, 'final');
		},
		postAlert: async (name, text) => {
			const sender = agents.find((agent) => agent !== name) ?? agents[0];
			const preferred = lastRooms.get(name);
			const room = rooms.find((entry) => entry.id === preferred?.roomId) ?? rooms[0];
			if (!sender || !room) {
				log(`recovery alert for ${name} could not be posted: no sender or room`);
				return;
			}
			await postAgentMessage(sender, room.id, room.slug, text, 'final');
		},
		saveState: () => saveState(),
		log: (line) => log(line),
		sleep: (ms) => sleep(ms),
		now: () => Date.now()
	},
	{
		signalsDir: RECOVERY_DIR,
		maxAttempts: RECOVERY_MAX_ATTEMPTS,
		backoffBaseMs: RECOVERY_BACKOFF_BASE_MS,
		backoffMaxMs: RECOVERY_BACKOFF_MAX_MS,
		oldPaneGoneTimeoutMs: RECOVERY_WAIT_MS,
		verifyTimeoutMs: RECOVERY_WAIT_MS * 3,
		pollMs: 100,
		maxSignalAgeMs: RECOVERY_MAX_SIGNAL_AGE_MS,
		maxFreshRuns: RECOVERY_MAX_FRESH_RUNS
	}
);

type PendingIntermediate = {
	blockKey: string;
	text: string;
	// Local queue time of the block. The batch window starts at the first
	// pending block and newer blocks never move it.
	queuedAt: number;
	// Already posted chunks of an oversized single block, so a retry does not
	// post the same chunk twice.
	sentChunks: number;
};

function hasOtherMention(text: string, authorName: string): boolean {
	const mention = /(?:^|[^A-Za-z0-9_.-])@([A-Za-z0-9][A-Za-z0-9_-]*)/g;
	for (const match of text.matchAll(mention)) {
		const mentioned = match[1];
		if (mentioned && mentioned.toLowerCase() !== authorName.toLowerCase()) return true;
	}
	return false;
}

function isUrgentIntermediate(text: string, authorName: string): boolean {
	return hasOtherMention(text, authorName) || INTERMEDIATE_URGENT_PATTERN.test(text);
}

function formatIntermediateBatch(blocks: PendingIntermediate[]): string {
	const count = blocks.length;
	const header = `[intermediate progress update — ${count} block${count === 1 ? '' : 's'}]`;
	const parts = blocks.map(
		(block) => `[${new Date(block.queuedAt).toISOString()}]\n${block.text}`
	);
	return [header, ...parts].join('\n\n');
}

function splitChatText(text: string): string[] {
	const chunks: string[] = [];
	let rest = text;
	while (rest.length > MAX_CHAT_MESSAGE_LENGTH) {
		let cut = rest.lastIndexOf('\n', MAX_CHAT_MESSAGE_LENGTH);
		if (cut < Math.floor(MAX_CHAT_MESSAGE_LENGTH / 2)) {
			cut = rest.lastIndexOf(' ', MAX_CHAT_MESSAGE_LENGTH);
		}
		if (cut < Math.floor(MAX_CHAT_MESSAGE_LENGTH / 2)) cut = MAX_CHAT_MESSAGE_LENGTH;
		const chunk = rest.slice(0, cut).trimEnd();
		if (chunk) chunks.push(chunk);
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0) chunks.push(rest);
	return chunks;
}

async function autoPostAnswer(
	name: string,
	roomId: string,
	roomSlug: string,
	roomClearedAt: string | null,
	baseline: FreebuffSessionBaseline,
	afterMessageId: number
): Promise<boolean> {
	if (!AUTO_POST_ENABLED) return true;
	const deadline = Date.now() + AUTO_POST_TIMEOUT_MS;
	let emptySince: number | null = null;
	const pendingIntermediates: PendingIntermediate[] = [];
	// Blocks stay queued until their batch posts successfully, so a failed post
	// retries without queueing the same transcript block twice.
	const queuedBlocks = new Set<string>();

	const dropPending = (reason: string): void => {
		if (pendingIntermediates.length === 0) return;
		log(
			`dropped ${pendingIntermediates.length} pending intermediate block(s) for ${name} in #${roomSlug}: ${reason}`
		);
		for (const block of pendingIntermediates) baseline.postedTextBlocks.add(block.blockKey);
		pendingIntermediates.length = 0;
		queuedBlocks.clear();
	};

	const flushPendingIntermediates = async (reason: string): Promise<boolean> => {
		if (pendingIntermediates.length === 0) return true;
		let flushed = 0;
		while (pendingIntermediates.length > 0) {
			// Group as many pending blocks as fit in one room message.
			const group: PendingIntermediate[] = [];
			for (const block of pendingIntermediates) {
				if (
					group.length > 0 &&
					formatIntermediateBatch([...group, block]).length > MAX_CHAT_MESSAGE_LENGTH
				) {
					break;
				}
				group.push(block);
			}
			const batchText = formatIntermediateBatch(group);
			let failed = false;
			if (group.length === 1 && batchText.length > MAX_CHAT_MESSAGE_LENGTH) {
				// A single block larger than the room limit is split into chunks.
				const block = group[0]!;
				const chunks = splitChatText(batchText);
				while (block.sentChunks < chunks.length) {
					const postedId = await postAgentMessage(
						name,
						roomId,
						roomSlug,
						chunks[block.sentChunks]!,
						'intermediate'
					);
					if (postedId === null) {
						failed = true;
						break;
					}
					block.sentChunks += 1;
				}
			} else {
				const postedId = await postAgentMessage(
					name,
					roomId,
					roomSlug,
					batchText,
					'intermediate'
				);
				if (postedId === null) failed = true;
			}
			if (failed) {
				log(
					`intermediate batch flush failed for ${name} in #${roomSlug}; kept ${pendingIntermediates.length} block(s) pending`
				);
				break;
			}
			for (const block of group) {
				baseline.postedTextBlocks.add(block.blockKey);
				const index = pendingIntermediates.findIndex(
					(entry) => entry.blockKey === block.blockKey
				);
				if (index !== -1) pendingIntermediates.splice(index, 1);
			}
			flushed += group.length;
		}
		if (flushed > 0) {
			saveState();
			log(
				`flushed intermediate batch for ${name} in #${roomSlug} (${flushed} block(s), reason=${reason}, still pending=${pendingIntermediates.length})`
			);
		}
		return pendingIntermediates.length === 0;
	};

	for (;;) {
		const activeRoom = rooms.find((room) => room.id === roomId);
		if (!activeRoom || (activeRoom.cleared_at ?? null) !== roomClearedAt) {
			dropPending('room was cleared');
			log(`skipped auto-post for ${name} in #${roomSlug}: room was cleared`);
			return true;
		}
		for (const intermediate of readFreebuffIntermediateMessages(name, null, baseline)) {
			if (queuedBlocks.has(intermediate.blockKey)) continue;
			if (await agentAlreadyReplied(name, roomId, afterMessageId, intermediate.text)) {
				baseline.postedTextBlocks.add(intermediate.blockKey);
				log(
					`skipped auto-post intermediate for ${name} in #${roomSlug}: agent already replied after message ${afterMessageId}`
				);
				continue;
			}
			const queuedAt = Date.now();
			// Flush the current batch early if adding this block would exceed the room limit.
			if (
				pendingIntermediates.length > 0 &&
				formatIntermediateBatch([
					...pendingIntermediates,
					{ blockKey: intermediate.blockKey, text: intermediate.text, queuedAt, sentChunks: 0 }
				]).length > MAX_CHAT_MESSAGE_LENGTH
			) {
				await flushPendingIntermediates('size-cap');
			}
			pendingIntermediates.push({
				blockKey: intermediate.blockKey,
				text: intermediate.text,
				queuedAt,
				sentChunks: 0
			});
			queuedBlocks.add(intermediate.blockKey);
			log(
				`queued intermediate block ${intermediate.blockKey} for ${name} in #${roomSlug} (${pendingIntermediates.length} pending)`
			);
			if (isUrgentIntermediate(intermediate.text, name)) {
				await flushPendingIntermediates('urgent');
			}
		}
		const batchStart = pendingIntermediates[0]?.queuedAt;
		if (batchStart !== undefined && Date.now() - batchStart >= INTERMEDIATE_BATCH_MS) {
			await flushPendingIntermediates('timer');
		}
		const result = readFreebuffTurnResult(name, null, baseline);
		if (result.status === 'answer') {
			if (await agentAlreadyReplied(name, roomId, afterMessageId, result.text)) {
				baseline.aiMessageIds.add(result.messageId);
				dropPending('agent already replied');
				log(
					`skipped auto-post for ${name} in #${roomSlug}: agent already replied after message ${afterMessageId}`
				);
				return true;
			}
			// Keep the job pending when the final-answer flush fails so the
			// unposted progress and this answer are retried on resume instead
			// of silently dropping the progress before posting the answer.
			const flushed = await flushPendingIntermediates('final-answer');
			if (!flushed) {
				log(
					`kept auto-post job pending for ${name} in #${roomSlug}: final-answer flush failed with ${pendingIntermediates.length} intermediate block(s) still pending`
				);
				return false;
			}
			baseline.aiMessageIds.add(result.messageId);
			const replyMessageId = await postAgentMessage(name, roomId, roomSlug, result.text);
			if (replyMessageId !== null) {
				recordEpisode({
					id: episodeIdFor(name, afterMessageId),
					agent: name,
					roomId,
					roomSlug,
					promptMessageId: afterMessageId,
					replyMessageId,
					transcriptMessageId: result.messageId,
					sessionDir: baseline.sessionDir,
					result: 'unknown',
					memoryIdsUsed: [],
					memoryCandidates: parseEpisodeMemoryCandidates(result.text)
				});
			}
			return true;
		}
		if (result.status === 'error') {
			baseline.aiMessageIds.add(result.messageId);
			await flushPendingIntermediates('turn-error');
						recordEpisode({
				id: episodeIdFor(name, afterMessageId),
				agent: name,
				roomId,
				roomSlug,
				promptMessageId: afterMessageId,
				replyMessageId: null,
				transcriptMessageId: result.messageId,
				sessionDir: baseline.sessionDir,
				result: 'failure',
				memoryIdsUsed: []
			});
			log(
				`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} ended with an error`
			);
			return true;
		}
		if (result.status === 'empty') {
			if (emptySince === null) emptySince = Date.now();
			if (Date.now() - emptySince >= AUTO_POST_EMPTY_GRACE_MS) {
				baseline.aiMessageIds.add(result.messageId);
				await flushPendingIntermediates('turn-end');
				log(
					`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} has no final text`
				);
				return true;
			}
			await sleep(SESSION_POLL_MS);
			continue;
		}
		if (result.status === 'no-reply') {
			baseline.aiMessageIds.add(result.messageId);
			await flushPendingIntermediates('turn-end');
			log(
				`skipped auto-post for ${name} in #${roomSlug}: session message ${result.messageId} marked no-reply`
			);
			return true;
		}
		if (Date.now() >= deadline) {
			await flushPendingIntermediates('turn-end-timeout');
			log(`auto-post timed out waiting for ${name} in #${roomSlug}`);
			return false;
		}
		await sleep(SESSION_POLL_MS);
	}
}

function autoPostBaselineFor(name: string): FreebuffSessionBaseline {
	const existing = autoPostBaselines.get(name);
	if (existing) return existing;
	const fresh = snapshotFreebuffSession(name, null);
	autoPostBaselines.set(name, fresh);
	saveState();
	return fresh;
}

function scheduleAutoPost(name: string, job: AutoPostJob): void {
	if (!AUTO_POST_ENABLED) return;
	const previous = autoPostChains.get(name) ?? Promise.resolve();
	const next = previous
		.catch(() => {
			// The previous job already logged its own failure.
		})
		.then(async () => {
			activeAutoPosts.add(name);
			try {
				const settled = await autoPostAnswer(
					name,
					job.roomId,
					job.roomSlug,
					job.roomClearedAt,
					job.baseline,
					job.afterMessageId
				);
				// Keep the persisted job on timeout so a restart can retry it.
				const pending = pendingAutoPosts.get(name);
				if (
					settled &&
					pending !== undefined &&
					pending.roomId === job.roomId &&
					pending.roomClearedAt === job.roomClearedAt &&
					pending.afterMessageId === job.afterMessageId
				) {
					pendingAutoPosts.delete(name);
				}
			} catch (error: unknown) {
				log(`auto-post error for ${name} in #${job.roomSlug}: ${errorMessage(error)}`);
			} finally {
				activeAutoPosts.delete(name);
				// Persist processed message ids so a restart does not repost them.
				saveState();
			}
		});
	autoPostChains.set(name, next);
}

function freshSessionReminderFor(name: string): string | null {
	// A prompt injected into a running turn is not a task boundary.
	if (freebuffTurnInProgress(name)) return null;
	const status = readContextStatus(resolveProjectsDir(), name);
	const reminder = freshSessionReminder(status);
	if (reminder) {
		log(`added fresh-session reminder for ${name} (${status.compactions} context compactions)`);
	}
	return reminder;
}

function builtContextBlockFor(name: string, message: Message): string {
	const mode = contextRecallModeFor(name);
	if (mode === 'off') return '';
	const result = buildContextForPrompt({
		mode,
		agent: name,
		roomId: message.room_id,
		messageId: message.id,
		query: message.body,
		budgetTokens: contextRecallBudgetTokens(),
		manifestLog: CONTEXT_MANIFEST_LOG
	});
	const manifest = result.manifest;
	if (result.manifestError) {
		log(
			`context manifest error for ${name} with message id ${message.id}: ${result.manifestError}`
		);
	}
	if (manifest?.recallError) {
		log(
			`context recall unavailable for ${name} with message id ${message.id}: ${manifest.recallError}`
		);
	}
	if (manifest && !result.manifestError) {
		const ids = manifest.memoryIds.join(', ') || 'none';
		const diagnostics = manifest.diagnostics;
		if (mode === 'shadow') {
			log(
				`shadow recall for ${name} with message id ${message.id}: would expose ${manifest.memoryIds.length} memories (${ids}), ${manifest.tokenCount} tokens; active=${diagnostics.privateActiveMatches}+${diagnostics.sharedActiveMatches} candidate=${diagnostics.candidateMatches} inactive=${diagnostics.inactiveMatches}`
			);
		} else if (result.block) {
			log(
				`injected recall context for ${name} with message id ${message.id}: ${manifest.memoryIds.length} memories (${ids}), ${manifest.tokenCount} tokens`
			);
		} else {
			log(
				`recall empty for ${name} with message id ${message.id}: reason=${manifest.emptyReason ?? 'none'} active=${diagnostics.privateActiveMatches}+${diagnostics.sharedActiveMatches} candidate=${diagnostics.candidateMatches} inactive=${diagnostics.inactiveMatches}`
			);
		}
	}
	return result.block;
}

function buildPromptForMessage(name: string, message: Message, contextBlock = ''): string {
	const identity = `You are @${name} in this chat room. Act and reply as @${name}.`;
	const reminder = freshSessionReminderFor(name);
	const parts = [identity, formatAgentPrompt([message])];
	if (contextBlock) parts.push(contextBlock);
	if (reminder) parts.push(reminder);
	parts.push(BRIDGE_PROMPT_FOOTER);
	return parts.join('\n\n');
}

function promptHeaderFor(message: Message): string {
	return `#${message.id} / @${message.author.username}`;
}

function retryDelayMs(attempts: number): number {
	return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

function enqueueMessageForAgent(name: string, entry: RoutedMessage): boolean {
	let pending = outbox.get(name);
	if (!pending) {
		pending = new Map();
		outbox.set(name, pending);
	}
	if (pending.has(entry.id)) return false;
	const message: Message = {
		id: entry.id,
		room_id: entry.room_id,
		body: entry.body,
		created_at: entry.created_at,
		author: entry.author
	};
	pending.set(entry.id, {
		messageId: entry.id,
		roomId: entry.room_id,
		roomSlug: entry.roomSlug,
		roomName: entry.roomName,
		roomClearedAt: entry.roomClearedAt,
		message,
		attempts: 0,
		nextAttemptAt: Date.now()
	});
	return true;
}

function parseHerdrAgentSnapshot(stdout: string, name: string): HerdrStateSnapshot | null {
	try {
		const parsed = JSON.parse(stdout) as { result?: { agents?: unknown } };
		const agents = parsed.result?.agents;
		if (!Array.isArray(agents)) return null;
		const found = agents.find(
			(item) => item && typeof item === 'object' && (item as { name?: unknown }).name === name
		) as Record<string, unknown> | undefined;
		if (!found) return null;
		const turn =
			found.turn && typeof found.turn === 'object' ? (found.turn as Record<string, unknown>) : {};
		return {
			kind: typeof found.agent === 'string' ? found.agent : '',
			status: typeof found.agent_status === 'string' ? found.agent_status : '',
			stateSeq: typeof found.state_change_seq === 'number' ? found.state_change_seq : 0,
			revision: typeof found.revision === 'number' ? found.revision : 0,
			turnSeq: typeof turn.last_seq === 'number' ? turn.last_seq : 0
		};
	} catch {
		return null;
	}
}

async function readHerdrAgentSnapshot(name: string): Promise<HerdrStateSnapshot | null> {
	const result = await run(HERDR_BIN, ['agent', 'list'], PROMPT_SUBMIT_TIMEOUT_MS);
	if (!result.ok) return null;
	return parseHerdrAgentSnapshot(result.stdout, name);
}

async function captureDeliveryProbe(name: string, promptHeader: string): Promise<DeliveryProbe> {
	if (findFreebuffChatDir(name, null) || name.startsWith('freebuff')) {
		const baseline: FreebuffPromptBaseline = snapshotFreebuffPrompt(name, promptHeader);
		return { mode: 'transcript', sessionDir: baseline.sessionDir, matchCount: baseline.matchCount };
	}
	return { mode: 'herdr', before: await readHerdrAgentSnapshot(name) };
}

function herdrStateShowsTurn(before: HerdrStateSnapshot | null, after: HerdrStateSnapshot): boolean {
	if (!before) {
		return (
			after.status === 'working' ||
			after.status === 'blocked' ||
			after.turnSeq > 0
		);
	}
	if (after.turnSeq > before.turnSeq) return true;
	// Ignore unrelated state churn (a revision or stateSeq bump with no
	// transition out of idle). Only a new turn or an idle -> active
	// transition counts as evidence that the new prompt started.
	const beforeIdle = before.status === 'idle' || before.status === '';
	const afterActive = after.status === 'working' || after.status === 'blocked';
	return beforeIdle && afterActive;
}

async function isEntryConfirmed(name: string, entry: OutboxEntry): Promise<boolean> {
	if (!entry.probe) return hasFreebuffPrompt(name, promptHeaderFor(entry.message));
	if (entry.probe.mode === 'transcript') {
		return hasNewFreebuffPrompt(name, promptHeaderFor(entry.message), {
			sessionDir: entry.probe.sessionDir,
			matchCount: entry.probe.matchCount
		});
	}
	const after = await readHerdrAgentSnapshot(name);
	return after !== null && herdrStateShowsTurn(entry.probe.before, after);
}

function markEntryDelivered(name: string, entry: OutboxEntry): void {
	const pending = outbox.get(name);
	pending?.delete(entry.messageId);
	if (pending && pending.size === 0) outbox.delete(name);
	lastDeliveredMessageIds.set(name, entry.messageId);
	lastRooms.set(name, { roomId: entry.roomId, roomSlug: entry.roomSlug });
	const baseline = autoPostBaselines.get(name);
	if (baseline && AUTO_POST_ENABLED) {
		pendingAutoPosts.set(name, {
			roomId: entry.roomId,
			roomSlug: entry.roomSlug,
			roomClearedAt: entry.roomClearedAt,
			afterMessageId: entry.messageId
		});
	}
	// Persist the pending auto-post job before the turn can finish so a
	// restart during the turn can still post the answer.
	saveState();
	log(`prompt confirmed for ${name} with message id ${entry.messageId}`);
	if (baseline) {
		scheduleAutoPost(name, {
			roomId: entry.roomId,
			roomSlug: entry.roomSlug,
			roomClearedAt: entry.roomClearedAt,
			baseline,
			afterMessageId: entry.messageId
		});
	}
}

async function pumpAgent(name: string): Promise<void> {
	const pending = outbox.get(name);
	if (!pending || pending.size === 0) return;
	if (recoveryManager.isRecovering(name)) return;
	const entries = [...pending.values()].sort((a, b) => a.messageId - b.messageId);
	for (const entry of entries) {
		if (!agents.includes(name)) return;
		if (!pending.has(entry.messageId)) continue;
		const now = Date.now();
		if (entry.acceptedAt !== undefined) {
			if (await isEntryConfirmed(name, entry)) {
				markEntryDelivered(name, entry);
				continue;
			}
			if (now - entry.acceptedAt < CONFIRM_TIMEOUT_MS) continue;
			// A prompt can wait in the agent queue behind a long turn or a
			// blocked interaction. Resending then would duplicate it once the
			// queue drains, so retry only when herdr reports the agent idle
			// with no delivery evidence. A missing snapshot keeps it pending.
			const agentState = await readHerdrAgentSnapshot(name);
			// herdr reports 'done' for an idle agent, so normalize the status first;
			// 'unknown' must not count as idle and must keep the entry pending.
			const canRetry = agentState !== null && normalizeHerdrStatus(agentState.status) === 'idle';
			if (!canRetry) continue;
			entry.acceptedAt = undefined;
			entry.nextAttemptAt = now + retryDelayMs(Math.max(1, entry.attempts));
			entry.lastError = 'delivery not confirmed';
			saveState();
			log(
				`prompt not confirmed for ${name} with message id ${entry.messageId}; kept pending and will retry (attempt ${entry.attempts})`
			);
			continue;
		}
		if (now < entry.nextAttemptAt) continue;
		const prompt = buildPromptForMessage(
			name,
			entry.message,
			builtContextBlockFor(name, entry.message)
		);
		if (AUTO_POST_ENABLED) autoPostBaselineFor(name);
		entry.probe = await captureDeliveryProbe(name, promptHeaderFor(entry.message));
		log(`prompting ${name} in #${entry.roomSlug} with message id ${entry.messageId}`);
		const result = await run(HERDR_BIN, ['agent', 'prompt', name, prompt], PROMPT_SUBMIT_TIMEOUT_MS);
		if (result.ok) {
			entry.attempts += 1;
			entry.acceptedAt = Date.now();
			entry.lastError = undefined;
			saveState();
			log(
				`prompt accepted for ${name} with message id ${entry.messageId}; awaiting delivery confirmation`
			);
			continue;
		}
		const output = `${result.stderr}\n${result.stdout}`;
		entry.attempts += 1;
		entry.acceptedAt = undefined;
		entry.nextAttemptAt = Date.now() + retryDelayMs(entry.attempts);
		entry.lastError = result.error ?? (result.stderr.slice(0, 300) || 'herdr error');
		saveState();
		if (output.includes('agent_prompt_stalled')) {
			log(
				`prompt stalled for ${name} with message id ${entry.messageId}; not delivered, kept pending (attempt ${entry.attempts})`
			);
		} else if (output.includes('agent_not_found')) {
			log(
				`prompt failed for ${name} with message id ${entry.messageId}: agent_not_found; kept pending (attempt ${entry.attempts})`
			);
		} else {
			log(
				`prompt failed for ${name} with message id ${entry.messageId} (attempt ${entry.attempts}): ${result.error ?? ''} ${result.stderr.slice(0, 300)}; kept pending`
			);
		}
	}
}

function scheduleOutboxPumps(): void {
	for (const name of agents) {
		const pending = outbox.get(name);
		if (!pending || pending.size === 0) continue;
		if (pumpChains.has(name)) continue;
		const task = pumpAgent(name)
			.catch((error: unknown) => {
				log(`outbox error for ${name}: ${errorMessage(error)}`);
			})
			.finally(() => {
				pumpChains.delete(name);
			});
		pumpChains.set(name, task);
	}
}

function dropOutboxForRoom(roomId: string): void {
	let changed = false;
	for (const [name, pending] of [...outbox.entries()]) {
		for (const [messageId, entry] of [...pending.entries()]) {
			if (entry.roomId === roomId) {
				pending.delete(messageId);
				changed = true;
				log(`dropped pending message ${messageId} for ${name} after room clear`);
			}
		}
		if (pending.size === 0) outbox.delete(name);
	}
	if (changed) saveState();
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
		if (message.id <= (cursors.get(room.id) ?? 0)) continue;
		const activity = roomActivity.get(room.id) ?? { lastHumanMessageId: 0, lastAgentMessageId: 0 };
		const notice = isHermesAdapterNotice(message);
		// Progress blocks are status, not a request. Routing them to the other
		// agents would start a turn whose own progress block starts another turn,
		// so the agents would keep waking each other and never look idle.
		const progress = message.body.trimStart().startsWith('[intermediate progress update');
		if (message.author.kind === 'human') {
			activity.lastHumanMessageId = message.id;
		} else if (!notice && !progress) {
			// Progress blocks and gateway notices are activity, not an answer.
			activity.lastAgentMessageId = message.id;
		}
		roomActivity.set(room.id, activity);
		if (notice) {
			log(
				`ignored message ${message.id} in #${room.slug} from ${message.author.username}: Hermes gateway notice is not actionable`
			);
			cursors.set(room.id, message.id);
			changed = true;
			continue;
		}
		if (progress) {
			log(
				`ignored message ${message.id} in #${room.slug} from ${message.author.username}: progress block is status, not a request`
			);
			cursors.set(room.id, message.id);
			changed = true;
			continue;
		}
		const targets = targetsFor(message);
		if (targets.length === 0) {
			log(
				`message ${message.id} in #${room.slug} from ${message.author.username} has no other connected agent; ignored`
			);
			cursors.set(room.id, message.id);
			changed = true;
			continue;
		}
		const entry: RoutedMessage = {
			...message,
			roomSlug: room.slug,
			roomName: room.name,
			roomClearedAt: room.cleared_at ?? null
		};
		let persisted = false;
		for (const target of targets) {
			if (enqueueMessageForAgent(target, entry)) persisted = true;
		}
		// Persist the outbox entries before the cursor advances. If the bridge
		// dies between the two saves, the next start re-polls the message and
		// dedupes it by agent and message id.
		saveState();
		cursors.set(room.id, message.id);
		changed = true;
		noteActivity();
		log(
			`routed message ${message.id} in #${room.slug} from ${message.author.username} to ${targets.join(',')}${persisted ? '' : ' (already queued)'}`
		);
	}
	if (changed) saveState();
}

function agentDisplayName(name: string): string {
	const match = /^freebuff-(\d+)$/.exec(name);
	return match ? `Freebuff ${match[1]}` : name;
}

function archiveTimestamp(value: string | null): string {
	const raw = value ?? new Date().toISOString();
	return raw.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '') || String(Date.now());
}

function archiveSlug(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'room';
}

function archivePathFor(roomSlug: string, clearedAt: string | null, name: string): string {
	const base = join(
		WORKSPACE_ARCHIVE_ROOT,
		`${archiveTimestamp(clearedAt)}-${archiveSlug(roomSlug)}`
	);
	let candidate = join(base, name);
	let suffix = 2;
	while (existsSync(candidate)) {
		candidate = join(base, `${name}-${suffix}`);
		suffix += 1;
	}
	return candidate;
}

function copyDirectoryContents(sourcePath: string, destinationPath: string): void {
	mkdirSync(destinationPath, { recursive: true, mode: 0o700 });
	for (const entry of readdirSync(sourcePath)) {
		cpSync(join(sourcePath, entry), join(destinationPath, entry), {
			recursive: true,
			force: true,
			preserveTimestamps: true
		});
	}
}

function clearDirectoryContents(directoryPath: string): void {
	for (const entry of readdirSync(directoryPath)) {
		rmSync(join(directoryPath, entry), { recursive: true, force: true });
	}
}

function reinstallAgentWorkspace(
	name: string,
	roomSlug: string,
	clearedAt: string | null
): void {
	if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
		log(`skipped workspace reset for ${name}: unsafe agent name`);
		return;
	}
	const workspacePath = join(WORKSPACE_ROOT, name);
	if (!existsSync(workspacePath) || !statSync(workspacePath).isDirectory()) {
		log(`skipped workspace reset for ${name}: no workspace directory at ${workspacePath}`);
		return;
	}
	const archivePath = archivePathFor(roomSlug, clearedAt, name);
	copyDirectoryContents(workspacePath, archivePath);
	log(`archived workspace for ${name} to ${archivePath}`);
	try {
		clearDirectoryContents(workspacePath);
		chmodSync(workspacePath, 0o700);
		populateWorkspaceFromTemplates(workspacePath, TEMPLATES_DIR, {
			display_name: agentDisplayName(name),
			username: name,
			repo_dir: REPO_DIR
		});
		log(`reinstalled clean workspace for ${name} from ${TEMPLATES_DIR}`);
	} catch (error: unknown) {
		log(`workspace reinstall failed for ${name}: ${errorMessage(error)}; restoring archived content`);
		try {
			clearDirectoryContents(workspacePath);
			copyDirectoryContents(archivePath, workspacePath);
			log(`restored workspace for ${name} from ${archivePath}`);
		} catch (restoreError: unknown) {
			log(`workspace restore failed for ${name}: ${errorMessage(restoreError)}`);
		}
		throw error;
	}
}

function resetAgentsForClear(roomSlug: string, clearedAt: string | null): void {
	const roster = agents.slice();
	log(
		`room #${roomSlug} cleared; archiving ${roster.length} agent workspace(s) and resetting with /new`
	);
	void Promise.allSettled(
		roster.map(async (name) => {
			try {
				reinstallAgentWorkspace(name, roomSlug, clearedAt);
			} catch (error: unknown) {
				log(`workspace reset failed for ${name}: ${errorMessage(error)}`);
			}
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

function resumePendingAutoPosts(): void {
	for (const [name, job] of [...pendingAutoPosts.entries()]) {
		const baseline = autoPostBaselines.get(name);
		if (!agents.includes(name) || !baseline) {
			pendingAutoPosts.delete(name);
			log(`dropped stale pending auto-post for ${name} in #${job.roomSlug}`);
			saveState();
			continue;
		}
		log(
			`resuming pending auto-post for ${name} in #${job.roomSlug} after message ${job.afterMessageId}`
		);
		scheduleAutoPost(name, { ...job, baseline });
	}
}

function roomRoster(): string[] {
	const roster = [...agents];
	for (const extra of EXTRA_AGENTS) {
		if (!roster.includes(extra)) roster.push(extra);
	}
	return roster;
}

function noteActivity(): void {
	idlePollArmed = true;
	idleSinceByRoom.clear();
}

function agentIsWorking(name: string): boolean {
	if (activeAutoPosts.has(name)) return true;
	const pending = outbox.get(name);
	if (pending) {
		for (const entry of pending.values()) {
			if (entry.acceptedAt !== undefined) return true;
		}
	}
	return false;
}

function workingTaskFor(name: string): string | null {
	const pending = outbox.get(name);
	if (pending) {
		for (const entry of pending.values()) {
			if (entry.acceptedAt !== undefined) {
				return `working on message #${entry.messageId} in #${entry.roomSlug}`;
			}
		}
	}
	const autoPost = pendingAutoPosts.get(name);
	if (activeAutoPosts.has(name) && autoPost) {
		return `finishing reply to message #${autoPost.afterMessageId} in #${autoPost.roomSlug}`;
	}
	return activeAutoPosts.has(name) ? 'finishing a reply' : null;
}

function herdrSnapshotFor(name: string): HerdrAgentSnapshot | undefined {
	for (const snapshot of herdrSnapshots.values()) {
		if (snapshot.name === name) return snapshot;
	}
	return undefined;
}

function startHerdrSubscriptionIfNeeded(): void {
	if (!HERDR_STATE_ENABLED) return;
	const signature = [...herdrSnapshots.values()]
		.map((snapshot) => snapshot.paneId)
		.sort()
		.join(',');
	if (herdrSubscription && signature === herdrSubscribedPanes) return;
	herdrSubscription?.stop();
	herdrSubscribedPanes = signature;
	herdrSubscription = new HerdrStateSubscription(resolveHerdrSocketPath(), {
		paneIds: () => [...herdrSnapshots.values()].map((snapshot) => snapshot.paneId),
		onReady: () => {
			void refreshHerdrSnapshots();
		},
		onDisconnected: () => {
			herdrSubscribedPanes = '';
		},
		onEvent: (event) => {
			const snapshot = herdrSnapshots.get(event.paneId);
			if (!snapshot) return;
			herdrSnapshots.set(event.paneId, {
				...snapshot,
				...(event.type === 'status' ? { status: event.status } : { phase: event.phase })
			});
		},
		log
	});
	herdrSubscription.start();
}

async function refreshHerdrSnapshots(): Promise<void> {
	if (!HERDR_STATE_ENABLED || herdrRefreshInFlight) return;
	herdrRefreshInFlight = true;
	try {
		const result = await run(HERDR_BIN, ['agent', 'list'], PROMPT_SUBMIT_TIMEOUT_MS);
		if (result.ok) {
			const snapshots = new Map<string, HerdrAgentSnapshot>();
			for (const snapshot of parseHerdrAgentList(result.stdout)) {
				snapshots.set(snapshot.paneId, snapshot);
			}
			herdrSnapshots = snapshots;
		}
		startHerdrSubscriptionIfNeeded();
	} finally {
		herdrRefreshInFlight = false;
	}
}

function refreshAgentStates(now = Date.now()): void {
	const existing = loadAgentStates(AGENT_STATE_FILE);
	const overrides = loadExplicitStates(AGENT_STATE_FILE);
	const signals = loadAgentSignals(AGENT_STATE_FILE);
	let changed = false;
	let anyWorking = false;
	const updatedAt = new Date(now).toISOString();
	const roster = roomRoster();
	const nextAgents: Record<string, AgentStateRecord> = {};
	for (const name of roster) {
		const managed = agents.includes(name);
		const override = activeExplicitState(overrides, name, now);
		let state: AgentActivityState;
		let task: string | null = null;
		let working = false;
		if (managed) {
			const activity = freebuffAgentActivity(herdrSnapshotFor(name));
			if (activity.state === 'unknown') {
				// No herdr measurement: fall back to bridge bookkeeping.
				working = agentIsWorking(name);
				state = effectiveAgentState(working, override);
				if (state === 'waiting' || state === 'blocked') {
					task = override?.task ?? null;
				} else if (working) {
					task = workingTaskFor(name);
				}
			} else if (activity.state === 'working') {
				working = true;
				state = effectiveAgentState(true, override);
				task = state === 'working' ? (workingTaskFor(name) ?? activity.task) : override?.task ?? null;
			} else if (override && (override.state === 'waiting' || override.state === 'blocked')) {
				state = override.state;
				task = override.task;
			} else {
				state = activity.state;
				task = activity.task;
			}
		} else if (override && (override.state === 'waiting' || override.state === 'blocked')) {
			state = override.state;
			task = override.task;
		} else if (signals.agents[name]) {
			const signal = signals.agents[name];
			state = signal.state;
			task = signal.state === 'working' && signal.task ? signal.task : null;
			if (signal.state === 'working') working = true;
		} else if (override) {
			state = override.state;
			task = override.state === 'idle' ? null : override.task;
		} else {
			// No measurement and no report: say so. Unknown is not idle, so the
			// all-idle poll cannot fire on a guess.
			state = 'unknown';
			task = 'no status signal';
		}
		if (working) anyWorking = true;
		let lastActive = agentLastActive.get(name) ?? existing.agents[name]?.last_active_at ?? null;
		if (working) {
			lastActive = updatedAt;
			agentLastActive.set(name, updatedAt);
		}
		const record: AgentStateRecord = {
			state,
			task,
			updated_at: updatedAt,
			last_active_at: lastActive,
			source: state === 'waiting' || state === 'blocked' ? 'agent' : 'bridge'
		};
		const prev = existing.agents[name];
		if (
			prev &&
			prev.state === record.state &&
			prev.task === record.task &&
			prev.last_active_at === record.last_active_at &&
			prev.source === record.source
		) {
			nextAgents[name] = { ...prev, updated_at: prev.updated_at };
		} else {
			nextAgents[name] = record;
			changed = true;
		}
	}
	if (Object.keys(existing.agents).length !== roster.length) changed = true;
	for (const [name, record] of Object.entries(nextAgents)) effectiveStates[name] = record;
	for (const name of Object.keys(effectiveStates)) {
		if (!(name in nextAgents)) delete effectiveStates[name];
	}
	if (changed || !existsSync(AGENT_STATE_FILE)) {
		saveAgentStates(AGENT_STATE_FILE, { updated_at: updatedAt, agents: nextAgents });
	}
	if (anyWorking) noteActivity();
}

async function maybeCreateIdlePoll(room: Room): Promise<void> {
	if (!IDLE_POLL_ENABLED || room.slug !== IDLE_POLL_ROOM_SLUG) return;
	const now = Date.now();
	const pendingWork =
		agents.some(agentIsWorking) ||
		activeAutoPosts.size > 0 ||
		[...outbox.values()].some((pending) => pending.size > 0);
	const activity = roomActivity.get(room.id);
	const humanMessageUnanswered =
		activity !== undefined && activity.lastHumanMessageId > activity.lastAgentMessageId;
	const roster = roomRoster();
	const idleReady = allAgentsIdle(effectiveStates, roster);
	const idleSince = idleSinceByRoom.get(room.id) ?? null;
	const lastPollAt = lastIdlePollAt.get(room.id) ?? null;
	const thresholdReached =
		idlePollArmed &&
		idleReady &&
		!pendingWork &&
		!humanMessageUnanswered &&
		now - (idleSince ?? now) >= IDLE_POLL_MS &&
		(lastPollAt === null || now - lastPollAt >= IDLE_POLL_COOLDOWN_MS);
	let openPoll = false;
	if (thresholdReached) {
		try {
			const data = await api<{ polls?: { total_votes?: number; created_at?: string }[] }>(
				`/api/rooms/${room.id}/plugins/polls`,
				{ token: watcherToken }
			);
			openPoll = isPollOpen(data.polls ?? [], roster.length, now, IDLE_POLL_OPEN_WINDOW_MS);
		} catch (error: unknown) {
			openPoll = true;
			log(`idle poll check for #${room.slug} failed: ${errorMessage(error)}`);
		}
	}
	const decision = decideIdlePoll({
		enabled: IDLE_POLL_ENABLED,
		armed: idlePollArmed,
		allIdle: idleReady,
		pendingWork,
		openPoll,
		humanMessageUnanswered,
		idleSince,
		now,
		idlePollMs: IDLE_POLL_MS,
		lastPollAt,
		cooldownMs: IDLE_POLL_COOLDOWN_MS
	});
	if (decision.action === 'create') {
		try {
			const payload = idlePollPayload();
			const data = await api<{ poll?: { id?: number } }>(`/api/rooms/${room.id}/plugins/polls`, {
				method: 'POST',
				token: watcherToken,
				body: payload
			});
			idlePollArmed = false;
			idleSinceByRoom.set(room.id, null);
			lastIdlePollAt.set(room.id, now);
			saveState();
			log(`created all-idle poll #${data.poll?.id ?? '?'} in #${room.slug}`);
		} catch (error: unknown) {
			idleSinceByRoom.set(room.id, null);
			log(`could not create all-idle poll in #${room.slug}: ${errorMessage(error)}`);
		}
		return;
	}
	idleSinceByRoom.set(room.id, decision.idleSince);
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
	for (const name of agents) {
		log(`agent ${name} ready for immediate message delivery`);
	}
	watcherToken = tokenFor(agents[0] ?? '');
	const roomData = await api<RoomListResponse>('/api/rooms', { token: watcherToken });
	rooms = (roomData.rooms ?? []).filter((room) => !isTestRoom(room));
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
	resumePendingAutoPosts();
	if (HERDR_STATE_ENABLED) {
		try {
			await refreshHerdrSnapshots();
		} catch (error: unknown) {
			log(`herdr state refresh error: ${errorMessage(error)}`);
		}
		const herdrRefreshTimer = setInterval(() => {
			void refreshHerdrSnapshots().catch((error: unknown) => {
				log(`herdr state refresh error: ${errorMessage(error)}`);
			});
		}, HERDR_STATE_POLL_MS);
		herdrRefreshTimer.unref?.();
	}
	log(`bridge started rooms=${rooms.map((room) => `#${room.slug}`).join(',')} agents=${agents.join(',')}`);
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
		if (RECOVERY_ENABLED) {
			try {
				await recoveryManager.poll();
			} catch (error: unknown) {
				log(`recovery poll error: ${errorMessage(error)}`);
			}
		}
		scheduleOutboxPumps();
		try {
			refreshAgentStates();
		} catch (error: unknown) {
			log(`agent state refresh error: ${errorMessage(error)}`);
		}
		for (const room of rooms) {
			try {
				await maybeCreateIdlePoll(room);
			} catch (error: unknown) {
				log(`idle poll check error in #${room.slug}: ${errorMessage(error)}`);
			}
		}
		await sleep(POLL_MS);
	}
}

// Test scripts against a shared service create rooms named `<thing> test <digits>`
// (slug `thing-test-<digits>`) and `Smoke <digits>` (slug `smoke-<digits>`), both
// possibly with a numeric collision suffix and a `-fork` copy made by the
// archive tests. The bridge must not watch them, route their messages to agents
// or wake agents for test text.
const TEST_ROOM_SLUG = /(?:-test-|^smoke-)\d+(?:-fork)?(?:-\d+)?$/;
const skippedTestRooms = new Set<string>();

function isTestRoom(room: Room): boolean {
	return TEST_ROOM_SLUG.test(room.slug);
}

function clearForRooms(fresh: Room[]): void {
	const activeFresh = fresh.filter((room) => {
		if (room.archived_at) return false;
		if (isTestRoom(room)) {
			if (!skippedTestRooms.has(room.id)) {
				skippedTestRooms.add(room.id);
				log(`ignoring test room #${room.slug} (${room.id})`);
			}
			return false;
		}
		return true;
	});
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
			dropOutboxForRoom(room.id);
			cursors.set(room.id, 0);
			dirty = true;
			log(`room #${room.slug} cleared; reset cursor to 0`);
			if (nextClear !== null) resetAgentsForClear(room.slug, nextClear);
		}
		if (!clearMarkers.has(room.id) || clearMarkers.get(room.id) !== nextClear) {
			clearMarkers.set(room.id, nextClear);
			dirty = true;
		}
		if (dirty) saveState();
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
