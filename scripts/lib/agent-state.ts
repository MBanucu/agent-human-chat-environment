// Shared agent-state file for the chat bridge and the agent-chat CLI.
// The bridge derives idle/working automatically and writes the effective state
// file. Agents set only the explicit waiting/blocked overrides through the CLI.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type AgentActivityState = 'idle' | 'working' | 'waiting' | 'blocked' | 'unknown';

export type AgentStateRecord = {
	state: AgentActivityState;
	task: string | null;
	updated_at: string;
	last_active_at: string | null;
	source: 'bridge' | 'agent';
};

export type AgentStateFile = {
	updated_at: string;
	agents: Record<string, AgentStateRecord>;
};

export type ExplicitAgentState = {
	state: 'idle' | 'waiting' | 'blocked';
	task: string;
	updated_at: string;
	expires_at: string | null;
};

export type ExplicitStateFile = {
	updated_at: string;
	agents: Record<string, ExplicitAgentState>;
};

export const EXPLICIT_STATE_TTL_MS = 24 * 60 * 60 * 1000;
export const AGENT_TASK_MAX = 200;

export const IDLE_POLL_QUESTION = 'All agents are idle. Is this pause intended?';
export const IDLE_POLL_OPTIONS = [
	'Pause is intended',
	'Start the next task',
	'Something is blocked — check in'
];

export function resolveAgentStateFile(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	const explicit = env.CHAT_AGENT_STATE?.trim();
	if (explicit) return explicit;
	const bridgeState = env.CHAT_BRIDGE_STATE?.trim();
	if (bridgeState) return join(dirname(bridgeState), 'agent-state.json');
	return join(home, '.local', 'share', 'agent-human-chat-environment', 'agent-state.json');
}

export function isExternalAgentName(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.CHAT_BRIDGE_EXTRA_AGENTS ?? 'hermes,muse';
	const extras = new Set(
		raw
			.split(',')
			.map((part) => part.trim().toLowerCase())
			.filter(Boolean)
	);
	return extras.has(name.toLowerCase());
}

export function resolveOverridesFile(stateFile: string): string {
	return stateFile.replace(/\.json$/i, '') + '-overrides.json';
}

export type AgentRuntimeSignal = {
	state: 'idle' | 'working';
	task: string;
	updated_at: string;
};

export type AgentSignalFile = {
	updated_at: string;
	agents: Record<string, AgentRuntimeSignal>;
};

export function resolveSignalsDir(stateFile: string): string {
	return stateFile.replace(/\.json$/i, '') + '-signals';
}

// A runtime signal is a real start/finish notification from an agent's own
// processing loop (for example the Hermes gateway hooks or the Muse wake
// service). It is not inferred from room traffic. Each writer owns one JSON
// file named <agent>.json in the signals directory, so two gateways never
// clobber each other's entry.
export function loadAgentSignals(stateFile: string): AgentSignalFile {
	const dir = resolveSignalsDir(stateFile);
	const now = new Date().toISOString();
	const agents: Record<string, AgentRuntimeSignal> = {};
	let updatedAt = now;
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith('.json'));
	} catch {
		names = [];
	}
	for (const file of names) {
		const raw = readJsonFile<Record<string, unknown>>(join(dir, file));
		if (!raw) continue;
		const state = raw.state;
		if (state !== 'idle' && state !== 'working') continue;
		const name = file.slice(0, -'.json'.length);
		const timestamp = typeof raw.updated_at === 'string' ? raw.updated_at : now;
		agents[name] = {
			state,
			task: typeof raw.task === 'string' ? raw.task.trim().slice(0, AGENT_TASK_MAX) : '',
			updated_at: timestamp
		};
		if (timestamp > updatedAt) updatedAt = timestamp;
	}
	return { updated_at: updatedAt, agents };
}

function readJsonFile<T>(path: string): T | null {
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
		return raw && typeof raw === 'object' ? (raw as T) : null;
	} catch {
		return null;
	}
}

