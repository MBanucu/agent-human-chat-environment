#!/usr/bin/env node
// Offline checks for the WP10 eval runner.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = process.cwd();
const runner = join(root, 'scripts', 'eval-runner.ts');
const taskSetPath = join(root, 'docs', 'eval', 'agent-harness', 'task-set-v1.json');
const MODES = ['baseline', 'shadow', 'learn'];

type RunOutcome = { status: number | null; stdout: string; stderr: string };
type PlanFile = {
	setId: string | null;
	tasks: { id: string; modeOrder: string[]; modes: { taskId: string; mode: string }[] }[];
};

function run(args: string[]): RunOutcome {
	try {
		const stdout = execFileSync('node', [runner, ...args], { encoding: 'utf8' });
		return { status: 0, stdout, stderr: '' };
	} catch (e) {
		const err = e as { status?: number; stdout?: string; stderr?: string };
		return { status: err.status ?? null, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
	}
}

// 1. validate the real task set.
const v = run(['validate', taskSetPath]);
check('validate real task set passes', v.status === 0 && v.stdout.includes('PASS task set 15 tasks'), v.stderr);

// 2. validate a task set with 12 tasks, one missing outcome.
const badDir = mkdtempSync(join(tmpdir(), 'eval-runner-bad-'));
const badPath = join(badDir, 'bad.json');
const badTasks: { id: string; title: string; outcome?: string }[] = [];
for (let i = 1; i <= 12; i++) {
	badTasks.push({ id: `T${i}`, title: `Task ${i}`, outcome: 'done' });
}
badTasks[0] = { id: 'T1', title: 'Task 1' };
writeFileSync(badPath, JSON.stringify({ tasks: badTasks }), 'utf8');
const v2 = run(['validate', badPath]);
check('validate rejects task without outcome', v2.status === 1 && v2.stderr.includes('task T1 without outcome'), v2.stderr.trim());

// 3. plan the real task set.
const planDir = join(badDir, 'plan');
const p = run(['plan', taskSetPath, '--out', planDir]);
check('plan passes', p.status === 0 && p.stdout.includes('PASS plan written'), p.stderr);
function readPlan(path: string): PlanFile | null {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as PlanFile;
	} catch {
		return null;
	}
}
const plan = readPlan(join(planDir, 'plan.json'));
check('plan has 15 tasks', plan !== null && plan.tasks.length === 15, plan ? String(plan.tasks.length) : 'no plan');
let planOk = plan !== null;
if (plan) {
	for (const t of plan.tasks) {
		const sorted = [...t.modeOrder].sort();
		if (sorted.join(',') !== [...MODES].sort().join(',')) planOk = false;
		if (t.modes.length !== MODES.length) planOk = false;
		for (const m of t.modes) {
			if (m.taskId !== t.id || !MODES.includes(m.mode)) planOk = false;
		}
	}
}
check('plan mode orders are permutations of the three modes', planOk);

// 4. report with sample records.
const runDir = join(badDir, 'runs');
mkdirSync(runDir, { recursive: true });
for (const mode of MODES) {
	const rec = {
		taskId: 'T01',
		mode,
		metrics: { taskSuccess: 1, userCorrections: 0, retries: 0, toolCalls: 5, turns: 3, time: 120, wrongMemoryIncidents: 0, recallUsefulness: 1, skillToolReuse: 0 }
	};
	writeFileSync(join(runDir, `T01-${mode}.json`), JSON.stringify(rec), 'utf8');
}
const r = run(['report', runDir]);
check('report prints metric lines', r.status === 0 && r.stdout.includes('taskSuccess baseline=1/1 shadow=1/1 learn=1/1'), (r.stdout.split('\n')[0] ?? ''));

if (failed) {
	console.log('SOME CHECKS FAILED');
	process.exit(1);
}
console.log('ALL CHECKS PASSED');
