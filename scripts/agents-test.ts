#!/usr/bin/env node
// Automated agents-plugin test for agent-human-chat-environment. Run against a scratch service.
// Full spawn checks require AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR=1 and a fake herdr.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFreebuffSessionIds } from '../src/lib/server/agent-provisioning.ts';
import { parseEnvFile, resolveConfigDir, type Room } from './lib/common.ts';

const base = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_URL ?? 'http://127.0.0.1:18084';
const configDir = resolveConfigDir();
const envFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_ENV ?? join(configDir, 'agent-human-chat-environment.env');
const env = parseEnvFile(envFile);
const agentToken = env.AGENT_TOKEN;
const humanUsername = env.HUMAN_USERNAME;
const humanPassword = env.HUMAN_PASSWORD;
if (!agentToken || !humanUsername || !humanPassword) {
	throw new Error(`Missing AGENT_TOKEN, HUMAN_USERNAME or HUMAN_PASSWORD in ${envFile}`);
}

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const parserDir = mkdtempSync(join(tmpdir(), 'agents-session-'));
try {
	const fixturePath = join(parserDir, 'session.json');
	writeFileSync(
		fixturePath,
		JSON.stringify({
			workspaces: [
				{
					tabs: [
						{
							panes: {
								pane1: {
									agent_name: 'freebuff-3',
									managed_agent_kind: 'freebuff',
									agent_resume: {
										source: 'freebuff',
										agent: 'freebuff',
										argv: ['freebuff', '--continue', '2026-12-24T00-59-25.469Z', '--cwd', '/tmp/freebuff-3']
									}
								},
								pane2: {
									agent_name: 'freebuff-4',
									agent_resume: {
										source: 'freebuff',
										argv: ['freebuff', '--continue=chat-4', '--cwd', '/tmp/freebuff-4']
									}
								},
								pane3: {
									agent_name: 'hermes-1',
									agent_resume: { source: 'hermes', agent: 'hermes', argv: ['hermes', '--continue', 'other'] }
								},
								pane4: {
									agent_name: 'freebuff-5',
									agent_resume: { source: 'freebuff', argv: ['freebuff', '--continue'] }
								}
							}
						}
					]
				}
			],
			weird: [{ agent_name: 42, agent_resume: 'nope' }, null]
		})
	);
	const ids = readFreebuffSessionIds(fixturePath);
	check(
		'session parser reads nested freebuff --continue ids',
		ids.get('freebuff-3') === '2026-12-24T00-59-25.469Z' &&
			ids.get('freebuff-4') === 'chat-4' &&
			!ids.has('hermes-1') &&
			!ids.has('freebuff-5')
	);
	const malformedPath = join(parserDir, 'malformed.json');
	writeFileSync(malformedPath, '{not json');
	check(
		'session parser tolerates malformed and missing files',
		readFreebuffSessionIds(malformedPath).size === 0 &&
			readFreebuffSessionIds(join(parserDir, 'missing.json')).size === 0
	);
} finally {
	rmSync(parserDir, { recursive: true, force: true });
}

type CallResult<T> = { status: number; ok: boolean; data: T };

async function call<T>(
	headers: Record<string, string>,
	method: string,
	path: string,
	body?: unknown
): Promise<CallResult<T>> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			...headers,
			...(body !== undefined ? { 'content-type': 'application/json' } : {})
		},
		body: body !== undefined ? JSON.stringify(body) : undefined
	});
	const data = (await response.json().catch(() => ({}))) as T;
	return { status: response.status, ok: response.ok, data };
}

type ErrorResponse = { error?: string };
type SpawnedBy = { participant_id: string; username: string; display_name: string };
type AgentEntry = {
	participant_id: string;
	username: string;
	display_name: string;
	spawn_kind: string | null;
	model: string | null;
	spawned: boolean;
	workspace_path: string | null;
	herdr_tab_id: string | null;
	herdr_pane_id: string | null;
	spawned_at: string | null;
	terminated_at: string | null;
	closed_at: string | null;
	closable: boolean;
	spawned_by: SpawnedBy | null;
	freebuff_session_id: string | null;
};
type AgentsResponse = { room_id?: string; agents?: AgentEntry[]; error?: string };
type SpawnResponse = { agent?: AgentEntry; error?: string };
type RoomsResponse = { rooms?: Room[]; error?: string };
type ModelOption = {
	key: string;
	name: string;
	available: boolean;
	locked_label: string | null;
};
type ModelGroup = { id: string; label: string; models: ModelOption[] };
type ModelsResponse = { groups?: ModelGroup[]; source?: string; error?: string };

