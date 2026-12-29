#!/usr/bin/env node
// Deterministic bridge test for agent state and the all-idle automatic poll.
// Runs chat-bridge.ts against a local HTTP stub, fake herdr and scratch state
// files only. It never touches the live service, DB, herdr, or real tokens.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';
import { loadAgentStates, setExplicitState } from './lib/agent-state.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(scriptDir, 'chat-bridge.ts');
const fakeHerdrPath = join(scriptDir, 'fake-herdr.ts');
const agentNames = ['freebuff-1', 'freebuff-2'];
const agentName = agentNames[0]!;
const agentToken = 'test-token-freebuff-1';
const secondAgentToken = 'test-token-freebuff-2';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(50);
	}
	console.log(`TIMEOUT ${label}`);
	return false;
}

type StubMessage = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: { id: string; username: string; display_name: string; kind: 'human' | 'agent' };
};
type PostedPoll = { question?: unknown; options?: unknown; at: number };

const room = {
	id: 'room-agent-state-test',
	slug: 'general',
	name: 'General',
	cleared_at: null as string | null,
	archived_at: null as string | null,
	forked_message_count: 0
};
const testRoom = {
	id: 'room-settings-test',
	slug: 'settings-test-1798523000000',
	name: 'Settings test 1798523000000',
	cleared_at: null as string | null,
	archived_at: null as string | null,
	forked_message_count: 0
};
const smokeRoom = {
	id: 'room-smoke-test',
	slug: 'smoke-1798523000001',
	name: 'Smoke 1798523000001',
	cleared_at: null as string | null,
	archived_at: null as string | null,
	forked_message_count: 0
};
const smokeForkRoom = {
	id: 'room-smoke-test-fork',
	slug: 'smoke-1798523000001-fork-2',
	name: 'Smoke 1798523000001 fork',
	cleared_at: null as string | null,
	archived_at: null as string | null,
	forked_message_count: 0
};
const testRoomMessages: StubMessage[] = [
	{
		id: 1,
		room_id: testRoom.id,
		body: 'core chat should still work while plugins are disabled',
		created_at: '2026-12-29T05:55:48.000Z',
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	},
	{
		id: 2,
		room_id: smokeRoom.id,
		body: 'smoke from human',
		created_at: '2026-12-29T06:00:00.000Z',
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	},
	{
		id: 3,
		room_id: smokeForkRoom.id,
		body: 'smoke fork from human',
		created_at: '2026-12-29T06:00:01.000Z',
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	}
];
let messages: StubMessage[] = [];
let postedPolls: PostedPoll[] = [];
let seededPolls: { total_votes: number; created_at: string }[] = [];
let nextMessageId = 1;

function addHumanMessage(body: string): StubMessage {
	const message: StubMessage = {
		id: nextMessageId,
		room_id: room.id,
		body,
		created_at: new Date().toISOString(),
		author: { id: 'human-1', username: 'michael', display_name: 'Michael', kind: 'human' }
	};
	nextMessageId += 1;
	messages.push(message);
	return message;
}

