#!/usr/bin/env node
// Offline checks for the WP2 per-agent learning store, CLI helper and MCP helper.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LearningStore, StoreNotFoundError, StoreValidationError } from './lib/learning-store.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'learning-test-'));
const repoDir = dirname(import.meta.filename);
const cliPath = join(repoDir, 'learning.ts');
const mcpPath = join(repoDir, 'learning-mcp.ts');
const home = join(root, 'home');
const hermesMemoryDir = join(home, 'hermes-memory');
const cliDbPath = join(root, 'cli', 'learning.db');
const directDbPath = join(root, 'direct.db');
const secretEnv = 'never_print_this_secret_9f3a';

mkdirSync(hermesMemoryDir, { recursive: true });
const memoryText = '# Hermes core\nOnly Hermes writes this file.\n';
const userText = '# Michael\nLives in Karlsruhe.\n';
writeFileSync(join(hermesMemoryDir, 'MEMORY.md'), memoryText);
writeFileSync(join(hermesMemoryDir, 'USER.md'), userText);
writeFileSync(join(home, '.env'), `API_TOKEN=${secretEnv}\n`);
writeFileSync(join(hermesMemoryDir, '.env'), `MEMORY_SECRET=${secretEnv}\n`);

const env: NodeJS.ProcessEnv = {
	...process.env,
	HOME: home,
	LEARNING_DB: cliDbPath,
	HERMES_HOME: join(root, 'fake-hermes-home'),
	LEARNING_TEST_SECRET: secretEnv
};

function hashCore(): string[] {
	return ['MEMORY.md', 'USER.md'].map((name) =>
		createHash('sha256').update(readFileSync(join(hermesMemoryDir, name))).digest('hex')
	);
}

