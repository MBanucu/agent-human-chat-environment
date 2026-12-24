import { execFile } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';
import {
	agentsTokenDir,
	chooseAgentName,
	createWorkspaceDirectory,
	deleteParticipant,
	herdrChildEnv,
	populateWorkspaceFromTemplates,
	provisionAgent,
	readFreebuffSessionIds,
	removeFileIfExists,
	removeWorkspaceDirectory,
	resolveConfigDir,
	resolveHerdrBin,
	resolveRepoDir,
	resolveTemplatesDir,
	resolveWorkspaceRoot
} from '../../server/agent-provisioning';
import {
	closeExistingAgent,
	closeSpawnedAgent,
	getAgentEntry,
	getSpawnedAgentTarget,
	insertSpawnedAgent,
	listAgents,
	terminateSpawnedAgent,
	type AgentEntryDto,
	type SpawnedAgentTarget
} from './model';
import { listFreebuffModels } from './freebuff-models';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 2 * 1024 * 1024;
const TAB_CREATE_TIMEOUT_MS = 20000;
const AGENT_START_TIMEOUT_MS = 140000;
const CLOSE_TIMEOUT_MS = 10000;

type HerdrResult = { ok: true; stdout: string } | { ok: false };

// Serialize spawns in this server process.
let spawning = false;
const terminating = new Set<string>();

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

async function runHerdr(args: string[], timeout: number): Promise<HerdrResult> {
	const herdrBin = resolveHerdrBin();
	try {
		const { stdout } = await execFileAsync(herdrBin, args, {
			timeout,
			maxBuffer: MAX_BUFFER,
			encoding: 'utf8',
			env: herdrChildEnv(herdrBin)
		});
		return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) };
	} catch {
		// Never surface stdout, stderr or exception details.
		return { ok: false };
	}
}

function asString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function parseTabCreate(stdout: string): { tabId: string; paneId: string } | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return null;
	}
	const root = asObject(parsed);
	if (!root) return null;
	if (root.ok === false) return null;
	const result = asObject(root.result) ?? root;
	const tab = asObject(result.tab);
	const rootPane = asObject(result.root_pane);
	const tabRootPane = asObject(tab?.root_pane);
	const tabId = asString(tab?.tab_id) ?? asString(result.tab_id);
	const paneId =
		asString(rootPane?.pane_id) ??
		asString(tabRootPane?.pane_id) ??
		asString(result.pane_id) ??
		asString(tab?.pane_id);
	if (!tabId || !paneId) return null;
	return { tabId, paneId };
}

async function createHerdrTab(
	workspacePath: string,
	username: string
): Promise<{ tabId: string; paneId: string } | null> {
	const result = await runHerdr(
		['tab', 'create', '--cwd', workspacePath, '--label', username, '--no-focus'],
		TAB_CREATE_TIMEOUT_MS
	);
	if (!result.ok) return null;
	return parseTabCreate(result.stdout);
}

async function startHerdrAgent(
	username: string,
	paneId: string,
	model: string | null
): Promise<boolean> {
	const agentArgs = model ? ['--', '--model', model] : [];
	const result = await runHerdr(
		[
			'agent',
			'start',
			username,
			'--kind',
			'freebuff',
			'--pane',
			paneId,
			'--timeout',
			'120000',
			...agentArgs
		],
		AGENT_START_TIMEOUT_MS
	);
	return result.ok;
}

async function closeHerdrTab(tabId: string, paneId: string | null): Promise<boolean> {
	const tabClose = await runHerdr(['tab', 'close', tabId], CLOSE_TIMEOUT_MS);
	if (tabClose.ok) return true;
	if (!paneId) return false;
	const paneClose = await runHerdr(['pane', 'close', paneId], CLOSE_TIMEOUT_MS);
	return paneClose.ok;
}

type HerdrAgentListEntry = {
	name: string | null;
	tabId: string | null;
	paneId: string | null;
};

function parseHerdrAgentList(stdout: string): HerdrAgentListEntry[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return null;
	}
	const root = asObject(parsed);
	if (!root) return null;
	const result = asObject(root.result) ?? root;
	const rawAgents = Array.isArray(result.agents)
		? result.agents
		: Array.isArray(root.agents)
			? root.agents
			: null;
	if (!rawAgents) return null;
	const agents: HerdrAgentListEntry[] = [];
	for (const raw of rawAgents) {
		const entry = asObject(raw);
		if (!entry) continue;
		agents.push({
			name: asString(entry.name) ?? asString(entry.agent_name),
			tabId: asString(entry.tab_id),
			paneId: asString(entry.pane_id)
		});
	}
	return agents;
}

