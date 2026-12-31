#!/usr/bin/env node
// Hermetic checks for WP9 maintainer jobs: extraction, consolidation,
// promotion, retirement, audit lines, rollback and idempotent second runs.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LearningStore } from './lib/learning-store.ts';
import { MaintenanceStore } from './lib/learning-maintenance.ts';
import { decideReviewItem } from './lib/learning-review.ts';
import { rollbackMaintainerAudit, runMaintainer } from './lib/learning-maintainer.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'maintainer-test-'));
const dbPath = join(root, 'learning.db');
const episodePath = join(root, 'episodes.jsonl');
const workspacesDir = join(root, 'workspaces');
const repoDir = dirname(import.meta.filename);
const cliPath = join(repoDir, 'learning-maintainer.ts');
const nowMs = Date.parse('2026-12-29T16:00:00.000Z');

const fixtureLines = [
	{
		id: 'ep-freebuff-26-m1',
		agent: 'freebuff-26',
		memoryCandidates: [
			{
				kind: 'lesson',
				text: 'Check raw PR diffs before merging',
				source: 'pr:#101',
				confidence: 0.9
			},
			{
				kind: 'fact',
				text: 'Maybe prefers tabs over spaces',
				source: 'room:#general:message:1',
				confidence: 0.4
			}
		]
	},
	{
		id: 'ep-freebuff-27-m2',
		agent: 'freebuff-27',
		memoryCandidates: [
			{
				kind: 'lesson',
				text: 'Run the focused test before full verify',
				source: 'pr:#118',
				confidence: 0.85
			}
		]
	},
	{ id: 'ep-freebuff-26-m3', agent: 'freebuff-26', memoryCandidates: [] }
];
writeFileSync(episodePath, fixtureLines.map((line) => JSON.stringify(line)).join('\n') + '\n');

const store = new LearningStore(dbPath);
const maintenance = new MaintenanceStore(store.dbPath);