function addAgentMessage(author: string, body: string): StubMessage {
	const message: StubMessage = {
		id: nextMessageId,
		room_id: room.id,
		body,
		created_at: new Date().toISOString(),
		author: { id: `agent-${author}`, username: author, display_name: author, kind: 'agent' }
	};
	nextMessageId += 1;
	messages.push(message);
	return message;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json' });
	response.end(JSON.stringify(body));
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	const auth = request.headers.authorization ?? '';
	const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
	if (token !== agentToken && token !== secondAgentToken) {
		sendJson(response, 401, { error: 'unauthorized' });
		return;
	}
	const url = new URL(request.url ?? '/', 'http://127.0.0.1');
	if (url.pathname === '/api/rooms') {
		sendJson(response, 200, { rooms: [room, testRoom, smokeRoom, smokeForkRoom] });
		return;
	}
	const testRooms: Record<string, string> = {
		[testRoom.id]: testRoom.slug,
		[smokeRoom.id]: smokeRoom.slug,
		[smokeForkRoom.id]: smokeForkRoom.slug
	};
	for (const [testRoomId, testRoomSlug] of Object.entries(testRooms)) {
		if (url.pathname === `/api/rooms/${testRoomId}/messages`) {
			const after = Number(url.searchParams.get('after') ?? '0');
			void testRoomSlug;
			sendJson(response, 200, {
				messages: testRoomMessages.filter((message) => message.room_id === testRoomId && message.id > after)
			});
			return;
		}
	}
	if (url.pathname === `/api/rooms/${room.id}/messages`) {
		const after = Number(url.searchParams.get('after') ?? '0');
		sendJson(response, 200, { messages: messages.filter((message) => message.id > after) });
		return;
	}
	if (url.pathname === `/api/rooms/${room.id}/plugins/polls`) {
		if (request.method === 'POST') {
			let body = '';
			request.on('data', (chunk: Buffer) => {
				body += String(chunk);
			});
			request.on('end', () => {
				let parsed: { question?: unknown; options?: unknown } = {};
				try {
					parsed = JSON.parse(body) as { question?: unknown; options?: unknown };
				} catch {
					// Keep an empty payload for the assertion.
				}
				postedPolls.push({ ...parsed, at: Date.now() });
				sendJson(response, 201, { poll: { id: postedPolls.length, question: parsed.question, options: parsed.options } });
			});
			return;
		}
		sendJson(response, 200, {
			room_id: room.id,
			polls: [...seededPolls.map((poll, index) => ({
				id: 100 + index,
				room_id: room.id,
				question: 'seeded poll',
				options: [],
				total_votes: poll.total_votes,
				my_vote: null,
				created_by: { id: 'a', username: 'hermes', display_name: 'Hermes', kind: 'agent' },
				created_at: poll.created_at
			})), ...postedPolls.map((poll, index) => ({
				id: index + 1,
				room_id: room.id,
				question: poll.question,
				options: [],
				total_votes: 0,
				my_vote: null,
				created_by: { id: 'a', username: agentName, display_name: agentName, kind: 'agent' },
				created_at: new Date(poll.at).toISOString()
			}))]
		});
		return;
	}
	sendJson(response, 404, { error: 'not_found' });
}

const server = createServer(handleRequest);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('stub server did not bind');
const base = `http://127.0.0.1:${address.port}`;

const root = mkdtempSync(join(tmpdir(), 'bridge-agent-state-'));
const children: ChildProcess[] = [];

type Harness = {
	stateFile: string;
	herdrLog: string;
	dir: string;
};