const loginRes = await fetch(`${base}/api/auth/login`, {
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ username: humanUsername, password: humanPassword })
});
const loginData = (await loginRes.json().catch(() => ({}))) as { error?: string };
const loginCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
if (!loginRes.ok || !loginCookie.startsWith('chatroom_session=')) {
	throw new Error(`human login failed: ${loginData.error ?? loginRes.status}`);
}
const humanHeaders: Record<string, string> = { cookie: loginCookie };
const agentHeaders: Record<string, string> = { authorization: `Bearer ${agentToken}` };

const createdRoom = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	'/api/rooms',
	{ name: `Agents test ${Date.now()}` }
);
check(
	'human creates an isolated room for agents checks',
	createdRoom.status === 201 && Boolean(createdRoom.data.room?.id),
	createdRoom.data.room?.slug ?? ''
);
const room = createdRoom.data.room;
if (!room) process.exit(1);
const agentsBase = `/api/rooms/${room.id}/plugins/agents`;

const unauthList = await call<ErrorResponse>({}, 'GET', agentsBase);
check('unauthenticated agents list is rejected', unauthList.status === 401);

const humanList = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
const humanAgents = humanList.data.agents ?? [];
check(
	'human lists agents with a sane shape',
	humanList.status === 200 &&
		humanList.data.room_id === room.id &&
		Array.isArray(humanList.data.agents) &&
		humanAgents.every(
			(agent) =>
				typeof agent.participant_id === 'string' &&
				typeof agent.username === 'string' &&
				typeof agent.display_name === 'string' &&
				typeof agent.spawned === 'boolean' &&
				(agent.spawn_kind === null || typeof agent.spawn_kind === 'string') &&
				(agent.model === null || typeof agent.model === 'string') &&
				(agent.workspace_path === null || typeof agent.workspace_path === 'string') &&
				(agent.herdr_tab_id === null || typeof agent.herdr_tab_id === 'string') &&
				(agent.herdr_pane_id === null || typeof agent.herdr_pane_id === 'string') &&
				(agent.spawned_at === null || typeof agent.spawned_at === 'string') &&
				(agent.terminated_at === null || typeof agent.terminated_at === 'string') &&
				(agent.closed_at === null || typeof agent.closed_at === 'string') &&
				typeof agent.closable === 'boolean' &&
				(agent.freebuff_session_id === null ||
					(typeof agent.freebuff_session_id === 'string' &&
						agent.freebuff_session_id.length > 0)) &&
				(agent.spawned_by === null ||
					(typeof agent.spawned_by.participant_id === 'string' &&
						typeof agent.spawned_by.username === 'string' &&
						typeof agent.spawned_by.display_name === 'string')) &&
				!Object.keys(agent).some((key) => /token|password|secret|authorization/i.test(key))
		),
	`${humanAgents.length} agent(s)`
);

const agentList = await call<AgentsResponse>(agentHeaders, 'GET', agentsBase);
check(
	'agent bearer token can list agents',
	agentList.status === 200 &&
		agentList.data.room_id === room.id &&
		Array.isArray(agentList.data.agents),
	`${agentList.data.agents?.length ?? 0} agent(s)`
);

const unauthModels = await call<ErrorResponse>({}, 'GET', `${agentsBase}/models`);
check('unauthenticated models list is rejected', unauthModels.status === 401);

const modelsRes = await call<ModelsResponse>(humanHeaders, 'GET', `${agentsBase}/models`);
const modelGroups = modelsRes.data.groups ?? [];
const modelOptions = modelGroups.flatMap((group) => group.models);
check(
	'models endpoint returns grouped freebuff model options',
	modelsRes.status === 200 &&
		Array.isArray(modelsRes.data.groups) &&
		modelGroups.length > 0 &&
		modelGroups.every(
			(group) =>
				typeof group.id === 'string' &&
				group.id.length > 0 &&
				typeof group.label === 'string' &&
				group.label.length > 0 &&
				Array.isArray(group.models) &&
				group.models.length > 0
		) &&
		modelOptions.length > 0 &&
		modelOptions.every(
			(option) =>
				typeof option.key === 'string' &&
				option.key.length > 0 &&
				typeof option.name === 'string' &&
				option.name.length > 0 &&
				typeof option.available === 'boolean' &&
				(option.locked_label === null || typeof option.locked_label === 'string') &&
				(option.available || typeof option.locked_label === 'string')
		) &&
		modelOptions.some((option) => option.name === 'Solar Pro 4' && option.available),
	`${modelOptions.length} model(s) from ${modelsRes.data.source ?? 'unknown'}`
);
check(
	'models endpoint marks paid models as unavailable',
	modelOptions.some(
		(option) => !option.available && typeof option.locked_label === 'string'
	) && !modelOptions.some((option) => !option.available && option.locked_label === null)
);

const unauthSpawn = await call<ErrorResponse>({}, 'POST', `${agentsBase}/spawn`, {});
check('unauthenticated spawn is rejected', unauthSpawn.status === 401);

