#!/usr/bin/env node
// Deterministic checks for the herdr runtime-state parsing and mapping.
import { createServer, type Socket } from 'node:net';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	freebuffAgentActivity,
	HerdrStateSubscription,
	normalizeHerdrStatus,
	parseHerdrAgentList,
	parseHerdrEventLine,
	resolveHerdrSocketPath,
	type HerdrFeedEvent
} from './lib/herdr-state.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

try {
	// Status normalization: working/running map to working, idle/ready map to idle.
	check('working maps to working', normalizeHerdrStatus('working') === 'working');
	check('running maps to working', normalizeHerdrStatus('running') === 'working');
	check('thinking maps to working', normalizeHerdrStatus('thinking') === 'working');
	check('idle maps to idle', normalizeHerdrStatus('idle') === 'idle');
	check('ready maps to idle', normalizeHerdrStatus('ready') === 'idle');
	check('done maps to idle', normalizeHerdrStatus('done') === 'idle');
	check('blocked maps to blocked', normalizeHerdrStatus('blocked') === 'blocked');
	check('unknown text maps to unknown', normalizeHerdrStatus('something-else') === 'unknown');
	check('missing status maps to unknown', normalizeHerdrStatus(undefined) === 'unknown');

	// Agent list parsing keeps name, pane and mapped status/phase.
	const list = parseHerdrAgentList(
		JSON.stringify({
			result: {
				agents: [
					{
						name: 'freebuff-26',
						pane_id: 'wK:p2Z',
						agent_status: 'working',
						turn: { phase: 'running' }
					},
					{ name: 'freebuff-27', pane_id: 'wK:p35', agent_status: 'ready' },
					{ name: 'freebuff-28', pane_id: 'wK:p99', agent_status: 'running' },
					{ name: 'no-pane', agent_status: 'idle' }
				]
			}
		})
	);
	check('agent list parses the valid entries', list.length === 3, `count=${list.length}`);
	const first = list[0];
	check(
		'agent list maps working/running to working',
		first?.name === 'freebuff-26' && first?.paneId === 'wK:p2Z' && first?.status === 'working' && first?.phase === 'running'
	);
	check('agent list maps ready to idle', list[1]?.status === 'idle' && list[1]?.phase === null);
	check('agent list maps running to working', list[2]?.status === 'working');
	check('agent list returns empty for invalid text', parseHerdrAgentList('not json').length === 0);

	// Status and turn events.
	const statusEvent = parseHerdrEventLine(
		JSON.stringify({
			event: 'pane.agent_status_changed',
			data: { pane_id: 'wK:p35', agent_status: 'idle' }
		})
	);
	check(
		'status event maps to an idle status event',
		statusEvent !== null && statusEvent.type === 'status' && statusEvent.paneId === 'wK:p35' && statusEvent.status === 'idle'
	);
	const runningEvent = parseHerdrEventLine(
		JSON.stringify({
			event: 'pane_agent_status_changed',
			data: { type: 'pane_agent_status_changed', pane_id: 'wK:p35', workspace_id: 'wK', agent_status: 'running' }
		})
	);
	check(
		'live snake_case status event maps running to working',
		runningEvent !== null && runningEvent.type === 'status' && runningEvent.paneId === 'wK:p35' && runningEvent.status === 'working'
	);
	// Live wire shape captured from herdr: snake_case envelope event kind and
	// the turn record flattened into data (`data.event`).
	const liveTurnLine = (event: string, extra: Record<string, unknown> = {}) =>
		JSON.stringify({
			event: 'pane_agent_turn_event',
			data: {
				type: 'pane_agent_turn_event',
				pane_id: 'wK:p35',
				workspace_id: 'wK',
				source: 'freebuff',
				agent: 'freebuff',
				event,
				turn_id: 'b509ac6d-e928-4242-8e09-915473623dbb',
				seq: 1798522550460,
				...extra
			}
		});
	const turnEvent = parseHerdrEventLine(liveTurnLine('turn_started'));
	check(
		'live turn_started maps to a running turn event',
		turnEvent !== null && turnEvent.type === 'turn' && turnEvent.paneId === 'wK:p35' && turnEvent.phase === 'running'
	);
	const acceptedEvent = parseHerdrEventLine(liveTurnLine('prompt_accepted'));
	check(
		'live prompt_accepted maps to an accepted turn event',
		acceptedEvent !== null && acceptedEvent.type === 'turn' && acceptedEvent.phase === 'accepted'
	);
	const resumedEvent = parseHerdrEventLine(liveTurnLine('turn_resumed'));
	check(
		'live turn_resumed maps to a running turn event',
		resumedEvent !== null && resumedEvent.type === 'turn' && resumedEvent.phase === 'running'
	);
	const blockedEvent = parseHerdrEventLine(liveTurnLine('turn_blocked', { kind: 'question' }));
	check(
		'live turn_blocked maps to a blocked turn event',
		blockedEvent !== null && blockedEvent.type === 'turn' && blockedEvent.phase === 'blocked'
	);
	const completedEvent = parseHerdrEventLine(liveTurnLine('turn_completed', { outcome: 'done' }));
	check(
		'live turn_completed maps to a completed turn event',
		completedEvent !== null && completedEvent.type === 'turn' && completedEvent.phase === 'completed'
	);
	const readyEvent = parseHerdrEventLine(liveTurnLine('session_ready'));
	check(
		'live session_ready maps to a ready turn event',
		readyEvent !== null && readyEvent.type === 'turn' && readyEvent.phase === 'ready'
	);
	const legacyTurnEvent = parseHerdrEventLine(
		JSON.stringify({
			event: 'pane.agent_turn_event',
			data: { pane_id: 'wK:p35', record: { event: 'turn_started' } }
		})
	);
	check(
		'legacy dotted turn event with nested record still maps',
		legacyTurnEvent !== null && legacyTurnEvent.type === 'turn' && legacyTurnEvent.phase === 'running'
	);
	check('unrelated events are ignored', parseHerdrEventLine(JSON.stringify({ event: 'pane.title', data: {} })) === null);
	check('invalid event lines are ignored', parseHerdrEventLine('not json') === null);

	// Freebuff activity mapping is driven by herdr status.
	const activity = (status: string, phase: string | null) =>
		freebuffAgentActivity({ name: 'freebuff-26', paneId: 'wK:p2Z', status: status as never, phase });
	check('freebuff working -> working', activity('working', 'running').state === 'working');
	check('freebuff idle -> idle', activity('idle', null).state === 'idle');
	check('freebuff blocked -> blocked', activity('blocked', 'blocked').state === 'blocked');
	check('freebuff unknown status with running phase -> working', activity('unknown', 'running').state === 'working');
	check('freebuff unknown status with accepted phase -> working', activity('unknown', 'accepted').state === 'working');
	check(
		'freebuff missing snapshot -> unknown, never idle',
		freebuffAgentActivity(undefined).state === 'unknown'
	);

	// Socket path resolution and live subscription against a fake herdr socket.
	check(
		'socket path defaults to the herdr config directory',
		resolveHerdrSocketPath({}, '/home/test') === '/home/test/.config/herdr/herdr.sock'
	);
	check(
		'socket path honors HERDR_SOCKET_PATH',
		resolveHerdrSocketPath({ HERDR_SOCKET_PATH: '/tmp/x.sock' }, '/home/test') === '/tmp/x.sock'
	);

	const dir = mkdtempSync(join(tmpdir(), 'herdr-state-test-'));
	const socketPath = join(dir, 'herdr.sock');
	const sockets: Socket[] = [];
	let received = '';
	let readyCount = 0;
	const events: HerdrFeedEvent[] = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		socket.setEncoding('utf8');
		socket.on('data', (chunk: string) => {
			received += chunk;
			if (received.includes('events.subscribe')) {
				socket.write(`${JSON.stringify({ result: { type: 'subscription_started' } })}\n`);
				socket.write(
					`${JSON.stringify({
						event: 'pane_agent_status_changed',
						data: { type: 'pane_agent_status_changed', pane_id: 'wK:p35', workspace_id: 'wK', agent_status: 'working' }
					})}\n`
				);
				socket.write(
					`${JSON.stringify({
						event: 'pane_agent_turn_event',
						data: {
							type: 'pane_agent_turn_event',
							pane_id: 'wK:p35',
							workspace_id: 'wK',
							source: 'freebuff',
							agent: 'freebuff',
							event: 'turn_completed',
							outcome: 'done',
							turn_id: 't1',
							seq: 2
						}
					})}\n`
				);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	chmodSync(socketPath, 0o600);
	const subscription = new HerdrStateSubscription(socketPath, {
		paneIds: () => ['wK:p35'],
		onEvent: (event) => events.push(event),
		onReady: () => {
			readyCount += 1;
		},
		onDisconnected: () => {},
		log: () => {}
	});
	subscription.start();
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline && events.length < 2) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	check('subscription sends the events.subscribe request', received.includes('events.subscribe') && received.includes('wK:p35'));
	check('subscription reports ready after subscription_started', readyCount >= 1, `ready=${readyCount}`);
	check(
		'subscription delivers status and turn events',
		events.some((event) => event.type === 'status' && event.status === 'working') &&
			events.some((event) => event.type === 'turn' && event.phase === 'completed'),
		JSON.stringify(events)
	);
	subscription.stop();
	for (const socket of sockets) socket.destroy();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(dir, { recursive: true, force: true });
} catch (error) {
	console.error(error);
	failed = true;
}

if (failed) {
	console.error('herdr-state-test: FAILED');
	process.exit(1);
}
console.log('herdr-state-test: all checks passed');
