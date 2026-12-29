#!/usr/bin/env node
// Fake herdr executable for scratch agents-plugin tests. It never touches real herdr.
// State, log and optional failure controls live under the scratch config directory.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type FakeTab = { username: string; paneId: string; cwd: string | null; workspaceId: string | null };
type FakeAgent = {
	name: string;
	tabId: string;
	paneId: string;
	cwd: string | null;
	workspaceId?: string | null;
	model?: string | null;
	status?: string;
	turnSeq?: number;
};
type FakeState = {
	nextTab: number;
	nextPane: number;
	tabs: Record<string, FakeTab>;
	agents: FakeAgent[];
};
type FakeControl = {
	failTabClose?: boolean;
	failPaneClose?: boolean;
	hideAgentList?: boolean;
	delayTabCloseMs?: number;
	failPromptAgents?: string[];
	promptStallAgents?: string[];
	agentNotFoundAgents?: string[];
};

const configDir =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR?.trim() ||
	join(homedir(), '.config', 'agent-human-chat-environment');
const stateFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE ?? join(configDir, 'fake-herdr-state.json');
const controlFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL ??
	join(configDir, 'fake-herdr-control.json');
const logFile =
	process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG ?? join(configDir, 'fake-herdr.log');
const sessionFile = process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_SESSION_FILE?.trim();

const args = process.argv.slice(2);

function readState(): FakeState {
	try {
		const parsed: unknown = JSON.parse(readFileSync(stateFile, 'utf8'));
		if (parsed && typeof parsed === 'object') {
			const value = parsed as Partial<FakeState>;
			if (
				typeof value.nextTab === 'number' &&
				typeof value.nextPane === 'number' &&
				value.tabs &&
				typeof value.tabs === 'object' &&
				Array.isArray(value.agents)
			) {
				return value as FakeState;
			}
		}
	} catch {
		// No state yet.
	}
	return { nextTab: 1, nextPane: 1, tabs: {}, agents: [] };
}

function saveState(state: FakeState): void {
	mkdirSync(configDir, { recursive: true, mode: 0o700 });
	writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
}

function readControl(): FakeControl {
	try {
		const parsed: unknown = JSON.parse(readFileSync(controlFile, 'utf8'));
		return parsed && typeof parsed === 'object' ? (parsed as FakeControl) : {};
	} catch {
		return {};
	}
}

function flagValue(name: string): string | null {
	const index = args.indexOf(name);
	if (index === -1) return null;
	const value = args[index + 1];
	return typeof value === 'string' ? value : null;
}