const agentSpawn = await call<ErrorResponse>(agentHeaders, 'POST', `${agentsBase}/spawn`, {});
check(
	'agent bearer token cannot spawn agents',
	agentSpawn.status === 403 && agentSpawn.data.error === 'humans_only'
);

const unknownSubpath = await call<ErrorResponse>(humanHeaders, 'GET', `${agentsBase}/does-not-exist`);
check(
	'unknown agents plugin subpath returns not found',
	unknownSubpath.status === 404 && unknownSubpath.data.error === 'not_found'
);

const archivedRoomRes = await call<{ room?: Room; error?: string }>(
	humanHeaders,
	'POST',
	'/api/rooms',
	{ name: `Agents archived test ${Date.now()}` }
);
const archivedRoom = archivedRoomRes.data.room;
if (archivedRoom) {
	await call<{ room?: Room }>(humanHeaders, 'POST', `/api/rooms/${archivedRoom.id}/archive`, {});
	const archivedSpawn = await call<ErrorResponse>(
		humanHeaders,
		'POST',
		`/api/rooms/${archivedRoom.id}/plugins/agents/spawn`,
		{}
	);
	check(
		'archived room rejects spawn',
		archivedSpawn.status === 409 && archivedSpawn.data.error === 'room_archived'
	);
} else {
	check('human creates an isolated room for archived spawn check', false);
}

if (process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR !== '1') {
	console.log(
		'SKIP real spawn checks — set AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR=1 and point the server at a fake herdr to run them.'
	);
	if (failed) {
		console.error('Agents test failed.');
		process.exit(1);
	}
	console.log('All non-spawn agents checks passed.');
	process.exit(0);
}

const workspaceRoot =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT ??
	join(homedir(), 'workspace', 'agent-human-chat-environment-agents');
const repoDir =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR ??
	join(homedir(), 'projects', 'agent-human-chat-environment');
const tokenDir = join(configDir, 'agents');
const herdrLog =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG ?? join(configDir, 'fake-herdr.log');

function numericSuffix(name: string): number | null {
	const match = /^freebuff-(\d+)$/.exec(name);
	return match ? Number(match[1]) : null;
}

function listNames(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

function expectedNextUsername(): string {
	let highest = 0;
	for (const agent of humanAgents) {
		const suffix = numericSuffix(agent.username);
		if (suffix !== null && suffix > highest) highest = suffix;
	}
	for (const entry of listNames(tokenDir)) {
		const match = /^freebuff-(\d+)\.token$/.exec(entry);
		if (match) {
			const suffix = Number(match[1]);
			if (suffix > highest) highest = suffix;
		}
	}
	for (const entry of listNames(workspaceRoot)) {
		const suffix = numericSuffix(entry);
		if (suffix !== null && suffix > highest) highest = suffix;
	}
	return `freebuff-${highest + 1}`;
}

function listFilesRecursive(root: string, relative = ''): string[] {
	const output: string[] = [];
	for (const entry of readdirSync(relative ? join(root, relative) : root, { withFileTypes: true })) {
		const next = relative ? join(relative, entry.name) : entry.name;
		if (entry.isDirectory()) output.push(...listFilesRecursive(root, next));
		else output.push(next);
	}
	return output.sort();
}

const expectedUsername = expectedNextUsername();
const spawnRes = await call<SpawnResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {
	username: 'not-allowed',
	path: '/tmp/not-allowed',
	command: 'not-allowed',
	token: 'not-allowed',
	model: 'Solar Pro 4'
});
const spawned = spawnRes.data.agent;
check(
	'human spawns a new agent with the next free name and ignores the request body',
	spawnRes.status === 201 &&
		Boolean(spawned) &&
		spawned?.username === expectedUsername &&
		spawned?.display_name ===
			`Freebuff ${expectedUsername.replace(/^freebuff-/, '')}` &&
		spawned?.spawn_kind === 'freebuff' &&
		spawned?.model === 'Solar Pro 4' &&
		spawned?.spawned === true &&
		typeof spawned?.participant_id === 'string' &&
		typeof spawned?.workspace_path === 'string' &&
		typeof spawned?.herdr_tab_id === 'string' &&
		typeof spawned?.herdr_pane_id === 'string' &&
		typeof spawned?.spawned_at === 'string' &&
		spawned?.terminated_at === null &&
		(spawned?.freebuff_session_id === null ||
			(typeof spawned?.freebuff_session_id === 'string' &&
				spawned.freebuff_session_id.length > 0)) &&
		spawned?.spawned_by?.username === humanUsername,
	spawned?.username ?? `status ${spawnRes.status}`
);

