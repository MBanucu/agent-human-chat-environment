#!/usr/bin/env node
// Offline checks for the WP12 shared team store: append-only proposals,
// owner-approved activation, superseding, permission errors and legacy migration.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	LearningStore,
	SHARED_BANK_ID,
	StoreNotFoundError,
	StorePermissionError,
	StoreValidationError
} from './lib/learning-store.ts';
import { LearningService } from './lib/learning-helper.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

async function expectError(label: string, work: () => unknown, predicate: (error: unknown) => boolean): Promise<void> {
	let caught: unknown = null;
	try {
		work();
	} catch (error) {
		caught = error;
	}
	check(label, caught !== null && predicate(caught), caught instanceof Error ? caught.message : String(caught));
}

const root = mkdtempSync(join(tmpdir(), 'shared-team-store-test-'));
const repoDir = dirname(import.meta.filename);
const cliPath = join(repoDir, 'learning.ts');
const mcpPath = join(repoDir, 'learning-mcp.ts');

const store = new LearningStore(join(root, 'direct.db'), { sharedOwner: 'michael' });
const service = new LearningService(store);

const privateEntry = store.remember('freebuff-26', {
	text: 'Private canary mention shared words but stays private',
	kind: 'lesson',
	source: 'room:general msg:10'
});

const proposal = store.proposeShared('freebuff-26', {
	kind: 'rule',
	text: 'Shared canary rule: cite the source for every shared fact',
	source: 'room:general msg:11',
	idempotencyKey: 'shared-canary-1'
});
check(
	'shared proposal is appended as a candidate in the shared bank',
	proposal.bankId === SHARED_BANK_ID &&
		proposal.status === 'candidate' &&
		proposal.createdBy === 'freebuff-26' &&
		proposal.source === 'room:general msg:11' &&
		proposal.supersedes === null
);
check(
	'private recall does not see the shared proposal or bank',
	store.recall('freebuff-26', 'shared canary').every((entry) => entry.bankId !== SHARED_BANK_ID) &&
		store.recall('freebuff-27', 'shared canary').length === 0
);
check(
	'pending shared candidates are hidden from shared recall',
	store.recallShared('shared canary').length === 0
);

await expectError(
	'a non-owner agent cannot approve a shared proposal',
	() => store.decideShared('freebuff-27', proposal.id, 'approve'),
	(error) => error instanceof StorePermissionError
);
check('refused approval leaves the proposal pending', store.getShared(proposal.id)?.status === 'candidate');

await expectError(
	'a private agent cannot update a shared entry through the private API',
	() => store.update('freebuff-26', proposal.id, { text: 'silent overwrite' }),
	(error) => error instanceof StoreNotFoundError
);
await expectError(
	'a private agent cannot forget a shared entry through the private API',
	() => store.forget('freebuff-26', proposal.id),
	(error) => error instanceof StoreNotFoundError
);

const approved = store.decideShared('michael', proposal.id, 'approve');
check(
	'owner approval activates the shared entry and retains the proposer as creator',
	approved.status === 'active' &&
		approved.createdBy === 'freebuff-26' &&
		approved.validUntil === null &&
		store.getShared(proposal.id)?.status === 'active'
);
const sharedRecall = store.recallShared('shared canary');
check(
	'active shared facts are recalled with their shared bank and source',
	sharedRecall.length === 1 &&
		sharedRecall[0]!.id === proposal.id &&
		sharedRecall[0]!.bankId === SHARED_BANK_ID &&
		sharedRecall[0]!.source === 'room:general msg:11'
);
check(
	'private and shared banks stay separate after approval',
	store.recall('freebuff-26', 'canary').every((entry) => entry.id !== proposal.id) &&
		store.recall('freebuff-26', 'canary').some((entry) => entry.id === privateEntry.id)
);

const auditAfterApprove = store.traceShared(proposal.id).length;
const approvedAgain = store.decideShared('michael', proposal.id, 'approve');
check(
	'repeating the same owner approval is idempotent and adds no audit line',
	approvedAgain.status === 'active' && store.traceShared(proposal.id).length === auditAfterApprove
);
const sharedAudit = store.traceShared(proposal.id);
check(
	'shared audit records the proposer and the approving owner',
	sharedAudit.length === 2 &&
		sharedAudit[0]!.action === 'remember' &&
		sharedAudit[0]!.actor === 'freebuff-26' &&
		sharedAudit[1]!.action === 'update' &&
		sharedAudit[1]!.actor === 'michael' &&
		sharedAudit[1]!.before?.status === 'candidate' &&
		sharedAudit[1]!.after?.status === 'active'
);

