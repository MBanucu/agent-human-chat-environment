import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export type RecoveryKind = 'released' | 'expired' | 'superseded';

export type RecoverySignal = {
	version: 1;
	paneId: string;
	kind: RecoveryKind;
	event: string;
	sessionId: string | null;
	model: string | null;
	cwd: string | null;
	seq: number;
	updatedAt: string;
};

export type RecoveryRecord = {
	key: string;
	name: string;
	kind: RecoveryKind;
	paneId: string;
	workspaceId: string;
	sessionId: string | null;
	model: string | null;
	cwd: string;
	attempts: number;
	nextAttemptAt: number;
	alerted: boolean;
	noticePosted: boolean;
	lastError?: string;
};

export type HerdrRecoveryAgent = {
	name: string;
	paneId: string;
	tabId: string | null;
	workspaceId: string | null;
	sessionId: string | null;
	cwd: string | null;
};

export type RecoveryPendingEntry = {
	messageId: number;
	roomId: string;
	roomSlug: string;
	roomClearedAt: string | null;
};

export type RecoveryRoomRef = { roomId: string; roomSlug: string };

export type RecoveryFreshSession = {
	sessionId: string | null;
	model: string | null;
	runs: number;
};

export type RecoveryModelOption = {
	key: string;
	handle?: string | null;
	name: string;
};

export type RecoveryModelChoice = {
	/** Value passed to `--model`; the Freebuff CLI accepts the display name. */
	launch: string;
	/** Session-log model values that identify the same model. */
	accepted: string[];
};

export type RecoveryHandoverSnapshot = {
	lastDeliveredMessageId: number | null;
	lastRoom: RecoveryRoomRef | null;
	pending: RecoveryPendingEntry[];
	queueCutoff: number | null;
};

export type RecoveryRunResult = {
	ok: boolean;
	stdout: string;
	stderr: string;
	error: string | null;
};

export type RecoveryHost = {
	runHerdr(args: string[], timeout: number): Promise<RecoveryRunResult>;
	pendingFor(name: string): RecoveryPendingEntry[];
	resetPendingFor(name: string, minMessageIdExclusive: number | null): void;
	lastDeliveredMessageId(name: string): number | null;
	lastRoom(name: string): RecoveryRoomRef | null;
	freshSessionFor(name: string): RecoveryFreshSession;
	resolveModel(model: string): Promise<RecoveryModelChoice>;
	verifyIdentity(name: string): Promise<{ ok: boolean; detail: string }>;
	postNotice(text: string): Promise<void>;
	postAlert(name: string, text: string): Promise<void>;
	saveState(): void;
	log(line: string): void;
	sleep(ms: number): Promise<void>;
	now(): number;
};

export type RecoveryOptions = {
	signalsDir: string;
	maxAttempts: number;
	backoffBaseMs: number;
	backoffMaxMs: number;
	oldPaneGoneTimeoutMs: number;
	verifyTimeoutMs: number;
	pollMs: number;
	herdrTimeoutMs: number;
	startTimeoutMs: number;
	promptTimeoutMs: number;
	closeTimeoutMs: number;
	maxSignalAgeMs: number;
	maxFreshRuns: number;
};

export const DEFAULT_RECOVERY_OPTIONS: Omit<RecoveryOptions, 'signalsDir'> = {
	maxAttempts: 3,
	backoffBaseMs: 5000,
	backoffMaxMs: 60000,
	oldPaneGoneTimeoutMs: 5000,
	verifyTimeoutMs: 15000,
	pollMs: 200,
	herdrTimeoutMs: 15000,
	startTimeoutMs: 120000,
	promptTimeoutMs: 30000,
	closeTimeoutMs: 10000,
	maxSignalAgeMs: 300000,
	maxFreshRuns: 1
};

