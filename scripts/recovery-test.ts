#!/usr/bin/env node
// Deterministic checks for automatic recovery of released Freebuff sessions.
// Uses only scratch directories and an in-memory herdr/outbox host.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	RecoveryManager,
	buildRecoveryHandover,
	loadRecoverySignals,
	parseRecoveryAgents,
	recoveryBackoffMs,
	type HerdrRecoveryAgent,
	type RecoveryHost,
	type RecoveryPendingEntry,
	type RecoveryRunResult
} from './lib/session-recovery.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

type FakeState = {
	agents: Array<HerdrRecoveryAgent & { cwd: string }>;
	nextTab: number;
	nextPane: number;
	pending: RecoveryPendingEntry[];
	calls: string[][];
	resets: number;
	alerts: string[];
	logs: string[];
	now: number;
	failClose: boolean;
	lastDelivered: Map<string, number>;
};

function makeHost(state: FakeState): RecoveryHost {
	let createdTab = '';
	let createdPane = '';
	return {
		async runHerdr(args: string[]): Promise<RecoveryRunResult> {
			state.calls.push(args);
			const [group, action] = args;
			if (group === 'agent' && action === 'list') {
				return {
					ok: true,
					stdout: JSON.stringify({
						ok: true,
						result: {
							agents: state.agents.map((agent) => ({
								name: agent.name,
								agent: 'freebuff',
								agent_status: 'running',
								tab_id: agent.tabId,
								pane_id: agent.paneId,
								cwd: agent.cwd,
								agent_session: agent.sessionId
							}))
						}
					}),
					stderr: '',
					error: null
				};
			}
			if (group === 'pane' && action === 'close') {
				if (state.failClose) return { ok: false, stdout: '', stderr: 'close failed', error: 'close failed' };
				state.agents = state.agents.filter((agent) => agent.paneId !== args[2]);
				return { ok: true, stdout: '{"ok":true}', stderr: '', error: null };
			}
			if (group === 'tab' && action === 'close') {
				if (state.failClose) return { ok: false, stdout: '', stderr: 'close failed', error: 'close failed' };
				state.agents = state.agents.filter((agent) => agent.tabId !== args[2]);
				return { ok: true, stdout: '{"ok":true}', stderr: '', error: null };
			}
			if (group === 'tab' && action === 'create') {
				if (state.failClose) return { ok: false, stdout: '', stderr: 'create failed', error: 'create failed' };
				createdTab = `tab-${state.nextTab++}`;
				createdPane = `pane-${state.nextPane++}`;
				return {
					ok: true,
					stdout: JSON.stringify({
						ok: true,
						result: { tab: { tab_id: createdTab, root_pane: { pane_id: createdPane } } }
					}),
					stderr: '',
					error: null
				};
			}
			if (group === 'agent' && action === 'start') {
				const name = args[2] ?? '';
				const paneIndex = args.indexOf('--pane');
				const paneId = paneIndex >= 0 ? (args[paneIndex + 1] ?? '') : createdPane;
				state.agents.push({
					name,
					paneId,
					tabId: createdTab,
					sessionId: `session-new-${state.nextPane}`,
					cwd: '/work/agent1'
				});
				return { ok: true, stdout: '{"ok":true}', stderr: '', error: null };
			}
			if (group === 'agent' && action === 'prompt') {
				return { ok: true, stdout: '{"ok":true}', stderr: '', error: null };
			}
			return { ok: false, stdout: '', stderr: 'unexpected command', error: 'unexpected command' };
		},
		pendingFor: (name) => (name === 'freebuff-1' ? [...state.pending] : []),
		resetPendingFor: () => {
			state.resets += 1;
		},
		lastDeliveredMessageId: (name) => state.lastDelivered.get(name) ?? null,
		postAlert: async (_name, text) => {
			state.alerts.push(text);
		},
		saveState: () => {},
		log: (line) => state.logs.push(line),
		sleep: async () => {},
		now: () => state.now
	};
}

function makeState(): FakeState {
	return {
		agents: [
			{
				name: 'freebuff-1',
				paneId: 'pane-1',
				tabId: 'tab-1',
				sessionId: 'old-session',
				cwd: '/work/agent1'
			}
		],
		nextTab: 2,
		nextPane: 2,
		pending: [
			{ messageId: 41, roomId: 'room-1', roomSlug: 'general', roomClearedAt: null },
			{ messageId: 42, roomId: 'room-1', roomSlug: 'general', roomClearedAt: null }
		],
		calls: [],
	resets: 0,
		alerts: [],
		logs: [],
		now: 1_000_000,
		failClose: false,
		lastDelivered: new Map([['freebuff-1', 40]])
	};
}

