// Real agent state from herdr: one-shot snapshot parsing, event-line parsing
// and a reconnecting subscription to herdr's event socket.
//
// herdr is the authority for what a freebuff agent is doing. The bridge does
// not infer "working" from prompts it sent or from auto-post jobs: it reads
// herdr's agent_status (working/idle/blocked/done/unknown). A live event
// subscription keeps the state current; the agent list snapshot seeds it and
// is the fallback when the socket is not available.
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type HerdrAgentStatus = 'idle' | 'working' | 'blocked' | 'unknown';

export type HerdrAgentSnapshot = {
	name: string;
	paneId: string;
	status: HerdrAgentStatus;
	phase: string | null;
};

export type HerdrFeedEvent =
	| { type: 'status'; paneId: string; status: HerdrAgentStatus }
	| { type: 'turn'; paneId: string; phase: string };

export type FreebuffAgentActivity = {
	state: 'idle' | 'working' | 'blocked' | 'unknown';
	task: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveHerdrSocketPath(
	env: NodeJS.ProcessEnv = process.env,
	home = homedir()
): string {
	return env.HERDR_SOCKET_PATH?.trim() || join(home, '.config', 'herdr', 'herdr.sock');
}

// herdr reports working/idle/blocked/done/unknown. `thinking` and `running`
// are accepted as working so an older or synthetic reporter still maps right.
export function normalizeHerdrStatus(raw: unknown): HerdrAgentStatus {
	if (typeof raw !== 'string') return 'unknown';
	const value = raw.trim().toLowerCase();
	if (value === 'working' || value === 'thinking' || value === 'running') return 'working';
	if (value === 'blocked') return 'blocked';
	if (value === 'idle' || value === 'done' || value === 'ready' || value === 'completed') return 'idle';
	return 'unknown';
}

export function parseHerdrAgentList(stdout: string): HerdrAgentSnapshot[] {
	try {
		const parsed = JSON.parse(stdout) as { result?: { agents?: unknown } };
		const agents = parsed.result?.agents;
		if (!Array.isArray(agents)) return [];
		const snapshots: HerdrAgentSnapshot[] = [];
		for (const item of agents) {
			if (!isRecord(item)) continue;
			const name = typeof item.name === 'string' ? item.name : '';
			const paneId = typeof item.pane_id === 'string' ? item.pane_id : '';
			if (!name || !paneId) continue;
			const turn = isRecord(item.turn) ? item.turn : {};
			snapshots.push({
				name,
				paneId,
				status: normalizeHerdrStatus(item.agent_status),
				phase: typeof turn.phase === 'string' ? turn.phase : null
			});
		}
		return snapshots;
	} catch {
		return [];
	}
}

function turnPhaseForEvent(event: string): string | null {
	switch (event) {
		case 'session_ready':
			return 'ready';
		case 'prompt_accepted':
			return 'accepted';
		case 'turn_started':
		case 'turn_resumed':
			return 'running';
		case 'turn_blocked':
			return 'blocked';
		case 'turn_completed':
			return 'completed';
		default:
			return null;
	}
}

export function parseHerdrEventLine(line: string): HerdrFeedEvent | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.event !== 'string' || !isRecord(parsed.data)) return null;
	const data = parsed.data;
	// Accept both the dotted subscription name and the snake_case envelope
	// kind that live herdr sends (same wire shape as pane_agent_turn_event).
	if (parsed.event === 'pane_agent_status_changed' || parsed.event === 'pane.agent_status_changed') {
		if (typeof data.pane_id !== 'string') return null;
		return { type: 'status', paneId: data.pane_id, status: normalizeHerdrStatus(data.agent_status) };
	}
	// Live herdr serializes the envelope event kind as snake_case
	// (`pane_agent_turn_event`) and flattens the turn record into `data`
	// (`data.event`), unlike the dotted subscription request name and the
	// nested `data.record` shape. Accept both so a socket or fixture of either
	// shape maps to the same turn event.
	if (parsed.event === 'pane_agent_turn_event' || parsed.event === 'pane.agent_turn_event') {
		if (typeof data.pane_id !== 'string') return null;
		const record = isRecord(data.record) ? data.record : data;
		if (typeof record.event !== 'string') return null;
		const phase = turnPhaseForEvent(record.event);
		if (!phase) return null;
		return { type: 'turn', paneId: data.pane_id, phase };
	}
	return null;
}