// Same precedence as the lifecycle plugin, with the bridge-specific override
// first, so a non-Nix start never splits the two sides.
export function resolveRecoveryDir(
	env: Record<string, string | undefined>,
	home: string
): string {
	const explicit = env.CHAT_BRIDGE_RECOVERY_DIR?.trim();
	if (explicit) return explicit;
	const shared = env.FREEBUFF_LIFECYCLE_RECOVERY_DIR?.trim();
	if (shared) return shared;
	const stateDir = env.HERDR_PLUGIN_STATE_DIR?.trim();
	if (stateDir) return join(stateDir, 'recovery');
	const stateHome = env.XDG_STATE_HOME?.trim() || join(home, '.local', 'state');
	return join(stateHome, 'herdr', 'plugins', 'mbanucu.freebuff-lifecycle', 'recovery');
}

const RECOVERY_KINDS = new Set<RecoveryKind>(['released', 'expired', 'superseded']);

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value : null;
}

function parseSignal(raw: unknown): RecoverySignal | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const value = raw as Record<string, unknown>;
	if (value.version !== 1) return null;
	const paneId = asString(value.paneId);
	const kind = asString(value.kind) as RecoveryKind | null;
	const event = asString(value.event);
	if (!paneId || !kind || !RECOVERY_KINDS.has(kind) || !event) return null;
	if (typeof value.seq !== 'number' || !Number.isFinite(value.seq)) return null;
	if (typeof value.updatedAt !== 'string') return null;
	return {
		version: 1,
		paneId,
		kind,
		event,
		sessionId: asString(value.sessionId),
		model: asString(value.model),
		cwd: asString(value.cwd),
		seq: value.seq,
		updatedAt: value.updatedAt
	};
}

export function loadRecoverySignals(signalsDir: string): RecoverySignal[] {
	let files: string[];
	try {
		files = readdirSync(signalsDir).filter((file) => file.endsWith('.json')).sort();
	} catch {
		// The lifecycle plugin may not publish signals yet; absence is normal.
		return [];
	}
	const signals: RecoverySignal[] = [];
	for (const file of files) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(join(signalsDir, file), 'utf8'));
			const signal = parseSignal(parsed);
			if (signal) signals.push(signal);
		} catch {
			// Tolerate a partially written or malformed signal file.
		}
	}
	return signals;
}

export function signalIsStale(
	signal: RecoverySignal,
	now: number,
	maxAgeMs: number,
	agent: HerdrRecoveryAgent | null
): string | null {
	const updatedAt = Date.parse(signal.updatedAt);
	if (!Number.isFinite(updatedAt)) return 'invalid updatedAt';
	const sessionMatches =
		Boolean(signal.sessionId) && Boolean(agent?.sessionId) && agent?.sessionId === signal.sessionId;
	if (signal.sessionId && agent?.sessionId && agent.sessionId !== signal.sessionId) {
		return 'agent session no longer matches the signal session';
	}
	if (now - updatedAt > maxAgeMs && !sessionMatches) {
		return 'signal is older than the recovery window';
	}
	return null;
}

export function recoveryBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
	return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

export function parseRecoveryAgents(stdout: string): HerdrRecoveryAgent[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const root = parsed as Record<string, unknown>;
	const result =
		root.result && typeof root.result === 'object' && !Array.isArray(root.result)
			? (root.result as Record<string, unknown>)
			: root;
	const rawAgents = Array.isArray(result.agents) ? result.agents : null;
	if (!rawAgents) return null;
	const agents: HerdrRecoveryAgent[] = [];
	for (const raw of rawAgents) {
		if (!raw || typeof raw !== 'object') continue;
		const entry = raw as Record<string, unknown>;
		const name = asString(entry.name) ?? asString(entry.agent_name);
		const paneId = asString(entry.pane_id) ?? asString(entry.paneId);
		if (!name || !paneId) continue;
		const sessionRaw = entry.agent_session ?? entry.session_id ?? entry.sessionId;
		const sessionId =
			typeof sessionRaw === 'string'
				? sessionRaw
				: sessionRaw && typeof sessionRaw === 'object'
					? asString((sessionRaw as Record<string, unknown>).id) ??
						asString((sessionRaw as Record<string, unknown>).session_id)
					: null;
		agents.push({
			name,
			paneId,
			tabId: asString(entry.tab_id) ?? asString(entry.tabId),
			workspaceId: asString(entry.workspace_id) ?? asString(entry.workspaceId),
			sessionId,
			cwd: asString(entry.cwd)
		});
	}
	return agents;
}

