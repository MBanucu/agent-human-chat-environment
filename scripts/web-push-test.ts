#!/usr/bin/env node
// Unit checks for the Web Push helpers behind the all-idle notification.
// No server, browser or push service is contacted.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	allIdlePushPayload,
	allIdleSnapshot,
	parsePushSubscription,
	shouldSendAllIdlePush,
	type AllIdleSnapshot
} from './lib/web-push.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const valid = {
	endpoint: 'https://push.example.test/send/abc123',
	keys: { p256dh: 'BOrT2fX7aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-', auth: 'abcdefghijklmnopqrstuv' }
};
check('accepts a valid https subscription', parsePushSubscription(valid) !== null);
check('rejects a non-object subscription', parsePushSubscription(null) === null);
check('rejects an http endpoint', parsePushSubscription({ ...valid, endpoint: 'http://push.example.test/x' }) === null);
check('rejects a bad endpoint URL', parsePushSubscription({ ...valid, endpoint: 'not a url' }) === null);
check('rejects missing keys', parsePushSubscription({ endpoint: valid.endpoint }) === null);
check('rejects short p256dh', parsePushSubscription({ ...valid, keys: { ...valid.keys, p256dh: 'short' } }) === null);
check('rejects auth with spaces', parsePushSubscription({ ...valid, keys: { ...valid.keys, auth: 'bad auth value' } }) === null);

const dir = mkdtempSync(join(tmpdir(), 'web-push-test-'));
try {
	const stateFile = join(dir, 'agent-state.json');
	const overridesFile = join(dir, 'agent-state-overrides.json');
	const writeState = (agents: Record<string, string>) => {
		const now = new Date().toISOString();
		const records: Record<string, unknown> = {};
		for (const [name, state] of Object.entries(agents)) {
			records[name] = { state, task: null, updated_at: now, last_active_at: now, source: 'bridge' };
		}
		writeFileSync(stateFile, JSON.stringify({ updated_at: now, agents: records }));
	};
	const writeOverrides = (agents: Record<string, unknown>) => {
		writeFileSync(overridesFile, JSON.stringify({ updated_at: new Date().toISOString(), agents }));
	};

	writeState({});
	check('empty state is not all idle', allIdleSnapshot(stateFile).allIdle === false);

	writeState({ 'freebuff-26': 'idle', 'freebuff-27': 'working' });
	const twoAgents = allIdleSnapshot(stateFile);
	check('working agent blocks all-idle', !twoAgents.allIdle && twoAgents.hasWorking && twoAgents.count === 2);

	writeState({ 'freebuff-26': 'idle', 'freebuff-27': 'idle' });
	const allIdle = allIdleSnapshot(stateFile);
	check('two idle agents are all idle', allIdle.allIdle && !allIdle.hasWorking && allIdle.count === 2);

	writeState({ 'freebuff-26': 'idle', 'freebuff-27': 'waiting' });
	check('waiting agent is not all idle', allIdleSnapshot(stateFile).allIdle === false);

	writeOverrides({ 'freebuff-27': { state: 'idle', task: 'done', updated_at: new Date().toISOString(), expires_at: null } });
	check('explicit idle override counts as idle', allIdleSnapshot(stateFile).allIdle === true);

	writeOverrides({ 'freebuff-27': { state: 'idle', task: 'done', updated_at: new Date().toISOString(), expires_at: '2000-01-01T00:00:00.000Z' } });
	check('expired override is ignored', allIdleSnapshot(stateFile).allIdle === false);

	writeState({ 'freebuff-26': 'idle', 'freebuff-27': 'working' });
	writeOverrides({ 'freebuff-27': { state: 'idle', task: 'done', updated_at: new Date().toISOString(), expires_at: null } });
	const stillWorking = allIdleSnapshot(stateFile);
	check('idle override never hides active work', stillWorking.hasWorking && !stillWorking.allIdle);
	writeOverrides({});

	const idle: AllIdleSnapshot = { count: 2, allIdle: true, hasWorking: false };
	const working: AllIdleSnapshot = { count: 2, allIdle: false, hasWorking: true };
	const waiting: AllIdleSnapshot = { count: 2, allIdle: false, hasWorking: false };
	check('sends on working to all-idle', shouldSendAllIdlePush(working, idle) === true);
	check('no push without a baseline', shouldSendAllIdlePush(null, idle) === false);
	check('no repeat while all stay idle', shouldSendAllIdlePush(idle, idle) === false);
	check('no push when nobody was working', shouldSendAllIdlePush(waiting, idle) === false);
	check('no push on idle to working', shouldSendAllIdlePush(idle, working) === false);

	const payload = allIdlePushPayload(2);
	check('payload carries the idle text and tag', payload.title === 'All agents are idle' && payload.body === 'All 2 agents are idle.' && payload.tag === 'all-idle' && payload.url === '/');
} finally {
	rmSync(dir, { recursive: true, force: true });
}

if (failed) {
	console.error('Web push check failed.');
	process.exit(1);
}
console.log('All web push checks passed.');
