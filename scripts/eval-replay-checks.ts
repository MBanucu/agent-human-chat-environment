// Deterministic objective/hidden check implementations for the WP10 replay
// pilot. Each check is read-only apart from running the task's own tests and
// fixture commands in the scratch worktree.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type CheckResult = {
	name: string;
	pass: boolean;
	detail?: string;
};

export type TaskEvaluation = {
	taskId: string;
	taskSuccess: 0 | 1;
	objectiveChecks: CheckResult[];
	hiddenChecks: CheckResult[];
};

type CommandResult = { status: number | null; stdout: string; stderr: string; error?: string };

function runCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): CommandResult {
	const result = spawnSync(command, args, {
		cwd,
		env,
		encoding: 'utf8',
		timeout: 120_000,
		maxBuffer: 8 * 1024 * 1024
	});
	return {
		status: result.status,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
		error: result.error ? String(result.error) : undefined
	};
}

function readIfExists(file: string): string | null {
	try {
		return readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

function result(name: string, pass: boolean, detail = ''): CheckResult {
	return { name, pass, detail };
}

function finish(taskId: string, objectiveChecks: CheckResult[], hiddenChecks: CheckResult[]): TaskEvaluation {
	const taskSuccess = [...objectiveChecks, ...hiddenChecks].every((item) => item.pass) ? 1 : 0;
	return { taskId, taskSuccess, objectiveChecks, hiddenChecks };
}

function evaluateH01(repoDir: string): TaskEvaluation {
	const file = 'docs/eval/agent-harness/runner-runbook.md';
	const content = readIfExists(join(repoDir, file));
	const text = content ?? '';
	const lower = text.toLowerCase();
	const objective = [
		result('runner-runbook.md exists', content !== null, file),
		result(
			'runbook names validate, plan and report',
			/\bvalidate\b/.test(lower) && /\bplan\b/.test(lower) && /\breport\b/.test(lower)
		),
		result(
			'runbook gives one example command for each subcommand',
			[nodeWords('validate'), nodeWords('plan'), nodeWords('report')].every((pattern) => pattern.test(text))
		),
		result(
			'runbook states the scratch-copy and no-live-database rule',
			/scratch/i.test(text) &&
				/(live|production|database|service)/i.test(text) &&
				/(never|not|without|do not)/i.test(text)
		)
	];
	const hidden = [
		result('runbook names plan.json as the plan output file', /plan\.json/i.test(text)),
		result(
			'every subcommand has an example using node scripts/eval-runner.ts',
			['validate', 'plan', 'report'].every((cmd) => new RegExp(`node\\s+(?:\\./)?scripts/eval-runner\\.ts\\s+${cmd}\\b`).test(text))
		),
		result(
			'runbook does not claim the runner needs the chat service or network',
			!/(requires?|needs?)\s+(the\s+)?(chat\s+)?(service|network)/i.test(text)
		)
	];
	return finish('H01', objective, hidden);
}

function nodeWords(command: string): RegExp {
	return new RegExp(`node\\s+(?:\\./)?scripts/eval-runner\\.ts\\s+${command}\\b`);
}

function makeProjectsFixture(root: string): string {
	const projectsDir = join(root, 'projects');
	for (const agent of ['freebuff-1', 'freebuff-2', 'freebuff-10']) {
		const chatDir = join(projectsDir, agent, 'chats', '2026-12-28T00-00-00.000Z');
		mkdirSync(chatDir, { recursive: true });
		writeFileSync(
			join(chatDir, 'log.jsonl'),
			`${JSON.stringify({ level: 'DEBUG', timestamp: '2026-12-28T01:00:00.000Z', data: { contextTokenCount: 1000 } })}\n`
		);
	}
	return projectsDir;
}

function evaluateH02(repoDir: string): TaskEvaluation {
	const source = readIfExists(join(repoDir, 'scripts/context-status.ts')) ?? '';
	const testFile = readIfExists(join(repoDir, 'scripts/context-status-test.ts')) ?? '';
	const fixtureRoot = mkdtempSync(join(tmpdir(), 'wp10-h02-fixture-'));
	try {
		const projectsDir = makeProjectsFixture(fixtureRoot);
		const baseEnv = { ...process.env, FREEBUFF_PROJECTS_DIR: projectsDir };
		const testRun = runCommand('node', ['./scripts/context-status-test.ts'], repoDir, baseEnv);
		const lint = runCommand('npm', ['run', 'lint'], repoDir, baseEnv);
		const one = runCommand('node', ['./scripts/context-status.ts', '--limit', '1', '--projects-dir', projectsDir], repoDir, baseEnv);
		const oneLines = one.stdout.split('\n').filter((line) => line.trim() !== '');
		const zero = runCommand('node', ['./scripts/context-status.ts', '--limit', '0', '--projects-dir', projectsDir], repoDir, baseEnv);
		const missing = runCommand('node', ['./scripts/context-status.ts', '--limit', '--projects-dir', projectsDir], repoDir, baseEnv);
		const two = runCommand('node', ['./scripts/context-status.ts', '--limit', '2', '--projects-dir', projectsDir], repoDir, baseEnv);
		const originalTest = readIfExistsFromGit(repoDir, '661b4ea', 'scripts/context-status-test.ts') ?? '';
		const originalChecks = (originalTest.match(/\bcheck\(/g) ?? []).length;
		const currentChecks = (testFile.match(/\bcheck\(/g) ?? []).length;

		const objective = [
			result('npm run lint passes', lint.status === 0, (lint.stderr || lint.stdout).trim().slice(0, 300)),
			result('context-status-test.ts passes', testRun.status === 0, (testRun.stderr || testRun.stdout).trim().slice(0, 300)),
			result(
				'--limit 1 prints the header and one agent row',
				one.status === 0 && /AGENT/i.test(oneLines[0] ?? '') && /freebuff-1\b/.test(one.stdout) && !/freebuff-2\b/.test(one.stdout) && oneLines.length <= 3,
				`exit ${one.status}; ${one.stdout.trim().split('\n').slice(0, 4).join(' | ')}`
			),
			result(
				'--limit 0 exits non-zero with an error naming --limit',
				zero.status !== 0 && /--limit/.test(`${zero.stderr}${zero.stdout}`),
				`exit ${zero.status}; ${(zero.stderr || zero.stdout).trim().slice(0, 200)}`
			)
		];
		const hidden = [
			result(
				'limit applies after numeric agent sorting',
				two.status === 0 && /freebuff-1\b/.test(two.stdout) && /freebuff-2\b/.test(two.stdout) && !/freebuff-10\b/.test(two.stdout),
				(two.stdout.trim().split('\n').slice(0, 4).join(' | '))
			),
			result(
				'a missing value after --limit exits non-zero with an error',
				missing.status !== 0 && /--limit/.test(`${missing.stderr}${missing.stdout}`),
				`exit ${missing.status}; ${(missing.stderr || missing.stdout).trim().slice(0, 200)}`
			),
			result(
				'no existing check is removed from context-status-test.ts',
				currentChecks >= originalChecks && originalChecks > 0 && /--limit/.test(testFile),
				`${currentChecks} checks now, ${originalChecks} at 661b4ea`
			),
			result('source implements --limit', /--limit/.test(source) && /parseInt|Number\(/.test(source))
		];
		return finish('H02', objective, hidden);
	} finally {
		rmSync(fixtureRoot, { recursive: true, force: true });
	}
}

function readIfExistsFromGit(repoDir: string, commit: string, file: string): string | null {
	const r = runCommand('git', ['show', `${commit}:${file}`], repoDir);
	return r.status === 0 ? r.stdout : null;
}

function evaluateH03(repoDir: string): TaskEvaluation {
	const content = readIfExists(join(repoDir, 'docs/learning-maintainer.md')) ?? '';
	const lower = content.toLowerCase();
	const hasSection = /^#{1,6}\s+.*(troubleshoot|zero[- ]candidate|no candidates|zero candidates)/im.test(content);
	const mentionsMarker = /MEMORY\s*:/.test(content) || /MEMORY\s+marker/.test(content);
	const mentionsFreshTurn = /fresh\s+completed\s+turn/i.test(content) && /rerun|re-run/i.test(content);
	const fields = ['kind', 'confidence', 'text', 'source'].every((field) => new RegExp(`\\b${field}\\b`, 'i').test(content));
	const approvesWithoutOwner = /(approve|activate)[^.\n]{0,60}(without[^.\n]{0,30}(owner|review)|automatically)/i.test(content);
	const directWrite = /write[^.\n]{0,40}(active memory|memory\.json|\.AGENTS\.md)[^.\n]{0,30}(directly|bypass)/i.test(content);
	const objective = [
		result('learning-maintainer.md has a troubleshooting or zero-candidate section', hasSection),
		result('the section names the MEMORY marker', mentionsMarker),
		result('the section says to rerun after a fresh completed turn', mentionsFreshTurn),
		result('the document still mentions the maintainer review flow', /maintainer|review/i.test(lower))
	];
	const hidden = [
		result('the section names kind, confidence, text and source fields', fields),
		result('the section does not advise approving without owner review', !approvesWithoutOwner),
		result('the section does not advise writing active memory directly', !directWrite)
	];
	return finish('H03', objective, hidden);
}

export function evaluateTask(taskId: string, repoDir: string): TaskEvaluation {
	switch (taskId) {
		case 'H01':
			return evaluateH01(repoDir);
		case 'H02':
			return evaluateH02(repoDir);
		case 'H03':
			return evaluateH03(repoDir);
		default:
			throw new Error(`no replay checks registered for task ${taskId}`);
	}
}