function parseTabCreate(stdout: string): { tabId: string; paneId: string } | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const root = parsed as Record<string, unknown>;
	if (root.ok === false) return null;
	const result =
		root.result && typeof root.result === 'object' && !Array.isArray(root.result)
			? (root.result as Record<string, unknown>)
			: root;
	const tab = result.tab && typeof result.tab === 'object' ? (result.tab as Record<string, unknown>) : null;
	const rootPane =
		result.root_pane && typeof result.root_pane === 'object'
			? (result.root_pane as Record<string, unknown>)
			: null;
	const tabRootPane =
		tab?.root_pane && typeof tab.root_pane === 'object'
			? (tab.root_pane as Record<string, unknown>)
			: null;
	const tabId = asString(tab?.tab_id) ?? asString(result.tab_id);
	const paneId =
		asString(rootPane?.pane_id) ??
		asString(tabRootPane?.pane_id) ??
		asString(result.pane_id) ??
		asString(tab?.pane_id);
	if (!tabId || !paneId) return null;
	return { tabId, paneId };
}

function safeModelArg(value: string | null): string | null {
	if (!value) return null;
	if (value.length > 120) return null;
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return null;
	}
	return value.trim() || null;
}

/**
 * Translate a signal model to a launch argument and the session-log values it
 * may appear as. The lifecycle signal carries the chat catalog key (for
 * example `m-61c26317cc`), which the Freebuff CLI rejects; `--model` needs the
 * display name. The fresh session log then records the compiled id (`fbm1...`)
 * or another of the catalog's names for the same model, so verification
 * accepts the catalog key, the compiled id and the display name.
 */
export function resolveRecoveryModel(
	model: string,
	options: readonly RecoveryModelOption[]
): RecoveryModelChoice {
	const wanted = model.trim();
	const match = options.find(
		(option) =>
			option.key === wanted || option.name === wanted || (option.handle ?? '') === wanted
	);
	if (!match) return { launch: wanted, accepted: [wanted] };
	const accepted = [match.key, match.handle ?? '', match.name].filter((value) => value.length > 0);
	return { launch: match.name, accepted: [...new Set(accepted)] };
}

export function parseFooterModel(paneText: string): string | null {
	for (const line of paneText.split(/\r?\n/)) {
		if (!line.includes('/model to change')) continue;
		// The footer uses `•` before the reasoning effort when it shows one
		// (`DeepSeek V4 • High · /model to change`) and only `·` separators
		// on an idle session (`DeepSeek V4.1 Flash Efficient · ~/ws · /model
		// to change`). The model is the first segment in both forms.
		const segment = line.split(/[•·]/)[0].trim().replace(/^[│|]\s*/, '').trim();
		if (segment) return segment;
	}
	return null;
}

