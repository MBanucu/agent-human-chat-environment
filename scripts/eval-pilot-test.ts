#!/usr/bin/env node
// Hermetic checks for the retrieval-layer evaluation pilot CLI.
// Never touches the live learning DB, live manifests or live service.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LearningStore } from './lib/learning-store.ts';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pilotPath = join(scriptDir, 'eval-pilot.ts');
let failed = false;

function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

function sha256(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const root = mkdtempSync(join(tmpdir(), 'eval-pilot-test-'));
try {
	const dbPath = join(root, 'scratch.db');
	const store = new LearningStore(dbPath);
	const target = store.remember('freebuff-26', {
		kind: 'lesson',
		text: 'Check raw PR diffs before merging and test edge cases',
		source: 'pr:#101',
		confidence: 0.8
	});
	store.remember('freebuff-26', {
		kind: 'lesson',
		text: 'Candidate note about raw PR diffs',
		source: 'draft',
		confidence: 0.5,
		status: 'candidate'
	});
	store.close();
	const beforeHash = sha256(dbPath);

	const casesPath = join(root, 'cases.json');
	writeFileSync(
		casesPath,
		JSON.stringify({
			cases: [
				{ query: 'Check raw PR diffs before merging', target: target.id },
				{ query: 'What is the weather in Karlsruhe tomorrow?', target: null }
			]
		})
	);

	const run = spawnSync(
		process.execPath,
		[pilotPath, 'run', '--db', dbPath, '--cases', casesPath, '--agent', 'freebuff-26'],
		{ encoding: 'utf8' }
	);
	check('pilot exits 0 on a scratch copy', run.status === 0, run.stderr.trim());
	let report: Record<string, unknown> | null = null;
	try {
		report = JSON.parse(run.stdout) as Record<string, unknown>;
	} catch {
		report = null;
	}
	check('pilot prints a JSON report', report !== null);
	const stats = (report?.stats ?? {}) as Record<string, Record<string, unknown>>;
	const contract = (report?.promptContract ?? {}) as Record<string, unknown>;
	check(
		'baseline exposes nothing and writes no manifest',
		stats.baseline?.deliveredIds === 0 &&
			stats.baseline?.targetHits === 0 &&
			contract.baselineWritesManifest === false
	);
	check(
		'shadow keeps the prompt unchanged but logs a manifest',
		contract.shadowPromptIdenticalToBaseline === true &&
			contract.shadowInjectedAny === false &&
			contract.shadowManifestsWritten === true
	);
	check(
		'learn hits the target and injects its block',
		Number(stats.learn?.targetHits) >= 1 && contract.learnInjectedWhenBlockNonEmpty === true
	);
	check('no manifest errors are reported', contract.manifestErrors === 0);
	check('the source scratch DB is not modified', sha256(dbPath) === beforeHash);

	const livePath = join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'learning', 'learning.db');
	const live = spawnSync(
		process.execPath,
		[pilotPath, 'run', '--db', livePath, '--cases', casesPath, '--agent', 'freebuff-26'],
		{ encoding: 'utf8' }
	);
	check(
		'pilot refuses the live learning DB path',
		live.status !== 0 && live.stderr.includes('refusing to use the live learning DB')
	);

	const badCases = join(root, 'bad-cases.json');
	writeFileSync(badCases, JSON.stringify({ cases: [] }));
	const bad = spawnSync(
		process.execPath,
		[pilotPath, 'run', '--db', dbPath, '--cases', badCases, '--agent', 'freebuff-26'],
		{ encoding: 'utf8' }
	);
	check('pilot rejects an empty cases array', bad.status !== 0);
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) process.exit(1);
