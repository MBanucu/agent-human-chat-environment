import { readdirSync, readFileSync, rmSync } from 'node:fs';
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
	kind: RecoveryKind;
	paneId: string;
	attempts: number;
	nextAttemptAt: number;
	alerted: boolean;
	lastError?: string;
};

export type HerdrRecoveryAgent = {
	name: string;
	paneId: string;
	tabId: string | null;
	sessionId: string | null;
	cwd: string | null;
};

export type RecoveryPendingEntry = {
	messageId: number;
	roomId: string;
	roomSlug: string;
	roomClearedAt: string | null;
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
	resetPendingFor(name: string): void;
	lastDeliveredMessageId(name: string): number | null;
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
	closeTimeoutMs: 10000
};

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

export function buildRecoveryHandover(input: {
	name: string;
	kind: RecoveryKind;
	at: string;
	paneId: string;
	oldSessionId: string | null;
	newPaneId: string;
	roomId: string | null;
	roomSlug: string | null;
	lastDeliveredMessageId: number | null;
	pending: RecoveryPendingEntry[];
	cwd: string | null;
}): string {
	const pendingIds = input.pending.map((entry) => entry.messageId).join(', ') || 'none';
	const room = input.roomId && input.roomSlug ? `#${input.roomSlug} (${input.roomId})` : 'unknown';
	const lines = [
		`HANDOVER for @${input.name} — ${input.at}`,
		`Automatic recovery: ${input.kind} on pane ${input.paneId}; fresh pane ${input.newPaneId}`,
		`Previous session: ${input.oldSessionId ?? 'unknown'}`,
		`Room: ${room}; last delivered message id: ${input.lastDeliveredMessageId ?? 'none'}`,
		`Open tasks/claims: re-read your assigned board cards in the room before acting; the bridge does not track them.`,
		`Workspace: ${input.cwd ?? 'the recovered tab working directory'} (files and branches are preserved).`,
		`Queued room messages preserved: ${input.pending.length} (ids: ${pendingIds}). They are replayed once after this note.`,
		`Next step: confirm "Handover read" in the room, then process the queued message(s).`
	];
	return lines.map((line) => line.slice(0, 1600)).join('\n').slice(0, 7000);
}

export function loadRecoveryRecords(raw: unknown): Map<string, RecoveryRecord> {
	const records = new Map<string, RecoveryRecord>();
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return records;
	for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
		const record = value as Record<string, unknown>;
		const key = asString(record.key);
		const kind = asString(record.kind) as RecoveryKind | null;
		const paneId = asString(record.paneId);
		if (!key || !kind || !RECOVERY_KINDS.has(kind) || !paneId) continue;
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
			kind,
			paneId,
			attempts,
			nextAttemptAt,
			alerted: record.alerted === true,
			...(typeof record.lastError === 'string' ? { lastError: record.lastError } : {})
		});
	}
	return records;
}

export function serializeRecoveryRecords(records: Map<string, RecoveryRecord>): Record<string, RecoveryRecord> {
	return Object.fromEntries(records);
}

