#!/usr/bin/env node
// Automated read-only Herdr monitor plugin test. Run against a scratch service.
// Required server env: AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN (absolute path to the
// herdr executable, or to a read-only fake herdr for scratch tests). The test never
// prints agent terminal contents or tokens.
import { join } from 'node:path';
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
type AgentSummary = {
	name: string;
	agent: string | null;
	status: string;
	phase: string | null;
	outcome: string | null;
	cwd: string | null;
	title: string | null;
	tab_id: string | null;
	pane_id: string | null;
	workspace_id: string | null;
	focused: boolean | null;
};
type AgentsResponse = { agents?: AgentSummary[]; fetched_at?: string; error?: string };
type OutputResponse = {
	agent?: AgentSummary;
	source?: string;
	lines?: number;
	ansi?: string;
	fetched_at?: string;
	error?: string;
};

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
	{ name: `Herdr test ${Date.now()}` }
);
check(
	'human creates an isolated room for herdr checks',
	createdRoom.status === 201 && Boolean(createdRoom.data.room?.id),
	createdRoom.data.room?.slug ?? ''
);
const room = createdRoom.data.room;
if (!room) process.exit(1);
const herdrBase = `/api/rooms/${room.id}/plugins/herdr`;

const unauthAgents = await call<ErrorResponse>({}, 'GET', `${herdrBase}/agents`);
check('unauthenticated herdr agent list is rejected', unauthAgents.status === 401);

const agentAgents = await call<ErrorResponse>(agentHeaders, 'GET', `${herdrBase}/agents`);
check(
	'agent bearer token is rejected from herdr agent list',
	agentAgents.status === 403 && agentAgents.data.error === 'humans_only'
);

const agentOutput = await call<ErrorResponse>(
	agentHeaders,
	'GET',
	`${herdrBase}/agents/some-agent/output?lines=20&source=visible`
);
check(
	'agent bearer token is rejected from herdr agent output',
	agentOutput.status === 403 && agentOutput.data.error === 'humans_only'
);

const unknownSubpath = await call<ErrorResponse>(humanHeaders, 'GET', `${herdrBase}/does-not-exist`);
check(
	'unknown herdr plugin subpath returns not found',
	unknownSubpath.status === 404 && unknownSubpath.data.error === 'not_found'
);

const listRes = await call<AgentsResponse>(humanHeaders, 'GET', `${herdrBase}/agents`);
const agents = listRes.data.agents ?? [];
check(
	'human lists herdr agents with sane field types',
	listRes.status === 200 &&
		Array.isArray(listRes.data.agents) &&
		typeof listRes.data.fetched_at === 'string',
	`${agents.length} agent(s)`
);
check(
	'herdr agent summaries have safe types and no token fields',
	agents.every(
		(agent) =>
			typeof agent.name === 'string' &&
			typeof agent.status === 'string' &&
			(agent.tab_id === null || typeof agent.tab_id === 'string') &&
			(agent.pane_id === null || typeof agent.pane_id === 'string') &&
			(agent.workspace_id === null || typeof agent.workspace_id === 'string') &&
			!Object.keys(agent).some((key) => /token|password|secret|authorization/i.test(key))
	)
);

const invalidNames = ['bad name', '../x', '-oops'];
for (const badName of invalidNames) {
	const invalidName = await call<ErrorResponse>(
		humanHeaders,
		'GET',
		`${herdrBase}/agents/${encodeURIComponent(badName)}/output?lines=20&source=visible`
	);
	check(
		`invalid agent name is rejected: ${badName}`,
		invalidName.status === 400 && invalidName.data.error === 'invalid_agent_name'
	);
}

const missingAgent = await call<ErrorResponse>(
	humanHeaders,
	'GET',
	`${herdrBase}/agents/no-such-agent/output?lines=20&source=visible`
);
check(
	'unknown valid agent name returns not found',
	missingAgent.status === 404 && missingAgent.data.error === 'agent_not_found'
);

const invalidSource = await call<ErrorResponse>(
	humanHeaders,
	'GET',
	`${herdrBase}/agents/no-such-agent/output?lines=20&source=bogus`
);
check(
	'invalid output source is rejected',
	invalidSource.status === 400 && invalidSource.data.error === 'invalid_source'
);

for (const badLines of ['5', '201', 'abc']) {
	const invalidLines = await call<ErrorResponse>(
		humanHeaders,
		'GET',
		`${herdrBase}/agents/no-such-agent/output?lines=${badLines}&source=visible`
	);
	check(
		`invalid output lines value is rejected: ${badLines}`,
		invalidLines.status === 400 && invalidLines.data.error === 'invalid_lines'
	);
}

if (agents.length === 0) {
	console.log('SKIP output checks — no herdr agents returned by the configured herdr');
} else {
	const first = agents[0] as AgentSummary;
	const outputRes = await call<OutputResponse>(
		humanHeaders,
		'GET',
		`${herdrBase}/agents/${encodeURIComponent(first.name)}/output?lines=20&source=visible`
	);
	const output = outputRes.data;
	const sameSummary = JSON.stringify(output.agent) === JSON.stringify(first);
	check(
		'human reads a read-only agent output snapshot',
		outputRes.status === 200 &&
			sameSummary &&
			output.source === 'visible' &&
			output.lines === 20 &&
			typeof output.ansi === 'string' &&
			typeof output.fetched_at === 'string',
		`ansi length=${typeof output.ansi === 'string' ? output.ansi.length : 0}`
	);

	const listAgain = await call<AgentsResponse>(humanHeaders, 'GET', `${herdrBase}/agents`);
	const sameList =
		listAgain.status === 200 &&
		JSON.stringify(listAgain.data.agents ?? []) === JSON.stringify(agents);
	check('reading agent output does not mutate the agent list', sameList);
}

if (failed) {
	console.error('Herdr test failed.');
	process.exit(1);
}
console.log('All herdr checks passed.');