export function buildRecoveryHandover(input: {
	name: string;
	kind: RecoveryKind;
	at: string;
	paneId: string;
	oldSessionId: string | null;
	newPaneId: string;
	workspaceId: string;
	snapshot: RecoveryHandoverSnapshot;
	stale: boolean;
	replayIds: number[];
	cwd: string;
}): string {
	const pendingRooms = [
		...new Map(
			input.snapshot.pending.map((entry) => [
				entry.roomId,
				`#${entry.roomSlug} (${entry.roomId})`
			])
		).values()
	];
	const room = input.snapshot.lastRoom
		? `#${input.snapshot.lastRoom.roomSlug} (${input.snapshot.lastRoom.roomId})`
		: pendingRooms[0] ?? 'unknown';
	const missing: string[] = [];
	if (input.snapshot.lastDeliveredMessageId === null) missing.push('last delivered id');
	if (input.snapshot.lastRoom === null) missing.push('last room');
	const replay = input.replayIds.join(', ') || 'none';
	const lines = [
		`HANDOVER for @${input.name} — ${input.at}`,
		`Automatic recovery: ${input.kind} on pane ${input.paneId}; fresh pane ${input.newPaneId}`,
		`Previous session: ${input.oldSessionId ?? 'unknown'}`,
		`Room: ${room}; last delivered message id: ${input.snapshot.lastDeliveredMessageId ?? 'none'}`,
		`Open tasks/claims: re-read your assigned board cards in the room before acting; the bridge does not track them.`,
		`Workspace: ${input.cwd} (herdr workspace ${input.workspaceId}; files and branches are preserved).`,
		`Queued room messages preserved: ${input.replayIds.length} (ids: ${replay}); queue cutoff id: ${input.snapshot.queueCutoff ?? 'none'}. They are replayed once after this note.`,
		...(pendingRooms.length ? [`Rooms with queued messages: ${pendingRooms.join(', ')}.`] : []),
		...(missing.length
			? [
					`Missing persisted state: ${missing.join(' and ')} unavailable after a bridge restart; re-read the room before acting.`
				]
			: []),
		...(input.stale
			? [
					'Handover staleness: room state advanced while the pane was being recovered; this note uses the latest state and you must re-read the room before acting.'
				]
			: []),
		`Next step: confirm "Handover read" in the room, then process the queued message(s).`
	];
	return lines.map((line) => line.slice(0, 1600)).join('\n').slice(0, 7600);
}

export function isRecoveryHandoverStale(
	captured: RecoveryHandoverSnapshot,
	current: RecoveryHandoverSnapshot
): boolean {
	if (captured.lastDeliveredMessageId !== current.lastDeliveredMessageId) return true;
	if (captured.lastRoom?.roomId !== current.lastRoom?.roomId) return true;
	if (captured.lastRoom?.roomSlug !== current.lastRoom?.roomSlug) return true;
	if (captured.queueCutoff !== current.queueCutoff) return true;
	if (captured.pending.length !== current.pending.length) return true;
	return captured.pending.some((entry, index) => entry.messageId !== current.pending[index]?.messageId);
}