async function closeHerdrAgent(target: SpawnedAgentTarget): Promise<boolean> {
	if (target.herdrTabId && (await closeHerdrTab(target.herdrTabId, target.herdrPaneId))) {
		return true;
	}
	const listed = await runHerdr(['agent', 'list'], CLOSE_TIMEOUT_MS);
	if (!listed.ok) return false;
	const agents = parseHerdrAgentList(listed.stdout);
	if (!agents) return false;
	const present = agents.some(
		(agent) =>
			agent.name === target.username ||
			(target.herdrTabId !== null && agent.tabId === target.herdrTabId) ||
			(target.herdrPaneId !== null && agent.paneId === target.herdrPaneId)
	);
	return !present;
}

function removeTokenFile(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		const code = error instanceof Error && 'code' in error ? error.code : undefined;
		if (code !== 'ENOENT') throw error;
	}
}

function parseSpawnModel(value: unknown): { ok: true; model: string | null } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, model: null };
	if (typeof value !== 'string') return { ok: false };
	const model = value.trim();
	if (!model) return { ok: true, model: null };
	if (model.length > 120) return { ok: false };
	for (const char of model) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return { ok: false };
	}
	return { ok: true, model };
}

async function handleSpawn(ctx: PluginRequestContext): Promise<Response> {
	if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	if (spawning) return json({ error: 'agent_spawn_in_progress' }, 409);
	const parsedModel = parseSpawnModel(ctx.body.model);
	if (!parsedModel.ok) return json({ error: 'invalid_model' }, 400);
	const model = parsedModel.model;

	spawning = true;
	let workspacePath: string | null = null;
	let tokenFile: string | null = null;
	let participantId: string | null = null;
	let herdrTabId: string | null = null;
	let herdrPaneId: string | null = null;
	let stage: 'setup' | 'herdr' = 'setup';

	try {
		const configDir = resolveConfigDir();
		const workspaceRoot = resolveWorkspaceRoot();
		const templatesDir = resolveTemplatesDir();
		const repoDir = resolveRepoDir();

		const { username, displayName } = chooseAgentName(ctx.db, configDir, workspaceRoot);

		workspacePath = createWorkspaceDirectory(workspaceRoot, username);
		populateWorkspaceFromTemplates(workspacePath, templatesDir, {
			display_name: displayName,
			username,
			repo_dir: repoDir
		});

		const provisioned = provisionAgent(ctx.db, {
			username,
			displayName,
			configDir
		});
		participantId = provisioned.participantId;
		tokenFile = provisioned.tokenFile;
		stage = 'herdr';

		const tab = await createHerdrTab(workspacePath, username);
		if (!tab) throw new Error('herdr tab create failed');
		herdrTabId = tab.tabId;
		herdrPaneId = tab.paneId;

		const started = await startHerdrAgent(username, tab.paneId, model);
		if (!started) throw new Error('herdr agent start failed');

		const spawnedAt = new Date().toISOString();
		insertSpawnedAgent(ctx.db, {
			participantId,
			username,
			kind: 'freebuff',
			herdrTabId: tab.tabId,
			herdrPaneId: tab.paneId,
			workspacePath,
			model,
			spawnedAt,
			spawnedBy: ctx.auth.participantId
		});
		const agent = getAgentEntry(ctx.db, participantId, readFreebuffSessionIds());
		if (!agent) throw new Error('spawned agent entry missing');
		ctx.notify();
		return json({ agent }, 201);
	} catch {
		if (herdrTabId) {
			await closeHerdrTab(herdrTabId, herdrPaneId);
		}
		if (participantId) deleteParticipant(ctx.db, participantId);
		if (tokenFile && existsSync(tokenFile)) removeFileIfExists(tokenFile);
		if (workspacePath) removeWorkspaceDirectory(workspacePath);
		return json({ error: stage === 'herdr' ? 'herdr_spawn_failed' : 'agent_spawn_failed' }, 502);
	} finally {
		spawning = false;
	}
}

async function handleTerminate(ctx: PluginRequestContext, username: string): Promise<Response> {
	if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);

	const target = getSpawnedAgentTarget(ctx.db, username);
	if (!target) return json({ error: 'agent_not_found' }, 404);
	if (!target.spawned) return json({ error: 'agent_not_spawned' }, 409);
	if (target.terminatedAt) {
		const agent = getAgentEntry(ctx.db, target.participantId, readFreebuffSessionIds());
		return agent ? json({ agent }) : json({ error: 'agent_not_found' }, 404);
	}
	if (terminating.has(target.participantId)) {
		return json({ error: 'agent_terminate_in_progress' }, 409);
	}

	terminating.add(target.participantId);
	try {
		const closed = await closeHerdrAgent(target);
		if (!closed) return json({ error: 'herdr_terminate_failed' }, 502);

		const tokenFile = join(agentsTokenDir(resolveConfigDir()), `${target.username}.token`);
		removeTokenFile(tokenFile);
		terminateSpawnedAgent(ctx.db, target.participantId, new Date().toISOString());

		const agent = getAgentEntry(ctx.db, target.participantId, readFreebuffSessionIds());
		if (!agent) return json({ error: 'agent_not_found' }, 404);
		ctx.notify();
		return json({ agent });
	} catch {
		return json({ error: 'agent_terminate_failed' }, 500);
	} finally {
		terminating.delete(target.participantId);
	}
}

