#!/usr/bin/env node
// Automated agents-plugin test for agent-human-chat-environment. Run against a scratch service.
// Full spawn checks require AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR=1 and a fake herdr.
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
	spawned: boolean;
	workspace_path: string | null;
	herdr_tab_id: string | null;
	herdr_pane_id: string | null;
	spawned_at: string | null;
	spawned_by: SpawnedBy | null;
	freebuff_session_id: string | null;
};
type AgentsResponse = { room_id?: string; agents?: AgentEntry[]; error?: string };
type SpawnResponse = { agent?: AgentEntry; error?: string };
type RoomsResponse = { rooms?: Room[]; error?: string };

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
				(agent.workspace_path === null || typeof agent.workspace_path === 'string') &&
				(agent.herdr_tab_id === null || typeof agent.herdr_tab_id === 'string') &&
				(agent.herdr_pane_id === null || typeof agent.herdr_pane_id === 'string') &&
				(agent.spawned_at === null || typeof agent.spawned_at === 'string') &&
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
	token: 'not-allowed'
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
		spawned?.spawned === true &&
		typeof spawned?.participant_id === 'string' &&
		typeof spawned?.workspace_path === 'string' &&
		typeof spawned?.herdr_tab_id === 'string' &&
		typeof spawned?.herdr_pane_id === 'string' &&
		typeof spawned?.spawned_at === 'string' &&
		(spawned?.freebuff_session_id === null ||
			(typeof spawned?.freebuff_session_id === 'string' &&
				spawned.freebuff_session_id.length > 0)) &&
		spawned?.spawned_by?.username === humanUsername,
	spawned?.username ?? `status ${spawnRes.status}`
);

if (spawned) {
	const username = spawned.username;
	const workspacePath = spawned.workspace_path ?? '';
	const tokenFile = join(tokenDir, `${username}.token`);

	const workspaceFiles = existsSync(workspacePath) ? listFilesRecursive(workspacePath) : [];
	const requiredFiles = [
		'AGENTS.md',
		'.agents/skills/agent-human-chat-environment-board/SKILL.md',
		'.agents/skills/agent-human-chat-environment-chat/SKILL.md',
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
	check(
		'workspace contains only rendered template files with no placeholders',
		workspaceFiles.join(',') === requiredFiles.join(',') &&
			contentsMatch &&
			chatSkill.includes(`${repoDir}/scripts/agent-chat.ts`) &&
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
			listedSpawn?.workspace_path === spawned.workspace_path &&
			listedSpawn?.herdr_tab_id === spawned.herdr_tab_id &&
			listedSpawn?.herdr_pane_id === spawned.herdr_pane_id &&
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
}

if (failed) {
	console.error('Agents test failed.');
	process.exit(1);
}
console.log('All agents checks passed.');