function writeSignal(dir: string, paneId: string, kind: string, seq = 2): string {
	const safe = paneId.replace(/[^A-Za-z0-9_-]/g, '_');
	const path = join(dir, `${safe}.json`);
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			paneId,
			kind,
			event: kind === 'released' ? 'released_session' : kind === 'expired' ? 'session_expired' : 'session_superseded',
			sessionId: 'old-session',
			model: 'model-1',
			cwd: '/work/agent1',
			seq,
			updatedAt: new Date(1_000_000).toISOString()
		}),
		{ mode: 0o600 }
	);
	return path;
}

function options(signalsDir: string, overrides: Record<string, unknown> = {}) {
	return {
		signalsDir,
		maxAttempts: 3,
		backoffBaseMs: 1000,
		backoffMaxMs: 4000,
		oldPaneGoneTimeoutMs: 50,
		verifyTimeoutMs: 50,
		pollMs: 1,
		herdrTimeoutMs: 1000,
		startTimeoutMs: 1000,
		promptTimeoutMs: 1000,
		closeTimeoutMs: 1000,
		...overrides
	};
}

// 1. Contract helpers.
const parsed = loadRecoverySignals(join(tmpdir(), 'does-not-exist-recovery-dir'));
check('missing recovery directory yields no signals and no error', parsed.length === 0);
const helperDir = mkdtempSync(join(tmpdir(), 'recovery-helpers-'));
writeSignal(helperDir, 'pane-A:1', 'released');
writeFileSync(join(helperDir, 'bad.json'), '{"version":2,"paneId":"pane-1","kind":"released"}');
writeFileSync(join(helperDir, 'broken.json'), '{');
check('signal loader reads v1 files and ignores invalid or unknown ones', loadRecoverySignals(helperDir).length === 1);
check('backoff doubles and caps', recoveryBackoffMs(1, 1000, 4000) === 1000 && recoveryBackoffMs(3, 1000, 4000) === 4000);
const parsedAgents = parseRecoveryAgents(
	JSON.stringify({ ok: true, result: { agents: [{ name: 'a', pane_id: 'p', tab_id: 't', cwd: '/w' }] } })
);
check('herdr agent list maps pane and tab ids', parsedAgents?.[0]?.paneId === 'p' && parsedAgents[0].tabId === 't');
const note = buildRecoveryHandover({
	name: 'freebuff-1',
	kind: 'superseded',
	at: '2026-12-28T13:00:00.000Z',
	paneId: 'pane-1',
	oldSessionId: 'old',
	newPaneId: 'pane-2',
	roomId: 'room-1',
	roomSlug: 'general',
	lastDeliveredMessageId: 40,
	pending: [{ messageId: 41, roomId: 'room-1', roomSlug: 'general', roomClearedAt: null }],
	cwd: '/work/agent1'
});
check(
	'handover names agent, kind, room, last delivered id and queued ids',
	note.includes('HANDOVER for @freebuff-1') &&
		note.includes('Automatic recovery: superseded') &&
		note.includes('#general (room-1)') &&
		note.includes('last delivered message id: 40') &&
		note.includes('ids: 41')
);
rmSync(helperDir, { recursive: true, force: true });