function writeSessionFile(state: FakeState): void {
	if (!sessionFile) return;
	const panes: Record<string, unknown> = {};
	for (const agent of state.agents) {
		panes[agent.paneId] = {
			agent_name: agent.name,
			managed_agent_kind: 'freebuff',
			agent_resume: {
				source: 'freebuff',
				agent: 'freebuff',
				argv: [
					'freebuff',
					'--continue',
					`session-${agent.name}`,
					'--cwd',
					agent.cwd ?? ''
				]
			}
		};
	}
	writeFileSync(
		sessionFile,
		JSON.stringify({ workspaces: [{ tabs: [{ panes }] }] }, null, 2),
		{ mode: 0o600 }
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	mkdirSync(configDir, { recursive: true, mode: 0o700 });
	appendFileSync(logFile, `${args.join(' ')}\n`);
	const state = readState();
	const control = readControl();

	if (args[0] === 'tab' && args[1] === 'create') {
		const tabId = `tab-${state.nextTab}`;
		const paneId = `pane-${state.nextPane}`;
		state.nextTab += 1;
		state.nextPane += 1;
		state.tabs[tabId] = {
			username: flagValue('--label') ?? '',
			paneId,
			cwd: flagValue('--cwd'),
			workspaceId: flagValue('--workspace')
		};
		saveState(state);
		process.stdout.write(
			JSON.stringify({ ok: true, result: { tab: { tab_id: tabId, root_pane: { pane_id: paneId } } } })
		);
		return;
	}

	if (args[0] === 'agent' && args[1] === 'start') {
		const name = args[2] ?? '';
		const paneId = flagValue('--pane') ?? '';
		const tabEntry = Object.entries(state.tabs).find(([, tab]) => tab.paneId === paneId);
		const dash = args.indexOf('--');
		const modelIndex = dash >= 0 ? args.indexOf('--model', dash) : -1;
		const model = modelIndex >= 0 ? args[modelIndex + 1] ?? null : null;
		const agent: FakeAgent = {
			name,
			tabId: tabEntry?.[0] ?? '',
			paneId,
			cwd: tabEntry?.[1].cwd ?? null,
			workspaceId: tabEntry?.[1].workspaceId ?? null,
			model
		};
		state.agents = state.agents.filter((entry) => entry.name !== name);
		state.agents.push(agent);
		saveState(state);
		writeSessionFile(state);
		const projectsDir = process.env.FREEBUFF_PROJECTS_DIR;
		if (projectsDir) {
			const sessionId = new Date().toISOString().replace(/[:.]/g, '-');
			const sessionDir = join(projectsDir, name, 'chats', sessionId);
			mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
			writeFileSync(
				join(sessionDir, 'log.jsonl'),
				`${JSON.stringify({ level: 'INFO', timestamp: new Date().toISOString(), data: { model } })}\n`,
				{ mode: 0o600 }
			);
		}
		process.stdout.write(JSON.stringify({ ok: true }));
		return;
	}

	if (args[0] === 'agent' && args[1] === 'read') {
		const name = args[2] ?? '';
		const agent = state.agents.find((entry) => entry.name === name);
		const model = agent?.model ?? 'Unknown Model';
		process.stdout.write(` ${model} • High · /model to change · Chat: New chat\n`);
		return;
	}

	if (args[0] === 'tab' && args[1] === 'close') {
		if (control.delayTabCloseMs && control.delayTabCloseMs > 0) {
			await sleep(control.delayTabCloseMs);
		}
		if (control.failTabClose) {
			process.stderr.write('HERDR_SECRET_STDERR');
			process.exit(1);
		}
		const tabId = args[2] ?? '';
		delete state.tabs[tabId];
		state.agents = state.agents.filter((agent) => agent.tabId !== tabId);
		saveState(state);
		process.stdout.write(JSON.stringify({ ok: true }));
		return;
	}

	if (args[0] === 'pane' && args[1] === 'close') {
		if (control.failPaneClose) {
			process.stderr.write('HERDR_SECRET_STDERR');
			process.exit(1);
		}
		const paneId = args[2] ?? '';
		for (const [tabId, tab] of Object.entries(state.tabs)) {
			if (tab.paneId === paneId) delete state.tabs[tabId];
		}
		state.agents = state.agents.filter((agent) => agent.paneId !== paneId);
		saveState(state);
		process.stdout.write(JSON.stringify({ ok: true }));
		return;
	}

	if (args[0] === 'agent' && args[1] === 'prompt') {
		const name = args[2] ?? '';
		if (control.failPromptAgents?.includes(name)) {
			process.stderr.write('HERDR_SECRET_STDERR');
			process.exit(1);
		}
		if (control.agentNotFoundAgents?.includes(name)) {
			process.stderr.write(
				JSON.stringify({
					error: { code: 'agent_not_found', message: `agent target ${name} not found` },
					id: 'cli:agent:prompt'
				})
			);
			process.exit(1);
		}
		if (control.promptStallAgents?.includes(name)) {
			process.stderr.write(
				JSON.stringify({
					error: { code: 'agent_prompt_stalled', message: 'agent_prompt_stalled' },
					id: 'cli:agent:prompt'
				})
			);
			process.exit(1);
		}
		const prompted = state.agents.find((entry) => entry.name === name);
		if (prompted) {
			prompted.status = 'working';
			prompted.turnSeq = (prompted.turnSeq ?? 0) + 1;
			saveState(state);
		}
		process.stdout.write(JSON.stringify({ ok: true }));
		return;
	}

	if (args[0] === 'agent' && args[1] === 'list') {
		const agents = control.hideAgentList ? [] : state.agents;
		process.stdout.write(
			JSON.stringify({
				ok: true,
				result: {
					agents: agents.map((agent) => ({
						name: agent.name,
						agent: 'freebuff',
						agent_status: agent.status ?? 'running',
						status: agent.status ?? 'running',
						turn: {
							phase:
								(agent.status ?? 'running') === 'working'
									? 'running'
									: (agent.status ?? 'running') === 'idle'
										? 'ready'
										: 'completed',
							last_seq: agent.turnSeq ?? 0
						},
						tab_id: agent.tabId,
						pane_id: agent.paneId,
						workspace_id: agent.workspaceId ?? null,
						cwd: agent.cwd,
						focused: false
					}))
				}
			})
		);
		return;
	}

	process.stderr.write('HERDR_SECRET_STDERR');
	process.exit(1);
}

void main();