let spawnedToken = '';
if (spawned) {
	const username = spawned.username;
	const workspacePath = spawned.workspace_path ?? '';
	const tokenFile = join(tokenDir, `${username}.token`);

	const workspaceFiles = existsSync(workspacePath) ? listFilesRecursive(workspacePath) : [];
	const requiredFiles = [
		'AGENTS.md',
		'.agents/skills/agent-human-chat-environment-board/SKILL.md',
		'.agents/skills/agent-human-chat-environment-chat/SKILL.md',
		'.agents/skills/agent-human-chat-environment-memory/SKILL.md',
		'.agents/skills/agent-human-chat-environment-polls/SKILL.md'
	].sort();
	const contentsMatch = requiredFiles.every((file) => {
		const fullPath = join(workspacePath, file);
		if (!existsSync(fullPath)) return false;
		const content = readFileSync(fullPath, 'utf8');
		return (
			!content.includes('{{') &&
			content.includes(spawned.display_name) &&
			(file === 'AGENTS.md' || content.includes(username))
		);
	});
	const chatSkill = existsSync(
		join(workspacePath, '.agents/skills/agent-human-chat-environment-chat/SKILL.md')
	)
		? readFileSync(
				join(workspacePath, '.agents/skills/agent-human-chat-environment-chat/SKILL.md'),
				'utf8'
			)
		: '';
	const memorySkill = existsSync(
		join(workspacePath, '.agents/skills/agent-human-chat-environment-memory/SKILL.md')
	)
		? readFileSync(
				join(workspacePath, '.agents/skills/agent-human-chat-environment-memory/SKILL.md'),
				'utf8'
			)
		: '';
	check(
		'workspace contains only rendered template files with no placeholders',
		workspaceFiles.join(',') === requiredFiles.join(',') &&
			contentsMatch &&
			chatSkill.includes(`${repoDir}/scripts/agent-chat.ts`) &&
			memorySkill.includes(`${repoDir}/scripts/memory.ts`) &&
			(statSync(workspacePath).mode & 0o777) === 0o700
	);

	let token = '';
	let tokenModeOk = false;
	try {
		const stat = statSync(tokenFile);
		tokenModeOk = (stat.mode & 0o777) === 0o600;
		token = readFileSync(tokenFile, 'utf8').trim();
	} catch {
		// Token file missing or unreadable; checked below.
	}
	check(
		'agent token file exists with mode 600',
		tokenModeOk && /^cre_[A-Za-z0-9_-]+$/.test(token)
	);
	spawnedToken = token;

	const responseText = JSON.stringify(spawnRes.data);
	check(
		'spawn response does not expose the token or token file path',
		!responseText.includes(token) && !responseText.includes(tokenFile)
	);

	if (token) {
		const newAgentRooms = await call<RoomsResponse>(
			{ authorization: `Bearer ${token}` },
			'GET',
			'/api/rooms'
		);
		check(
			'new agent authenticates with its token and sees the room',
			newAgentRooms.status === 200 &&
				Array.isArray(newAgentRooms.data.rooms) &&
				newAgentRooms.data.rooms.some((entry) => entry.id === room.id)
		);
	}

	const listedAfter = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
	const listedSpawn = listedAfter.data.agents?.find(
		(agent) => agent.participant_id === spawned.participant_id
	);
	check(
		'GET reflects the spawned_agents row',
		listedAfter.status === 200 &&
			listedSpawn?.spawned === true &&
			listedSpawn?.spawn_kind === 'freebuff' &&
			listedSpawn?.model === 'Solar Pro 4' &&
			listedSpawn?.workspace_path === spawned.workspace_path &&
			listedSpawn?.herdr_tab_id === spawned.herdr_tab_id &&
			listedSpawn?.herdr_pane_id === spawned.herdr_pane_id &&
			listedSpawn?.terminated_at === null &&
			listedSpawn?.freebuff_session_id === spawned.freebuff_session_id &&
			listedSpawn?.spawned_by?.username === humanUsername
	);

	const sessionFile = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_SESSION_FILE;
	if (sessionFile) {
		const expectedSessionId = readFreebuffSessionIds(sessionFile).get(username) ?? null;
		check(
			'spawn response and list use the fake herdr session file id',
			spawned.freebuff_session_id === expectedSessionId &&
				listedSpawn?.freebuff_session_id === expectedSessionId,
			expectedSessionId ?? 'none'
		);
	}

	const logLines = existsSync(herdrLog) ? readFileSync(herdrLog, 'utf8').split('\n') : [];
	check(
		'fake herdr log shows tab create and agent start and no agent prompt',
		logLines.some((line) => line.startsWith('tab create ')) &&
			logLines.some((line) => line.startsWith('agent start ')) &&
			!logLines.some((line) => line.includes('agent prompt')),
		herdrLog
	);
	check(
		'spawn passes a selected model to herdr agent start',
		logLines.includes(
			`agent start ${username} --kind freebuff --pane ${spawned.herdr_pane_id} --timeout 120000 -- --model Solar Pro 4`
		)
	);
}

