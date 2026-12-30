#!/usr/bin/env node
// Deterministic checks for automatic recovery of released Freebuff sessions.
// Uses only scratch directories and an in-memory herdr host.
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	DEFAULT_RECOVERY_OPTIONS,
	RecoveryManager,
	buildRecoveryHandover,
	isRecoveryHandoverStale,
	loadRecoverySignals,
	loadRecoveryRecords,
	parseFooterModel,
	parseRecoveryAgents,
	recoveryBackoffMs,
	resolveRecoveryDir,
	resolveRecoveryModel,
	signalIsStale,
	type HerdrRecoveryAgent,
	type RecoveryFreshSession,
	type RecoveryHost,
	type RecoveryPendingEntry,
	type RecoveryRunResult,
	type RecoverySignal
} from './lib/session-recovery.ts';
import { sleep } from './lib/common.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

// Offline catalog rows: catalog key, compiled id (session-log model) and display name.
const MODEL_OPTIONS = [
	{ key: 'm-9a7e098cc1', handle: 'fbm1.solar', name: 'Solar Pro 4' },
	{ key: 'm-8db1ccbba6', handle: 'fbm1.flash', name: 'DeepSeek V4.1 Flash' },
	{ key: 'm-61c26317cc', handle: 'fbm1.efficient', name: 'DeepSeek V4.1 Flash Efficient' }
];

function signal(overrides: Partial<RecoverySignal> = {}): RecoverySignal {
	return {
		version: 1,
		paneId: 'pane-a',
		kind: 'released',
		event: 'released_session',
		sessionId: 'old-session',
		model: 'DeepSeek V4.1 Flash',
		cwd: '/ws/freebuff-1',
		seq: 2,
		updatedAt: new Date().toISOString(),
		...overrides
	};
}
function writeSignal(dir: string, value: RecoverySignal): string {
	const safe = value.paneId.replace(/[^A-Za-z0-9_-]/g, '_');
	const path = join(dir, `${safe}.json`);
	writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	return path;
}

type HostState = {
	calls: Array<{ command: string; args: string[] }>;
	agents: HerdrRecoveryAgent[];
	tabs: Record<string, { workspaceId: string; cwd: string }>;
	next: number;
	pending: RecoveryPendingEntry[];
	lastDelivered: number | null;
	lastRoom: { roomId: string; roomSlug: string } | null;
	freshSession: RecoveryFreshSession | null;
	freshModel: string | null;
	freshModelOverride: string | null;
	footer: string | null;
	identityOk: boolean;
	failPaneClose: boolean;
	failStart: boolean;
	failPrompt: boolean;
	freshWorkspace: string | null;
	freshCwd: string | null;
	freshRuns: number;
	resets: Array<{ name: string; cutoff: number | null; ids: number[] }>;
	notices: string[];
	alerts: string[];
	alertAttempts: number;
	alertFailures: number;
	logs: string[];
	onPrompt?: () => void;
};

function createState(pending: RecoveryPendingEntry[] = []): HostState {
	return {
		calls: [],
		agents: [
			{
				name: 'freebuff-1',
				paneId: 'pane-a',
				tabId: 'tab-a',
				workspaceId: 'wK',
				sessionId: 'old-session',
				cwd: '/ws/freebuff-1'
			}
		],
		tabs: { 'tab-a': { workspaceId: 'wK', cwd: '/ws/freebuff-1' } },
		next: 1,
		pending,
		lastDelivered: 1,
		lastRoom: { roomId: 'room-1', roomSlug: 'general' },
		freshSession: null,
		freshModel: null,
		freshModelOverride: null,
		footer: null,
		identityOk: true,
		failPaneClose: false,
		failStart: false,
		failPrompt: false,
		freshWorkspace: null,
		freshCwd: null,
		freshRuns: 0,
		resets: [],
		notices: [],
		alerts: [],
		alertAttempts: 0,
		alertFailures: 0,
		logs: []
	};
}