function setupHarness(label: string, idlePollMs: number): Harness {
	const dir = join(root, label);
	const configDir = join(dir, 'config');
	const tokenDir = join(configDir, 'agents');
	const workspaceRoot = join(dir, 'workspace');
	const workspaceDir = join(workspaceRoot, agentName);
	const projectsDir = join(dir, 'projects');
	const herdrState = join(dir, 'fake-herdr-state.json');
	const herdrLog = join(dir, 'fake-herdr.log');
	const herdrControl = join(dir, 'fake-herdr-control.json');
	const herdrBin = join(dir, 'herdr');
	const stateFile = join(dir, 'bridge-state.json');
	const agentStateFile = join(dir, 'agent-state.json');
	mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
	mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
	mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
	writeFileSync(join(tokenDir, `${agentName}.token`), `${agentToken}\n`, { mode: 0o600 });
	writeFileSync(join(tokenDir, `${agentNames[1]}.token`), `${secondAgentToken}\n`, { mode: 0o600 });
	writeFileSync(herdrBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`, { mode: 0o755 });
	chmodSync(herdrBin, 0o755);
	writeFileSync(
		herdrState,
		JSON.stringify({
			nextTab: 2,
			nextPane: 2,
			tabs: {
				'tab-1': { username: agentName, paneId: 'pane-1', cwd: workspaceDir },
				'tab-2': { username: agentNames[1], paneId: 'pane-2', cwd: workspaceDir }
			},
			agents: [
				{ name: agentName, tabId: 'tab-1', paneId: 'pane-1', cwd: workspaceDir, status: 'idle' },
				{ name: agentNames[1], tabId: 'tab-2', paneId: 'pane-2', cwd: workspaceDir, status: 'idle' }
			]
		}),
		{ mode: 0o600 }
	);
	writeFileSync(herdrControl, '{}', { mode: 0o600 });

	const env: NodeJS.ProcessEnv = {
		...process.env,
		AGENT_HUMAN_CHAT_ENVIRONMENT_URL: base,
		AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
		AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: workspaceRoot,
		AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: join(dir, 'archive'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: join(scriptDir, '..', 'templates', 'agent-workspace'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: '/tmp/test-chat-repo',
		CHAT_BRIDGE_STATE: stateFile,
		CHAT_AGENT_STATE: agentStateFile,
		CHAT_BRIDGE_POLL_MS: '100',
		CHAT_BRIDGE_AUTO_POST: '0',
		CHAT_BRIDGE_IDLE_POLL_MS: String(idlePollMs),
		CHAT_BRIDGE_IDLE_POLL_COOLDOWN_MS: '600000',
		CHAT_BRIDGE_IDLE_POLL_OPEN_WINDOW_MS: '3600000',
		CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS: '2000',
		CHAT_BRIDGE_HERDR_STATE_POLL_MS: '150',
		CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '60000',
		CHAT_BRIDGE_RETRY_BASE_MS: '100',
		CHAT_BRIDGE_RETRY_MAX_MS: '400',
		CHAT_BRIDGE_RECOVERY: '0',
		FREEBUFF_PROJECTS_DIR: projectsDir,
		HERDR_BIN: herdrBin,
		HERDR_SOCKET_PATH: join(dir, 'missing-herdr.sock'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG: herdrLog,
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL: herdrControl,
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE: herdrState
	};
	delete env.CHAT_BRIDGE_AGENTS;

	const child = spawn(process.execPath, [bridgePath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
	let stdout = '';
	let stderr = '';
	child.stdout?.on('data', (chunk: Buffer) => {
		stdout += String(chunk);
	});
	child.stderr?.on('data', (chunk: Buffer) => {
		stderr += String(chunk);
	});
	children.push(child);
	hooks.set(child, { stdout: () => stdout, stderr: () => stderr });
	return { stateFile: agentStateFile, herdrLog, dir };
}

const hooks = new Map<ChildProcess, { stdout: () => string; stderr: () => string }>();

async function startBridge(label: string): Promise<ChildProcess> {
	const child = children[children.length - 1]!;
	const started = await waitFor(
		() => hooks.get(child)?.stdout().includes('bridge started') ?? false,
		10000,
		`${label} startup`
	);
	check(`${label}: bridge starts against the stub and fake herdr`, started, started ? '' : hooks.get(child)?.stderr() ?? '');
	if (!started) throw new Error(`${label}: bridge did not start`);
	return child;
}

async function stopBridge(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null) return;
	child.kill('SIGTERM');
	const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 3000, 'bridge stop');
	if (!exited) child.kill('SIGKILL');
	await sleep(100);
}

try {
	// Scenario A: all agents idle -> one poll, state visible, explicit override shown.
	const harnessA = setupHarness('a', 500);
	postedPolls = [];
	messages = [];
	await startBridge('scenario A');
	const scenarioAChild = children[children.length - 1]!;
	await sleep(500);
	const scenarioAStdout = hooks.get(scenarioAChild)?.stdout() ?? '';
	const ignoredTestRoomSlugs = ['settings-test-1798523000000', 'smoke-1798523000001', 'smoke-1798523000001-fork-2'];
	check('the bridge does not watch test rooms, smoke rooms or their forks',
		ignoredTestRoomSlugs.every(
			(slug) =>
				!scenarioAStdout.includes(`watching new room #${slug}`) &&
				scenarioAStdout.includes(`ignoring test room #${slug}`)
		),
		'');
	const herdrLogText = existsSync(harnessA.herdrLog) ? readFileSync(harnessA.herdrLog, 'utf8') : '';
	check('the bridge never prompts agents for messages in test or smoke rooms',
		['core chat should still work', 'smoke from human', 'smoke fork from human'].every(
			(text) => !herdrLogText.includes(text)
		),
		'');
	const unknownShown = await waitFor(() => {
		try {
			const agents = loadAgentStates(harnessA.stateFile).agents;
			return agents.hermes?.state === 'unknown' && agents.muse?.state === 'unknown';
		} catch {
			return false;
		}
	}, 2000, 'unknown extra agents');
	check('extra agents start as unknown, not idle', unknownShown);
	await sleep(900);
	check('unknown extra agents block the idle poll', postedPolls.length === 0, `polls=${postedPolls.length}`);
	setExplicitState(harnessA.stateFile, 'hermes', 'idle', '');
	setExplicitState(harnessA.stateFile, 'muse', 'idle', '');
	const polled = await waitFor(() => postedPolls.length === 1, 6000, 'idle poll creation');
	check('an all-idle room creates the automatic poll', polled, JSON.stringify(postedPolls));
	const payload = postedPolls[0];
	check('the poll asks whether the pause is intended',
		typeof payload?.question === 'string' && payload.question.includes('idle') && payload.question.includes('intended'),
		String(payload?.question));
	check('the poll offers pause, next task and blocked options',
		Array.isArray(payload?.options) &&
			payload.options.length === 3 &&
			payload.options[0] === 'Pause is intended' &&
			payload.options[1] === 'Start the next task' &&
			payload.options[2]?.includes('blocked'),
		JSON.stringify(payload?.options));
	const stateShown = await waitFor(() => {
		try {
			return loadAgentStates(harnessA.stateFile).agents[agentName]?.state === 'idle';
		} catch {
			return false;
		}
	}, 2000, 'idle state file');
	check('bridge writes the agent state as idle', stateShown);
	const allStates = loadAgentStates(harnessA.stateFile).agents;
	check('state file includes the full four-agent room roster',
		agentNames.every((name) => allStates[name]?.state === 'idle') &&
			allStates.hermes?.state === 'idle' &&
			allStates.muse?.state === 'idle',
		JSON.stringify(Object.fromEntries(Object.entries(allStates).map(([name, record]) => [name, record.state]))));
	await sleep(900);
	check('the idle poll is not created a second time in the same idle episode', postedPolls.length === 1, `polls=${postedPolls.length}`);
	setExplicitState(harnessA.stateFile, agentName, 'waiting', 'waiting for Michael');
	const waitingShown = await waitFor(() => {
		const record = loadAgentStates(harnessA.stateFile).agents[agentName];
		return record?.state === 'waiting' && record.task === 'waiting for Michael';
	}, 2000, 'waiting state');
	check('bridge shows an explicit waiting state with its task', waitingShown);
	await sleep(500);
	check('no new poll is created while an agent is waiting', postedPolls.length === 1, `polls=${postedPolls.length}`);
	await stopBridge(children[children.length - 1]!);

	// Scenario B: work resets the idle timer, so no poll is created.
	const harnessB = setupHarness('b', 1000);
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	await startBridge('scenario B');
	await sleep(200);
	addHumanMessage('Please check this task');
	const workingShown = await waitFor(() => {
		const agents = loadAgentStates(harnessB.stateFile).agents;
		return agentNames.every((name) => agents[name]?.state === 'working');
	}, 3000, 'working state');
	check('a routed message makes both managed agents working', workingShown);
	await sleep(1600);
	check('no idle poll is created while the agent is working', postedPolls.length === 0, `polls=${postedPolls.length}`);
	const promptDelivered = await waitFor(() => {
		return existsSync(harnessB.herdrLog) && readFileSync(harnessB.herdrLog, 'utf8').includes('agent prompt');
	}, 2000, 'prompt delivered');
	check('the routed message produced a herdr prompt', promptDelivered);
	await stopBridge(children[children.length - 1]!);

	// Scenario C: a poll with only 2 of 4 votes is still open, so no idle poll.
	const harnessC = setupHarness('c', 400);
	setExplicitState(harnessC.stateFile, 'hermes', 'idle', '');
	setExplicitState(harnessC.stateFile, 'muse', 'idle', '');
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	seededPolls = [{ total_votes: 2, created_at: new Date().toISOString() }];
	await startBridge('scenario C');
	await sleep(1400);
	check('a poll with two of four votes blocks the idle poll', postedPolls.length === 0, `polls=${postedPolls.length}`);
	seededPolls = [];
	await stopBridge(children[children.length - 1]!);

	// Scenario D: a room message never invents a state for an extra agent.
	setupHarness('d', 400);
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	seededPolls = [];
	await startBridge('scenario D');
	await waitFor(() => {
		try {
			const agents = loadAgentStates(join(root, 'd', 'agent-state.json')).agents;
			return agents.hermes?.state === 'unknown' && agents.muse?.state === 'unknown';
		} catch {
			return false;
		}
	}, 2000, 'scenario D unknown');
	addAgentMessage(agentName, '[intermediate progress update — 1 block]\n\n[2026-12-29T03:00:00.000Z]\nWorking');
	await sleep(400);
	const afterProgress = loadAgentStates(join(root, 'd', 'agent-state.json')).agents;
	check('a bridge progress block does not change extra agents',
		afterProgress.hermes?.state === 'unknown' && afterProgress.muse?.state === 'unknown',
		`hermes=${afterProgress.hermes?.state} muse=${afterProgress.muse?.state}`);
	addHumanMessage('New task for the room');
	await sleep(700);
	const afterHuman = loadAgentStates(join(root, 'd', 'agent-state.json')).agents;
	check('a human room message does not change extra agents',
		afterHuman.hermes?.state === 'unknown' && afterHuman.muse?.state === 'unknown',
		`hermes=${afterHuman.hermes?.state} muse=${afterHuman.muse?.state}`);
	addAgentMessage('hermes', 'Done with the task');
	await sleep(700);
	const afterAgentPost = loadAgentStates(join(root, 'd', 'agent-state.json')).agents;
	check('a normal post by an extra agent does not change its state either',
		afterAgentPost.hermes?.state === 'unknown' && afterAgentPost.muse?.state === 'unknown',
		`hermes=${afterAgentPost.hermes?.state} muse=${afterAgentPost.muse?.state}`);
	check('no idle poll is created while extra agents are unknown', postedPolls.length === 0, `polls=${postedPolls.length}`);
	await stopBridge(children[children.length - 1]!);

	// Scenario E: a self-reported state is the only signal, and room activity keeps it.
	const harnessE = setupHarness('e', 400);
	setExplicitState(harnessE.stateFile, 'hermes', 'idle', '');
	setExplicitState(harnessE.stateFile, 'muse', 'idle', '');
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	seededPolls = [];
	await startBridge('scenario E');
	const initiallyIdle = await waitFor(() => {
		const agents = loadAgentStates(join(root, 'e', 'agent-state.json')).agents;
		return agents.hermes?.state === 'idle' && agents.muse?.state === 'idle';
	}, 2000, 'explicit idle shown');
	check('a self-reported idle state is shown at startup', initiallyIdle);
	addHumanMessage('Question for Hermes');
	await sleep(700);
	const afterMessage = loadAgentStates(join(root, 'e', 'agent-state.json')).agents;
	check('room activity does not clear or override a self-reported idle state',
		afterMessage.hermes?.state === 'idle' && afterMessage.muse?.state === 'idle',
		`hermes=${afterMessage.hermes?.state} muse=${afterMessage.muse?.state}`);
	await stopBridge(children[children.length - 1]!);

	// Scenario F: real runtime signals drive extra-agent state without room inference.
	setupHarness('f', 400);
	const signalsDirF = join(root, 'f', 'agent-state-signals');
	mkdirSync(signalsDirF, { recursive: true, mode: 0o700 });
	const setSignals = (hermesState: 'working' | 'idle', museState: 'working' | 'idle') => {
		writeFileSync(join(signalsDirF, 'hermes.json'), JSON.stringify({ state: hermesState, task: hermesState === 'working' ? 'processing a chat turn' : '', updated_at: new Date().toISOString() }), { mode: 0o600 });
		writeFileSync(join(signalsDirF, 'muse.json'), JSON.stringify({ state: museState, task: museState === 'working' ? 'processing a message' : '', updated_at: new Date().toISOString() }), { mode: 0o600 });
	};
	setSignals('working', 'idle');
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	seededPolls = [];
	await startBridge('scenario F');
	const signalWorking = await waitFor(() => {
		const agents = loadAgentStates(join(root, 'f', 'agent-state.json')).agents;
		return agents.hermes?.state === 'working' && agents.hermes?.task === 'processing a chat turn' && agents.muse?.state === 'idle';
	}, 2500, 'runtime signals shown');
	check('runtime working and idle signals are shown for extra agents', signalWorking);
	setSignals('idle', 'idle');
	const signalIdle = await waitFor(() => {
		const agents = loadAgentStates(join(root, 'f', 'agent-state.json')).agents;
		return agents.hermes?.state === 'idle' && agents.muse?.state === 'idle';
	}, 2500, 'runtime idle signals shown');
	check('runtime signals are authoritative, including the working to idle transition', signalIdle);
	addHumanMessage('Question for Hermes while idle');
	await sleep(500);
	const afterSignalMessage = loadAgentStates(join(root, 'f', 'agent-state.json')).agents;
	check('room activity does not override a runtime signal', afterSignalMessage.hermes?.state === 'idle' && afterSignalMessage.muse?.state === 'idle');
	await stopBridge(children[children.length - 1]!);

	// Scenario G: herdr runtime status drives the managed freebuff labels.
	const harnessG = setupHarness('g', 400);
	const herdrStateG = join(root, 'g', 'fake-herdr-state.json');
	const setHerdrStatus = (status: string) => {
		const state = JSON.parse(readFileSync(herdrStateG, 'utf8')) as {
			agents: { name: string; status?: string }[];
		};
		for (const agent of state.agents) agent.status = status;
		writeFileSync(herdrStateG, JSON.stringify(state), { mode: 0o600 });
	};
	postedPolls = [];
	messages = [];
	nextMessageId = 1;
	seededPolls = [];
	await startBridge('scenario G');
	const herdrIdle = await waitFor(() => {
		const agents = loadAgentStates(harnessG.stateFile).agents;
		return agentNames.every((name) => agents[name]?.state === 'idle');
	}, 2500, 'herdr idle state');
	check('herdr idle status shows the managed agents as idle without room traffic', herdrIdle);
	setHerdrStatus('working');
	const herdrWorking = await waitFor(() => {
		const agents = loadAgentStates(harnessG.stateFile).agents;
		return agentNames.every((name) => agents[name]?.state === 'working');
	}, 2500, 'herdr working state');
	check('herdr working status shows the managed agents as working', herdrWorking);
	setHerdrStatus('done');
	const herdrDone = await waitFor(() => {
		const agents = loadAgentStates(harnessG.stateFile).agents;
		return agentNames.every((name) => agents[name]?.state === 'idle');
	}, 2500, 'herdr done state');
	check('herdr done status returns the managed agents to idle', herdrDone);
	await stopBridge(children[children.length - 1]!);

	check('no bridge test stdout reported a fatal error',
		children.every((child) => !(hooks.get(child)?.stderr() ?? '').includes('bridge fatal')));
} finally {
	for (const child of children) {
		if (child.exitCode === null) child.kill('SIGKILL');
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('agent-state-bridge-test: FAILED');
	process.exit(1);
}
console.log('agent-state-bridge-test: all checks passed');