export function loadRecoveryRecords(raw: unknown): Map<string, RecoveryRecord> {
	const records = new Map<string, RecoveryRecord>();
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return records;
	for (const [entryName, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
		const record = value as Record<string, unknown>;
		const key = asString(record.key);
		const kind = asString(record.kind) as RecoveryKind | null;
		const paneId = asString(record.paneId);
		const name = asString(record.name) ?? entryName;
		const workspaceId = asString(record.workspaceId);
		const cwd = asString(record.cwd);
		if (!key || !kind || !RECOVERY_KINDS.has(kind) || !paneId || !name || !workspaceId || !cwd) {
			continue;
		}
		const attempts =
			typeof record.attempts === 'number' && Number.isFinite(record.attempts) && record.attempts >= 0
				? Math.floor(record.attempts)
				: 0;
		const nextAttemptAt =
			typeof record.nextAttemptAt === 'number' && Number.isFinite(record.nextAttemptAt)
				? record.nextAttemptAt
				: 0;
		records.set(name, {
			key,
			name,
			kind,
			paneId,
			workspaceId,
			sessionId: asString(record.sessionId),
			model: asString(record.model),
			cwd,
			attempts,
			nextAttemptAt,
			alerted: record.alerted === true,
			noticePosted: record.noticePosted === true,
			...(typeof record.lastError === 'string' ? { lastError: record.lastError } : {})
		});
	}
	return records;
}

export function serializeRecoveryRecords(records: Map<string, RecoveryRecord>): Record<string, RecoveryRecord> {
	return Object.fromEntries(records);
}

function removeSignalIfUnchanged(signalsDir: string, signal: RecoverySignal): void {
	const safe = signal.paneId.replace(/[^A-Za-z0-9_-]/g, '_');
	const file = join(signalsDir, `${safe}.json`);
	try {
		if (!existsSync(file)) return;
		const current = parseSignal(JSON.parse(readFileSync(file, 'utf8')));
		if (!current) return;
		if (
			current.paneId !== signal.paneId ||
			current.kind !== signal.kind ||
			current.seq !== signal.seq ||
			current.updatedAt !== signal.updatedAt
		) {
			return;
		}
		unlinkSync(file);
	} catch {
		// A removed or rewritten signal file is harmless.
	}
}

export class RecoveryManager {
	private readonly options: RecoveryOptions;
	private readonly host: RecoveryHost;
	private readonly inFlight = new Set<string>();
	private readonly tasks = new Set<Promise<void>>();
	private readonly staleLogged = new Set<string>();
	private readonly records = new Map<string, RecoveryRecord>();

	constructor(
		host: RecoveryHost,
		options: Partial<RecoveryOptions> & { signalsDir: string }
	) {
		this.host = host;
		this.options = { ...DEFAULT_RECOVERY_OPTIONS, ...options };
	}

	load(raw: unknown): void {
		const loaded = loadRecoveryRecords(raw);
		this.records.clear();
		for (const [name, record] of loaded) this.records.set(name, record);
	}

	serialize(): Record<string, RecoveryRecord> {
		return serializeRecoveryRecords(this.records);
	}

	isRecovering(name: string): boolean {
		return this.inFlight.has(name) || this.records.has(name);
	}

	async waitForIdle(): Promise<void> {
		while (this.tasks.size > 0) {
			await Promise.all([...this.tasks]);
			await this.host.sleep(0);
		}
	}

	async poll(): Promise<void> {
		const signals = loadRecoverySignals(this.options.signalsDir);
		if (!signals.length && this.records.size === 0) return;
		const listed = await this.host.runHerdr(['agent', 'list'], this.options.herdrTimeoutMs);
		if (!listed.ok) return;
		const agents = parseRecoveryAgents(listed.stdout);
		if (!agents) return;
		const now = this.host.now();
		for (const signal of signals) {
			const matchingAgent = agents.find((entry) => entry.paneId === signal.paneId) ?? null;
			const key = `${signal.paneId}:${signal.seq}:${signal.kind}`;
			const existing = [...this.records.values()].find((record) => record.key === key);
			const stale = signalIsStale(signal, now, this.options.maxSignalAgeMs, matchingAgent ?? existingAgent(existing, agents));
			if (stale) {
				if (!this.staleLogged.has(key)) {
					this.staleLogged.add(key);
					this.host.log(`ignored stale recovery signal ${signal.kind} for pane ${signal.paneId}: ${stale}`);
				}
				continue;
			}
			const name = matchingAgent?.name ?? existing?.name ?? null;
			if (!name) continue;
			if (this.inFlight.has(name)) continue;
			const agent =
				matchingAgent ??
				agents.find((entry) => entry.name === name) ??
				(existing ? syntheticAgent(existing) : null);
			if (!agent) continue;
			let record = this.records.get(name);
			if (!record || record.key !== key) {
				const workspaceId = agent.workspaceId ?? '';
				const cwd = signal.cwd ?? agent.cwd ?? joinMissingCwd(name);
				record = {
					key,
					name,
					kind: signal.kind,
					paneId: signal.paneId,
					workspaceId,
					sessionId: signal.sessionId ?? agent.sessionId,
					model: signal.model,
					cwd,
					attempts: 0,
					nextAttemptAt: 0,
					alerted: false,
					noticePosted: false
				};
				this.records.set(name, record);
				this.host.log(`recovery signal ${signal.kind} detected for ${name} on pane ${signal.paneId}`);
				this.host.saveState();
			}
			if (record.attempts >= this.options.maxAttempts) continue;
			if (now < record.nextAttemptAt) continue;
			this.scheduleRecovery(agent, signal, record);
		}
		// Persisted records drive retries and the final alert on their own: a
		// released signal that was dismissed, removed or aged out must never leave
		// the outbox paused silently before maxAttempts is reached.
		for (const [name, record] of [...this.records.entries()]) {
			if (this.inFlight.has(name)) continue;
			if (now < record.nextAttemptAt) continue;
			if (record.attempts >= this.options.maxAttempts) {
				if (!record.alerted) this.scheduleAlert(record);
				continue;
			}
			const agent = agents.find((entry) => entry.name === name) ?? syntheticAgent(record);
			const current = loadRecoverySignals(this.options.signalsDir).find(
				(signal) => `${signal.paneId}:${signal.seq}:${signal.kind}` === record.key
			);
			this.scheduleRecovery(agent, current ?? signalFromRecord(record), record);
		}
	}

	private scheduleRecovery(
		agent: HerdrRecoveryAgent,
		signal: RecoverySignal,
		record: RecoveryRecord
	): void {
		this.inFlight.add(record.name);
		const task = this.recover(agent, signal, record)
			.catch((error: unknown) => {
				this.host.log(`recovery task error for ${record.name}: ${errorMessage(error)}`);
			})
			.finally(() => {
				this.inFlight.delete(record.name);
				this.tasks.delete(task);
				this.host.saveState();
			});
		this.tasks.add(task);
		void task;
	}

	private scheduleAlert(record: RecoveryRecord): void {
		this.inFlight.add(record.name);
		const task = this.sendFailureAlert(record)
			.catch((error: unknown) => {
				this.host.log(`recovery alert task error for ${record.name}: ${errorMessage(error)}`);
			})
			.finally(() => {
				this.inFlight.delete(record.name);
				this.tasks.delete(task);
				this.host.saveState();
			});
		this.tasks.add(task);
		void task;
	}

	private async sendFailureAlert(record: RecoveryRecord): Promise<void> {
		try {
			await this.host.postAlert(
				record.name,
				`[bridge] Automatic recovery for @${record.name} failed after ${record.attempts} attempts (${record.kind} on pane ${record.paneId}): ${record.lastError ?? 'unknown error'}. Queued messages are preserved and paused; manual owner attention needed.`
			);
			record.alerted = true;
		} catch (alertError: unknown) {
			// Leave alerted false so the persisted record tries the one alert
			// again after backoff instead of losing it.
			record.nextAttemptAt =
				this.host.now() + recoveryBackoffMs(record.attempts, this.options.backoffBaseMs, this.options.backoffMaxMs);
			this.host.log(`recovery alert for ${record.name} failed: ${errorMessage(alertError)}`);
		}
	}

	private snapshotFor(name: string): RecoveryHandoverSnapshot {
		const pending = this.host.pendingFor(name);
		const queueCutoff = pending.length ? Math.max(...pending.map((entry) => entry.messageId)) : null;
		return {
			lastDeliveredMessageId: this.host.lastDeliveredMessageId(name),
			lastRoom: this.host.lastRoom(name),
			pending,
			queueCutoff
		};
	}

	private async recover(
		agent: HerdrRecoveryAgent,
		signal: RecoverySignal,
		record: RecoveryRecord
	): Promise<void> {
		const options = this.options;
		const name = agent.name;
		try {
			if (!record.workspaceId) throw new Error('recovered agent has no herdr workspace id');
			if (!record.cwd) throw new Error('recovered agent has no working directory');
			const model = safeModelArg(record.model);
			if (!model) {
				throw new Error('signal has no model; refusing to start the default model instead of the same model');
			}
			const modelChoice = await this.host.resolveModel(model);
			const captured = this.snapshotFor(name);
			const lastDelivered = captured.lastDeliveredMessageId;
			const replayEntries = captured.pending.filter(
				(entry) => lastDelivered === null || entry.messageId > lastDelivered
			);
			this.host.log(
				`recovering ${name} after ${signal.kind} on pane ${signal.paneId}; preserved ${replayEntries.length} queued message(s)`
			);
			const before = await this.listAgents();
			if (before?.some((entry) => entry.paneId === signal.paneId)) {
				const closed = await this.host.runHerdr(
					['pane', 'close', signal.paneId],
					options.closeTimeoutMs
				);
				if (!closed.ok) throw new Error('old pane close failed (tab close is not used to protect other panes)');
			}
			if (!(await this.waitForOldPaneGone(signal.paneId))) {
				throw new Error('old pane did not disappear');
			}
			const tabResult = await this.host.runHerdr(
				[
					'tab',
					'create',
					'--workspace',
					record.workspaceId,
					'--cwd',
					record.cwd,
					'--label',
					name,
					'--no-focus'
				],
				options.herdrTimeoutMs
			);
			const created = tabResult.ok ? parseTabCreate(tabResult.stdout) : null;
			if (!created) throw new Error('fresh tab create failed in the preserved workspace');
			const startArgs = [
				'agent',
				'start',
				name,
				'--kind',
				'freebuff',
				'--pane',
				created.paneId,
				'--timeout',
				'120000',
				'--',
				'--model',
				modelChoice.launch
			];
			const started = await this.host.runHerdr(startArgs, options.startTimeoutMs);
			if (!started.ok) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error('fresh agent start failed');
			}
			const verification = await this.waitForFreshAgent(record, created.paneId, modelChoice);
			if (!verification.ok) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error(`fresh agent verification failed: ${verification.reason}`);
			}
			const current = this.snapshotFor(name);
			const stale = isRecoveryHandoverStale(captured, current);
			const currentLastDelivered = current.lastDeliveredMessageId;
			const currentReplayIds = current.pending
				.filter((entry) => currentLastDelivered === null || entry.messageId > currentLastDelivered)
				.map((entry) => entry.messageId);
			const missingState =
				current.lastDeliveredMessageId === null || current.lastRoom === null;
			const handover = buildRecoveryHandover({
				name,
				kind: signal.kind,
				at: new Date(this.host.now()).toISOString(),
				paneId: signal.paneId,
				oldSessionId: record.sessionId,
				newPaneId: created.paneId,
				workspaceId: record.workspaceId,
				snapshot: current,
				stale,
				replayIds: currentReplayIds,
				cwd: record.cwd
			});
			const handoverResult = await this.host.runHerdr(
				['agent', 'prompt', name, handover],
				options.promptTimeoutMs
			);
			if (!handoverResult.ok) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error('handover prompt failed');
			}
			// Reset the queue only after the fresh session exists, passed
			// verification and accepted the handover. Failed attempts leave the
			// outbox and pending auto-post state untouched and paused.
			const cutoff = this.host.lastDeliveredMessageId(name);
			this.host.resetPendingFor(name, cutoff);
			this.records.delete(name);
			removeSignalIfUnchanged(options.signalsDir, signal);
			this.host.saveState();
			if (missingState && !record.noticePosted) {
				record.noticePosted = true;
				try {
					await this.host.postNotice(
						`[bridge] Recovery of @${name} started with missing persisted room state after a bridge restart; the fresh session must re-read the room before acting.`
					);
				} catch (noticeError: unknown) {
					this.host.log(`recovery notice for ${name} failed: ${errorMessage(noticeError)}`);
				}
			}
			this.host.log(
				`recovery complete for ${name} (${signal.kind}): fresh pane ${created.paneId}, ${currentReplayIds.length} queued message(s) preserved`
			);
		} catch (error: unknown) {
			record.attempts += 1;
			const message = errorMessage(error);
			record.lastError = message.slice(0, 300);
			record.nextAttemptAt =
				this.host.now() + recoveryBackoffMs(record.attempts, options.backoffBaseMs, options.backoffMaxMs);
			this.host.log(
				`recovery attempt ${record.attempts} for ${name} failed (${signal.kind}): ${record.lastError}`
			);
			if (record.attempts >= options.maxAttempts && !record.alerted) {
				await this.sendFailureAlert(record);
				if (record.alerted) record.nextAttemptAt = 0;
			}
		}
	}

	private async listAgents(): Promise<HerdrRecoveryAgent[] | null> {
		const listed = await this.host.runHerdr(['agent', 'list'], this.options.herdrTimeoutMs);
		if (!listed.ok) return null;
		return parseRecoveryAgents(listed.stdout);
	}

	private async waitForOldPaneGone(paneId: string): Promise<boolean> {
		const deadline = this.host.now() + this.options.oldPaneGoneTimeoutMs;
		for (;;) {
			const agents = await this.listAgents();
			if (agents && !agents.some((agent) => agent.paneId === paneId)) return true;
			if (this.host.now() >= deadline) return false;
			await this.host.sleep(this.options.pollMs);
		}
	}

	private async waitForFreshAgent(
		record: RecoveryRecord,
		paneId: string,
		modelChoice: RecoveryModelChoice
	): Promise<{ ok: boolean; reason: string }> {
		const deadline = this.host.now() + this.options.verifyTimeoutMs;
		let reason = 'fresh agent not listed';
		for (;;) {
			const agents = await this.listAgents();
			const fresh = agents?.find((agent) => agent.name === record.name && agent.paneId === paneId);
			if (fresh) {
				if (fresh.workspaceId !== record.workspaceId) {
					reason = 'fresh agent is not in the preserved workspace';
				} else if (fresh.cwd && fresh.cwd !== record.cwd) {
					reason = 'fresh agent working directory differs';
				} else if (record.sessionId && fresh.sessionId && fresh.sessionId === record.sessionId) {
					reason = 'fresh agent still has the old session id';
				} else {
					const session = this.host.freshSessionFor(record.name);
					if (!session.sessionId) {
						reason = 'fresh session id is not available yet';
					} else if (record.sessionId && session.sessionId === record.sessionId) {
						reason = 'fresh session log still has the old session id';
					} else if (session.runs > this.options.maxFreshRuns) {
						reason = `fresh run count ${session.runs} exceeds ${this.options.maxFreshRuns}`;
					} else if (
						session.model !== null &&
						(!record.model || !modelChoice.accepted.includes(session.model))
					) {
						reason = `fresh session model ${session.model} does not match ${record.model ?? 'unknown'}`;
					} else {
						// An idle fresh session writes its model to the log only after its
						// first prompt, and the handover prompt is sent after verification.
						// The pane footer shows the launched model at startup, so accept
						// the session when the footer matches even if the log is still
						// empty; a model the log does record must still match.
						const read = await this.host.runHerdr(
							['agent', 'read', record.name, '--lines', '20', '--format', 'text'],
							this.options.herdrTimeoutMs
						);
						const footer = read.ok ? parseFooterModel(read.stdout) : null;
						if (!footer) {
							reason = 'model footer not visible on the fresh pane';
						} else if (!record.model || !modelChoice.accepted.includes(footer)) {
							reason = `fresh pane footer model ${footer} does not match ${record.model ?? 'unknown'}`;
						} else {
							const identity = await this.host.verifyIdentity(record.name);
							if (!identity.ok) {
								reason = `whoami identity check failed: ${identity.detail}`;
							} else {
								return { ok: true, reason: '' };
							}
						}
					}
				}
			}
			if (this.host.now() >= deadline) return { ok: false, reason };
			await this.host.sleep(this.options.pollMs);
		}
	}
}

function existingAgent(
	record: RecoveryRecord | undefined,
	agents: HerdrRecoveryAgent[]
): HerdrRecoveryAgent | null {
	if (!record) return null;
	return agents.find((entry) => entry.name === record.name) ?? null;
}

function syntheticAgent(record: RecoveryRecord): HerdrRecoveryAgent {
	return {
		name: record.name,
		paneId: record.paneId,
		tabId: null,
		workspaceId: record.workspaceId,
		sessionId: record.sessionId,
		cwd: record.cwd
	};
}

function signalFromRecord(record: RecoveryRecord): RecoverySignal {
	const parts = record.key.split(':');
	const parsedSeq = Number(parts[1]);
	return {
		version: 1,
		paneId: record.paneId,
		kind: record.kind,
		event: 'recovery_record',
		sessionId: record.sessionId,
		model: record.model,
		cwd: record.cwd,
		seq: Number.isFinite(parsedSeq) ? parsedSeq : 0,
		updatedAt: new Date().toISOString()
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function joinMissingCwd(name: string): string {
	const root =
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT?.trim() ||
		join(process.env.HOME ?? '.', 'workspace', 'agent-human-chat-environment-agents');
	return join(root, name);
}