function createHost(state: HostState): RecoveryHost {
	const ok = (stdout: string): RecoveryRunResult => ({ ok: true, stdout, stderr: '', error: null });
	const fail = (error: string): RecoveryRunResult => ({ ok: false, stdout: '', stderr: error, error });
	const runHerdr = async (args: string[]): Promise<RecoveryRunResult> => {
		state.calls.push({ command: args.slice(0, 2).join(' '), args });
		if (args[0] === 'agent' && args[1] === 'list') {
			return ok(JSON.stringify({ ok: true, result: { agents: state.agents } }));
		}
		if (args[0] === 'pane' && args[1] === 'close') {
			if (state.failPaneClose) return fail('pane close failed');
			const paneId = args[2] ?? '';
			state.agents = state.agents.filter((agent) => agent.paneId !== paneId);
			return ok('{"ok":true}');
		}
		if (args[0] === 'tab' && args[1] === 'close') return fail('tab close must not be used');
		if (args[0] === 'tab' && args[1] === 'create') {
			const workspaceId = args[args.indexOf('--workspace') + 1] ?? '';
			const cwd = args[args.indexOf('--cwd') + 1] ?? '';
			const id = state.next++;
			const tabId = `tab-${id}`;
			const paneId = `pane-${id}`;
			state.tabs[tabId] = { workspaceId, cwd };
			return ok(
				JSON.stringify({ ok: true, result: { tab: { tab_id: tabId }, root_pane: { pane_id: paneId } } })
			);
		}
		if (args[0] === 'agent' && args[1] === 'start') {
			if (state.failStart) return fail('start failed');
			const name = args[2] ?? '';
			const paneId = args[args.indexOf('--pane') + 1] ?? '';
			const dash = args.indexOf('--');
			const model = dash >= 0 ? args[args.indexOf('--model', dash) + 1] ?? null : null;
			const tabEntry = Object.entries(state.tabs).find(([tabId]) => {
				const index = Number(tabId.replace('tab-', ''));
				return `pane-${index}` === paneId;
			});
			state.agents = state.agents.filter((agent) => agent.paneId !== paneId && agent.name !== name);
			state.agents.push({
				name,
				paneId,
				tabId: tabEntry?.[0] ?? '',
				workspaceId: state.freshWorkspace ?? tabEntry?.[1].workspaceId ?? null,
				sessionId: 'fresh-session',
				cwd: state.freshCwd ?? tabEntry?.[1].cwd ?? null
			});
			state.freshModel = model;
			return ok('{"ok":true}');
		}
		if (args[0] === 'agent' && args[1] === 'read') {
			const line = state.footer ?? ` ${state.freshModel ?? 'Unknown Model'} • High · /model to change · Chat: New chat`;
			return ok(`${line}\n`);
		}
		if (args[0] === 'agent' && args[1] === 'prompt') {
			state.onPrompt?.();
			if (state.failPrompt) return fail('prompt failed');
			return ok('{"ok":true}');
		}
		return fail(`unexpected herdr args: ${args.join(' ')}`);
	};
	return {
		runHerdr,
		pendingFor: (name) => (name === 'freebuff-1' ? [...state.pending] : []),
		resetPendingFor: (name, cutoff) => {
			const ids = state.pending.map((entry) => entry.messageId);
			state.resets.push({ name, cutoff, ids });
			state.pending = state.pending.filter(
				(entry) => cutoff === null || entry.messageId > cutoff
			);
		},
		lastDeliveredMessageId: () => state.lastDelivered,
		lastRoom: () => state.lastRoom,
		freshSessionFor: (name) => {
			if (name !== 'freebuff-1') return { sessionId: null, model: null, runs: 0 };
			return (
				state.freshSession ?? {
					sessionId: 'fresh-session',
					model: state.freshModelOverride ?? state.freshModel,
					runs: state.freshRuns
				}
			);
		},
		resolveModel: async (model) => resolveRecoveryModel(model, MODEL_OPTIONS),
		verifyIdentity: async (name) => ({
			ok: state.identityOk && name === 'freebuff-1',
			detail: state.identityOk ? '@freebuff-1' : 'token belongs to @other'
		}),
		postNotice: async (text) => {
			state.notices.push(text);
		},
		postAlert: async (_name, text) => {
			state.alertAttempts += 1;
			if (state.alertFailures > 0) {
				state.alertFailures -= 1;
				throw new Error('alert endpoint temporarily unavailable');
			}
			state.alerts.push(text);
		},
		saveState: () => {},
		log: (line) => {
			state.logs.push(line);
		},
		sleep: (ms) => sleep(Math.min(ms, 2)),
		now: () => Date.now()
	};
}