function runCli(
	args: string[],
	extraEnv: Record<string, string> = {}
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [cliPath, ...args], {
		cwd: repoDir,
		env: { ...env, ...extraEnv },
		encoding: 'utf8',
		timeout: 10_000
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson<T>(text: string, label: string): T {
	try {
		return JSON.parse(text) as T;
	} catch (error) {
		check(`${label} returns valid JSON`, false, error instanceof Error ? error.message : String(error));
		return {} as T;
	}
}

const initialCoreHashes = hashCore();

// --- Direct store API checks ---
const store = new LearningStore(directDbPath);
check('database file is created with owner-only permissions', (statSync(directDbPath).mode & 0o777) === 0o600);

const alpha = store.remember('freebuff-26', {
	text: 'Cobalt meridian check the raw diff before merging',
	kind: 'lesson',
	source: 'room:general msg:100'
});
const beta = store.remember('freebuff-27', {
	text: 'Cobalt meridian only belongs to the other bank',
	kind: 'lesson',
	source: 'room:general msg:101'
});
check('new memory defaults to active confidence 0.6', alpha.status === 'active' && alpha.confidence === 0.6);
check('remember stores its source citation', alpha.source === 'room:general msg:100');

const alphaRecall = store.recall('freebuff-26', 'cobalt');
const betaRecall = store.recall('freebuff-27', 'cobalt');
check(
	'separate agent banks isolate recall',
	alphaRecall.length === 1 &&
		alphaRecall[0]!.id === alpha.id &&
		betaRecall.length === 1 &&
		betaRecall[0]!.id === beta.id
);
check('cross-bank get returns null', store.get('freebuff-27', alpha.id) === null);
const activeEdited = store.update('freebuff-26', alpha.id, { text: 'Cobalt meridian check the raw diff before merging v2' });
check(
	'editing an active entry keeps it active without an end validity',
	activeEdited.status === 'active' && activeEdited.validUntil === null
);
let crossBankError: unknown = null;
try {
	store.update('freebuff-27', alpha.id, { text: 'tamper' });
} catch (error) {
	crossBankError = error;
}
check('cross-bank update throws not-found', crossBankError instanceof StoreNotFoundError);

const redacted = store.remember('freebuff-26', {
	text: `Use token=supersecret123 and Bearer abcdefghijklmnopqrstuvwxyz`,
	kind: 'fact',
	source: 'password: hunter2'
});
check(
	'secrets are redacted before storage',
	!redacted.text.includes('supersecret123') &&
		!redacted.text.includes('abcdefghijklmnopqrstuvwxyz') &&
		redacted.text.includes('[REDACTED]') &&
		!redacted.source.includes('hunter2')
);

const candidate = store.remember('freebuff-26', {
	text: 'Quartz candidate clue awaits review',
	kind: 'fact',
	source: 'room:general msg:200',
	status: 'candidate'
});
check('candidate entries are not recalled as active', store.recall('freebuff-26', 'quartz').length === 0);
const activated = store.update('freebuff-26', candidate.id, { status: 'active' });
check('activating a candidate clears validUntil', activated.status === 'active' && activated.validUntil === null);
check('activated candidate becomes recallable', store.recall('freebuff-26', 'quartz').some((e) => e.id === candidate.id));
const retired = store.update('freebuff-26', candidate.id, { status: 'retired' });
check('retired entry gets validUntil and disappears from recall', retired.validUntil !== null && store.recall('freebuff-26', 'quartz').length === 0);
const forgot = store.forget('freebuff-26', candidate.id);
check('forget soft-retires the entry', forgot.status === 'retired');
const traceRows = store.trace('freebuff-26', candidate.id);
check('audit trace records remember and every update/forget', traceRows.length === 4, `events=${traceRows.length}`);

const idem1 = store.remember('freebuff-26', {
	text: 'Idempotent retry clue',
	kind: 'rule',
	source: 'room:general msg:300',
	idempotencyKey: 'retry-1'
});
const idem2 = store.remember('freebuff-26', {
	text: 'Idempotent retry clue',
	kind: 'rule',
	source: 'room:general msg:300',
	idempotencyKey: 'retry-1'
});
check('idempotency key returns the same memory on retry', idem1.id === idem2.id);
let idemError: unknown = null;
try {
	store.remember('freebuff-26', {
		text: 'Different content with the same key',
		kind: 'rule',
		source: 'room:general msg:300',
		idempotencyKey: 'retry-1'
	});
} catch (error) {
	idemError = error;
}
check('idempotency key rejects conflicting content', idemError instanceof StoreValidationError);
const idemOtherAgent = store.remember('freebuff-27', {
	text: 'Idempotent retry clue',
	kind: 'rule',
	source: 'room:general msg:301',
	idempotencyKey: 'retry-1'
});
check('idempotency keys are scoped per bank', idemOtherAgent.id !== idem1.id);

let invalidAgentError: unknown = null;
try {
	store.list('Not An Agent');
} catch (error) {
	invalidAgentError = error;
}
check('invalid agent names are rejected', invalidAgentError instanceof StoreValidationError);

// --- Recall query hardening checks ---
const recallBank = 'recall-hardening-test';
const lessonConfidence = store.remember(recallBank, {
	text:
		'The learning maintainer stores extracted candidates below confidence 0.7 in the private agent bank as candidate memories and places them in the review queue; only after approval does a candidate become active.',
	kind: 'lesson',
	source: 'pr:#201'
});
const lessonCli = store.remember(recallBank, {
	text:
		'In agent-human-chat-environment CLI scripts, parse value-taking options with args.includes(flag) before take(flag); hasFlag removes only the flag token and leaves the value unreachable.',
	kind: 'lesson',
	source: 'pr:#124'
});
store.remember(recallBank, {
	text: 'Check raw PR diffs before merging and run npm run verify',
	kind: 'lesson',
	source: 'pr:#101'
});
const weakMatch = store.remember(recallBank, {
	text: 'A branch review note',
	kind: 'observation',
	source: 'room:general#1'
});
check(
	'stopword-only query returns no memories',
	store.recall(recallBank, 'what is the and for should we').length === 0 &&
		store.recall(recallBank, 'bitte und der die das ist mit von zu').length === 0
);
check(
	'short terms and stopwords do not create matches',
	store.recall(recallBank, 'it is on the pr to do it').length === 0
);
for (const unrelatedQuery of [
	'What is the weather forecast for Karlsruhe tomorrow?',
	'What is the boiling point of water at 2,000 metres?',
	'How do I resize a PNG before attaching it to a chat message?'
]) {
	const hits = store.recall(recallBank, unrelatedQuery);
	check(
		`unrelated query exposes no memories: ${unrelatedQuery}`,
		hits.length === 0,
		JSON.stringify(hits.map((entry) => entry.id))
	);
}
const confidenceHits = store.recall(
	recallBank,
	'A new extraction has confidence 0.55. Should it go straight into my MEMORY.md core?'
);
check(
	'relevant query still recalls the target memory',
	confidenceHits.length === 1 && confidenceHits[0]!.id === lessonConfidence.id,
	JSON.stringify(confidenceHits.map((entry) => entry.id))
);
const cliHits = store.recall(
	recallBank,
	'Our TypeScript CLI parses a --branch option with hasFlag and then take; the value is missing. What is the bug?'
);
check(
	'a strong multi-term match drops weaker single-term candidates',
	cliHits.length === 1 && cliHits[0]!.id === lessonCli.id && !cliHits.some((entry) => entry.id === weakMatch.id),
	JSON.stringify(cliHits.map((entry) => entry.id))
);
store.close();

// --- CLI helper checks ---
const cliRemember = runCli([
	'remember',
	'--agent',
	'freebuff-26',
	'--kind',
	'lesson',
	'--text',
	'Asteroid protocol requires raw diff review',
	'--source',
	'pr:#114',
	'--json'
]);
check('CLI remember exits zero', cliRemember.status === 0, cliRemember.stderr.trim());
const cliRememberJson = parseJson<{
	agent: string;
	entry: { id: string; text: string };
	citation: { id: string; source: string };
	[key: string]: unknown;
}>(cliRemember.stdout, 'CLI remember');
const cliId = cliRememberJson.entry?.id ?? '';
check(
	'CLI remember returns a citation with id and source',
	cliRememberJson.citation?.id === cliId && cliRememberJson.citation?.source === 'pr:#114'
);
check('CLI remember output does not leak environment secrets', !cliRemember.stdout.includes(secretEnv) && !cliRemember.stderr.includes(secretEnv));

const cliRecallHuman = runCli(['recall', '--agent', 'freebuff-26', 'asteroid protocol']);
check('CLI recall exits zero', cliRecallHuman.status === 0, cliRecallHuman.stderr.trim());
check(
	'CLI recall human output includes citations',
	cliRecallHuman.stdout.includes(`[${cliId}]`) && cliRecallHuman.stdout.includes('source: pr:#114')
);

const cliRecallJson = parseJson<{
	items: Array<{ id: string; citation?: { source?: string } }>;
	citations: Array<{ id: string; source: string }>;
	[key: string]: unknown;
}>(runCli(['recall', '--agent', 'freebuff-26', 'asteroid protocol', '--json']).stdout, 'CLI recall JSON');
check(
	'CLI recall JSON includes item and top-level citations',
	cliRecallJson.items?.some((item) => item.id === cliId && item.citation?.source === 'pr:#114') &&
		cliRecallJson.citations?.some((citation) => citation.id === cliId && citation.source === 'pr:#114')
);

const otherAgentRecall = parseJson<{ items: Array<{ id: string }>; citations: unknown[] }>(
	runCli(['recall', '--agent', 'freebuff-27', 'asteroid protocol', '--json']).stdout,
	'CLI other agent recall'
);
check('CLI recall from another agent bank is empty', otherAgentRecall.items?.length === 0 && otherAgentRecall.citations?.length === 0);

const otherRemember = runCli([
	'remember',
	'--agent',
	'freebuff-27',
	'--kind',
	'fact',
	'--text',
	'Boreal fact only visible to agent 27',
	'--source',
	'room:general msg:400',
	'--json'
]);
check('CLI remember for second agent exits zero', otherRemember.status === 0, otherRemember.stderr.trim());
const otherAgentRecall2 = parseJson<{ items: Array<{ text: string }> }>(
	runCli(['recall', '--agent', 'freebuff-27', 'boreal', '--json']).stdout,
	'CLI 27 recall'
);
const firstAgentRecall2 = parseJson<{ items: Array<{ text: string }> }>(
	runCli(['recall', '--agent', 'freebuff-26', 'boreal', '--json']).stdout,
	'CLI 26 boreal recall'
);
check(
	'CLI writes remain isolated between agent banks',
	otherAgentRecall2.items?.length === 1 && firstAgentRecall2.items?.length === 0
);

const cliReflect = parseJson<{ groups: Array<{ kind: string; items: Array<{ citation?: unknown }> }>; citations: unknown[] }>(
	runCli(['reflect', '--agent', 'freebuff-26', 'asteroid protocol', '--json']).stdout,
	'CLI reflect'
);
check(
	'CLI reflect groups cited memories by kind',
	cliReflect.groups?.length === 1 &&
		cliReflect.groups[0]?.kind === 'lesson' &&
		cliReflect.groups[0]?.items[0]?.citation !== undefined &&
		cliReflect.citations?.length === 1
);

const cliRememberIdem1 = parseJson<{ entry: { id: string } }>(
	runCli([
		'remember',
		'--agent',
		'freebuff-26',
		'--kind',
		'rule',
		'--text',
		'CLI idempotent clue',
		'--source',
		'room:general msg:401',
		'--idempotency-key',
		'cli-retry',
		'--json'
	]).stdout,
	'CLI idempotent remember 1'
);
const cliRememberIdem2 = parseJson<{ entry: { id: string } }>(
	runCli([
		'remember',
		'--agent',
		'freebuff-26',
		'--kind',
		'rule',
		'--text',
		'CLI idempotent clue',
		'--source',
		'room:general msg:401',
		'--idempotency-key',
		'cli-retry',
		'--json'
	]).stdout,
	'CLI idempotent remember 2'
);
check('CLI idempotency key retries return the same id', cliRememberIdem1.entry?.id === cliRememberIdem2.entry?.id);

const cliList = parseJson<{ items: Array<{ id: string }> }>(
	runCli(['list', '--agent', 'freebuff-26', '--json']).stdout,
	'CLI list'
);
check('CLI list returns agent memories', cliList.items?.some((item) => item.id === cliId));

const cliGet = parseJson<{ id: string; citation: { source: string } }>(
	runCli(['get', '--agent', 'freebuff-26', cliId, '--json']).stdout,
	'CLI get'
);
check('CLI get accepts positional id and returns citation', cliGet.id === cliId && cliGet.citation?.source === 'pr:#114');

const cliUpdate = parseJson<{ entry: { status: string }; citation: { id: string; source: string } }>(
	runCli(['update', '--agent', 'freebuff-26', '--id', cliId, '--status', 'candidate', '--json']).stdout,
	'CLI update'
);
check('CLI update changes status and keeps citation', cliUpdate.entry?.status === 'candidate' && cliUpdate.citation?.id === cliId);
const recallAfterCandidate = parseJson<{ items: Array<{ id: string }> }>(
	runCli(['recall', '--agent', 'freebuff-26', 'asteroid protocol', '--json']).stdout,
	'CLI recall after candidate'
);
check('CLI candidate update hides entry from recall', recallAfterCandidate.items?.length === 0);
const cliBackToActive = runCli(['update', '--agent', 'freebuff-26', '--id', cliId, '--status', 'active', '--json']);
check('CLI update back to active exits zero', cliBackToActive.status === 0, cliBackToActive.stderr.trim());
const cliRecallAgain = parseJson<{ items: Array<{ id: string }> }>(
	runCli(['recall', '--agent', 'freebuff-26', 'asteroid protocol', '--json']).stdout,
	'CLI recall again'
);
check('CLI reactivated entry is recallable', cliRecallAgain.items?.some((item) => item.id === cliId));

const cliTrace = parseJson<{ id: string; events: Array<{ action: string }> }>(
	runCli(['trace', '--agent', 'freebuff-26', cliId, '--json']).stdout,
	'CLI trace'
);
check('CLI trace includes remember and update events', cliTrace.events?.length === 3 && cliTrace.events[0]?.action === 'remember');

const cliStatus = parseJson<{ dbPath: string; bankId: string; counts: { total: number } }>(
	runCli(['status', '--agent', 'freebuff-26', '--json']).stdout,
	'CLI status'
);
check(
	'CLI status uses the configured database and reports counts',
	cliStatus.dbPath === cliDbPath && cliStatus.bankId === 'private:freebuff-26' && cliStatus.counts?.total >= 2
);
const cliStatusAll = parseJson<{ banks: Array<{ agent: string }> }>(
	runCli(['status', '--json']).stdout,
	'CLI status all'
);
check(
	'CLI status lists separate banks for both agents',
	cliStatusAll.banks?.some((bank) => bank.agent === 'freebuff-26') &&
		cliStatusAll.banks?.some((bank) => bank.agent === 'freebuff-27')
);

const cliForget = parseJson<{ entry: { status: string }; citation: { id: string } }>(
	runCli(['forget', '--agent', 'freebuff-26', cliId, '--json']).stdout,
	'CLI forget'
);
check('CLI forget retires the entry', cliForget.entry?.status === 'retired' && cliForget.citation?.id === cliId);

const cliRememberSecret = runCli([
	'remember',
	'--agent',
	'freebuff-26',
	'--kind',
	'fact',
	'--text',
	`Secret token=${secretEnv} never store this`,
	'--source',
	'room:general msg:402',
	'--json'
]);
check('CLI write exits zero with secret input', cliRememberSecret.status === 0, cliRememberSecret.stderr.trim());
check('CLI write redacts secret values in output', !cliRememberSecret.stdout.includes(secretEnv) && cliRememberSecret.stdout.includes('[REDACTED]'));

const cliCoreHuman = runCli(['core']);
check('CLI core reads Hermes MEMORY.md and USER.md', cliCoreHuman.status === 0 && cliCoreHuman.stdout.includes('Only Hermes writes this file.') && cliCoreHuman.stdout.includes('Lives in Karlsruhe.'));
check('CLI core labels the read-only view', cliCoreHuman.stdout.includes('read-only'));
const cliCoreJson = parseJson<{ readOnly: boolean; files: Array<{ name: string; content: string; readOnly: boolean }> }>(
	runCli(['core', '--json']).stdout,
	'CLI core JSON'
);
check(
	'CLI core JSON files are marked readOnly',
	cliCoreJson.readOnly === true &&
		cliCoreJson.files?.length === 2 &&
		cliCoreJson.files.every((file) => file.readOnly === true) &&
		cliCoreJson.files.find((file) => file.name === 'MEMORY.md')?.content === memoryText &&
		cliCoreJson.files.find((file) => file.name === 'USER.md')?.content === userText
);
check(
	'CLI core and status outputs never print env or .env secrets',
	!cliCoreHuman.stdout.includes(secretEnv) &&
		!cliCoreJson.files.some((file) => file.content.includes(secretEnv)) &&
		!runCli(['status', '--json']).stdout.includes(secretEnv)
);

const missingText = runCli(['remember', '--agent', 'freebuff-26', '--kind', 'fact', '--source', 'room:general msg:403']);
check('CLI missing required text fails with exit 2', missingText.status === 2 && missingText.stderr.includes('--text'));
const noCommand = runCli([]);
check('CLI with no command fails with exit 2', noCommand.status === 2 && noCommand.stderr.includes('missing command'));
const unknownFlag = runCli(['status', '--bogus', 'value']);
check('CLI unknown flag fails with exit 2', unknownFlag.status === 2 && unknownFlag.stderr.includes('unknown flag'));
const badAgent = runCli(['status', '--agent', 'Bad Agent']);
check('CLI invalid agent fails with exit 1', badAgent.status === 1 && badAgent.stderr.includes('agent must be'));
const missingMemory = runCli(['get', '--agent', 'freebuff-26', '--id', 'mem_missing']);
check('CLI missing memory id fails with exit 1', missingMemory.status === 1 && missingMemory.stderr.includes('memory not found'));

// --- MCP helper checks ---
const mcpLines = [
	JSON.stringify({
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'learning-test', version: '1' } }
	}),
	JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
	JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
	JSON.stringify({
		jsonrpc: '2.0',
		id: 3,
		method: 'tools/call',
		params: {
			name: 'learning_remember',
			arguments: {
				agent: 'mcp-26',
				kind: 'rule',
				text: `MCP secret token=${secretEnv} nebula`,
				source: 'mcp:test'
			}
		}
	}),
	JSON.stringify({
		jsonrpc: '2.0',
		id: 4,
		method: 'tools/call',
		params: { name: 'learning_recall', arguments: { agent: 'mcp-26', query: 'nebula' } }
	}),
	JSON.stringify({
		jsonrpc: '2.0',
		id: 5,
		method: 'tools/call',
		params: { name: 'learning_recall', arguments: { agent: 'mcp-27', query: 'nebula' } }
	}),
	JSON.stringify({
		jsonrpc: '2.0',
		id: 6,
		method: 'tools/call',
		params: { name: 'learning_core', arguments: {} }
	}),
	JSON.stringify({
		jsonrpc: '2.0',
		id: 7,
		method: 'tools/call',
		params: { name: 'learning_unknown', arguments: {} }
	}),
	JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }),
	JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'shutdown' })
].join('\n') + '\n';