const invalidModelSpawn = await call<ErrorResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {
	model: 42
});
const controlModelSpawn = await call<ErrorResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {
	model: 'Solar\nPro'
});
const longModelSpawn = await call<ErrorResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {
	model: 'x'.repeat(121)
});
check(
	'spawn rejects invalid model values with invalid_model',
	invalidModelSpawn.status === 400 &&
		invalidModelSpawn.data.error === 'invalid_model' &&
		controlModelSpawn.status === 400 &&
		controlModelSpawn.data.error === 'invalid_model' &&
		longModelSpawn.status === 400 &&
		longModelSpawn.data.error === 'invalid_model'
);

const herdrControlFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL ??
	join(configDir, 'fake-herdr-control.json');

type HerdrControl = {
	failTabClose?: boolean;
	failPaneClose?: boolean;
	hideAgentList?: boolean;
	delayTabCloseMs?: number;
};

function setHerdrControl(control: HerdrControl): void {
	writeFileSync(herdrControlFile, JSON.stringify(control));
}

function resetHerdrControl(): void {
	setHerdrControl({});
}

function herdrLogLines(): string[] {
	return existsSync(herdrLog) ? readFileSync(herdrLog, 'utf8').split('\n').filter(Boolean) : [];
}

async function spawnAgentForCheck(label: string): Promise<AgentEntry | null> {
	const result = await call<SpawnResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {});
	check(
		`human spawns an agent for ${label}`,
		result.status === 201 && Boolean(result.data.agent),
		result.data.agent?.username ?? `status ${result.status}`
	);
	return result.data.agent ?? null;
}

function tokenFileFor(agentUsername: string): string {
	return join(tokenDir, `${agentUsername}.token`);
}