function managerFor(
	state: HostState,
	dir: string,
	overrides: Partial<ConstructorParameters<typeof RecoveryManager>[1]> = {}
): RecoveryManager {
	return new RecoveryManager(createHost(state), {
		...DEFAULT_RECOVERY_OPTIONS,
		signalsDir: dir,
		backoffBaseMs: 1,
		backoffMaxMs: 1,
		oldPaneGoneTimeoutMs: 50,
		verifyTimeoutMs: 40,
		pollMs: 1,
		...overrides
	});
}

function pending(id: number, roomId = 'room-1', roomSlug = 'general'): RecoveryPendingEntry {
	return { messageId: id, roomId, roomSlug, roomClearedAt: null };
}

console.log('— pure helpers');
const dir = mkdtempSync(join(tmpdir(), 'recovery-test-'));
try {
	writeFileSync(join(dir, 'bad.json'), '{broken', { mode: 0o600 });
	writeSignal(dir, signal({ seq: 9, kind: 'expired', event: 'session_expired' }));
	writeFileSync(
		join(dir, 'unknown.json'),
		JSON.stringify({ ...signal(), kind: 'nonsense' }),
		{ mode: 0o600 }
	);
	const loaded = loadRecoverySignals(dir);
	check('malformed and unknown signals are ignored', loaded.length === 1 && loaded[0].seq === 9);
	check(
		'stale signals are rejected by age and session identity',
		signalIsStale(
			signal({ updatedAt: new Date(Date.now() - 120000).toISOString() }),
			Date.now(),
			60000,
			null
		) === 'signal is older than the recovery window' &&
			signalIsStale(signal(), Date.now(), 60000, {
				name: 'x',
				paneId: 'pane-a',
				tabId: null,
				workspaceId: null,
				sessionId: 'other-session',
				cwd: null
			}) === 'agent session no longer matches the signal session' &&
			signalIsStale(
				signal({ updatedAt: new Date(Date.now() - 120000).toISOString() }),
				Date.now(),
				60000,
				{
					name: 'x',
					paneId: 'pane-a',
					tabId: null,
					workspaceId: 'wK',
					sessionId: 'old-session',
					cwd: '/ws'
				}
			) === null
	);
	check(
		'backoff doubles and caps',
		recoveryBackoffMs(1, 100, 350) === 100 &&
			recoveryBackoffMs(2, 100, 350) === 200 &&
			recoveryBackoffMs(3, 100, 350) === 350
	);
	const parsedAgents = parseRecoveryAgents(
		JSON.stringify({ result: { agents: [{ name: 'a', pane_id: 'p', workspace_id: 'wK', cwd: '/w' }] } })
	);
	check(
		'agent list parsing keeps workspace id',
		parsedAgents?.[0]?.workspaceId === 'wK' && parsedAgents?.[0]?.cwd === '/w'
	);
	check('footer parses the displayed model', parseFooterModel(' DeepSeek V4 • High · /model to change') === 'DeepSeek V4');
	check(
		'footer with no bullet parses the model from a middle-dot separator line',
		parseFooterModel(
			' DeepSeek V4.1 Flash Efficient · ~/workspace/agent-human-chat-environment-agents/freebuff-27 · /model to change · Chat: New chat'
		) === 'DeepSeek V4.1 Flash Efficient'
	);
	const keyChoice = resolveRecoveryModel('m-61c26317cc', MODEL_OPTIONS);
	check(
		'a catalog key launches by display name and accepts key, compiled id and name',
		keyChoice.launch === 'DeepSeek V4.1 Flash Efficient' &&
			['m-61c26317cc', 'fbm1.efficient', 'DeepSeek V4.1 Flash Efficient'].every((value) =>
				keyChoice.accepted.includes(value)
		)
	);
	check(
		'a display name or compiled id resolves to the same launch value',
		resolveRecoveryModel('DeepSeek V4.1 Flash Efficient', MODEL_OPTIONS).launch === keyChoice.launch &&
			resolveRecoveryModel('fbm1.efficient', MODEL_OPTIONS).launch === keyChoice.launch
	);
	const unknownChoice = resolveRecoveryModel('custom-model', MODEL_OPTIONS);
	check(
		'an unknown model passes through unchanged',
		unknownChoice.launch === 'custom-model' &&
			unknownChoice.accepted.length === 1 &&
			unknownChoice.accepted[0] === 'custom-model'
	);
	check(
		'recovery directory precedence is shared by bridge and plugin',
		resolveRecoveryDir(
			{
				CHAT_BRIDGE_RECOVERY_DIR: '/bridge',
				FREEBUFF_LIFECYCLE_RECOVERY_DIR: '/shared',
				HERDR_PLUGIN_STATE_DIR: '/state',
				XDG_STATE_HOME: '/xdg'
			},
			'/home/u'
		) === '/bridge' &&
			resolveRecoveryDir(
				{
					FREEBUFF_LIFECYCLE_RECOVERY_DIR: '/shared',
					HERDR_PLUGIN_STATE_DIR: '/state',
					XDG_STATE_HOME: '/xdg'
				},
				'/home/u'
			) === '/shared' &&
			resolveRecoveryDir({ HERDR_PLUGIN_STATE_DIR: '/state', XDG_STATE_HOME: '/xdg' }, '/home/u') ===
				'/state/recovery' &&
			resolveRecoveryDir({ XDG_STATE_HOME: '/xdg' }, '/home/u') ===
				'/xdg/herdr/plugins/mbanucu.freebuff-lifecycle/recovery'
	);

	const snapA = {
		lastDeliveredMessageId: 4,
		lastRoom: { roomId: 'r1', roomSlug: 'general' },
		pending: [pending(5)],
		queueCutoff: 5
	};
	check(
		'handover staleness checks last delivered, queue cutoff and pending set',
		!isRecoveryHandoverStale(snapA, { ...snapA, pending: [{ ...pending(5) }] }) &&
			isRecoveryHandoverStale(snapA, { ...snapA, lastDeliveredMessageId: 6 }) &&
			isRecoveryHandoverStale(snapA, { ...snapA, queueCutoff: 6 })
	);
	const emptyNote = buildRecoveryHandover({
		name: 'freebuff-1', kind: 'released', at: '2026-01-01T00:00:00Z', paneId: 'pane-a',
		oldSessionId: 'old', newPaneId: 'pane-b', workspaceId: 'wK', snapshot: snapA,
		stale: false, replayIds: [], cwd: '/ws/freebuff-1'
	});
	check('empty queue note keeps persisted room and workspace', emptyNote.includes('Room: #general (r1)') && emptyNote.includes('herdr workspace wK') && emptyNote.includes('ids: none'));
	const multiSnap = {
		...snapA,
		lastDeliveredMessageId: null,
		lastRoom: null,
		pending: [pending(2, 'r2', 'other'), pending(3, 'r3', 'third')],
		queueCutoff: 3
	};
	const multiNote = buildRecoveryHandover({
		name: 'freebuff-1', kind: 'released', at: '2026-01-01T00:00:00Z', paneId: 'pane-a',
		oldSessionId: 'old', newPaneId: 'pane-b', workspaceId: 'wK', snapshot: multiSnap,
		stale: true, replayIds: [2, 3], cwd: '/ws/freebuff-1'
	});
	check(
		'multiple rooms, missing state and stale handover are called out',
		multiNote.includes('Rooms with queued messages: #other (r2), #third (r3)') &&
			multiNote.includes('Missing persisted state: last delivered id and last room') &&
			multiNote.includes('Handover staleness:')
	);
	const records = loadRecoveryRecords({
		'freebuff-1': {
			key: 'pane-a:2:released', name: 'freebuff-1', kind: 'released', paneId: 'pane-a',
			workspaceId: 'wK', sessionId: 'old', model: 'm-1', cwd: '/ws', attempts: 1,
			nextAttemptAt: 0, alerted: false, noticePosted: false
		}
	});
	check('persisted recovery records keep workspace and model', records.get('freebuff-1')?.workspaceId === 'wK' && records.get('freebuff-1')?.model === 'm-1');

	console.log('— success path');
	for (const kind of ['released', 'expired', 'superseded'] as const) {
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-case-'));
		try {
			const state = createState([pending(2), pending(3)]);
			const path = writeSignal(caseDir, signal({ kind }));
			const manager = managerFor(state, caseDir);
			await manager.poll();
			await manager.waitForIdle();
			const args = state.calls.flatMap((entry) => [entry.args.join(' ')]);
			check(
				`${kind}: closes only the old pane and creates a tab in the preserved workspace`,
				args.includes('pane close pane-a') &&
					!args.some((line) => line.startsWith('tab close ')) &&
					args.some((line) => line.startsWith('tab create --workspace wK --cwd /ws/freebuff-1 --label freebuff-1'))
			);
			check(
				`${kind}: starts with the same required model`,
				args.some((line) => line.startsWith('agent start freebuff-1 --kind freebuff --pane pane-1') && line.endsWith('-- --model DeepSeek V4.1 Flash'))
			);
			check(
				`${kind}: queue is reset once only after success with the delivered cutoff`,
				state.resets.length === 1 &&
					state.resets[0].cutoff === 1 &&
					state.resets[0].ids.join(',') === '2,3'
			);
			const handover = args.find((line) => line.startsWith('agent prompt freebuff-1 HANDOVER for @freebuff-1'));
			check(
				`${kind}: handover lists preserved workspace and queued ids`,
				!!handover && handover.includes('herdr workspace wK') && handover.includes('ids: 2, 3')
			);
			check(`${kind}: successful recovery removes the signal and record`, !existsSync(path) && !manager.isRecovering('freebuff-1'));
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}

	console.log('— verification and failed attempts');
	const verifyCases: Array<{
		name: string;
		setup: (host: HostState) => Partial<ConstructorParameters<typeof RecoveryManager>[1]> | void;
		expected: string;
	}> = [
		{ name: 'wrong workspace', setup: (h) => { h.freshWorkspace = 'other'; }, expected: 'preserved workspace' },
		{ name: 'missing footer', setup: (h) => { h.footer = 'no footer'; }, expected: 'footer' },
		{ name: 'model mismatch', setup: (h) => { h.freshModelOverride = 'm-other'; }, expected: 'model' },
		{ name: 'compiled-id mismatch', setup: (h) => { h.freshModelOverride = 'fbm1.other'; }, expected: 'model' },
		{
			name: 'idle session footer model mismatch',
			setup: (h) => {
				h.freshSession = { sessionId: 'fresh-session', model: null, runs: 0 };
				h.footer = ' Solar Pro 4 • High · /model to change · Chat: New chat';
			},
			expected: 'footer'
		},
		{
			name: 'idle session no-bullet footer model mismatch',
			setup: (h) => {
				h.freshSession = { sessionId: 'fresh-session', model: null, runs: 0 };
				h.footer = ' Solar Pro 4 · ~/workspace/agent-human-chat-environment-agents/freebuff-1 · /model to change · Chat: New chat';
			},
			expected: 'footer'
		},
		{ name: 'run count too high', setup: (h) => { h.freshRuns = 2; }, expected: 'run count' },
		{ name: 'identity mismatch', setup: (h) => { h.identityOk = false; }, expected: 'whoami' }
	];
	for (const testCase of verifyCases) {
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-verify-'));
		try {
			const state = createState([pending(2)]);
			testCase.setup(state);
			const path = writeSignal(caseDir, signal());
			const manager = managerFor(state, caseDir, { maxAttempts: 1 });
			await manager.poll();
			await manager.waitForIdle();
			check(
				`${testCase.name} fails verification without resetting the queue`,
				state.resets.length === 0 &&
					state.alerts.length === 1 &&
					existsSync(path) &&
					manager.isRecovering('freebuff-1') &&
					(state.logs.find((line) => line.includes('failed (released)')) ?? '').includes(testCase.expected),
				state.logs.find((line) => line.includes('failed (released)')) ?? ''
			);
			const callsAfterAlert = state.calls.filter((entry) => entry.args.join(' ') !== 'agent list').length;
			await manager.poll();
			await manager.waitForIdle();
			const callsAfterPoll = state.calls.filter((entry) => entry.args.join(' ') !== 'agent list').length;
			check(`${testCase.name} stops retrying after the alert and keeps the outbox paused`, callsAfterPoll === callsAfterAlert && manager.isRecovering('freebuff-1'));
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}

	console.log('— retries, queue safety, null model and races');
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-retry-'));
		try {
			const state = createState([pending(2)]);
			state.failStart = true;
			const path = writeSignal(caseDir, signal());
			const manager = managerFor(state, caseDir, { maxAttempts: 3 });
			for (let attempt = 0; attempt < 3; attempt += 1) {
				await manager.poll();
				await manager.waitForIdle();
				await sleep(5);
			}
			check(
				'failed attempts never reset or drop queued messages',
				state.resets.length === 0 && state.pending.length === 1 && existsSync(path)
			);
			check('three failed attempts post exactly one alert', state.alerts.length === 1);
			check('recovery record pauses the outbox across retries and after the alert', manager.isRecovering('freebuff-1'));
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-null-'));
		try {
			const state = createState([pending(2)]);
			writeSignal(caseDir, signal({ model: null }));
			const manager = managerFor(state, caseDir, { maxAttempts: 1 });
			await manager.poll();
			await manager.waitForIdle();
			const argLines = state.calls.map((entry) => entry.args.join(' '));
			check(
				'null model refuses to start a default model and keeps the queue intact',
				!argLines.some((line) => line.startsWith('agent start ') || line.startsWith('pane close ')) &&
					state.resets.length === 0 &&
					state.alerts.length === 1 &&
					(state.logs.at(-1) ?? '').includes('no model')
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-replace-'));
		try {
			const state = createState([pending(2)]);
			writeSignal(caseDir, signal({ seq: 2 }));
			state.onPrompt = () => {
				writeSignal(caseDir, signal({ seq: 3, updatedAt: new Date().toISOString() }));
			};
			const manager = managerFor(state, caseDir);
			await manager.poll();
			await manager.waitForIdle();
			const current = loadRecoverySignals(caseDir);
			check(
				'a newer signal written during recovery is not deleted',
				current.length === 1 && current[0].seq === 3 && manager.isRecovering('freebuff-1') === false
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-missing-'));
		try {
			const state = createState([pending(4)]);
			state.lastDelivered = null;
			state.lastRoom = null;
			writeSignal(caseDir, signal());
			const manager = managerFor(state, caseDir);
			await manager.poll();
			await manager.waitForIdle();
			check(
				'missing persisted room state is disclosed in the note and posted once',
				state.notices.length === 1 && state.notices[0].includes('missing persisted room state')
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-removed-signal-'));
		try {
			const state = createState([pending(2)]);
			state.failStart = true;
			const path = writeSignal(caseDir, signal());
			const manager = managerFor(state, caseDir, { maxAttempts: 3 });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'first failed attempt persists a recovery record',
				manager.isRecovering('freebuff-1') && state.resets.length === 0 && existsSync(path)
			);
			unlinkSync(path);
			state.failStart = false;
			await sleep(5);
			await manager.poll();
			await manager.waitForIdle();
			check(
				'a signal removed during backoff never strands the record: the persisted record retries and completes',
				state.resets.length === 1 &&
					state.pending.length === 1 &&
					!manager.isRecovering('freebuff-1') &&
					state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, resets: state.resets })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-restart-missing-'));
		try {
			const state = createState([pending(2)]);
			const manager = managerFor(state, caseDir, { maxAttempts: 3 });
			manager.load({ 'freebuff-1': { key: 'pane-a:2:released', name: 'freebuff-1', kind: 'released', paneId: 'pane-a', workspaceId: 'wK', sessionId: 'old-session', model: 'DeepSeek V4.1 Flash', cwd: '/ws/freebuff-1', attempts: 0, nextAttemptAt: 0, alerted: false, noticePosted: false } });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'a record loaded after restart retries even with no signal file',
				state.resets.length === 1 && !manager.isRecovering('freebuff-1') && state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, resets: state.resets })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-restart-stale-'));
		try {
			const state = createState([pending(2)]);
			writeSignal(caseDir, signal({ updatedAt: new Date(Date.now() - 120000).toISOString() }));
			const manager = managerFor(state, caseDir, { maxAttempts: 3, maxSignalAgeMs: 60000 });
			manager.load({ 'freebuff-1': { key: 'pane-a:2:released', name: 'freebuff-1', kind: 'released', paneId: 'pane-a', workspaceId: 'wK', sessionId: 'old-session', model: 'DeepSeek V4.1 Flash', cwd: '/ws/freebuff-1', attempts: 1, nextAttemptAt: 0, alerted: false, noticePosted: false } });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'a record loaded after restart still completes even when its signal is now stale',
				state.resets.length === 1 && !manager.isRecovering('freebuff-1') && state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, resets: state.resets })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-restart-alert-'));
		try {
			const state = createState([pending(2)]);
			state.failStart = true;
			const manager = managerFor(state, caseDir, { maxAttempts: 1 });
			manager.load({ 'freebuff-1': { key: 'pane-a:2:released', name: 'freebuff-1', kind: 'released', paneId: 'pane-a', workspaceId: 'wK', sessionId: 'old-session', model: 'DeepSeek V4.1 Flash', cwd: '/ws/freebuff-1', attempts: 0, nextAttemptAt: 0, alerted: false, noticePosted: false } });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'a record loaded after restart with no signal reaches the alert after max attempts',
				state.alerts.length === 1 && state.resets.length === 0 && state.alertAttempts === 1,
				JSON.stringify({ logs: state.logs, alerts: state.alerts })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-alert-retry-'));
		try {
			const state = createState([pending(2)]);
			state.failStart = true;
			state.alertFailures = 1;
			writeSignal(caseDir, signal());
			const manager = managerFor(state, caseDir, { maxAttempts: 1 });
			await manager.poll();
			await manager.waitForIdle();
			const startsAfterFirst = state.calls.filter(
				(entry) => entry.args.join(' ') === 'agent start freebuff-1 --kind freebuff --pane pane-1 --timeout 120000 -- --model DeepSeek V4.1 Flash'
			).length;
			check(
				'failed alert post leaves alerted false and does not replay recovery',
				state.alerts.length === 0 && state.alertAttempts === 1 && manager.isRecovering('freebuff-1') && state.resets.length === 0
			);
			await sleep(5);
			await manager.poll();
			await manager.waitForIdle();
			const startsAfterRetry = state.calls.filter(
				(entry) => entry.args.join(' ') === 'agent start freebuff-1 --kind freebuff --pane pane-1 --timeout 120000 -- --model DeepSeek V4.1 Flash'
			).length;
			check(
				'a failed alert is retried from the persisted record and delivered once',
				state.alerts.length === 1 && state.alertAttempts === 2 && startsAfterRetry === startsAfterFirst && startsAfterRetry === 1,
				JSON.stringify({ alertAttempts: state.alertAttempts, alerts: state.alerts, logs: state.logs })
			);
			await sleep(5);
			await manager.poll();
			await manager.waitForIdle();
			check('the delivered alert is not repeated on later polls', state.alertAttempts === 2 && state.alerts.length === 1);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-aged-first-seen-'));
		try {
			const state = createState([pending(2)]);
			writeSignal(caseDir, signal({ updatedAt: new Date(Date.now() - 120000).toISOString() }));
			const manager = managerFor(state, caseDir, { maxSignalAgeMs: 60000 });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'a first-seen aged signal is accepted when pane and session still match after an outage',
				state.resets.length === 1 &&
					!manager.isRecovering('freebuff-1') &&
					state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, resets: state.resets })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-catalog-model-'));
		try {
			const state = createState([pending(2)]);
			state.footer = ' Solar Pro 4 • High · /model to change · Chat: New chat';
			// The signal carries the chat catalog key; the fresh session log records
			// the compiled id the CLI accepts for the same model.
			state.freshModelOverride = 'fbm1.solar';
			writeSignal(caseDir, signal({ model: 'm-9a7e098cc1' }));
			const manager = managerFor(state, caseDir, { maxSignalAgeMs: 6000 });
			await manager.poll();
			await manager.waitForIdle();
			const started = state.calls.some(
				(entry) =>
					entry.args.join(' ') ===
					'agent start freebuff-1 --kind freebuff --pane pane-1 --timeout 120000 -- --model Solar Pro 4'
			);
			check(
				'a catalog-key signal launches by display name and matches the compiled id in the fresh session log',
				started && state.resets.length === 1 && !manager.isRecovering('freebuff-1') && state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, calls: state.calls.map((entry) => entry.args.join(' ')) })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-idle-session-'));
		try {
			const state = createState([pending(2)]);
			// A fresh idle Freebuff session writes its model to the log only after
			// its first prompt; the bridge sends the handover prompt after
			// verification. The pane footer shows the display name at startup.
			state.freshSession = { sessionId: 'fresh-session', model: null, runs: 0 };
			state.footer = ' DeepSeek V4.1 Flash Efficient • High · /model to change · Chat: New chat';
			writeSignal(caseDir, signal({ model: 'm-61c26317cc' }));
			const manager = managerFor(state, caseDir, { maxSignalAgeMs: 6000 });
			await manager.poll();
			await manager.waitForIdle();
			const started = state.calls.some(
				(entry) =>
					entry.args.join(' ') ===
					'agent start freebuff-1 --kind freebuff --pane pane-1 --timeout 120000 -- --model DeepSeek V4.1 Flash Efficient'
			);
			const prompted = state.calls.some((entry) =>
				entry.args.join(' ').startsWith('agent prompt freebuff-1 HANDOVER for @freebuff-1')
			);
			check(
				'an idle fresh session with no model in its log yet launches by display name and passes verification by its footer',
				started && prompted && state.resets.length === 1 && !manager.isRecovering('freebuff-1') && state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, calls: state.calls.map((entry) => entry.args.join(' ')) })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-idle-nobullet-'));
		try {
			const state = createState([pending(2)]);
			// Live idle footers separate fields only with `·` (no reasoning-effort
			// segment), as the failed recoveries on 2026-12-29 showed.
			state.freshSession = { sessionId: 'fresh-session', model: null, runs: 0 };
			state.footer =
				' DeepSeek V4.1 Flash Efficient · ~/workspace/agent-human-chat-environment-agents/freebuff-1 · /model to change · Chat: New chat';
			writeSignal(caseDir, signal({ model: 'm-61c26317cc' }));
			const manager = managerFor(state, caseDir, { maxSignalAgeMs: 6000 });
			await manager.poll();
			await manager.waitForIdle();
			const prompted = state.calls.some((entry) =>
				entry.args.join(' ').startsWith('agent prompt freebuff-1 HANDOVER for @freebuff-1')
			);
			check(
				'an idle fresh session whose footer has no bullet passes verification by the model before the first middle dot',
				prompted && state.resets.length === 1 && !manager.isRecovering('freebuff-1') && state.alerts.length === 0,
				JSON.stringify({ logs: state.logs, calls: state.calls.map((entry) => entry.args.join(' ')) })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
	{
		const caseDir = mkdtempSync(join(tmpdir(), 'recovery-stale-'));
		try {
			const state = createState([pending(2)]);
			writeSignal(caseDir, signal({ updatedAt: new Date(Date.now() - 120000).toISOString(), sessionId: 'stale-session' }));
			const manager = managerFor(state, caseDir, { maxSignalAgeMs: 60000 });
			await manager.poll();
			await manager.waitForIdle();
			check(
				'stale signal with a changed session causes no pane or queue action',
				state.calls.every((entry) => entry.args.join(' ') === 'agent list') &&
					state.resets.length === 0 &&
					state.logs.some((line) => line.includes('ignored stale recovery signal')),
				JSON.stringify({ calls: state.calls, resets: state.resets, logs: state.logs })
			);
		} finally {
			rmSync(caseDir, { recursive: true, force: true });
		}
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}

if (failed) {
	console.log('RECOVERY TEST FAILED');
	process.exit(1);
}
console.log('RECOVERY TEST PASSED');
