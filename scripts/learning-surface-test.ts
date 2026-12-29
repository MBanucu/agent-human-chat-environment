#!/usr/bin/env node
// Hermetic checks for the WP11 shadow learning surface: traces with sources,
// after-task summaries, review queue approve/reject, privacy and CLI review.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LearningStore } from './lib/learning-store.ts';
import { MaintenanceStore } from './lib/learning-maintenance.ts';
import { runMaintainer } from './lib/learning-maintainer.ts';
import learningPlugin from '../src/lib/plugins/learning/server.ts';
import type { PluginRequestContext } from '../src/lib/server/plugin-contract.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'learning-surface-test-'));
const dbPath = join(root, 'learning.db');
const manifestPath = join(root, 'context-manifests.jsonl');
const episodePath = join(root, 'episodes.jsonl');
const workspacesDir = join(root, 'workspaces');
const repoDir = dirname(import.meta.filename);
const cliPath = join(repoDir, 'learning-maintainer.ts');
const nowMs = Date.parse('2026-12-29T16:00:00.000Z');
const at = new Date(nowMs).toISOString();
const savedEnv = {
	LEARNING_DB: process.env.LEARNING_DB,
	CHAT_BRIDGE_CONTEXT_MANIFEST_LOG: process.env.CHAT_BRIDGE_CONTEXT_MANIFEST_LOG,
	LEARNING_EPISODES: process.env.LEARNING_EPISODES
};
process.env.LEARNING_DB = dbPath;
process.env.CHAT_BRIDGE_CONTEXT_MANIFEST_LOG = manifestPath;
process.env.LEARNING_EPISODES = episodePath;

writeFileSync(
	episodePath,
	JSON.stringify({
		ts: at,
		id: 'ep-freebuff-1-m1',
		agent: 'freebuff-1',
		roomId: 'room-1',
		result: 'success',
		memoryCandidates: [
			{ kind: 'lesson', text: 'Check raw PR diffs before merging', source: 'pr:#101', confidence: 0.9 },
			{ kind: 'fact', text: 'Maybe prefers tabs over spaces', source: 'room:#general:message:1', confidence: 0.4 }
		]
	}) + '\n'
);

const store = new LearningStore(dbPath);
const maintenance = new MaintenanceStore(dbPath);
let storeOpen = true;
let maintenanceOpen = true;
const firstRun = runMaintainer({
	store,
	maintenance,
	episodeLogPath: episodePath,
	workspacesDir,
	nowMs,
	runId: 'run-surface-1'
});
const active = store.list('freebuff-1', { status: 'active' })[0];
const item1 = maintenance.listReviewQueue({ status: 'pending' })[0];
if (!active || !item1) throw new Error('fixture setup failed');

const secondEntry = store.remember('freebuff-1', {
	kind: 'fact',
	text: 'Second low confidence fact',
	source: 'room:#general:message:2',
	confidence: 0.3,
	status: 'candidate'
});
const secondReview = maintenance.enqueueReview({
	createdAt: at,
	bankId: secondEntry.bankId,
	agent: 'freebuff-1',
	kind: secondEntry.kind,
	text: secondEntry.text,
	source: secondEntry.source,
	confidence: secondEntry.confidence,
	reason: 'below threshold',
	entryId: secondEntry.id
}).item;
const thirdEntry = store.remember('freebuff-1', {
	kind: 'fact',
	text: 'Third low confidence fact',
	source: 'room:#general:message:3',
	confidence: 0.35,
	status: 'candidate'
});
const thirdReview = maintenance.enqueueReview({
	createdAt: at,
	bankId: thirdEntry.bankId,
	agent: 'freebuff-1',
	kind: thirdEntry.kind,
	text: thirdEntry.text,
	source: thirdEntry.source,
	confidence: thirdEntry.confidence,
	reason: 'below threshold',
	entryId: thirdEntry.id
}).item;

const manifest = {
	type: 'memory_recalled',
	id: 'man-1',
	ts: at,
	episodeId: 'ep-freebuff-1-m1',
	agent: 'freebuff-1',
	roomId: 'room-1',
	messageId: 10,
	mode: 'shadow',
	injected: false,
	budgetTokens: 1200,
	tokenCount: 62,
	truncated: false,
	memoryIds: [active.id],
	citations: [],
	items: [
		{
			id: active.id,
			rank: 1,
			recallRank: 1,
			kind: active.kind,
			confidence: active.confidence,
			score: 0.8,
			source: active.source,
			tokens: 62,
			included: true,
			truncated: false,
			reason: null
		}
	]
};
const otherRoomManifest = { ...manifest, id: 'man-2', roomId: 'room-2', messageId: 11 };
writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n${JSON.stringify(otherRoomManifest)}\n`);

const chatDb = new DatabaseSync(':memory:');
chatDb.exec(`
	CREATE TABLE participants (id TEXT PRIMARY KEY, kind TEXT NOT NULL, username TEXT NOT NULL);
	CREATE TABLE memberships (room_id TEXT NOT NULL, participant_id TEXT NOT NULL);
	INSERT INTO participants (id, kind, username) VALUES ('p-agent', 'agent', 'freebuff-1');
	INSERT INTO participants (id, kind, username) VALUES ('p-hermes', 'agent', 'hermes');
	INSERT INTO participants (id, kind, username) VALUES ('p-human', 'human', 'michael');
	INSERT INTO memberships (room_id, participant_id) VALUES ('room-1', 'p-agent');
	INSERT INTO memberships (room_id, participant_id) VALUES ('room-1', 'p-hermes');
	INSERT INTO memberships (room_id, participant_id) VALUES ('room-1', 'p-human');
	INSERT INTO memberships (room_id, participant_id) VALUES ('room-2', 'p-hermes');
	INSERT INTO memberships (room_id, participant_id) VALUES ('room-2', 'p-human');