// 2. Released, superseded and expired recoveries each rotate once and preserve the queue.
for (const kind of ['released', 'expired', 'superseded'] as const) {
	const dir = mkdtempSync(join(tmpdir(), `recovery-${kind}-`));
	const state = makeState();
	const host = makeHost(state);
	const manager = new RecoveryManager(host, options(dir));
	const signalPath = writeSignal(dir, 'pane-1', kind);
	await manager.poll();
	const startArgs = state.calls.find((args) => args[0] === 'agent' && args[1] === 'start');
	const promptArgs = state.calls.find((args) => args[0] === 'agent' && args[1] === 'prompt');
	const closeArgs = state.calls.find((args) => args[0] === 'pane' && args[1] === 'close');
	check(`${kind}: closes only the released pane`, closeArgs?.[2] === 'pane-1' && !state.calls.some((args) => args[0] === 'pane' && args[1] === 'close' && args[2] !== 'pane-1'));
	check(
		`${kind}: creates a fresh tab and starts the same agent with the same model`,
		state.calls.some((args) => args[0] === 'tab' && args[1] === 'create' && args.includes('/work/agent1')) &&
			startArgs?.[2] === 'freebuff-1' &&
			startArgs.includes('--pane') &&
			startArgs.includes('pane-2') &&
			startArgs.includes('--model') &&
			startArgs.includes('model-1')
	);
	check(
		`${kind}: sends one handover note before replay`,
		!!promptArgs && typeof promptArgs[3] === 'string' &&
			promptArgs[3].includes(`HANDOVER for @freebuff-1`) &&
			promptArgs[3].includes(`Automatic recovery: ${kind}`) &&
			promptArgs[3].includes('ids: 41, 42') &&
			promptArgs[3].includes('last delivered message id: 40')
	);
	check(
		`${kind}: queued messages stay pending and are reset once, no duplicates`,
		state.pending.length === 2 &&
			state.pending.map((entry) => entry.messageId).join(',') === '41,42' &&
			state.resets === 1
	);
	check(`${kind}: success removes the signal file and records no retry state`, !existsSync(signalPath) && Object.keys(manager.serialize()).length === 0);
	check(`${kind}: one fresh agent is verified on the new pane`, state.agents.length === 1 && state.agents[0].paneId === 'pane-2');
	rmSync(dir, { recursive: true, force: true });
}

// 3. Current plugin (no signal) and malformed signals leave everything untouched.
{
	const dir = mkdtempSync(join(tmpdir(), 'recovery-none-'));
	const state = makeState();
	const manager = new RecoveryManager(makeHost(state), options(dir));
	await manager.poll();
	check('no signal directory: no herdr calls and queued messages untouched', state.calls.length === 0 && state.resets === 0 && state.pending.length === 2);
	writeFileSync(join(dir, 'pane_1.json'), JSON.stringify({ version: 1, paneId: 'pane-1', kind: 'unknown', event: 'x', seq: 2, updatedAt: 'now' }));
	await manager.poll();
	check('unknown signal kind is ignored without touching the agent', state.calls.length === 0 && state.resets === 0);
	rmSync(dir, { recursive: true, force: true });
}

// 4. Bounded retries, backoff and exactly one alert.
{
	const dir = mkdtempSync(join(tmpdir(), 'recovery-retry-'));
	const state = makeState();
	state.failClose = true;
	const manager = new RecoveryManager(makeHost(state), options(dir, { backoffBaseMs: 1000, maxAttempts: 3 }));
	writeFileSync(
		join(dir, 'pane_1.json'),
		JSON.stringify({ version: 1, paneId: 'pane-1', kind: 'released', event: 'released_session', seq: 2, updatedAt: 'now' })
	);
	await manager.poll();
	const first = manager.serialize()['freebuff-1'];
	check('failed recovery increments attempts and schedules backoff', first?.attempts === 1 && first.nextAttemptAt === 1_001_000 && state.resets === 1);
	await manager.poll();
	check('retry waits until nextAttemptAt', state.resets === 1);
	state.now = first.nextAttemptAt;
	await manager.poll();
	const second = manager.serialize()['freebuff-1'];
	state.now = second.nextAttemptAt;
	await manager.poll();
	const third = manager.serialize()['freebuff-1'];
	check(
		'third failure posts one clear alert and stops retrying',
		third?.attempts === 3 && third.alerted === true && state.alerts.length === 1 &&
			state.alerts[0].includes('Automatic recovery for @freebuff-1 failed after 3 attempts')
	);
	const callsAfterAlert = state.calls.length;
	state.now = third.nextAttemptAt + 10_000;
	await manager.poll();
	const newCalls = state.calls.slice(callsAfterAlert);
	check(
		'after the alert no further recovery actions run',
		!newCalls.some((args) => args[0] === 'pane' || args[0] === 'tab' || args[1] === 'start' || args[1] === 'prompt') &&
			state.resets === 3 &&
			state.alerts.length === 1
	);
	rmSync(dir, { recursive: true, force: true });
}

if (failed) {
	console.log('RECOVERY TEST FAILED');
	process.exit(1);
}
console.log('RECOVERY TEST PASSED');
