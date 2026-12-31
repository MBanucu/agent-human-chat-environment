#!/usr/bin/env node
// Hermetic checks for the WP6 context orchestrator and its bridge switch.
// Never touches the live service, DB, herdr, real tokens or real sessions.
import { spawn, type ChildProcess } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './lib/common.ts';
import {
	buildContextForPrompt,
	contextRecallBudgetTokens,
	contextRecallModeFor,
	estimateTokens,
	parseContextRecallMode,
	CONTEXT_HISTORICAL_LABEL,
	type MemoryRecallManifest
} from './lib/context-orchestrator.ts';
import { LearningStore, type MemoryEntry } from './lib/learning-store.ts';
import { episodeIdFor } from './lib/tool-broker.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(scriptDir, 'chat-bridge.ts');
const fakeHerdrPath = join(scriptDir, 'fake-herdr.ts');
const agentName = 'freebuff-1';
const agentToken = 'test-token-freebuff-1';
const query = 'Please check raw PR diffs before merging';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs: number,
	label: string
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(50);
	}
	console.log(`TIMEOUT ${label}`);
	return false;
}

function readManifests(path: string): MemoryRecallManifest[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line) => JSON.parse(line) as MemoryRecallManifest);
}

const unitRoot = mkdtempSync(join(tmpdir(), 'context-orchestrator-'));
try {
	check(
		'mode parsing defaults to off and accepts shadow, active and on',
		parseContextRecallMode(undefined) === 'off' &&
			parseContextRecallMode('off') === 'off' &&
			parseContextRecallMode('shadow') === 'shadow' &&
			parseContextRecallMode('active') === 'active' &&
			parseContextRecallMode('on') === 'active' &&
			parseContextRecallMode('bogus') === 'off'
	);
	const scopedEnv: NodeJS.ProcessEnv = {
		CHAT_BRIDGE_CONTEXT_RECALL: 'shadow',
		CHAT_BRIDGE_CONTEXT_RECALL_AGENTS: 'freebuff-26'
	};
	check(
		'the on/off switch can allowlist one agent',
		contextRecallModeFor('freebuff-26', scopedEnv) === 'shadow' &&
			contextRecallModeFor('freebuff-27', scopedEnv) === 'off' &&
			contextRecallModeFor('freebuff-27', { CHAT_BRIDGE_CONTEXT_RECALL: 'shadow' }) === 'shadow'
	);
	check(
		'budget env parses positive integers and falls back to 1200',
		contextRecallBudgetTokens({ CHAT_BRIDGE_CONTEXT_BUDGET_TOKENS: '75' }) === 75 &&
			contextRecallBudgetTokens({ CHAT_BRIDGE_CONTEXT_BUDGET_TOKENS: 'zero' }) === 1200 &&
			contextRecallBudgetTokens({ CHAT_BRIDGE_CONTEXT_BUDGET_TOKENS: '-4' }) === 1200
	);

	const store = new LearningStore(join(unitRoot, 'learning.db'));
	const manifestLog = join(unitRoot, 'manifests.jsonl');
	const now = Date.parse('2026-12-29T16:00:00.000Z');
	try {
		const matching = store.remember('freebuff-26', {
			kind: 'lesson',
			text: 'Check raw PR diffs before merging',
			source: 'pr:#101',
			confidence: 0.8
		});
		const second = store.remember('freebuff-26', {
			kind: 'rule',
			text: 'Run npm run verify before reporting a PR',
			source: 'room:general#2994',
			confidence: 0.7
		});
		const candidate = store.remember('freebuff-26', {
			kind: 'lesson',
			text: 'Candidate raw PR diffs note',
			source: 'draft',
			confidence: 0.5,
			status: 'candidate'
		});
		const otherAgent = store.remember('freebuff-27', {
			kind: 'lesson',
			text: 'Check raw PR diffs before merging',
			source: 'pr:#999',
			confidence: 0.9
		});

		const off = buildContextForPrompt({
			mode: 'off',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 7,
			query,
			now,
			manifestLog,
			store
		});
		check(
			'off touches neither the prompt nor the manifest log',
			off.block === '' && off.manifest === null && off.manifestError === null && !existsSync(manifestLog)
		);

		const shadow = buildContextForPrompt({
			mode: 'shadow',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 8,
			query,
			now,
			manifestLog,
			store
		});
		const shadowManifest = shadow.manifest;
		check(
			'shadow returns no prompt block but records what would be exposed',
			shadow.block === '' &&
				shadow.manifestError === null &&
				shadowManifest !== null &&
				shadowManifest.mode === 'shadow' &&
				shadowManifest.injected === false &&
				shadowManifest.memoryIds.includes(matching.id) &&
				!shadowManifest.memoryIds.includes(second.id) &&
				!shadowManifest.memoryIds.includes(candidate.id) &&
				!shadowManifest.memoryIds.includes(otherAgent.id) &&
				shadowManifest.citations.every((citation) => citation.id && citation.source) &&
				shadowManifest.items.every(
					(item) => typeof item.rank === 'number' && typeof item.score === 'number' && typeof item.tokens === 'number'
				),
			JSON.stringify(shadowManifest)
		);
		const shadowLines = readManifests(manifestLog);
		check(
			'shadow appends one memory_recalled manifest with the episode id and ids',
			shadowLines.length === 1 &&
				shadowLines[0].type === 'memory_recalled' &&
				shadowLines[0].episodeId === episodeIdFor('freebuff-26', 8) &&
				shadowLines[0].messageId === 8 &&
				shadowLines[0].roomId === 'room-1' &&
				shadowLines[0].memoryIds.includes(matching.id) &&
				typeof shadowLines[0].id === 'string' &&
				typeof shadowLines[0].ts === 'string',
			JSON.stringify(shadowLines)
		);

		const active = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 9,
			query,
			budgetTokens: 120,
			now,
			manifestLog,
			store
		});
		const activeManifest = active.manifest;
		check(
			'active injects a cited historical-context block labelled not instructions',
			active.block.startsWith(CONTEXT_HISTORICAL_LABEL) &&
				active.block.includes(`[${matching.id}]`) &&
				active.block.includes('source: pr:#101') &&
				active.block.includes(matching.text) &&
				!active.block.includes(candidate.id) &&
				!active.block.includes(otherAgent.id),
			active.block
		);
		check(
			'active records injected ids and stays within the token budget',
			activeManifest !== null &&
				activeManifest.mode === 'active' &&
				activeManifest.injected === true &&
				activeManifest.tokenCount === estimateTokens(active.block) &&
				activeManifest.tokenCount <= 120 &&
				active.block.length <= 120 * 4 &&
				activeManifest.memoryIds.includes(matching.id) &&
				readManifests(manifestLog).length === 2,
			JSON.stringify(activeManifest)
		);

		const longEntry = store.remember('freebuff-26', {
			kind: 'lesson',
			text: `walrus ${'x'.repeat(2000)}`,
			source: 'pr:#500',
			confidence: 0.9
		});
		const tight = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 10,
			query: 'walrus',
			budgetTokens: 80,
			now,
			manifestLog: join(unitRoot, 'tight.jsonl'),
			store
		});
		check(
			'a long memory is truncated to the configured budget with its citation intact',
			tight.block.length <= 80 * 4 &&
				estimateTokens(tight.block) <= 80 &&
				tight.manifest?.tokenCount === estimateTokens(tight.block) &&
				tight.manifest?.truncated === true &&
				tight.block.includes(`[${longEntry.id}]`) &&
				tight.block.includes('…'),
			tight.block
		);

		const tiny = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 11,
			query: 'walrus',
			budgetTokens: 10,
			now,
			manifestLog: join(unitRoot, 'tiny.jsonl'),
			store
		});
		check(
			'a budget too small for the header drops every memory instead of overrunning',
			tiny.block === '' &&
				tiny.manifest?.injected === false &&
				tiny.manifest?.memoryIds.length === 0 &&
				tiny.manifest?.tokenCount === 0 &&
				tiny.manifest?.items.every((item) => !item.included),
			JSON.stringify(tiny.manifest)
		);

		const brokenStore = {
			recall(): MemoryEntry[] {
				throw new Error('db down');
			}
		};
		const brokenLog = join(unitRoot, 'broken.jsonl');
		const broken = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 12,
			query: 'walrus',
			now,
			manifestLog: brokenLog,
			store: brokenStore
		});
		check(
			'a recall failure degrades to no injection and records the error',
			broken.block === '' &&
				broken.manifest?.injected === false &&
				broken.manifest?.recallError?.includes('db down') === true &&
				existsSync(brokenLog),
			JSON.stringify(broken.manifest)
		);

		const writeFailed = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-26',
			roomId: 'room-1',
			messageId: 13,
			query: 'walrus',
			now,
			manifestLog: unitRoot,
			store
		});
		check(
			'a manifest write failure suppresses active injection',
			writeFailed.block === '' &&
				writeFailed.manifestError !== null &&
				writeFailed.manifest?.injected === false,
			JSON.stringify({ manifestError: writeFailed.manifestError, manifest: writeFailed.manifest })
		);
		// Shared team memory: only owner-approved active facts may enter the
		// prompt. Michael's real failing query and wording variants must recall
		// the known Freebuff source checkout fact with its citation.
		const sharedManifestLog = join(unitRoot, 'shared.jsonl');
		const sharedFactText =
			'The Freebuff source code checkout is at /data/data/com.termux/files/home/projects/freebuff (commit 352c71c51).';
		const sharedFact = store.proposeShared('hermes', {
			kind: 'fact',
			text: sharedFactText,
			source: 'git -C ~/projects/freebuff rev-parse HEAD',
			confidence: 0.95
		});
		const genericShared = store.proposeShared('hermes', {
			kind: 'fact',
			text: 'Freebuff source code is maintained in a git repository.',
			source: 'test:generic',
			confidence: 0.9
		});
		const candidateShared = store.proposeShared('hermes', {
			kind: 'fact',
			text: 'The candidate zephyrine chessboard fact must never surface.',
			source: 'test:candidate',
			confidence: 0.9
		});
		store.decideShared(store.sharedOwner, sharedFact.id, 'approve');
		store.decideShared(store.sharedOwner, genericShared.id, 'approve');

		const sharedQueries = [
			'where is the Freebuff source code',
			'Freebuff source code path',
			'where is the Freebuff source checkout'
		];
		for (let index = 0; index < sharedQueries.length; index += 1) {
			const queryText = sharedQueries[index];
			const recalled = buildContextForPrompt({
				mode: 'active',
				agent: 'freebuff-28',
				roomId: 'room-shared',
				messageId: 20 + index,
				query: queryText,
				budgetTokens: 200,
				now,
				manifestLog: sharedManifestLog,
				store
			});
			check(
				`active shared fact is recalled for "${queryText}"`,
				recalled.block.includes(`[${sharedFact.id}]`) &&
					recalled.block.includes('(shared, fact, active,') &&
					recalled.block.includes(sharedFactText) &&
					recalled.block.includes('source: git -C ~/projects/freebuff rev-parse HEAD') &&
					!recalled.block.includes(candidateShared.id) &&
					recalled.manifest?.memoryIds.includes(sharedFact.id) === true &&
					recalled.manifest?.items.some(
						(item) => item.id === sharedFact.id && item.scope === 'shared' && item.status === 'active'
					) === true,
				JSON.stringify({ block: recalled.block, manifest: recalled.manifest })
			);
		}

		const pathQuery = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-28',
			roomId: 'room-shared',
			messageId: 30,
			query: 'projects/freebuff',
			budgetTokens: 120,
			now,
			manifestLog: sharedManifestLog,
			store
		});
		check(
			'exact path terms rank the checkout fact first and drop the generic fact',
			pathQuery.manifest?.memoryIds[0] === sharedFact.id &&
				!pathQuery.block.includes(`[${genericShared.id}]`),
			JSON.stringify({ block: pathQuery.block, manifest: pathQuery.manifest })
		);

		const shadowShared = buildContextForPrompt({
			mode: 'shadow',
			agent: 'freebuff-28',
			roomId: 'room-shared',
			messageId: 31,
			query: 'where is the Freebuff source code',
			now,
			manifestLog: sharedManifestLog,
			store
		});
		check(
			'shadow mode records the shared match but injects nothing and says shadow-only',
			shadowShared.block === '' &&
				shadowShared.manifest?.injected === false &&
				shadowShared.manifest?.diagnostics.shadowOnly === true &&
				shadowShared.manifest?.emptyReason === 'shadow_only' &&
				shadowShared.manifest?.memoryIds.includes(sharedFact.id) === true,
			JSON.stringify(shadowShared.manifest)
		);

		const candidateOnly = buildContextForPrompt({
			mode: 'active',
			agent: 'freebuff-28',
			roomId: 'room-shared',
			messageId: 32,
			query: 'zephyrine chessboard',
			now,
			manifestLog: sharedManifestLog,
			store
		});
		check(
			'candidate-only match is not injected and the empty reason is observable',
			candidateOnly.block === '' &&
				candidateOnly.manifest?.emptyReason === 'candidate_only' &&
				(candidateOnly.manifest?.diagnostics.candidateMatches ?? 0) >= 1 &&
				candidateOnly.manifest?.memoryIds.includes(candidateShared.id) === false,
			JSON.stringify(candidateOnly.manifest)
		);
	} finally {
		store.close();
	}
} finally {
	rmSync(unitRoot, { recursive: true, force: true });
}