function writeJsonAtomic(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tempFile = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tempFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
		renameSync(tempFile, path);
		try {
			chmodSync(path, 0o600);
		} catch {
			// Best-effort on filesystems without Unix modes.
		}
	} catch (error) {
		try {
			rmSync(tempFile, { force: true });
		} catch {
			// Best-effort cleanup of the temp file.
		}
		throw error;
	}
}

function normalizeStateRecord(raw: unknown, fallbackNow: string): AgentStateRecord | null {
	if (!raw || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	const state = record.state;
	if (
		state !== 'idle' &&
		state !== 'working' &&
		state !== 'waiting' &&
		state !== 'blocked' &&
		state !== 'unknown'
	) {
		return null;
	}
	return {
		state,
		task: typeof record.task === 'string' && record.task.trim() ? record.task.trim() : null,
		updated_at: typeof record.updated_at === 'string' ? record.updated_at : fallbackNow,
		last_active_at: typeof record.last_active_at === 'string' ? record.last_active_at : null,
		source: record.source === 'agent' ? 'agent' : 'bridge'
	};
}

export function loadAgentStates(path: string): AgentStateFile {
	const raw = readJsonFile<{ updated_at?: unknown; agents?: unknown }>(path);
	const now = new Date().toISOString();
	const agents: Record<string, AgentStateRecord> = {};
	if (raw?.agents && typeof raw.agents === 'object') {
		for (const [name, value] of Object.entries(raw.agents as Record<string, unknown>)) {
			const parsed = normalizeStateRecord(value, now);
			if (parsed) agents[name] = parsed;
		}
	}
	return {
		updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : now,
		agents
	};
}

export function saveAgentStates(path: string, file: AgentStateFile): void {
	writeJsonAtomic(path, file);
}

export function loadExplicitStates(stateFile: string): ExplicitStateFile {
	const path = resolveOverridesFile(stateFile);
	const raw = readJsonFile<{ updated_at?: unknown; agents?: unknown }>(path);
	const now = new Date().toISOString();
	const agents: Record<string, ExplicitAgentState> = {};
	if (raw?.agents && typeof raw.agents === 'object') {
		for (const [name, value] of Object.entries(raw.agents as Record<string, unknown>)) {
			if (!value || typeof value !== 'object') continue;
			const record = value as Record<string, unknown>;
			if (record.state !== 'idle' && record.state !== 'waiting' && record.state !== 'blocked') {
				continue;
			}
			const task = typeof record.task === 'string' ? record.task.trim() : '';
			if (record.state !== 'idle' && !task) continue;
			agents[name] = {
				state: record.state,
				task,
				updated_at: typeof record.updated_at === 'string' ? record.updated_at : now,
				expires_at: typeof record.expires_at === 'string' ? record.expires_at : null
			};
		}
	}
	return {
		updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : now,
		agents
	};
}

export function saveExplicitStates(stateFile: string, file: ExplicitStateFile): void {
	writeJsonAtomic(resolveOverridesFile(stateFile), file);
}

export function setExplicitState(
	stateFile: string,
	agent: string,
	state: 'idle' | 'waiting' | 'blocked',
	task: string,
	now = Date.now(),
	ttlMs = EXPLICIT_STATE_TTL_MS
): ExplicitAgentState {
	const trimmed = task.trim().slice(0, AGENT_TASK_MAX);
	if (state !== 'idle' && !trimmed) throw new Error('task text is required for waiting/blocked state');
	const file = loadExplicitStates(stateFile);
	const entry: ExplicitAgentState = {
		state,
		task: trimmed,
		updated_at: new Date(now).toISOString(),
		expires_at: ttlMs > 0 ? new Date(now + ttlMs).toISOString() : null
	};
	file.updated_at = entry.updated_at;
	file.agents[agent] = entry;
	saveExplicitStates(stateFile, file);
	return entry;
}

export function clearExplicitState(stateFile: string, agent: string, now = Date.now()): boolean {
	const file = loadExplicitStates(stateFile);
	if (!(agent in file.agents)) return false;
	delete file.agents[agent];
	file.updated_at = new Date(now).toISOString();
	saveExplicitStates(stateFile, file);
	return true;
}

export function activeExplicitState(
	file: ExplicitStateFile,
	agent: string,
	now = Date.now()
): ExplicitAgentState | null {
	const entry = file.agents[agent];
	if (!entry) return null;
	if (entry.expires_at && Date.parse(entry.expires_at) <= now) return null;
	return entry;
}

export function effectiveAgentState(
	working: boolean,
	override: ExplicitAgentState | null
): AgentActivityState {
	if (working) return 'working';
	if (override) return override.state;
	return 'idle';
}

export function allAgentsIdle(states: Record<string, AgentStateRecord>, agents: string[]): boolean {
	return agents.length > 0 && agents.every((name) => states[name]?.state === 'idle');
}

export type IdlePollGuardInput = {
	enabled: boolean;
	armed: boolean;
	allIdle: boolean;
	pendingWork: boolean;
	openPoll: boolean;
	humanMessageUnanswered: boolean;
	idleSince: number | null;
	now: number;
	idlePollMs: number;
	lastPollAt: number | null;
	cooldownMs: number;
};

export type IdlePollDecision = {
	action: 'create' | 'wait';
	idleSince: number | null;
};

// Pure decision for the all-idle poll. Any sign of work resets the idle timer
// and suppresses the poll; an open poll, an unanswered human message or the
// cooldown window also suppresses it. Creating a poll disarms the trigger until
// new activity re-arms the idle episode.
export function decideIdlePoll(input: IdlePollGuardInput): IdlePollDecision {
	if (!input.enabled || !input.armed) return { action: 'wait', idleSince: null };
	if (
		!input.allIdle ||
		input.pendingWork ||
		input.openPoll ||
		input.humanMessageUnanswered
	) {
		return { action: 'wait', idleSince: null };
	}
	if (
		input.lastPollAt !== null &&
		input.now - input.lastPollAt < input.cooldownMs
	) {
		return { action: 'wait', idleSince: null };
	}
	const idleSince = input.idleSince ?? input.now;
	if (input.now - idleSince < input.idlePollMs) {
		return { action: 'wait', idleSince };
	}
	return { action: 'create', idleSince };
}

export function idlePollPayload(): { question: string; options: string[] } {
	return { question: IDLE_POLL_QUESTION, options: [...IDLE_POLL_OPTIONS] };
}

export function isPollOpen(
	polls: { total_votes?: number; created_at?: string }[],
	agentCount: number,
	now = Date.now(),
	openWindowMs = 24 * 60 * 60 * 1000
): boolean {
	for (const poll of polls) {
		const totalVotes = typeof poll.total_votes === 'number' ? poll.total_votes : 0;
		if (totalVotes >= agentCount) continue;
		const createdAt = poll.created_at ? Date.parse(poll.created_at) : NaN;
		if (Number.isNaN(createdAt) || now - createdAt < openWindowMs) return true;
	}
	return false;
}

export function formatStateTable(file: AgentStateFile, agents: string[]): string {
	if (agents.length === 0) return 'no agents';
	const lines = ['AGENT STATE'];
	for (const name of agents) {
		const record = file.agents[name];
		if (!record) {
			lines.push(`@${name}: unknown`);
			continue;
		}
		const task = record.task ? ` — ${record.task}` : '';
		const selfReported = record.source === 'agent' ? ' (self-reported)' : '';
		lines.push(`@${name}: ${record.state}${selfReported}${task} (updated ${record.updated_at})`);
	}
	return lines.join('\n');
}

export function ensureAgentStateDirWritable(stateFile: string): void {
	const dir = dirname(stateFile);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}