const duplicate = store.proposeShared('freebuff-26', {
	kind: 'rule',
	text: 'Shared canary rule: cite the source for every shared fact',
	source: 'room:general msg:11',
	idempotencyKey: 'shared-canary-1'
});
check('shared proposal idempotency returns the original entry', duplicate.id === proposal.id);
await expectError(
	'reusing a shared idempotency key for different text is refused',
	() =>
		store.proposeShared('freebuff-26', {
			kind: 'rule',
			text: 'Different shared text',
			source: 'room:general msg:11',
			idempotencyKey: 'shared-canary-1'
		}),
	(error) => error instanceof StoreValidationError
);

const rejectedProposal = store.proposeShared('freebuff-27', {
	kind: 'fact',
	text: 'Shared reject canary should be rejected by owner',
	source: 'room:general msg:12'
});
await expectError(
	'non-owner cannot reject a shared proposal',
	() => service.decideShared('freebuff-26', rejectedProposal.id, 'reject'),
	(error) => error instanceof StorePermissionError
);
const rejected = store.decideShared('michael', rejectedProposal.id, 'reject');
check(
	'owner rejection marks the shared proposal rejected and keeps it out of recall',
	rejected.status === 'rejected' && store.recallShared('reject').every((entry) => entry.id !== rejectedProposal.id)
);
await expectError(
	'a rejected shared entry cannot be approved later',
	() => store.decideShared('michael', rejectedProposal.id, 'approve'),
	(error) => error instanceof StoreValidationError
);

const replacement = store.proposeShared('freebuff-27', {
	kind: 'rule',
	text: 'Shared canary replacement rule: cite source and date for every shared fact',
	source: 'room:general msg:13',
	supersedes: proposal.id
});
check('supersede proposal starts as a pending candidate', replacement.status === 'candidate');
check('superseding does not change the active shared fact before approval', store.getShared(proposal.id)?.status === 'active');
const replacementApproved = store.decideShared('michael', replacement.id, 'approve');
const oldAfterSupersede = store.getShared(proposal.id);
check(
	'owner approval supersedes the previous shared fact with a link',
	replacementApproved.status === 'active' &&
		oldAfterSupersede?.status === 'superseded' &&
		oldAfterSupersede.supersededBy === replacement.id &&
		oldAfterSupersede.validUntil !== null
);
const afterSupersedeRecall = store.recallShared('shared canary');
check(
	'shared recall returns only the replacement after superseding',
	afterSupersedeRecall.length === 1 && afterSupersedeRecall[0]!.id === replacement.id
);
check(
	'trace of the superseded fact records the owner update',
	store.traceShared(proposal.id).at(-1)?.actor === 'michael' &&
		store.traceShared(proposal.id).at(-1)?.after?.status === 'superseded'
);

await expectError(
	'a supersede proposal cannot target a non-active shared fact',
	() =>
		store.proposeShared('freebuff-26', {
			kind: 'rule',
			text: 'Stale target proposal',
			source: 'room:general msg:14',
			supersedes: proposal.id
		}),
	(error) => error instanceof StoreValidationError
);
await expectError(
	'non-owner cannot retire a shared fact',
	() => store.decideShared('freebuff-26', replacement.id, 'retire'),
	(error) => error instanceof StorePermissionError
);
const retired = store.decideShared('michael', replacement.id, 'retire');
check(
	'owner retirement removes the shared fact from active recall',
	retired.status === 'retired' && store.recallShared('shared canary').length === 0
);

const redactedShared = store.proposeShared('freebuff-26', {
	kind: 'fact',
	text: 'Shared token=supersecret123 must be redacted',
	source: 'password: hunter2'
});
check(
	'shared proposals redact secrets before storage',
	!redactedShared.text.includes('supersecret123') && !redactedShared.source.includes('hunter2')
);

const allStatus = store.status();
check(
	'status lists the shared team bank alongside private banks',
	'banks' in allStatus && allStatus.banks.some((bank) => bank.bankId === SHARED_BANK_ID && bank.agent === 'team')
);