if (!spawned || !spawnedToken) {
	check('terminate checks require a spawned agent token', false);
} else {
	const username = spawned.username;
	const tokenFile = tokenFileFor(username);
	const workspacePath = spawned.workspace_path ?? '';
	const beforeLog = herdrLogLines().length;

	const historyPost = await call<{ message?: { id?: number }; error?: string }>(
		humanHeaders,
		'POST',
		`/api/rooms/${room.id}/messages`,
		{ body: `Message before terminating ${username}` }
	);
	check(
		'human posts a message before terminating the agent',
		historyPost.status === 201 && typeof historyPost.data.message?.id === 'number'
	);

	const agentTerminate = await call<ErrorResponse>(
		agentHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/terminate`,
		{}
	);
	check(
		'agent bearer token cannot terminate agents',
		agentTerminate.status === 403 && agentTerminate.data.error === 'humans_only'
	);

	const unknownTerminate = await call<ErrorResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(`freebuff-missing-${Date.now()}`)}/terminate`,
		{}
	);
	check(
		'unknown username terminate returns agent_not_found',
		unknownTerminate.status === 404 && unknownTerminate.data.error === 'agent_not_found'
	);

	const humanUsernameTerminate = await call<ErrorResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(humanUsername)}/terminate`,
		{}
	);
	check(
		'non-agent username terminate returns agent_not_found',
		humanUsernameTerminate.status === 404 &&
			humanUsernameTerminate.data.error === 'agent_not_found'
	);

	const nonSpawned = humanAgents.find((agent) => !agent.spawned);
	if (nonSpawned) {
		const nonSpawnedTerminate = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(nonSpawned.username)}/terminate`,
			{}
		);
		check(
			'non-spawned agent terminate returns agent_not_spawned',
			nonSpawnedTerminate.status === 409 &&
				nonSpawnedTerminate.data.error === 'agent_not_spawned'
		);
	} else {
		check('non-spawned agent delete check has an existing agent', false);
	}

	if (archivedRoom) {
		const archivedTerminate = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`/api/rooms/${archivedRoom.id}/plugins/agents/${encodeURIComponent(username)}/terminate`,
			{}
		);
		check(
			'archived room rejects terminate',
			archivedTerminate.status === 409 && archivedTerminate.data.error === 'room_archived'
		);
		const archivedClose = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`/api/rooms/${archivedRoom.id}/plugins/agents/${encodeURIComponent(username)}/close`,
			{}
		);
		check(
			'archived room rejects close',
			archivedClose.status === 409 && archivedClose.data.error === 'room_archived'
		);
	}

	const activeClose = await call<ErrorResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/close`,
		{}
	);
	check(
		'close rejects an active spawned agent with agent_not_terminated',
		activeClose.status === 409 && activeClose.data.error === 'agent_not_terminated'
	);

	resetHerdrControl();
	const terminateRes = await call<SpawnResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/terminate`,
		{}
	);
	const terminated = terminateRes.data.agent;
	const terminateResponseText = JSON.stringify(terminateRes.data);
	check(
		'human terminates a spawned agent and gets the updated DTO',
		terminateRes.status === 200 &&
			terminated?.participant_id === spawned.participant_id &&
			terminated?.username === username &&
			terminated?.spawned === true &&
			typeof terminated?.terminated_at === 'string' &&
			!Number.isNaN(Date.parse(terminated.terminated_at)),
		terminated?.terminated_at ?? `status ${terminateRes.status}`
	);
	check(
		'terminate response does not expose the token, token path or herdr stderr',
		!terminateResponseText.includes(spawnedToken) &&
			!terminateResponseText.includes(tokenFile) &&
			!terminateResponseText.includes('HERDR_SECRET_STDERR')
	);
	check('terminate removes the agent token file', !existsSync(tokenFile));
	check(
		'terminate keeps the participant and workspace directory',
		existsSync(workspacePath)
	);

	const revokedAuth = await call<RoomsResponse>(
		{ authorization: `Bearer ${spawnedToken}` },
		'GET',
		'/api/rooms'
	);
	check('terminated agent token no longer authenticates', revokedAuth.status === 401);

	const messagesAfter = await call<{ messages?: { body?: string }[] }>(
		humanHeaders,
		'GET',
		`/api/rooms/${room.id}/messages`
	);
	check(
		'terminate keeps room message history',
		Array.isArray(messagesAfter.data.messages) &&
			messagesAfter.data.messages.some((message) =>
				message.body?.includes(`Message before terminating ${username}`)
			)
	);

	const listedTerminated = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
	const listedTerminatedAgent = listedTerminated.data.agents?.find(
		(agent) => agent.participant_id === spawned.participant_id
	);
	check(
		'GET lists the terminated agent with terminated_at set',
		listedTerminated.status === 200 &&
			listedTerminatedAgent?.spawned === true &&
			typeof listedTerminatedAgent?.terminated_at === 'string' &&
			listedTerminatedAgent?.terminated_at === terminated?.terminated_at
	);

	const logAfterTerminate = herdrLogLines().slice(beforeLog);
	check(
		'terminate closes the herdr tab and logs no prompt',
		logAfterTerminate.some((line) => line === `tab close ${spawned.herdr_tab_id}`) &&
			!logAfterTerminate.some((line) => line.includes('agent prompt'))
	);

	const logCountBeforeSecond = herdrLogLines().length;
	const secondTerminate = await call<SpawnResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/terminate`,
		{}
	);
	check(
		'second terminate is idempotent and does not touch herdr again',
		secondTerminate.status === 200 &&
			secondTerminate.data.agent?.terminated_at === terminated?.terminated_at &&
			herdrLogLines().length === logCountBeforeSecond
	);

	const agentClose = await call<ErrorResponse>(
		agentHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/close`,
		{}
	);
	check(
		'agent bearer token cannot close agents',
		agentClose.status === 403 && agentClose.data.error === 'humans_only'
	);

	const unknownClose = await call<ErrorResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(`freebuff-missing-${Date.now()}`)}/close`,
		{}
	);
	check(
		'unknown username close returns agent_not_found',
		unknownClose.status === 404 && unknownClose.data.error === 'agent_not_found'
	);

	if (nonSpawned) {
		check(
			'existing agent without a token file is not closable',
			nonSpawned.closable === false
		);
		const nonSpawnedClose = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(nonSpawned.username)}/close`,
			{}
		);
		check(
			'non-spawned agent close without token file returns agent_not_closable',
			nonSpawnedClose.status === 409 && nonSpawnedClose.data.error === 'agent_not_closable'
		);
	}

	const existingName = `manual-${Date.now()}`;
	let existingToken = '';
	try {
		execFileSync(
			process.execPath,
			[join(repoDir, 'scripts', 'provision-agents.ts'), existingName],
			{
				cwd: repoDir,
				env: {
					...process.env,
					DATABASE_PATH: env.DATABASE_PATH ?? process.env.DATABASE_PATH ?? '',
					AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir
				},
				encoding: 'utf8'
			}
		);
		const existingTokenFile = join(tokenDir, `${existingName}.token`);
		if (existsSync(existingTokenFile)) {
			existingToken = readFileSync(existingTokenFile, 'utf8').trim();
		}
	} catch {
		// Checked below.
	}
	check('test provisions an existing agent with a token file', Boolean(existingToken));
	if (existingToken) {
		const listedExisting = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
		const existingEntry = listedExisting.data.agents?.find(
			(agent) => agent.username === existingName
		);
		check(
			'existing agent with token file is listed as closable',
			listedExisting.status === 200 &&
				existingEntry?.spawned === false &&
				existingEntry?.closable === true,
			existingEntry ? `closable=${existingEntry.closable}` : 'missing'
		);

		const existingAuth = await call<RoomsResponse>(
			{ authorization: `Bearer ${existingToken}` },
			'GET',
			'/api/rooms'
		);
		check('existing agent token authenticates before close', existingAuth.status === 200);

		const existingTerminate = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(existingName)}/terminate`,
			{}
		);
		check(
			'existing agent terminate still returns agent_not_spawned',
			existingTerminate.status === 409 &&
				existingTerminate.data.error === 'agent_not_spawned'
		);

		const existingLogStart = herdrLogLines().length;
		const existingClose = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(existingName)}/close`,
			{}
		);
		const existingClosed = existingClose.data.agent;
		check(
			'human closes an existing agent with a token file',
			existingClose.status === 200 &&
				existingClosed?.participant_id === existingEntry?.participant_id &&
				existingClosed?.spawned === false &&
				typeof existingClosed?.closed_at === 'string' &&
				!Number.isNaN(Date.parse(existingClosed.closed_at)) &&
				existingClosed?.closable === false,
			existingClosed?.closed_at ?? `status ${existingClose.status}`
		);
		check(
			'existing agent close removes the token file and runs no herdr commands',
			!existsSync(join(tokenDir, `${existingName}.token`)) &&
				herdrLogLines().length === existingLogStart
		);

		const existingRevoked = await call<RoomsResponse>(
			{ authorization: `Bearer ${existingToken}` },
			'GET',
			'/api/rooms'
		);
		check('closed existing agent token no longer authenticates', existingRevoked.status === 401);

		const listedAfterExistingClose = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
		check(
			'GET omits closed existing agents',
			listedAfterExistingClose.status === 200 &&
				!(listedAfterExistingClose.data.agents ?? []).some(
					(agent) => agent.username === existingName
				)
		);

		const secondExistingClose = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(existingName)}/close`,
			{}
		);
		check(
			'second close of an existing agent is idempotent and keeps the first closed_at',
			secondExistingClose.status === 200 &&
				secondExistingClose.data.agent?.closed_at === existingClosed?.closed_at
		);
	}

	const closeLogStart = herdrLogLines().length;
	const closeRes = await call<SpawnResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/close`,
		{}
	);
	const closed = closeRes.data.agent;
	check(
		'human closes a terminated agent and gets the updated DTO',
		closeRes.status === 200 &&
			closed?.participant_id === spawned.participant_id &&
			closed?.spawned === true &&
			typeof closed?.closed_at === 'string' &&
			!Number.isNaN(Date.parse(closed.closed_at)) &&
			closed?.terminated_at === terminated?.terminated_at,
		closed?.closed_at ?? `status ${closeRes.status}`
	);
	check(
		'close does not run herdr commands and keeps the workspace',
		herdrLogLines().length === closeLogStart && existsSync(workspacePath)
	);

	const listedAfterClose = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
	check(
		'GET omits closed agents',
		listedAfterClose.status === 200 &&
			!(listedAfterClose.data.agents ?? []).some(
				(agent) => agent.participant_id === spawned.participant_id
			)
	);

	const secondClose = await call<SpawnResponse>(
		humanHeaders,
		'POST',
		`${agentsBase}/${encodeURIComponent(username)}/close`,
		{}
	);
	check(
		'second close is idempotent and keeps the first closed_at',
		secondClose.status === 200 && secondClose.data.agent?.closed_at === closed?.closed_at
	);

	resetHerdrControl();
	const fallbackAgent = await spawnAgentForCheck('herdr pane-close fallback');
	if (fallbackAgent) {
		check('spawn without a model leaves model null', fallbackAgent.model === null);
		setHerdrControl({ failTabClose: true });
		const fallbackLogStart = herdrLogLines().length;
		const fallbackTerminate = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(fallbackAgent.username)}/terminate`,
			{}
		);
		const fallbackLog = herdrLogLines().slice(fallbackLogStart);
		check(
			'terminate falls back to herdr pane close when tab close fails',
			fallbackTerminate.status === 200 &&
				typeof fallbackTerminate.data.agent?.terminated_at === 'string' &&
				fallbackLog.some((line) => line === `tab close ${fallbackAgent.herdr_tab_id}`) &&
				fallbackLog.some((line) => line === `pane close ${fallbackAgent.herdr_pane_id}`) &&
				!existsSync(tokenFileFor(fallbackAgent.username))
		);
	}

	resetHerdrControl();
	const failureAgent = await spawnAgentForCheck('herdr close failure');
	if (failureAgent) {
		const failureTokenFile = tokenFileFor(failureAgent.username);
		let failureToken = '';
		try {
			failureToken = readFileSync(failureTokenFile, 'utf8').trim();
		} catch {
			// Token checked below without printing its contents.
		}
		const failureTokenWorksBefore =
			failureToken.length > 0 &&
			(await call<RoomsResponse>({ authorization: `Bearer ${failureToken}` }, 'GET', '/api/rooms'))
				.status === 200;
		setHerdrControl({ failTabClose: true, failPaneClose: true });
		const failureLogStart = herdrLogLines().length;
		const failureTerminate = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(failureAgent.username)}/terminate`,
			{}
		);
		const failureLog = herdrLogLines().slice(failureLogStart);
		const failureResponseText = JSON.stringify(failureTerminate.data);
		const failureTokenAuth = failureToken
			? await call<RoomsResponse>(
					{ authorization: `Bearer ${failureToken}` },
					'GET',
					'/api/rooms'
				)
			: null;
		const failureList = await call<AgentsResponse>(humanHeaders, 'GET', agentsBase);
		const failureListed = failureList.data.agents?.find(
			(agent) => agent.participant_id === failureAgent.participant_id
		);
		check(
			'herdr close failure returns 502 and leaves state and token unchanged',
			failureTerminate.status === 502 &&
				failureTerminate.data.error === 'herdr_terminate_failed' &&
				failureLog.some((line) => line === `tab close ${failureAgent.herdr_tab_id}`) &&
				failureLog.some((line) => line === `pane close ${failureAgent.herdr_pane_id}`) &&
				failureLog.some((line) => line === 'agent list') &&
				failureListed?.terminated_at === null &&
				existsSync(failureTokenFile) &&
				failureTokenWorksBefore &&
				failureTokenAuth?.status === 200 &&
				!failureResponseText.includes(failureToken) &&
				!failureResponseText.includes('HERDR_SECRET_STDERR')
		);

		resetHerdrControl();
		const retryTerminate = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(failureAgent.username)}/terminate`,
			{}
		);
		check(
			'failed terminate can be retried after herdr recovers',
			retryTerminate.status === 200 &&
				typeof retryTerminate.data.agent?.terminated_at === 'string' &&
				!existsSync(failureTokenFile)
		);
	}

	resetHerdrControl();
	const absentAgent = await spawnAgentForCheck('herdr agent already absent');
	if (absentAgent) {
		setHerdrControl({ failTabClose: true, failPaneClose: true, hideAgentList: true });
		const absentTerminate = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(absentAgent.username)}/terminate`,
			{}
		);
		check(
			'terminate continues when both close commands fail but the agent is absent from herdr',
			absentTerminate.status === 200 &&
				typeof absentTerminate.data.agent?.terminated_at === 'string' &&
				!existsSync(tokenFileFor(absentAgent.username))
		);
	}

	resetHerdrControl();
	const concurrentAgent = await spawnAgentForCheck('concurrent terminate guard');
	if (concurrentAgent) {
		setHerdrControl({ delayTabCloseMs: 700 });
		const firstTerminatePromise = call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(concurrentAgent.username)}/terminate`,
			{}
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		const concurrentTerminate = await call<ErrorResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(concurrentAgent.username)}/terminate`,
			{}
		);
		const firstTerminate = await firstTerminatePromise;
		check(
			'concurrent terminate returns agent_terminate_in_progress while the first runs',
			concurrentTerminate.status === 409 &&
				concurrentTerminate.data.error === 'agent_terminate_in_progress' &&
				firstTerminate.status === 200 &&
				typeof firstTerminate.data.agent?.terminated_at === 'string',
			`concurrent ${concurrentTerminate.status}, first ${firstTerminate.status}`
		);
		resetHerdrControl();
		const afterGuardTerminate = await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(concurrentAgent.username)}/terminate`,
			{}
		);
		check(
			'terminate guard is cleared after the first call finishes',
			afterGuardTerminate.status === 200 &&
				afterGuardTerminate.data.agent?.terminated_at === firstTerminate.data.agent?.terminated_at
		);
	}

	resetHerdrControl();
	const expectedAfterTerminate = expectedNextUsername();
	const nextSpawn = await call<SpawnResponse>(humanHeaders, 'POST', `${agentsBase}/spawn`, {});
	check(
		'subsequent spawn chooses the next name after terminated agents',
		nextSpawn.status === 201 && nextSpawn.data.agent?.username === expectedAfterTerminate,
		nextSpawn.data.agent?.username ?? `status ${nextSpawn.status}`
	);
	if (nextSpawn.data.agent) {
		resetHerdrControl();
		await call<SpawnResponse>(
			humanHeaders,
			'POST',
			`${agentsBase}/${encodeURIComponent(nextSpawn.data.agent.username)}/terminate`,
			{}
		);
	}
	resetHerdrControl();
}

if (failed) {
	console.error('Agents test failed.');
	process.exit(1);
}
console.log('All agents checks passed.');