const mcp = spawnSync(process.execPath, [mcpPath], {
	cwd: repoDir,
	env,
	input: mcpLines,
	encoding: 'utf8',
	timeout: 10_000
});
check('MCP server exits cleanly after stdin closes', mcp.status === 0, (mcp.stderr ?? '').trim());
check('MCP output never prints env secrets', !(mcp.stdout ?? '').includes(secretEnv) && !(mcp.stderr ?? '').includes(secretEnv));

const mcpResponses = new Map<number, Record<string, unknown>>();
for (const line of (mcp.stdout ?? '').split('\n')) {
	if (!line.trim()) continue;
	try {
		const message = JSON.parse(line) as Record<string, unknown>;
		if (typeof message.id === 'number') mcpResponses.set(message.id, message);
	} catch {
		check('MCP stdout is valid JSON lines', false, line.slice(0, 80));
	}
}
const mcpInit = mcpResponses.get(1)?.result as { protocolVersion?: string; capabilities?: { tools?: unknown } } | undefined;
check(
	'MCP initialize returns tools capability',
	mcpInit?.protocolVersion === '2024-11-05' && mcpInit?.capabilities?.tools !== undefined
);
const mcpTools = mcpResponses.get(2)?.result as { tools?: Array<{ name: string }> } | undefined;
const mcpToolNames = (mcpTools?.tools ?? []).map((tool) => tool.name);
check(
	'MCP tools/list exposes the learning helper operations',
	['learning_remember', 'learning_recall', 'learning_reflect', 'learning_get', 'learning_list', 'learning_update', 'learning_forget', 'learning_trace', 'learning_status', 'learning_core'].every(
		(name) => mcpToolNames.includes(name)
	)
);
const mcpRemember = mcpResponses.get(3)?.result as { structuredContent?: { entry?: { id: string; text: string }; citation?: { id: string; source: string } } } | undefined;
check(
	'MCP remember returns a redacted entry and citation',
	mcpRemember?.structuredContent?.citation?.id === mcpRemember?.structuredContent?.entry?.id &&
		mcpRemember?.structuredContent?.citation?.source === 'mcp:test' &&
		!mcpRemember?.structuredContent?.entry?.text.includes(secretEnv) &&
		(mcpRemember?.structuredContent?.entry?.text.includes('[REDACTED]') ?? false)
);
const mcpRecall = mcpResponses.get(4)?.result as { structuredContent?: { items?: Array<{ id: string; citation?: unknown }>; citations?: unknown[] } } | undefined;
check(
	'MCP recall returns cited memory for the same agent',
	mcpRecall?.structuredContent?.items?.length === 1 &&
		mcpRecall?.structuredContent?.items[0]?.citation !== undefined &&
		mcpRecall?.structuredContent?.citations?.length === 1
);
const mcpOther = mcpResponses.get(5)?.result as { structuredContent?: { items?: unknown[]; citations?: unknown[] } } | undefined;
check('MCP recall for another agent bank is empty', mcpOther?.structuredContent?.items?.length === 0 && mcpOther?.structuredContent?.citations?.length === 0);
const mcpCore = mcpResponses.get(6)?.result as { structuredContent?: { readOnly?: boolean; files?: Array<{ name: string; content: string; readOnly: boolean }> } } | undefined;
check(
	'MCP core returns read-only Hermes memory',
	mcpCore?.structuredContent?.readOnly === true &&
		mcpCore?.structuredContent?.files?.length === 2 &&
		mcpCore?.structuredContent?.files.every((file) => file.readOnly === true) &&
		mcpCore?.structuredContent?.files.find((file) => file.name === 'MEMORY.md')?.content === memoryText
);
const mcpUnknown = mcpResponses.get(7)?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
check(
	'MCP unknown tool returns a tool error',
	mcpUnknown?.isError === true && (mcpUnknown?.content?.[0]?.text ?? '').includes('unknown tool')
);
const mcpPing = mcpResponses.get(8)?.result as Record<string, unknown> | undefined;
check('MCP ping responds with an empty result', mcpPing !== undefined && Object.keys(mcpPing).length === 0);
check('MCP shutdown responds', mcpResponses.has(9));

// --- Hermes core remains untouched ---
const finalCoreHashes = hashCore();
check(
	'Hermes MEMORY.md and USER.md are byte-for-byte unchanged',
	initialCoreHashes.length === finalCoreHashes.length &&
		initialCoreHashes.every((hash, index) => hash === finalCoreHashes[index])
);
check(
	'Hermes core file contents are unchanged',
	readFileSync(join(hermesMemoryDir, 'MEMORY.md'), 'utf8') === memoryText &&
		readFileSync(join(hermesMemoryDir, 'USER.md'), 'utf8') === userText
);

rmSync(root, { recursive: true, force: true });

if (failed) {
	console.error('learning test failed.');
	process.exit(1);
}
console.log('learning test passed.');