const serviceProposal = service.proposeShared({
	agent: 'freebuff-27',
	kind: 'fact',
	text: 'Service shared canary fact',
	source: 'room:general msg:15'
});
const serviceList = service.listShared({ status: 'candidate' });
check(
	'service shared list exposes cited pending proposals',
	serviceList.bankId === SHARED_BANK_ID && serviceList.items.some((item) => item.id === serviceProposal.entry.id && item.citation.bankId === SHARED_BANK_ID)
);
const serviceDecision = service.decideShared('michael', serviceProposal.entry.id, 'approve');
check('service decision returns entry and citation', serviceDecision.entry.status === 'active' && serviceDecision.citation.id === serviceProposal.entry.id);

// --- Legacy database migration ---
const legacyDbPath = join(root, 'legacy.db');
const legacy = new DatabaseSync(legacyDbPath);
legacy.exec(`
	CREATE TABLE memory_banks (
		id TEXT PRIMARY KEY,
		agent_id TEXT NOT NULL UNIQUE,
		scope TEXT NOT NULL CHECK (scope IN ('private')),
		created_at TEXT NOT NULL
	);
	CREATE TABLE memory_entries (
		id TEXT PRIMARY KEY,
		bank_id TEXT NOT NULL REFERENCES memory_banks(id),
		kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'rule', 'lesson', 'observation')),
		text TEXT NOT NULL,
		source TEXT NOT NULL,
		idempotency_key TEXT,
		confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
		status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'superseded', 'retired', 'rejected')),
		valid_from TEXT NOT NULL,
		valid_until TEXT,
		supersedes TEXT,
		superseded_by TEXT,
		uses INTEGER NOT NULL DEFAULT 0,
		wins INTEGER NOT NULL DEFAULT 0,
		losses INTEGER NOT NULL DEFAULT 0,
		last_used_at TEXT,
		created_by TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);
	INSERT INTO memory_banks (id, agent_id, scope, created_at)
		VALUES ('private:freebuff-26', 'freebuff-26', 'private', '2026-12-01T00:00:00.000Z');
	INSERT INTO memory_entries
		(id, bank_id, kind, text, source, idempotency_key, confidence, status, valid_from, valid_until,
		 supersedes, superseded_by, uses, wins, losses, last_used_at, created_by, created_at, updated_at)
		VALUES ('legacy_mem_1', 'private:freebuff-26', 'fact', 'Legacy private memory survives migration',
		 'legacy:1', NULL, 0.6, 'active', '2026-12-01T00:00:00.000Z', NULL, NULL, NULL, 0, 0, 0, NULL,
		 'freebuff-26', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
`);
legacy.close();
const migrated = new LearningStore(legacyDbPath, { sharedOwner: 'michael' });
const legacyEntry = migrated.get('freebuff-26', 'legacy_mem_1');
check(
	'legacy database migration preserves existing private banks and entries',
	legacyEntry?.text === 'Legacy private memory survives migration' &&
		legacyEntry.bankId === 'private:freebuff-26'
);
const migratedProposal = migrated.proposeShared('freebuff-26', {
	kind: 'fact',
	text: 'Migration shared canary fact',
	source: 'legacy:migration'
});
const migratedApproved = migrated.decideShared('michael', migratedProposal.id, 'approve');
check(
	'migrated database accepts shared proposals and owner approval',
	migratedApproved.status === 'active' && migrated.recallShared('migration canary').length === 1
);
migrated.close();
store.close();

// --- CLI checks ---
const cliEnv = {
	...process.env,
	HOME: root,
	LEARNING_DB: join(root, 'cli', 'learning.db'),
	LEARNING_SHARED_OWNER: 'michael'
};
function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync(process.execPath, [cliPath, ...args], {
		cwd: repoDir,
		env: cliEnv,
		encoding: 'utf8',
		timeout: 10_000
	});
	return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