type StubMessage = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: { id: string; username: string; display_name: string; kind: 'human' | 'agent' };
};

type BridgeRun = {
	prompt: string;
	manifests: MemoryRecallManifest[];
	memoryId: string;
	output: string;
	cleanup: () => void;
};

async function runBridge(mode: 'off' | 'shadow' | 'active'): Promise<BridgeRun> {
	const root = mkdtempSync(join(tmpdir(), `context-bridge-${mode}-`));
	const configDir = join(root, 'config');
	const tokenDir = join(configDir, 'agents');
	const stateFile = join(root, 'bridge-state.json');
	const herdrLog = join(root, 'fake-herdr.log');
	const herdrControl = join(root, 'fake-herdr-control.json');
	const herdrState = join(root, 'fake-herdr-state.json');
	const herdrBin = join(root, 'herdr');
	const workspaceDir = join(root, 'workspace', agentName);
	const projectsDir = join(root, 'projects');
	const dbPath = join(root, 'learning.db');
	mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
	mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
	mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
	writeFileSync(join(tokenDir, `${agentName}.token`), `${agentToken}\n`, { mode: 0o600 });
	writeFileSync(
		herdrBin,
		`#!/bin/sh\nexec "${process.execPath}" "${fakeHerdrPath}" "$@"\n`,
		{ mode: 0o755 }
	);
	chmodSync(herdrBin, 0o755);
	writeFileSync(
		herdrState,
		JSON.stringify({
			nextTab: 2,
			nextPane: 2,
			tabs: { 'tab-1': { username: agentName, paneId: 'pane-1', cwd: workspaceDir } },
			agents: [
				{
					name: agentName,
					tabId: 'tab-1',
					paneId: 'pane-1',
					cwd: workspaceDir,
					status: 'idle'
				}
			]
		}),
		{ mode: 0o600 }
	);
	const seed = new LearningStore(dbPath);
	const memory = seed.remember(agentName, {
		kind: 'lesson',
		text: 'Check raw PR diffs before merging',
		source: 'pr:#101',
		confidence: 0.8
	});
	seed.close();

	const room = {
		id: 'room-context-test',
		slug: 'general',
		name: 'General',
		cleared_at: null as string | null,
		archived_at: null as string | null
	};
	const messages: StubMessage[] = [];
	let nextMessageId = 1;

	function sendJson(response: ServerResponse, status: number, body: unknown): void {
		response.writeHead(status, { 'content-type': 'application/json' });
		response.end(JSON.stringify(body));
	}
	function readBody(request: IncomingMessage): Promise<string> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			request.on('data', (chunk: Buffer) => chunks.push(chunk));
			request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		});
	}
	const server = createServer((request, response) => {
		const auth = request.headers.authorization ?? '';
		const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
		if (token !== agentToken) {
			sendJson(response, 401, { error: 'unauthorized' });
			return;
		}
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		const path = url.pathname;
		if (path === '/api/rooms') {
			sendJson(response, 200, { rooms: [room] });
			return;
		}
		if (path === `/api/rooms/${room.id}/messages` && request.method === 'GET') {
			const after = Number(url.searchParams.get('after') ?? '0');
			sendJson(response, 200, { messages: messages.filter((message) => message.id > after) });
			return;
		}
		if (path === `/api/rooms/${room.id}/lock` && request.method === 'POST') {
			void readBody(request).then(() => sendJson(response, 200, { posted: false, unread: [] }));
			return;
		}
		sendJson(response, 404, { error: 'not_found' });
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('stub server did not bind a port');
	const base = `http://127.0.0.1:${address.port}`;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		AGENT_HUMAN_CHAT_ENVIRONMENT_URL: base,
		AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR: configDir,
		CHAT_BRIDGE_STATE: stateFile,
		CHAT_BRIDGE_POLL_MS: '100',
		CHAT_BRIDGE_SESSION_POLL_MS: '100',
		CHAT_BRIDGE_AUTO_POST: '0',
		CHAT_BRIDGE_PROMPT_SUBMIT_TIMEOUT_MS: '2000',
		CHAT_BRIDGE_CONFIRM_TIMEOUT_MS: '800',
		CHAT_BRIDGE_RETRY_BASE_MS: '100',
		CHAT_BRIDGE_RETRY_MAX_MS: '400',
		CHAT_BRIDGE_RECOVERY_DIR: join(root, 'recovery'),
		HERDR_SOCKET_PATH: join(root, 'herdr.sock'),
		FREEBUFF_PROJECTS_DIR: projectsDir,
		AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT: join(root, 'workspace'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_ARCHIVE_ROOT: join(root, 'archive'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR: join(scriptDir, '..', 'templates', 'agent-workspace'),
		AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR: '/tmp/test-chat-repo',
		HERDR_BIN: herdrBin,
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_LOG: herdrLog,
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_CONTROL: herdrControl,
		AGENT_HUMAN_CHAT_ENVIRONMENT_TEST_HERDR_STATE: herdrState,
		LEARNING_DB: dbPath,
		CHAT_BRIDGE_CONTEXT_RECALL: mode,
		CHAT_BRIDGE_CONTEXT_RECALL_AGENTS: agentName,
		CHAT_BRIDGE_CONTEXT_BUDGET_TOKENS: '120'
	};
	delete env.CHAT_BRIDGE_AGENTS;
	delete env.CHAT_BRIDGE_CONTEXT_MANIFEST_LOG;

	let child: ChildProcess | null = null;
	let stdout = '';
	let stderr = '';
	try {
		child = spawn(process.execPath, [bridgePath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
		child.stdout?.on('data', (chunk: Buffer) => {
			stdout += String(chunk);
		});
		child.stderr?.on('data', (chunk: Buffer) => {
			stderr += String(chunk);
		});
		await waitFor(() => stdout.includes('bridge started'), 10000, `${mode} bridge startup`);
		messages.push({
			id: nextMessageId,
			room_id: room.id,
			body: query,
			created_at: new Date().toISOString(),
			author: {
				id: 'human-1',
				username: 'michael',
				display_name: 'Michael',
				kind: 'human'
			}
		});
		nextMessageId += 1;
		const prompted = await waitFor(
			() => existsSync(herdrLog) && readFileSync(herdrLog, 'utf8').includes(`agent prompt ${agentName} `),
			8000,
			`${mode} bridge prompt`
		);
		if (!prompted) {
			throw new Error(`bridge did not prompt in ${mode} mode: ${stdout}\n${stderr}`);
		}
		const raw = readFileSync(herdrLog, 'utf8');
		const prefix = `agent prompt ${agentName} `;
		const start = raw.indexOf(prefix);
		const tail = raw.slice(start + prefix.length);
		const marker = 'single owner.';
		const end = tail.indexOf(marker);
		const prompt = end >= 0 ? tail.slice(0, end + marker.length) : tail;
		await sleep(100);
		return {
			prompt,
			manifests: readManifests(join(root, 'context-manifests.jsonl')),
			memoryId: memory.id,
			output: `${stdout}\n${stderr}`,
			cleanup: () => rmSync(root, { recursive: true, force: true })
		};
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	} finally {
		if (child) {
			if (child.exitCode === null) {
				child.kill('SIGTERM');
				await Promise.race([
					new Promise<void>((resolve) => child?.once('exit', () => resolve())),
					sleep(2000)
				]);
				if (child.exitCode === null) child.kill('SIGKILL');
			}
		}
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

const offRun = await runBridge('off');
const shadowRun = await runBridge('shadow');
const activeRun = await runBridge('active');
try {
	check(
		'off leaves the prompt unchanged and writes no manifest',
		offRun.prompt.includes(`#1 / @michael\n---\n\n${query}`) &&
			!offRun.prompt.includes(CONTEXT_HISTORICAL_LABEL) &&
			offRun.manifests.length === 0,
		JSON.stringify({ prompt: offRun.prompt.slice(0, 400), manifests: offRun.manifests })
	);
	check(
		'shadow keeps the prompt byte-for-byte identical to off and records ids',
		shadowRun.prompt === offRun.prompt &&
			shadowRun.manifests.length === 1 &&
			shadowRun.manifests[0].mode === 'shadow' &&
			shadowRun.manifests[0].injected === false &&
			shadowRun.manifests[0].memoryIds.includes(shadowRun.memoryId) &&
			shadowRun.manifests[0].episodeId === episodeIdFor(agentName, 1),
		JSON.stringify({ manifests: shadowRun.manifests })
	);
	const labelAt = activeRun.prompt.indexOf(CONTEXT_HISTORICAL_LABEL);
	const footerAt = activeRun.prompt.indexOf('\n\n[bridge]');
	const segment = labelAt >= 0 && footerAt > labelAt ? activeRun.prompt.slice(labelAt, footerAt) : '';
	const activeManifest = activeRun.manifests[0];
	check(
		'active injects the cited block into the real bridge prompt within the budget',
		labelAt >= 0 &&
			footerAt > labelAt &&
			segment.includes(`[${activeRun.memoryId}]`) &&
			segment.includes('source: pr:#101') &&
			estimateTokens(segment) <= 120 &&
			segment.length <= 120 * 4 &&
			activeRun.manifests.length === 1 &&
			activeManifest?.mode === 'active' &&
			activeManifest.injected === true &&
			activeManifest.tokenCount === estimateTokens(segment) &&
			activeManifest.memoryIds.includes(activeRun.memoryId),
		JSON.stringify({ segment, manifests: activeRun.manifests, output: activeRun.output.slice(-800) })
	);
} finally {
	offRun.cleanup();
	shadowRun.cleanup();
	activeRun.cleanup();
}

if (failed) {
	console.error('Context orchestrator check failed.');
	process.exit(1);
}
console.log('All context orchestrator checks passed.');