`);

type CallOptions = {
	method?: string;
	path?: string[];
	body?: Record<string, unknown>;
	roomId?: string;
	roomArchived?: boolean;
	actor?: string;
};

let notified = 0;
function context(options: CallOptions = {}): PluginRequestContext {
	return {
		db: chatDb,
		roomId: options.roomId ?? 'room-1',
		auth: {
			participantId: 'p-human',
			username: options.actor ?? 'michael',
			displayName: 'Michael',
			kind: 'human',
			via: 'cookie'
		},
		request: new Request('http://127.0.0.1/api/rooms/room-1/plugins/learning'),
		method: options.method ?? 'GET',
		path: options.path ?? [],
		body: options.body ?? {},
		roomArchived: options.roomArchived ?? false,
		notify: () => {
			notified += 1;
		}
	};
}

async function call(options: CallOptions = {}): Promise<{ status: number; data: Record<string, unknown> }> {
	const response = await Promise.resolve(learningPlugin.handle(context(options)));
	const data = (await response.json()) as Record<string, unknown>;
	return { status: response.status, data };
}

try {
	check('fixture extracted one active memory and one pending low-confidence review', firstRun.banks[0]?.extracted.activeCreated === 1 && item1.status === 'pending');

	const initial = await call();
	const initialData = initial.data as {
		shadowMode?: boolean;
		available?: boolean;
		traces?: Array<{ line: string; items: Array<{ source: string; text: string | null }> }>;
		summaries?: Array<{ learned: number; updated: number; proposed: number; line: string }>;
		reviewQueue?: Array<{ id: number; agent?: string; status: string; source: string; text: string }>;
		agents?: Array<{ agent: string; counts: Record<string, number>; pendingReviews: number }>;
	};
	check('GET returns the shadow surface for the room', initial.status === 200 && initialData.shadowMode === true && initialData.available === true);
	check(
		'shadow recall trace shows it was not injected and states the count',
		initialData.traces?.length === 1 &&
			initialData.traces[0]?.line === 'Would recall 1 memory (not injected) · 62 tokens'
	);
	check(
		'every recalled item shows its source and resolved memory text',
		initialData.traces?.[0]?.items[0]?.source === 'pr:#101' &&
			initialData.traces?.[0]?.items[0]?.text === 'Check raw PR diffs before merging'
	);
	check(
		'after-task summary reports learned and proposed changes',
		initialData.summaries?.length === 1 &&
			initialData.summaries[0]?.learned === 1 &&
			initialData.summaries[0]?.updated === 0 &&
			initialData.summaries[0]?.proposed === 1 &&
			initialData.summaries[0]?.line === 'learned 1 memory · proposed 1 for review'
	);
	check(
		'review queue lists pending candidates with their sources only for room agents',
		initialData.reviewQueue?.length === 3 &&
			initialData.reviewQueue.every((item) => item.agent === 'freebuff-1' && item.status === 'pending') &&
			initialData.reviewQueue.some(
				(item) => item.id === item1.id && item.source === item1.source && item.text === item1.text
			)
	);
	const freebuffAgent = initialData.agents?.find((agent) => agent.agent === 'freebuff-1');
	check(
		'agent status counts active, candidate and pending review items',
		freebuffAgent?.counts.active === 1 && freebuffAgent.counts.candidate === 3 && freebuffAgent.pendingReviews === 3
	);

	const lowEntryId = item1.entryId;
	if (!lowEntryId) throw new Error('low-confidence review item has no entry id');
	const auditBefore = store.trace('freebuff-1', lowEntryId).length;
	const approved = await call({ method: 'POST', path: ['review', String(item1.id)], body: { decision: 'approve' } });
	const approvedData = approved.data as { item?: { status: string }; entry?: { status: string }; alreadyDecided?: boolean };
	check(
		'approving a review item activates its candidate entry and writes actor audit',
		approved.status === 200 &&
			approvedData.item?.status === 'approved' &&
			approvedData.entry?.status === 'active' &&
			store.get('freebuff-1', lowEntryId)?.status === 'active' &&
			store.recall('freebuff-1', 'tabs').some((entry) => entry.id === lowEntryId) &&
			store.trace('freebuff-1', lowEntryId).length === auditBefore + 1 &&
			store.trace('freebuff-1', lowEntryId).at(-1)?.actor === 'michael' &&
			notified === 1
	);
	const approvedAgain = await call({ method: 'POST', path: ['review', String(item1.id)], body: { decision: 'approve' } });
	const approvedAgainData = approvedAgain.data as { alreadyDecided?: boolean };
	check(
		'repeating the same review decision is idempotent and adds no audit line',
		approvedAgain.status === 200 &&
			approvedAgainData.alreadyDecided === true &&
			store.trace('freebuff-1', lowEntryId).length === auditBefore + 1
	);

	const afterApprove = await call();
	const afterApproveData = afterApprove.data as {
		summaries?: Array<{ learned: number; updated: number; proposed: number; line: string }>;
		reviewQueue?: Array<{ id: number; status: string; decidedBy: string | null }>;
		agents?: Array<{ agent: string; pendingReviews: number }>;
	};
	check(
		'after approval the task summary reports the update and the queue shows the decision',
		afterApproveData.summaries?.[0]?.updated === 1 &&
			afterApproveData.summaries?.[0]?.line === 'learned 1 memory · updated 1 · proposed 1 for review' &&
			afterApproveData.reviewQueue?.find((item) => item.id === item1.id)?.status === 'approved' &&
			afterApproveData.reviewQueue?.find((item) => item.id === item1.id)?.decidedBy === 'michael' &&
			afterApproveData.agents?.find((agent) => agent.agent === 'freebuff-1')?.pendingReviews === 2
	);

	const conflict = await call({ method: 'POST', path: ['review', String(item1.id)], body: { decision: 'reject' } });
	check('a different decision on an already approved item returns 409', conflict.status === 409);

	const rejected = await call({ method: 'POST', path: ['review', String(secondReview.id)], body: { decision: 'reject' } });
	const rejectedData = rejected.data as { item?: { status: string }; entry?: { status: string } };
	check(
		'rejecting a review item marks its candidate entry rejected',
		rejected.status === 200 &&
			rejectedData.item?.status === 'rejected' &&
			rejectedData.entry?.status === 'rejected' &&
			store.get('freebuff-1', secondEntry.id)?.status === 'rejected'
	);
	const secondApprove = await call({ method: 'POST', path: ['review', String(secondReview.id)], body: { decision: 'approve' } });
	check('a different decision on an already rejected item is refused', secondApprove.status === 409);

	const invalidDecision = await call({ method: 'POST', path: ['review', String(thirdReview.id)], body: { decision: 'maybe' } });
	const invalidId = await call({ method: 'POST', path: ['review', 'abc'], body: { decision: 'approve' } });
	const archived = await call({ method: 'POST', path: ['review', String(thirdReview.id)], body: { decision: 'approve' }, roomArchived: true });
	check(
		'invalid decisions, ids and archived rooms are rejected',
		invalidDecision.status === 400 && invalidId.status === 400 && archived.status === 409
	);

	const otherRoom = await call({ roomId: 'room-2' });
	const otherRoomData = otherRoom.data as {
		traces?: unknown[];
		reviewQueue?: unknown[];
		summaries?: unknown[];
		agents?: Array<{ agent: string }>;
	};
	check(
		'room privacy filters traces, summaries and review items to room agents',
		otherRoom.status === 200 &&
			otherRoomData.traces?.length === 0 &&
			otherRoomData.reviewQueue?.length === 0 &&
			otherRoomData.summaries?.length === 0 &&
			otherRoomData.agents?.length === 1 &&
			otherRoomData.agents[0]?.agent === 'hermes'
	);
	const crossRoomDecision = await call({
		method: 'POST',
		path: ['review', String(thirdReview.id)],
		body: { decision: 'approve' },
		roomId: 'room-2'
	});
	check('a review decision cannot cross into a room without that agent', crossRoomDecision.status === 404);

	maintenance.close();
	maintenanceOpen = false;
	store.close();
	storeOpen = false;
	const cli = spawnSync(
		process.execPath,
		[cliPath, 'review', '--review-id', String(thirdReview.id), '--decision', 'reject', '--now', at, '--json'],
		{
			cwd: repoDir,
			env: { ...process.env, LEARNING_DB: dbPath, LEARNING_MAINTAINER_ACTOR: 'cli-user' },
			encoding: 'utf8',
			timeout: 15_000
		}
	);
	let cliData: { item?: { status: string }; entry?: { status: string } } = {};
	try {
		cliData = JSON.parse(cli.stdout) as typeof cliData;
	} catch {
		// checked below
	}
	const reopened = new LearningStore(dbPath);
	const cliTrace = reopened.trace('freebuff-1', thirdEntry.id).at(-1);
	check(
		'CLI review rejects a pending item with the CLI actor in the audit trail',
		cli.status === 0 &&
			cliData.item?.status === 'rejected' &&
			cliData.entry?.status === 'rejected' &&
			reopened.get('freebuff-1', thirdEntry.id)?.status === 'rejected' &&
			cliTrace?.actor === 'cli-user'
	);
	reopened.close();
} finally {
	chatDb.close();
	if (storeOpen) store.close();
	if (maintenanceOpen) maintenance.close();
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
}

console.log(failed ? 'Some learning surface checks failed.' : 'All learning surface checks passed.');
process.exit(failed ? 1 : 0);
