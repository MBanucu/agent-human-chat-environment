// Shared Web Push helpers for the "all agents are idle" notification.
// Pure functions only, so the CLI tests can cover them without a server.
import {
	activeExplicitState,
	loadAgentStates,
	loadExplicitStates
} from './agent-state.ts';

export const ALL_IDLE_PUSH_TAG = 'all-idle';

export type PushSubscriptionInput = {
	endpoint: string;
	keys: { p256dh: string; auth: string };
};

export type AllIdleSnapshot = {
	count: number;
	allIdle: boolean;
	hasWorking: boolean;
};

export type AllIdlePushPayload = {
	title: string;
	body: string;
	tag: string;
	url: string;
};

const P256DH_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const AUTH_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function parsePushSubscription(raw: unknown): PushSubscriptionInput | null {
	if (!raw || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	const endpoint = record.endpoint;
	if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return null;
	try {
		if (new URL(endpoint).protocol !== 'https:') return null;
	} catch {
		return null;
	}
	const keys = record.keys;
	if (!keys || typeof keys !== 'object') return null;
	const keyRecord = keys as Record<string, unknown>;
	const p256dh = keyRecord.p256dh;
	const auth = keyRecord.auth;
	if (typeof p256dh !== 'string' || !P256DH_PATTERN.test(p256dh)) return null;
	if (typeof auth !== 'string' || !AUTH_PATTERN.test(auth)) return null;
	return { endpoint, keys: { p256dh, auth } };
}

// Effective states, matching what the agent-state plugin shows: an explicit
// idle/waiting/blocked override wins unless the agent is actively working.
export function allIdleSnapshot(stateFile: string, now = Date.now()): AllIdleSnapshot {
	const file = loadAgentStates(stateFile);
	const overrides = loadExplicitStates(stateFile);
	const states: string[] = [];
	for (const [name, record] of Object.entries(file.agents)) {
		const override = activeExplicitState(overrides, name, now);
		states.push(override && record.state !== 'working' ? override.state : record.state);
	}
	return {
		count: states.length,
		allIdle: states.length > 0 && states.every((state) => state === 'idle'),
		hasWorking: states.some((state) => state === 'working')
	};
}

// Same rule as the page notification: one push only when at least one agent
// was working and every agent is idle now. A null baseline never sends.
export function shouldSendAllIdlePush(
	previous: AllIdleSnapshot | null,
	next: AllIdleSnapshot
): boolean {
	if (!previous) return false;
	return previous.hasWorking && next.allIdle;
}

export function allIdlePushPayload(count: number): AllIdlePushPayload {
	return {
		title: 'All agents are idle',
		body: `All ${count} agents are idle.`,
		tag: ALL_IDLE_PUSH_TAG,
		url: '/'
	};
}