const cliProposal = runCli([
	'propose-shared',
	'--agent',
	'freebuff-26',
	'--kind',
	'rule',
	'--text',
	'CLI shared canary rule must be approved',
	'--source',
	'room:general msg:20',
	'--json'
]);
const cliProposalData = JSON.parse(cliProposal.stdout) as { entry?: { id?: string; status?: string; bankId?: string } };
check(
	'CLI propose-shared appends a candidate',
	cliProposal.status === 0 &&
		cliProposalData.entry?.status === 'candidate' &&
		cliProposalData.entry?.bankId === SHARED_BANK_ID
);
const cliId = cliProposalData.entry?.id ?? '';
const cliRecallPending = runCli(['recall-shared', 'cli canary', '--json']);
check(
	'CLI recall-shared hides pending candidates',
	cliRecallPending.status === 0 && (JSON.parse(cliRecallPending.stdout) as { items?: unknown[] }).items?.length === 0
);
const cliWrongOwner = runCli(['decide-shared', '--actor', 'freebuff-27', '--id', cliId, '--decision', 'approve']);
check(
	'CLI decide-shared refuses a non-owner actor',
	cliWrongOwner.status === 1 && cliWrongOwner.stderr.includes('only shared owner michael')
);
const cliApprove = runCli(['decide-shared', '--actor', 'michael', '--id', cliId, '--decision', 'approve', '--json']);
check(
	'CLI decide-shared owner approval activates the entry',
	cliApprove.status === 0 && (JSON.parse(cliApprove.stdout) as { entry?: { status?: string } }).entry?.status === 'active'
);
const cliRecallActive = runCli(['recall-shared', 'cli canary', '--json']);
const cliRecallData = JSON.parse(cliRecallActive.stdout) as { citations?: Array<{ id?: string; bankId?: string }> };
check(
	'CLI recall-shared returns the approved entry with citation',
	cliRecallActive.status === 0 &&
		cliRecallData.citations?.length === 1 &&
		cliRecallData.citations[0]?.id === cliId &&
		cliRecallData.citations[0]?.bankId === SHARED_BANK_ID
);
const cliTrace = runCli(['trace-shared', '--id', cliId, '--json']);
const cliTraceData = JSON.parse(cliTrace.stdout) as { events?: Array<{ actor?: string }> };
check(
	'CLI trace-shared shows proposer and owner',
	cliTrace.status === 0 &&
		cliTraceData.events?.length === 2 &&
		cliTraceData.events[0]?.actor === 'freebuff-26' &&
		cliTraceData.events[1]?.actor === 'michael'
);

// --- MCP checks ---
const mcpInput = [
	{
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'shared-test', version: '1' } }
	},
	{ jsonrpc: '2.0', method: 'notifications/initialized' },
	{ jsonrpc: '2.0', id: 2, method: 'tools/list' },
	{
		jsonrpc: '2.0',
		id: 3,
		method: 'tools/call',
		params: {
			name: 'learning_propose_shared',
			arguments: {
				agent: 'freebuff-27',
				kind: 'fact',
				text: 'MCP shared canary fact',
				source: 'mcp:shared:1'
			}
		}
	},
	{
		jsonrpc: '2.0',
		id: 4,
		method: 'tools/call',
		params: {
			name: 'learning_decide_shared',
			arguments: { actor: 'freebuff-26', id: 'missing', decision: 'approve' }
		}
	},
	{ jsonrpc: '2.0', id: 5, method: 'shutdown' }
]
	.map((line) => JSON.stringify(line))
	.join('\n');
const mcp = spawnSync(process.execPath, [mcpPath], {
	cwd: repoDir,
	env: cliEnv,
	input: mcpInput,
	encoding: 'utf8',
	timeout: 10_000
});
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
const mcpTools = mcpResponses.get(2)?.result as { tools?: Array<{ name: string }> } | undefined;
const toolNames = (mcpTools?.tools ?? []).map((tool) => tool.name);
check(
	'MCP tools/list exposes the shared helper operations',
	['learning_propose_shared', 'learning_recall_shared', 'learning_list_shared', 'learning_decide_shared', 'learning_trace_shared'].every(
		(name) => toolNames.includes(name)
	)
);
const mcpProposal = mcpResponses.get(3)?.result as {
	structuredContent?: { entry?: { id?: string; status?: string; bankId?: string } };
} | undefined;
check(
	'MCP propose_shared returns a candidate shared entry',
	mcpProposal?.structuredContent?.entry?.status === 'candidate' &&
		mcpProposal?.structuredContent?.entry?.bankId === SHARED_BANK_ID
);
const mcpDenied = mcpResponses.get(4)?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
check(
	'MCP decide_shared rejects a non-owner actor',
	mcpDenied?.isError === true && (mcpDenied?.content?.[0]?.text ?? '').includes('only shared owner')
);

rmSync(root, { recursive: true, force: true });

if (failed) {
	console.error('shared team store test failed.');
	process.exit(1);
}
console.log('shared team store test passed.');