export class RecoveryManager {
	private readonly options: RecoveryOptions;
	private readonly host: RecoveryHost;
	private readonly inFlight = new Set<string>();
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
		return this.inFlight.has(name);
	}

	async poll(): Promise<void> {
		const signals = loadRecoverySignals(this.options.signalsDir);
		if (!signals.length) return;
		const listed = await this.host.runHerdr(['agent', 'list'], this.options.herdrTimeoutMs);
		if (!listed.ok) return;
		const agents = parseRecoveryAgents(listed.stdout);
		if (!agents) return;
		for (const signal of signals) {
			const agent = agents.find((entry) => entry.paneId === signal.paneId);
			if (!agent) continue;
			if (this.inFlight.has(agent.name)) continue;
			const key = `${signal.paneId}:${signal.seq}:${signal.kind}`;
			let record = this.records.get(agent.name);
			if (!record || record.key !== key) {
				record = {
					key,
					kind: signal.kind,
					paneId: signal.paneId,
					attempts: 0,
					nextAttemptAt: 0,
					alerted: false
				};
				this.records.set(agent.name, record);
				this.host.log(`recovery signal ${signal.kind} detected for ${agent.name} on pane ${signal.paneId}`);
				this.host.saveState();
			}
			if (record.alerted && record.attempts >= this.options.maxAttempts) continue;
			const now = this.host.now();
			if (now < record.nextAttemptAt) continue;
			await this.recover(agent, signal, record);
			this.host.saveState();
		}
	}

	private async recover(
		agent: HerdrRecoveryAgent,
		signal: RecoverySignal,
		record: RecoveryRecord
	): Promise<void> {
		const options = this.options;
		const name = agent.name;
		this.inFlight.add(name);
		try {
			const pending = this.host.pendingFor(name);
			this.host.resetPendingFor(name);
			this.host.log(
				`recovering ${name} after ${signal.kind} on pane ${signal.paneId}; preserved ${pending.length} queued message(s)`
			);
			const oldPaneClose = await this.host.runHerdr(['pane', 'close', signal.paneId], options.closeTimeoutMs);
			if (!oldPaneClose.ok && agent.tabId) {
				const oldTabClose = await this.host.runHerdr(['tab', 'close', agent.tabId], options.closeTimeoutMs);
				if (!oldTabClose.ok) throw new Error('old pane and tab close failed');
			}
			if (!(await this.waitForOldPaneGone(name, signal.paneId))) {
				throw new Error('old pane did not disappear');
			}
			const cwd = signal.cwd ?? agent.cwd ?? joinMissingCwd(name);
			const tabResult = await this.host.runHerdr(
				['tab', 'create', '--cwd', cwd, '--label', name, '--no-focus'],
				options.herdrTimeoutMs
			);
			const created = tabResult.ok ? parseTabCreate(tabResult.stdout) : null;
			if (!created) throw new Error('fresh tab create failed');
			const model = safeModelArg(signal.model);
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
				...(model ? ['--', '--model', model] : [])
			];
			const started = await this.host.runHerdr(startArgs, options.startTimeoutMs);
			if (!started.ok) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error('fresh agent start failed');
			}
			if (!(await this.waitForFreshAgent(name, created.paneId, agent.sessionId))) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error('fresh agent verification failed');
			}
			const handover = buildRecoveryHandover({
				name,
				kind: signal.kind,
				at: new Date(this.host.now()).toISOString(),
				paneId: signal.paneId,
				oldSessionId: signal.sessionId ?? agent.sessionId,
				newPaneId: created.paneId,
				roomId: pending[0]?.roomId ?? null,
				roomSlug: pending[0]?.roomSlug ?? null,
				lastDeliveredMessageId: this.host.lastDeliveredMessageId(name),
				pending,
				cwd
			});
			const handoverResult = await this.host.runHerdr(
				['agent', 'prompt', name, handover],
				options.promptTimeoutMs
			);
			if (!handoverResult.ok) {
				await this.host.runHerdr(['tab', 'close', created.tabId], options.closeTimeoutMs);
				throw new Error('handover prompt failed');
			}
			this.records.delete(name);
			try {
				const safe = signal.paneId.replace(/[^A-Za-z0-9_-]/g, '_');
				rmSync(join(options.signalsDir, `${safe}.json`), { force: true });
			} catch {
				// A removed or rewritten signal file is harmless.
			}
			this.host.log(
				`recovery complete for ${name} (${signal.kind}): fresh pane ${created.paneId}, ${pending.length} queued message(s) preserved`
			);
		} catch (error: unknown) {
			record.attempts += 1;
			const message = error instanceof Error ? error.message : String(error);
			record.lastError = message.slice(0, 300);
			record.nextAttemptAt = this.host.now() + recoveryBackoffMs(
				record.attempts,
				options.backoffBaseMs,
				options.backoffMaxMs
			);
			this.host.log(
				`recovery attempt ${record.attempts} for ${name} failed (${signal.kind}): ${record.lastError}`
			);
			if (record.attempts >= options.maxAttempts && !record.alerted) {
				record.alerted = true;
				try {
					await this.host.postAlert(
						name,
						`[bridge] Automatic recovery for @${name} failed after ${record.attempts} attempts (${signal.kind} on pane ${signal.paneId}): ${record.lastError}. Queued messages are preserved; manual owner attention needed.`
					);
				} catch (alertError: unknown) {
					const alertMessage = alertError instanceof Error ? alertError.message : String(alertError);
					this.host.log(`recovery alert for ${name} failed: ${alertMessage}`);
				}
			}
		} finally {
			this.inFlight.delete(name);
		}
	}

	private async waitForOldPaneGone(name: string, paneId: string): Promise<boolean> {
		const deadline = this.host.now() + this.options.oldPaneGoneTimeoutMs;
		for (;;) {
			const listed = await this.host.runHerdr(['agent', 'list'], this.options.herdrTimeoutMs);
			if (listed.ok) {
				const agents = parseRecoveryAgents(listed.stdout);
				if (agents && !agents.some((agent) => agent.paneId === paneId)) return true;
				if (agents && agents.some((agent) => agent.name === name && agent.paneId === paneId)) {
					// Still on the released pane.
				}
			}
			if (this.host.now() >= deadline) return false;
			await this.host.sleep(this.options.pollMs);
		}
	}

	private async waitForFreshAgent(
		name: string,
		paneId: string,
		oldSessionId: string | null
	): Promise<boolean> {
		const deadline = this.host.now() + this.options.verifyTimeoutMs;
		for (;;) {
			const listed = await this.host.runHerdr(['agent', 'list'], this.options.herdrTimeoutMs);
			if (listed.ok) {
				const agents = parseRecoveryAgents(listed.stdout);
				const fresh = agents?.find((agent) => agent.name === name && agent.paneId === paneId);
				if (fresh && (!oldSessionId || !fresh.sessionId || fresh.sessionId !== oldSessionId)) {
					return true;
				}
			}
			if (this.host.now() >= deadline) return false;
			await this.host.sleep(this.options.pollMs);
		}
	}
}

function joinMissingCwd(name: string): string {
	const root = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT?.trim() ||
		join(process.env.HOME ?? '.', 'workspace', 'agent-human-chat-environment-agents');
	return join(root, name);
}