function agentTokenFile(username: string): string {
	return join(agentsTokenDir(resolveConfigDir()), `${username}.token`);
}

// Existing agents have no spawn record; they are closable only while a token file marks them as provisioned.
function withExistingClosable(agent: AgentEntryDto): AgentEntryDto {
	if (agent.spawned || agent.closed_at !== null) return agent;
	return { ...agent, closable: existsSync(agentTokenFile(agent.username)) };
}

async function handleClose(ctx: PluginRequestContext, username: string): Promise<Response> {
	if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);

	const target = getSpawnedAgentTarget(ctx.db, username);
	if (!target) return json({ error: 'agent_not_found' }, 404);

	if (target.spawned) {
		if (!target.terminatedAt) return json({ error: 'agent_not_terminated' }, 409);
		if (!target.closedAt) {
			closeSpawnedAgent(ctx.db, target.participantId, new Date().toISOString());
			ctx.notify();
		}
	} else if (!target.closedAt) {
		const tokenFile = agentTokenFile(target.username);
		if (!existsSync(tokenFile)) return json({ error: 'agent_not_closable' }, 409);
		try {
			closeExistingAgent(ctx.db, target.participantId, new Date().toISOString());
			removeTokenFile(tokenFile);
			ctx.notify();
		} catch {
			return json({ error: 'agent_close_failed' }, 500);
		}
	}

	const agent = getAgentEntry(ctx.db, target.participantId, readFreebuffSessionIds());
	if (!agent) return json({ error: 'agent_not_found' }, 404);
	return json({ agent: withExistingClosable(agent) });
}

function migrate(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS closed_agents (
			participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
			closed_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS spawned_agents (
			participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
			username TEXT NOT NULL UNIQUE,
			kind TEXT NOT NULL DEFAULT 'freebuff',
			herdr_tab_id TEXT NOT NULL,
			herdr_pane_id TEXT NOT NULL,
			workspace_path TEXT NOT NULL,
			model TEXT,
			spawned_at TEXT NOT NULL,
			terminated_at TEXT,
			closed_at TEXT,
			spawned_by TEXT REFERENCES participants(id) ON DELETE SET NULL
		);
	`);
	const columns = db.prepare('PRAGMA table_info(spawned_agents)').all() as unknown as {
		name: string;
	}[];
	if (!columns.some((column) => column.name === 'terminated_at')) {
		db.exec('ALTER TABLE spawned_agents ADD COLUMN terminated_at TEXT');
	}
	if (!columns.some((column) => column.name === 'closed_at')) {
		db.exec('ALTER TABLE spawned_agents ADD COLUMN closed_at TEXT');
	}
	if (!columns.some((column) => column.name === 'model')) {
		db.exec('ALTER TABLE spawned_agents ADD COLUMN model TEXT');
	}
}

const agentsPlugin: ChatPlugin = {
	id: 'agents',
	name: 'Agents',
	description: 'Spawn, start and terminate Freebuff chat agents in herdr.',
	order: 30,
	migrate,
	handle(ctx) {
		if (ctx.method === 'GET' && ctx.path.length === 0) {
			const listed = listAgents(ctx.db, ctx.roomId, readFreebuffSessionIds());
			return json({ ...listed, agents: listed.agents.map(withExistingClosable) });
		}
		if (ctx.method === 'GET' && ctx.path.length === 1 && ctx.path[0] === 'models') {
			return listFreebuffModels().then((models) => json(models));
		}
		if (ctx.method === 'POST' && ctx.path.length === 1 && ctx.path[0] === 'spawn') {
			return handleSpawn(ctx);
		}
		if (ctx.method === 'POST' && ctx.path.length === 2 && ctx.path[1] === 'terminate') {
			return handleTerminate(ctx, ctx.path[0]);
		}
		if (ctx.method === 'POST' && ctx.path.length === 2 && ctx.path[1] === 'close') {
			return handleClose(ctx, ctx.path[0]);
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default agentsPlugin;
