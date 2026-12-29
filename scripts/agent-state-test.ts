#!/usr/bin/env node
// Deterministic checks for the shared agent-state module and the state CLI commands.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	activeExplicitState,
	allAgentsIdle,
	clearExplicitState,
	decideIdlePoll,
	effectiveAgentState,
	formatStateTable,
	idlePollPayload,
	isPollOpen,
	loadAgentSignals,
	loadAgentStates,
	loadExplicitStates,
	resolveAgentStateFile,
	resolveOverridesFile,
	resolveSignalsDir,
	saveAgentStates,
	setExplicitState
} from './lib/agent-state.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliPath = join(scriptDir, 'agent-chat.ts');

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'agent-state-test-'));
try {
	const stateFile = join(root, 'agent-state.json');
	check('state file default resolves under the chat state directory',
		resolveAgentStateFile({}, '/home/test') === '/home/test/.local/share/agent-human-chat-environment/agent-state.json');
	check('state file env override is honored',
		resolveAgentStateFile({ CHAT_AGENT_STATE: stateFile }, '/home/test') === stateFile);
	check('state file follows CHAT_BRIDGE_STATE when CHAT_AGENT_STATE is unset',
		resolveAgentStateFile({ CHAT_BRIDGE_STATE: '/tmp/x/bridge-state.json' }, '/home/test') === '/tmp/x/agent-state.json');
	check('overrides file is a sibling of the state file',
		resolveOverridesFile(stateFile) === join(root, 'agent-state-overrides.json'));
	check('signals directory is a sibling of the state file',
		resolveSignalsDir(stateFile) === join(root, 'agent-state-signals'));
	const signalsDir = resolveSignalsDir(stateFile);
	mkdirSync(signalsDir, { recursive: true, mode: 0o700 });
	writeFileSync(join(signalsDir, 'hermes.json'), JSON.stringify({ state: 'working', task: 'processing a chat turn', updated_at: '2026-12-29T04:00:00.000Z' }), { mode: 0o600 });
	writeFileSync(join(signalsDir, 'muse.json'), JSON.stringify({ state: 'idle', task: '', updated_at: '2026-12-29T04:00:00.000Z' }), { mode: 0o600 });
	writeFileSync(join(signalsDir, 'bad.json'), JSON.stringify({ state: 'sleeping', task: 'x', updated_at: '2026-12-29T04:00:00.000Z' }), { mode: 0o600 });
	const signals = loadAgentSignals(stateFile);
	check('runtime working signal is read back', signals.agents.hermes?.state === 'working' && signals.agents.hermes?.task === 'processing a chat turn');
	check('runtime idle signal is read back', signals.agents.muse?.state === 'idle');
	check('invalid runtime signal is ignored', signals.agents.bad === undefined);

	// Effective state derivation.
	check('working wins over idle', effectiveAgentState(true, null) === 'working');
	check('waiting override applies when not working',
		effectiveAgentState(false, { state: 'waiting', task: 'waiting for Michael', updated_at: '', expires_at: null }) === 'waiting');
	check('working wins over an explicit override',
		effectiveAgentState(true, { state: 'blocked', task: 'blocked on X', updated_at: '', expires_at: null }) === 'working');

	// Explicit waiting/blocked overrides.
	const now = Date.UTC(2026, 11, 29, 3, 0, 0);
	const entry = setExplicitState(stateFile, 'freebuff-27', 'waiting', 'waiting for Michael', now);
	check('set waiting stores task and timestamp',
		entry.state === 'waiting' && entry.task === 'waiting for Michael' && entry.expires_at !== null);
	const loaded = loadExplicitStates(stateFile);
	check('override is read back', loaded.agents['freebuff-27']?.state === 'waiting');
	check('active override is returned before expiry',
		activeExplicitState(loaded, 'freebuff-27', now + 1000)?.task === 'waiting for Michael');
	check('expired override is ignored',
		activeExplicitState(loaded, 'freebuff-27', now + 25 * 60 * 60 * 1000) === null);

	const blocked = setExplicitState(stateFile, 'freebuff-26', 'blocked', '4Players board is down', now);
	check('set blocked stores task', blocked.state === 'blocked' && blocked.task === '4Players board is down');
	check('clear removes the override', clearExplicitState(stateFile, 'freebuff-26', now) === true);
	check('clearing twice reports nothing to clear', clearExplicitState(stateFile, 'freebuff-26', now) === false);
	check('empty task is rejected', (() => {
		try {
			setExplicitState(stateFile, 'freebuff-27', 'waiting', '   ');
			return false;
		} catch {
			return true;
		}
	})());

	// Effective state file round trip.
	const saved = {
		updated_at: new Date(now).toISOString(),
		agents: {
			'freebuff-26': { state: 'idle' as const, task: null, updated_at: new Date(now).toISOString(), last_active_at: null, source: 'bridge' as const },
			'freebuff-27': { state: 'working' as const, task: 'working on message #12 in #general', updated_at: new Date(now).toISOString(), last_active_at: new Date(now).toISOString(), source: 'bridge' as const }
		}
	};
	saveAgentStates(stateFile, saved);
	const reread = loadAgentStates(stateFile);
	check('effective state file round-trips', reread.agents['freebuff-27']?.state === 'working' && reread.agents['freebuff-26']?.state === 'idle');
	check('state table prints state and task',
		formatStateTable(reread, ['freebuff-26', 'freebuff-27']).includes('@freebuff-27: working — working on message #12 in #general'));
	check('allAgentsIdle requires every agent idle', allAgentsIdle(reread.agents, ['freebuff-26', 'freebuff-27']) === false);
	check('allAgentsIdle is true for one idle agent', allAgentsIdle(reread.agents, ['freebuff-26']) === true);
	check('allAgentsIdle is false for an empty agent list', allAgentsIdle(reread.agents, []) === false);
	check('an unknown agent is not idle', allAgentsIdle({
		...reread.agents,
		'freebuff-27': { ...reread.agents['freebuff-27']!, state: 'unknown' }
	}, ['freebuff-26', 'freebuff-27']) === false);
	check('state file is owner-only', (statSync(stateFile).mode & 0o077) === 0, String(statSync(stateFile).mode & 0o777));

	// Idle-poll decision guards.
	const base = {
		enabled: true,
		armed: true,
		allIdle: true,
		pendingWork: false,
		openPoll: false,
		humanMessageUnanswered: false,
		idleSince: null as number | null,
		now: 1000,
		idlePollMs: 300,
		lastPollAt: null as number | null,
		cooldownMs: 5000
	};
	const first = decideIdlePoll(base);
	check('idle timer starts without creating a poll', first.action === 'wait' && first.idleSince === 1000);
	const ready = decideIdlePoll({ ...base, idleSince: 1000, now: 1300 });
	check('poll is created after the idle window', ready.action === 'create');
	check('poll is not created while an agent works', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, pendingWork: true }).action === 'wait');
	check('poll is not created when not all agents are idle', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, allIdle: false }).action === 'wait');
	check('poll is not created while another poll is open', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, openPoll: true }).action === 'wait');
	check('poll is not created while a human message is unanswered', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, humanMessageUnanswered: true }).action === 'wait');
	check('poll is not created again until activity re-arms it', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, armed: false }).action === 'wait');
	check('cooldown suppresses a second poll', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, lastPollAt: 4900, cooldownMs: 5000 }).action === 'wait');
	check('disabled idle poll never creates', decideIdlePoll({ ...base, idleSince: 1000, now: 5000, enabled: false }).action === 'wait');
	const payload = idlePollPayload();
	check('idle poll payload asks about the pause with three options',
		payload.question.includes('idle') && payload.options.length === 3 && payload.options[0] === 'Pause is intended');
	check('an unvoted recent poll is open', isPollOpen([{ total_votes: 1, created_at: new Date(now).toISOString() }], 2, now + 1000) === true);
	check('a poll with all agents voting is closed', isPollOpen([{ total_votes: 2, created_at: new Date(now).toISOString() }], 2, now + 1000) === false);
	check('an old unanswered poll does not block forever',
		isPollOpen([{ total_votes: 0, created_at: new Date(now).toISOString() }], 2, now + 48 * 60 * 60 * 1000) === false);

	// CLI state and state-set against a scratch config dir.
	const configDir = join(root, 'config');
	const tokenDir = join(configDir, 'agents');
	mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
	writeFileSync(join(tokenDir, 'freebuff-27.token'), 'test-token\n', { mode: 0o600 });
	chmodSync(join(tokenDir, 'freebuff-27.token'), 0o600);
	writeFileSync(join(tokenDir, 'hermes.token'), 'test-token-hermes\n', { mode: 0o600 });
	chmodSync(join(tokenDir, 'hermes.token'), 0o600);
	saveAgentStates(stateFile, {
		updated_at: new Date(now).toISOString(),
		agents: {
			'freebuff-27': { state: 'idle', task: null, updated_at: new Date(now).toISOString(), last_active_at: null, source: 'bridge' }
		}
	});
	setExplicitState(stateFile, 'freebuff-27', 'waiting', 'waiting for Michael');
	const env = {
		...process.env,
		AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
		CHAT_AGENT_STATE: stateFile
	};
	const stateOut = spawnSync(process.execPath, [cliPath, 'state', 'freebuff-27'], { env, encoding: 'utf8' });
	check('CLI state prints the waiting override as self-reported', stateOut.status === 0 && stateOut.stdout.includes('@freebuff-27: waiting (self-reported) — waiting for Michael'), stateOut.stdout || stateOut.stderr);
	const setOut = spawnSync(process.execPath, [cliPath, 'state-set', 'freebuff-27', 'blocked', 'board', 'is', 'down'], { env, encoding: 'utf8' });
	check('CLI state-set stores blocked with task', setOut.status === 0 && setOut.stdout.includes('@freebuff-27 state set to blocked: board is down'), setOut.stdout || setOut.stderr);
	const clearOut = spawnSync(process.execPath, [cliPath, 'state-set', 'freebuff-27', 'idle'], { env, encoding: 'utf8' });
	check('CLI state-set idle clears the override', clearOut.status === 0 && clearOut.stdout.includes('cleared explicit state'), clearOut.stdout || clearOut.stderr);
	const badOut = spawnSync(process.execPath, [cliPath, 'state-set', 'freebuff-27', 'sleeping', 'x'], { env, encoding: 'utf8' });
	check('CLI state-set rejects an unknown state', badOut.status !== 0 && badOut.stderr.includes('state must be waiting, blocked, or idle'));
	const workingOut = spawnSync(process.execPath, [cliPath, 'state-set', 'freebuff-27', 'working'], { env, encoding: 'utf8' });
	check('CLI state-set rejects working as derived', workingOut.status !== 0 && workingOut.stderr.includes('derived by the bridge'));
	saveAgentStates(stateFile, {
		updated_at: new Date(now).toISOString(),
		agents: {
			'freebuff-27': { state: 'idle', task: null, updated_at: new Date(now).toISOString(), last_active_at: null, source: 'bridge' },
			hermes: { state: 'unknown', task: null, updated_at: new Date(now).toISOString(), last_active_at: null, source: 'bridge' }
		}
	});
	const hermesIdle = spawnSync(process.execPath, [cliPath, 'state-set', 'hermes', 'idle'], { env, encoding: 'utf8' });
	check('CLI state-set idle stores an explicit idle signal for an extra agent', hermesIdle.status === 0 && hermesIdle.stdout.includes('@hermes state set to idle (self-reported)'), hermesIdle.stdout || hermesIdle.stderr);
	const hermesState = spawnSync(process.execPath, [cliPath, 'state', 'hermes'], { env, encoding: 'utf8' });
	check('CLI state shows the extra agent as self-reported idle', hermesState.status === 0 && hermesState.stdout.includes('@hermes: idle (self-reported)'), hermesState.stdout || hermesState.stderr);
	const longTask = 'x'.repeat(260);
	const longOut = spawnSync(process.execPath, [cliPath, 'state-set', 'freebuff-27', 'blocked', longTask], { env, encoding: 'utf8' });
	check('CLI state-set reports a shortened task', longOut.status === 0 && longOut.stdout.includes('shortened to 200 characters'), longOut.stdout || longOut.stderr);
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('agent-state-test: FAILED');
	process.exit(1);
}
console.log('agent-state-test: all checks passed');
