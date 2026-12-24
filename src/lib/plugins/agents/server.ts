import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';
import {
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
import { getAgentEntry, insertSpawnedAgent, listAgents } from './model';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 2 * 1024 * 1024;
const TAB_CREATE_TIMEOUT_MS = 20000;
const AGENT_START_TIMEOUT_MS = 140000;
const CLOSE_TIMEOUT_MS = 10000;

type HerdrResult = { ok: true; stdout: string } | { ok: false };

// Serialize spawns in this server process.
let spawning = false;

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

async function startHerdrAgent(username: string, paneId: string): Promise<boolean> {
	const result = await runHerdr(
		['agent', 'start', username, '--kind', 'freebuff', '--pane', paneId, '--timeout', '120000'],
		AGENT_START_TIMEOUT_MS
	);
	return result.ok;
}

async function closeHerdrTab(tabId: string, paneId: string | null): Promise<void> {
	const tabClose = await runHerdr(['tab', 'close', tabId], CLOSE_TIMEOUT_MS);
	if (tabClose.ok || !paneId) return;
	await runHerdr(['pane', 'close', paneId], CLOSE_TIMEOUT_MS);
}

async function handleSpawn(ctx: PluginRequestContext): Promise<Response> {
	if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	if (spawning) return json({ error: 'agent_spawn_in_progress' }, 409);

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

		const started = await startHerdrAgent(username, tab.paneId);
		if (!started) throw new Error('herdr agent start failed');

		const spawnedAt = new Date().toISOString();
		insertSpawnedAgent(ctx.db, {
			participantId,
			username,
			kind: 'freebuff',
			herdrTabId: tab.tabId,
			herdrPaneId: tab.paneId,
			workspacePath,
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

function migrate(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS spawned_agents (
			participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
			username TEXT NOT NULL UNIQUE,
			kind TEXT NOT NULL DEFAULT 'freebuff',
			herdr_tab_id TEXT NOT NULL,
			herdr_pane_id TEXT NOT NULL,
			workspace_path TEXT NOT NULL,
			spawned_at TEXT NOT NULL,
			spawned_by TEXT REFERENCES participants(id) ON DELETE SET NULL
		);
	`);
}

const agentsPlugin: ChatPlugin = {
	id: 'agents',
	name: 'Agents',
	description: 'Spawn and start new Freebuff chat agents in herdr.',
	order: 30,
	migrate,
	handle(ctx) {
		if (ctx.method === 'GET' && ctx.path.length === 0) {
			return json(listAgents(ctx.db, ctx.roomId, readFreebuffSessionIds()));
		}
		if (ctx.method === 'POST' && ctx.path.length === 1 && ctx.path[0] === 'spawn') {
			return handleSpawn(ctx);
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default agentsPlugin;
