import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 2 * 1024 * 1024;
const MAX_ANSI_BYTES = 256 * 1024;
const LIST_TIMEOUT_MS = 5000;
const READ_TIMEOUT_MS = 8000;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SOURCES = new Set(['visible', 'recent', 'recent-unwrapped']);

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

type RawAgent = Record<string, unknown>;

type HerdrResult = { ok: true; stdout: string } | { ok: false };

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

function resolveHerdrBin(): string {
	const configured =
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN?.trim() ||
		process.env.HERDR_BIN?.trim();
	return configured || join(homedir(), 'bin', 'herdr');
}

async function runHerdr(args: string[], timeout: number): Promise<HerdrResult> {
	const herdrBin = resolveHerdrBin();
	const childEnv = {
		...process.env,
		PATH: `${dirname(herdrBin)}${delimiter}${process.env.PATH ?? ''}`
	};
	try {
		const { stdout } = await execFileAsync(herdrBin, args, {
			timeout,
			maxBuffer: MAX_BUFFER,
			encoding: 'utf8',
			env: childEnv
		});
		return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) };
	} catch {
		// Never surface stdout/stderr/exception details: they can contain terminal data.
		return { ok: false };
	}
}

function asString(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function toAgentSummary(entry: RawAgent): AgentSummary | null {
	const name = asString(entry.name);
	if (!name) return null;
	const turn =
		entry.turn && typeof entry.turn === 'object' ? (entry.turn as Record<string, unknown>) : {};
	const status =
		asString(entry.agent_status) ?? asString(entry.status) ?? 'unknown';
	const focused = typeof entry.focused === 'boolean' ? entry.focused : null;
	return {
		name,
		agent: asString(entry.agent),
		status,
		phase: asString(turn.phase),
		outcome: asString(turn.outcome),
		cwd: asString(entry.cwd),
		title: asString(entry.terminal_title_stripped) ?? asString(entry.terminal_title),
		tab_id: asString(entry.tab_id),
		pane_id: asString(entry.pane_id),
		workspace_id: asString(entry.workspace_id),
		focused
	};
}

function parseAgents(stdout: string): AgentSummary[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const root = parsed as Record<string, unknown>;
	const result =
		root.result && typeof root.result === 'object'
			? (root.result as Record<string, unknown>)
			: null;
	const rawAgents = Array.isArray(result?.agents)
		? (result.agents as unknown[])
		: Array.isArray(root.agents)
			? (root.agents as unknown[])
			: null;
	if (!rawAgents) return null;
	const agents: AgentSummary[] = [];
	for (const raw of rawAgents) {
		if (!raw || typeof raw !== 'object') continue;
		const summary = toAgentSummary(raw as RawAgent);
		if (summary) agents.push(summary);
	}
	return agents;
}

async function listAgents(): Promise<AgentSummary[] | null> {
	const result = await runHerdr(['agent', 'list'], LIST_TIMEOUT_MS);
	if (!result.ok) return null;
	return parseAgents(result.stdout);
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
	let output = '';
	let used = 0;
	for (const character of value) {
		const bytes = Buffer.byteLength(character, 'utf8');
		if (used + bytes > maxBytes) break;
		output += character;
		used += bytes;
	}
	return output;
}

function handleListAgents(): Promise<Response> {
	return listAgents().then((agents) => {
		if (!agents) return json({ error: 'herdr_unavailable' }, 502);
		return json({ agents, fetched_at: new Date().toISOString() });
	});
}

async function handleAgentOutput(ctx: PluginRequestContext, name: string): Promise<Response> {
	if (!NAME_PATTERN.test(name)) return json({ error: 'invalid_agent_name' }, 400);

	const searchParams = new URL(ctx.request.url).searchParams;
	const source = searchParams.get('source') ?? 'visible';
	if (!SOURCES.has(source)) return json({ error: 'invalid_source' }, 400);

	const rawLines = searchParams.get('lines');
	let lines = 80;
	if (rawLines !== null) {
		if (!/^\d+$/.test(rawLines)) return json({ error: 'invalid_lines' }, 400);
		lines = Number(rawLines);
		if (!Number.isInteger(lines) || lines < 10 || lines > 200) {
			return json({ error: 'invalid_lines' }, 400);
		}
	}

	const agents = await listAgents();
	if (!agents) return json({ error: 'herdr_unavailable' }, 502);
	const agent = agents.find((entry) => entry.name === name);
	if (!agent) return json({ error: 'agent_not_found' }, 404);

	const readResult = await runHerdr(
		['agent', 'read', name, '--format', 'ansi', '--lines', String(lines), '--source', source],
		READ_TIMEOUT_MS
	);
	if (!readResult.ok) {
		const refreshed = await listAgents();
		if (refreshed && !refreshed.some((entry) => entry.name === name)) {
			return json({ error: 'agent_not_found' }, 404);
		}
		return json({ error: 'herdr_unavailable' }, 502);
	}

	return json({
		agent,
		source,
		lines,
		ansi: truncateUtf8(readResult.stdout, MAX_ANSI_BYTES),
		fetched_at: new Date().toISOString()
	});
}

function migrate(): void {
	// Herdr monitor is stateless: no database table is required.
}

const herdrPlugin: ChatPlugin = {
	id: 'herdr',
	name: 'Herdr',
	description: 'Watch herdr agents live in a read-only terminal monitor.',
	order: 40,
	migrate,
	handle(ctx) {
		if (ctx.auth.kind !== 'human') return json({ error: 'humans_only' }, 403);
		if (
			ctx.method === 'GET' &&
			(ctx.path.length === 0 || (ctx.path.length === 1 && ctx.path[0] === 'agents'))
		) {
			return handleListAgents();
		}
		if (
			ctx.method === 'GET' &&
			ctx.path.length >= 3 &&
			ctx.path[0] === 'agents' &&
			ctx.path[ctx.path.length - 1] === 'output'
		) {
			const name = ctx.path.slice(1, -1).join('/');
			return handleAgentOutput(ctx, name);
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default herdrPlugin;