try {
	const first = runMaintainer({
		store,
		maintenance,
		episodeLogPath: episodePath,
		workspacesDir,
		nowMs,
		runId: 'run-1'
	});
	const first26 = first.banks.find((bank) => bank.agent === 'freebuff-26');
	const first27 = first.banks.find((bank) => bank.agent === 'freebuff-27');
	check(
		'extract creates an active memory from a high-confidence episode candidate',
		first26?.extracted.activeCreated === 1 &&
			store.list('freebuff-26', { status: 'active' }).some((e) => e.text === 'Check raw PR diffs before merging')
	);
	check('extract creates the other agent bank independently', first27?.extracted.activeCreated === 1);
	check('extract queues a low-confidence candidate', first26?.extracted.candidatesQueued === 1);
	const queueAfterFirst = maintenance.listReviewQueue({ agent: 'freebuff-26' });
	const lowItem = queueAfterFirst.find((item) => item.text === 'Maybe prefers tabs over spaces');
	check(
		'low-confidence extraction lands in the review queue, not active memory',
		queueAfterFirst.length === 1 &&
			lowItem?.status === 'pending' &&
			lowItem.confidence === 0.4 &&
			store.list('freebuff-26', { status: 'active' }).every((e) => e.text !== lowItem.text) &&
			store.list('freebuff-26', { status: 'candidate' }).some((e) => e.id === lowItem.entryId)
	);
	check(
		'low-confidence extraction is not written to MEMORY.md',
		!existsSync(join(workspacesDir, 'freebuff-26', 'MEMORY.md'))
	);
	const auditAfterFirst = maintenance.listAudit({ limit: 100 });
	check(
		'every extraction change writes an audit line',
		auditAfterFirst.length === 3 &&
			auditAfterFirst.every((row) => row.action === 'extract' && row.entryId !== null)
	);
	const lowAudit = auditAfterFirst.find((row) => row.entryId === lowItem?.entryId);
	check('low-confidence audit line links the review queue item', lowAudit?.reviewId === lowItem?.id);

	const second = runMaintainer({
		store,
		maintenance,
		episodeLogPath: episodePath,
		workspacesDir,
		nowMs,
		runId: 'run-2'
	});
	const second26 = second.banks.find((bank) => bank.agent === 'freebuff-26');
	check(
		'a second run immediately after does nothing',
		second26?.extracted.activeCreated === 0 &&
			second26.extracted.candidatesQueued === 0 &&
			second26.consolidated.superseded === 0 &&
			second26.promoted.promoted === 0 &&
			second26.retired.retired === 0 &&
			maintenance.listAudit({ limit: 100 }).length === auditAfterFirst.length
	);

	// A newly appended episode is picked up after the checkpoint.
	writeFileSync(
		episodePath,
		readFileSync(episodePath, 'utf8') +
			JSON.stringify({
				id: 'ep-freebuff-26-m4',
				agent: 'freebuff-26',
				memoryCandidates: [
					{ kind: 'rule', text: 'Verify merge commits match the reviewed head', source: 'pr:#120', confidence: 0.8 }
				]
			}) +
			'\n'
	);
	const appended = runMaintainer({
		store,
		maintenance,
		episodeLogPath: episodePath,
		workspacesDir,
		nowMs,
		runId: 'run-3'
	});
	check(
		'extract resumes from its checkpoint after new episodes',
		appended.banks.find((bank) => bank.agent === 'freebuff-26')?.extracted.activeCreated === 1
	);

	// Legacy shadow episodes without an explicit id are recognized by their
	// transcript message id, so a new agent replaying from checkpoint zero does
	// not fail the scheduled run on old lines.
	const legacyEpisodePath = join(root, 'legacy-episodes.jsonl');
	writeFileSync(
		legacyEpisodePath,
		[
			JSON.stringify({
				ts: '2026-12-29T13:30:15.807Z',
				shadow: true,
				agent: 'freebuff-28',
				roomId: 'room_test',
				roomSlug: 'general',
				promptMessageId: 1,
				replyMessageId: 2,
				transcriptMessageId: 'ai-legacy-1',
				sessionDir: null,
				result: 'unknown',
				memoryIdsUsed: []
			}),
			JSON.stringify({
				id: 'ep-freebuff-28-legacy',
				agent: 'freebuff-28',
				memoryCandidates: [
					{ kind: 'fact', text: 'Legacy episode lines stay readable', source: 'test', confidence: 0.9 }
				]
			})
		].join('\n') + '\n'
	);
	const legacyRun = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-28'],
		jobs: ['extract'],
		episodeLogPath: legacyEpisodePath,
		workspacesDir,
		nowMs,
		runId: 'run-legacy'
	});
	const legacyBank = legacyRun.banks.find((bank) => bank.agent === 'freebuff-28');
	check(
		'legacy episodes without id do not fail extraction for a newly discovered agent',
		legacyBank?.errors.length === 0 &&
			legacyBank.extracted.activeCreated === 1 &&
			store.list('freebuff-28', { status: 'active' }).some((e) => e.text === 'Legacy episode lines stay readable'),
		legacyBank?.errors.join('; ')
	);

	// Automatic MEMORY-line extraction must never become active before an owner
	// approves the queued candidate, even when the model supplied high confidence.
	const autoEpisodePath = join(root, 'auto-extraction-episodes.jsonl');
	writeFileSync(
		autoEpisodePath,
		JSON.stringify({
			id: 'ep-freebuff-30-m1',
			agent: 'freebuff-30',
			memoryCandidates: [
				{
					kind: 'fact',
					text: 'The verified checkout is at a concrete path',
					source: 'agent-reported:file',
					confidence: 0.99,
					requiresApproval: true
				},
				{
					kind: 'fact',
					text: 'x'.repeat(501),
					source: 'agent-reported:too-long',
					confidence: 0.9,
					requiresApproval: true
				}
			]
		}) + '\n'
	);
	const autoRun = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-30'],
		jobs: ['extract'],
		episodeLogPath: autoEpisodePath,
		workspacesDir,
		nowMs,
		runId: 'run-auto-extract'
	});
	const autoEntry = store.list('freebuff-30', { status: 'candidate' })[0];
	const autoQueue = maintenance.listReviewQueue({ agent: 'freebuff-30', status: 'pending' });
	check(
		'auto-extracted MEMORY proposal stays a non-recallable candidate in the review queue',
		autoRun.banks[0]?.extracted.activeCreated === 0 &&
			autoRun.banks[0]?.extracted.candidatesQueued === 1 &&
			autoRun.banks[0]?.extracted.invalid === 1 &&
			store.list('freebuff-30', { status: 'active' }).length === 0 &&
			autoEntry?.text === 'The verified checkout is at a concrete path' &&
			autoEntry.source === 'episode:ep-freebuff-30-m1; agent-cited-source: agent-reported:file' &&
			autoQueue.length === 1 &&
			autoQueue[0]?.entryId === autoEntry?.id
	);
	const autoAudit = maintenance.listAudit({ limit: 200 }).find((row) => row.entryId === autoEntry?.id);
	check(
		'auto-extraction audit carries episode provenance and approval requirement',
		autoAudit?.action === 'extract' &&
			autoAudit.reviewId === autoQueue[0]?.id &&
			autoAudit.evidence?.episodeId === 'ep-freebuff-30-m1' &&
			autoAudit.evidence?.requiresApproval === true
	);
	if (autoQueue[0]) {
		const approved = decideReviewItem({
			store,
			maintenance,
			reviewId: autoQueue[0].id,
			decision: 'approved',
			actor: 'michael',
			nowMs
		});
		check(
			'owner approval activates the queued auto-extracted candidate',
			approved.entry.status === 'active' &&
				store.list('freebuff-30', { status: 'active' }).some((entry) => entry.id === approved.entry.id)
		);
	}

	// Consolidation merges exact normalized duplicates and is idempotent.
	const high = store.list('freebuff-26', { status: 'active' }).find((e) => e.text === 'Check raw PR diffs before merging');
	const duplicate = store.remember('freebuff-26', {
		kind: 'lesson',
		text: '  check RAW pr diffs before   merging ',
		source: 'pr:#999',
		confidence: 0.7,
		status: 'active'
	});
	const beforeConsolidate = maintenance.listAudit({ limit: 100 }).length;
	const consolidateRun = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-26'],
		jobs: ['consolidate'],
		nowMs,
		runId: 'run-4'
	});
	const duplicateAfter = store.get('freebuff-26', duplicate.id);
	check(
		'consolidate supersedes the duplicate and links the canonical entry',
		consolidateRun.banks[0]?.consolidated.superseded === 1 &&
			duplicateAfter?.status === 'superseded' &&
			duplicateAfter.supersededBy === high?.id
	);
	const consolidateAudit = maintenance.listAudit({ limit: 100 }).find((row) => row.action === 'consolidate');
	check(
		'consolidation writes one audit line with before and after',
		consolidateAudit !== undefined &&
			consolidateAudit.before?.status === 'active' &&
			consolidateAudit.after?.status === 'superseded' &&
			maintenance.listAudit({ limit: 100 }).length === beforeConsolidate + 1
	);
	const consolidateAgain = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-26'],
		jobs: ['consolidate'],
		nowMs,
		runId: 'run-5'
	});
	check(
		'consolidate does nothing on the second run',
		consolidateAgain.banks[0]?.consolidated.superseded === 0 &&
			maintenance.listAudit({ limit: 100 }).length === beforeConsolidate + 1
	);
	if (consolidateAudit) {
		rollbackMaintainerAudit({ store, maintenance, auditId: consolidateAudit.id, nowMs, actor: 'test' });
		const restored = store.get('freebuff-26', duplicate.id);
		check(
			'rollback restores the previous superseded entry state',
			restored?.status === 'active' &&
				restored.supersededBy === null &&
				maintenance.getAudit(consolidateAudit.id).rolledBackAt !== null
		);
	}

	// Retirement uses the WP5 30-day unused rule.
	const old = store.remember('freebuff-26', {
		kind: 'fact',
		text: 'Old stale fact for retirement',
		source: 'episode:old',
		confidence: 0.6,
		status: 'active'
	});
	const sqlite = new DatabaseSync(dbPath);
	sqlite.exec('PRAGMA busy_timeout = 5000');
	sqlite
		.prepare('UPDATE memory_entries SET created_at = ?, updated_at = ? WHERE id = ?')
		.run('2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', old.id);
	sqlite.close();
	const beforeRetire = maintenance.listAudit({ limit: 100 }).length;
	const retireRun = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-26'],
		jobs: ['retire'],
		nowMs,
		runId: 'run-6'
	});
	const retiredAudit = maintenance.listAudit({ limit: 100 }).find((row) => row.action === 'retire' && row.entryId === old.id);
	check(
		'retire marks a stale unused active memory retired with an audit line',
		retireRun.banks[0]?.retired.retired === 1 &&
			store.get('freebuff-26', old.id)?.status === 'retired' &&
			retiredAudit !== undefined &&
			maintenance.listAudit({ limit: 100 }).length === beforeRetire + 1
	);
	const retireAgain = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-26'],
		jobs: ['retire'],
		nowMs,
		runId: 'run-7'
	});
	check('retire is idempotent on the second run', retireAgain.banks[0]?.retired.retired === 0);
	if (retiredAudit) {
		rollbackMaintainerAudit({ store, maintenance, auditId: retiredAudit.id, nowMs, actor: 'test' });
		check(
			'rollback restores a retired memory to active',
			store.get('freebuff-26', old.id)?.status === 'active' &&
				store.get('freebuff-26', old.id)?.validUntil === null
		);
	}

	// Promotion uses the WP5 rule: two wins, no losses, confidence >= 0.8.
	if (high) {
		store.applySignal('freebuff-26', high.id, 'win', { actor: 'test', nowMs });
		store.applySignal('freebuff-26', high.id, 'win', { actor: 'test', nowMs });
		const promotedEntry = store.get('freebuff-26', high.id);
		check('two wins raise confidence to the promotion threshold', promotedEntry?.wins === 2 && promotedEntry.confidence >= 0.8);
		const beforePromote = maintenance.listAudit({ limit: 100 }).length;
		const promoteRun = runMaintainer({
			store,
			maintenance,
			agents: ['freebuff-26'],
			jobs: ['promote'],
			workspacesDir,
			nowMs,
			runId: 'run-8'
		});
		const corePath = join(workspacesDir, 'freebuff-26', 'MEMORY.md');
		const core = existsSync(corePath) ? readFileSync(corePath, 'utf8') : '';
		const promoteAudit = maintenance.listAudit({ limit: 100 }).find((row) => row.action === 'promote');
		check(
			'promote writes an eligible entry to the curated MEMORY.md core',
			promoteRun.banks[0]?.promoted.promoted === 1 &&
				core.includes(`[mem:${high.id}]`) &&
				core.includes('Check raw PR diffs before merging') &&
				core.includes('source: pr:#101') &&
				statSync(corePath).mode % 0o1000 === 0o600
		);
		check(
			'promote audit line records the file change',
			promoteAudit?.filePath === corePath &&
				promoteAudit.fileBefore === null &&
				promoteAudit.fileAfter === core &&
				maintenance.listAudit({ limit: 100 }).length === beforePromote + 1
		);
		check(
			'a low-confidence candidate is not promoted into MEMORY.md',
			!core.includes('Maybe prefers tabs over spaces') &&
				!core.includes(lowItem?.entryId ?? '__missing__')
		);
		const promoteAgain = runMaintainer({
			store,
			maintenance,
			agents: ['freebuff-26'],
			jobs: ['promote'],
			workspacesDir,
			nowMs,
			runId: 'run-9'
		});
		check(
			'promote is idempotent and does not duplicate or re-audit an existing core line',
			promoteAgain.banks[0]?.promoted.promoted === 0 &&
				promoteAgain.banks[0]?.promoted.alreadyPresent === 1 &&
				maintenance.listAudit({ limit: 100 }).length === beforePromote + 1
		);
		if (promoteAudit) {
			rollbackMaintainerAudit({ store, maintenance, auditId: promoteAudit.id, nowMs, actor: 'test' });
			check(
				'rollback of a promotion restores the previous core file state',
				!existsSync(corePath) && maintenance.getAudit(promoteAudit.id).rolledBackAt !== null
			);
		}
	}

	// A bank lock makes another run skip the bank without touching it.
	const lockOwner = 'other-maintainer';
	check('bank lock can be claimed', maintenance.claimLock('private:freebuff-26', lockOwner, nowMs, 60_000));
	const lockedAuditCount = maintenance.listAudit({ limit: 100 }).length;
	const locked = runMaintainer({
		store,
		maintenance,
		agents: ['freebuff-26'],
		jobs: ['consolidate', 'retire'],
		workspacesDir,
		nowMs,
		runId: 'run-10'
	});
	check(
		'a locked bank is skipped and unchanged',
		locked.banks[0]?.skippedLocked === true &&
			maintenance.listAudit({ limit: 100 }).length === lockedAuditCount
	);
	maintenance.releaseLock('private:freebuff-26', lockOwner);

	// CLI smoke on a fresh database.
	const cliRoot = join(root, 'cli');
	const cliDb = join(cliRoot, 'learning.db');
	const cliEpisodes = join(cliRoot, 'episodes.jsonl');
	const cliWorkspaces = join(cliRoot, 'workspaces');
	mkdirSync(cliRoot, { recursive: true });
	writeFileSync(
		cliEpisodes,
		JSON.stringify({
			id: 'ep-cli-1',
			agent: 'freebuff-26',
			memoryCandidates: [
				{ kind: 'lesson', text: 'CLI high confidence lesson', source: 'pr:#120', confidence: 0.9 },
				{ kind: 'fact', text: 'CLI low confidence fact', source: 'room:#general:message:2', confidence: 0.3 }
			]
		}) +
			'\n'
	);
	const env = {
		...process.env,
		HOME: root,
		LEARNING_DB: cliDb,
		LEARNING_EPISODES: cliEpisodes,
		LEARNING_WORKSPACES_DIR: cliWorkspaces
	};
	const cliRun = spawnSync(
		process.execPath,
		[cliPath, 'run', '--json', '--now', '2026-12-29T16:00:00.000Z'],
		{ cwd: repoDir, env, encoding: 'utf8', timeout: 15_000 }
	);
	let cliSummary: { banks?: Array<{ agent: string; extracted: { activeCreated: number; candidatesQueued: number } }> } = {};
	try {
		cliSummary = JSON.parse(cliRun.stdout) as typeof cliSummary;
	} catch {
		// checked below
	}
	check(
		'CLI run returns JSON with extraction counts',
		cliRun.status === 0 &&
			cliSummary.banks?.[0]?.agent === 'freebuff-26' &&
			cliSummary.banks[0].extracted.activeCreated === 1 &&
			cliSummary.banks[0].extracted.candidatesQueued === 1
	);
	const cliQueue = spawnSync(process.execPath, [cliPath, 'queue', '--json', '--status', 'pending'], {
		cwd: repoDir,
		env,
		encoding: 'utf8',
		timeout: 15_000
	});
	let cliQueueItems: Array<{ text: string; status: string }> = [];
	try {
		cliQueueItems = JSON.parse(cliQueue.stdout) as typeof cliQueueItems;
	} catch {
		// checked below
	}
	check(
		'CLI queue lists the pending low-confidence item',
		cliQueue.status === 0 && cliQueueItems.length === 1 && cliQueueItems[0]?.text === 'CLI low confidence fact'
	);
	const cliAudit = spawnSync(process.execPath, [cliPath, 'audit', '--json'], {
		cwd: repoDir,
		env,
		encoding: 'utf8',
		timeout: 15_000
	});
	let cliAuditRows: Array<{ id: number; action: string }> = [];
	try {
		cliAuditRows = JSON.parse(cliAudit.stdout) as typeof cliAuditRows;
	} catch {
		// checked below
	}
	check(
		'CLI audit lists extraction audit lines',
		cliAudit.status === 0 && cliAuditRows.length === 2 && cliAuditRows.every((row) => row.action === 'extract')
	);
	const cliRollback = spawnSync(process.execPath, [cliPath, 'rollback', '--audit-id', String(cliAuditRows[0]?.id), '--json'], {
		cwd: repoDir,
		env,
		encoding: 'utf8',
		timeout: 15_000
	});
	let cliRollbackRow: { action?: string } = {};
	try {
		cliRollbackRow = JSON.parse(cliRollback.stdout) as typeof cliRollbackRow;
	} catch {
		// checked below
	}
	check('CLI rollback returns a rollback audit row', cliRollback.status === 0 && cliRollbackRow.action === 'rollback');
	const cliBad = spawnSync(process.execPath, [cliPath, 'rollback'], {
		cwd: repoDir,
		env,
		encoding: 'utf8',
		timeout: 15_000
	});
	check('CLI usage error exits 2', cliBad.status === 2);
} finally {
	maintenance.close();
	store.close();
	rmSync(root, { recursive: true, force: true });
}

console.log(failed ? 'Some maintainer checks failed.' : 'All maintainer checks passed.');
process.exit(failed ? 1 : 0);