// A freebuff agent is working while herdr shows working/running (Freebuff
// reports thinking and waiting for approval as working too), blocked while
// Freebuff waits for input, and idle when herdr shows idle/ready/done. The
// turn phase only breaks ties when the status itself is unknown. No herdr
// entry means unknown, which never counts as idle.
export function freebuffAgentActivity(snapshot: HerdrAgentSnapshot | undefined): FreebuffAgentActivity {
	if (!snapshot) return { state: 'unknown', task: 'no herdr status' };
	switch (snapshot.status) {
		case 'working':
			return { state: 'working', task: 'working' };
		case 'blocked':
			return { state: 'blocked', task: 'blocked in freebuff' };
		case 'idle':
			return { state: 'idle', task: null };
		default:
			break;
	}
	switch (snapshot.phase) {
		case 'accepted':
			return { state: 'working', task: 'thinking' };
		case 'running':
			return { state: 'working', task: 'working' };
		case 'blocked':
			return { state: 'blocked', task: 'blocked in freebuff' };
		case 'completed':
		case 'ready':
			return { state: 'idle', task: null };
		default:
			return { state: 'unknown', task: 'no herdr status' };
	}
}

type HerdrStateSubscriptionOptions = {
	paneIds: () => string[];
	onEvent: (event: HerdrFeedEvent) => void;
	onReady: () => void;
	onDisconnected: () => void;
	log: (message: string) => void;
	retryMs?: number;
};

// Keeps one events.subscribe stream open on herdr's Unix socket. The request
// subscribes pane.agent_status_changed per known pane and pane.agent_turn_event
// for every pane. On close it reconnects and calls onReady again so the caller
// can resync its snapshot before trusting further events.
export class HerdrStateSubscription {
	private socket: Socket | null = null;
	private buffer = '';
	private closed = false;
	private connecting = false;
	private reconnectTimer: NodeJS.Timeout | null = null;

	private readonly socketPath: string;
	private readonly options: HerdrStateSubscriptionOptions;

	constructor(socketPath: string, options: HerdrStateSubscriptionOptions) {
		this.socketPath = socketPath;
		this.options = options;
	}

	start(): void {
		this.closed = false;
		this.connect();
	}

	stop(): void {
		this.closed = true;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		this.socket?.destroy();
		this.socket = null;
	}

	private connect(): void {
		if (this.closed || this.connecting) return;
		this.connecting = true;
		this.buffer = '';
		const socket = createConnection(this.socketPath);
		this.socket = socket;
		socket.setEncoding('utf8');
		socket.on('connect', () => {
			const subscriptions = [
				...this.options.paneIds().map((paneId) => ({ type: 'pane.agent_status_changed', pane_id: paneId })),
				{ type: 'pane.agent_turn_event' }
			];
			socket.write(
				`${JSON.stringify({
					id: 'chat-bridge-agent-state',
					method: 'events.subscribe',
					params: { subscriptions }
				})}\n`
			);
		});
		socket.on('data', (chunk: string) => {
			this.buffer += chunk;
			let newline = this.buffer.indexOf('\n');
			while (newline >= 0) {
				const line = this.buffer.slice(0, newline).trim();
				this.buffer = this.buffer.slice(newline + 1);
				newline = this.buffer.indexOf('\n');
				if (line) this.handleLine(line);
			}
		});
		socket.on('error', () => {
			// The close event that follows handles the reconnect.
		});
		socket.on('close', () => {
			if (this.socket === socket) this.socket = null;
			this.connecting = false;
			if (this.closed) return;
			this.options.onDisconnected();
			this.reconnectTimer = setTimeout(() => this.connect(), this.options.retryMs ?? 5000);
			this.reconnectTimer.unref?.();
		});
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(parsed)) return;
		if (isRecord(parsed.result) && parsed.result.type === 'subscription_started') {
			this.connecting = false;
			this.options.log('herdr state: event subscription ready');
			this.options.onReady();
			return;
		}
		if (isRecord(parsed.error)) {
			const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'unknown error';
			this.options.log(`herdr state: event subscription error: ${message}`);
			return;
		}
		const event = parseHerdrEventLine(line);
		if (event) this.options.onEvent(event);
	}
}
