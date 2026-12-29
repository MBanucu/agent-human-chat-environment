// Tool registry and candidate flow (WP8).
// Tools are versioned capabilities with a manifest separate from their
// implementation. The index exposes only names and descriptions; full
// manifests and schemas load on demand. Candidate tools live in a workspace;
// shared tools require a PR. A candidate's check suite must pass before
// promotion, and a manifest missing schema, permissions, dry-run or test
// command cannot be promoted.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Dirent } from 'node:fs';

export const TOOL_STATUSES = ['candidate', 'proven', 'shared', 'retired'] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

export type ToolSchema = {
	input?: unknown;
	output?: unknown;
};

export type ToolManifest = {
	name: string;
	description: string;
	version: string;
	owner: string;
	schema: ToolSchema;
	permissions: string[];
	dryRun: string;
	test: string;
	entry: string;
	status: ToolStatus;
	triggers: string[];
};

export type ToolMetadata = ToolManifest & {
	path: string;
	manifestFile: string;
};

export type ToolIndexEntry = {
	name: string;
	description: string;
};

export type ToolIndex = {
	generatedAt: string;
	tools: ToolIndexEntry[];
};

export type CheckResult = {
	ok: boolean;
	dryRun: { ok: boolean; code: number | null; stdout: string; stderr: string };
	test: { ok: boolean; code: number | null; stdout: string; stderr: string };
};

export type PromotionReadiness = {
	ready: boolean;
	missing: string[];
};

export type PromotionPlan = {
	ready: boolean;
	missing: string[];
	candidateDir: string;
	targetDir: string;
	files: string[];
};

function toString(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
	return String(value);
}

function toStringArray(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value)) return value.map((v) => String(v)).filter((s) => s !== '');
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed === '') return [];
		return [trimmed];
	}
	return [];
}

function toStatus(value: unknown): ToolStatus {
	const s = toString(value).trim().toLowerCase();
	return (TOOL_STATUSES as readonly string[]).includes(s) ? (s as ToolStatus) : 'candidate';
}

export function parseToolManifest(content: string, dir: string): ToolMetadata {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		parsed = {};
	}
	const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
	const name = toString(obj.name).trim() || (dir.split('/').pop() ?? 'tool');
	const description = toString(obj.description).trim();
	const schemaRaw = obj.schema;
	const schema: ToolSchema =
		schemaRaw && typeof schemaRaw === 'object' && !Array.isArray(schemaRaw)
			? (schemaRaw as ToolSchema)
			: {};
	return {
		name,
		description,
		version: toString(obj.version).trim() || '0.1.0',
		owner: toString(obj.owner).trim(),
		schema,
		permissions: toStringArray(obj.permissions),
		dryRun: toString(obj.dryRun ?? obj.dry_run).trim(),
		test: toString(obj.test).trim(),
		entry: toString(obj.entry).trim() || 'tool.ts',
		status: toStatus(obj.status),
		triggers: toStringArray(obj.triggers),
		path: dir,
		manifestFile: join(dir, 'manifest.json')
	};
}

export function discoverTools(roots: string[]): ToolMetadata[] {
	const out: ToolMetadata[] = [];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let entries: Dirent[];
		try {
			entries = readdirSync(root, { withFileTypes: true }) as Dirent[];
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const dir = join(root, entry.name);
			const manifestFile = join(dir, 'manifest.json');
			if (!existsSync(manifestFile)) continue;
			let content: string;
			try {
				content = readFileSync(manifestFile, 'utf8');
			} catch {
				continue;
			}
			out.push(parseToolManifest(content, dir));
		}
	}
	return out;
}

export function buildToolIndex(tools: ToolMetadata[]): ToolIndex {
	return {
		generatedAt: new Date().toISOString(),
		tools: tools.map((tool) => ({ name: tool.name, description: tool.description }))
	};
}

export function writeToolIndex(path: string, index: ToolIndex): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(index, null, 2) + '\n', 'utf8');
}

export function readToolIndex(path: string): ToolIndex | null {
	if (!existsSync(path)) return null;
	try {
		const raw = readFileSync(path, 'utf8');
		const parsed = JSON.parse(raw) as ToolIndex;
		if (!parsed || !Array.isArray(parsed.tools)) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function findTool(tools: ToolMetadata[], name: string): ToolMetadata | undefined {
	return tools.find((tool) => tool.name === name);
}

export function loadManifest(tool: ToolMetadata): string {
	return readFileSync(tool.manifestFile, 'utf8');
}

export function candidateRoot(workspace = process.cwd()): string {
	return join(workspace, '.agents', 'tools');
}

export function sharedRoot(workspace = process.cwd()): string {
	return join(workspace, 'templates', 'agent-workspace', '.agents', 'tools');
}

export function userRoot(home = process.env.HOME ?? ''): string {
	return join(home, '.agents', 'tools');
}

export function promotionReadiness(tool: ToolMetadata): PromotionReadiness {
	const missing: string[] = [];
	if (tool.name.trim() === '') missing.push('name');
	if (tool.description.trim() === '') missing.push('description');
	if (!tool.schema || Object.keys(tool.schema).length === 0) missing.push('schema');
	if (tool.permissions.length === 0) missing.push('permissions');
	if (tool.dryRun.trim() === '') missing.push('dry-run');
	if (tool.test.trim() === '') missing.push('test command');
	return { ready: missing.length === 0, missing };
}

function runCommand(command: string, cwd: string): { ok: boolean; code: number | null; stdout: string; stderr: string } {
	if (command.trim() === '') {
		return { ok: false, code: null, stdout: '', stderr: 'missing command' };
	}
	const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: 120000 });
	return {
		ok: result.status === 0,
		code: result.status,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? (result.error ? String(result.error) : '')
	};
}

export function checkTool(tool: ToolMetadata): CheckResult {
	const cwd = tool.path;
	const dryRun = runCommand(tool.dryRun, cwd);
	const test = runCommand(tool.test, cwd);
	return {
		ok: dryRun.ok && test.ok,
		dryRun,
		test
	};
}

export function planPromotion(candidate: ToolMetadata, targetRoot: string): PromotionPlan {
	const readiness = promotionReadiness(candidate);
	const targetDir = join(targetRoot, candidate.name);
	const files = ['manifest.json', candidate.entry];
	return {
		ready: readiness.ready,
		missing: readiness.missing,
		candidateDir: candidate.path,
		targetDir,
		files
	};
}

export function createCandidateTool(
	root: string,
	name: string,
	description: string
): { dir: string; manifestFile: string; entryFile: string; testFile: string } {
	const safeName = name.trim().replace(/[^A-Za-z0-9._-]/g, '-');
	if (safeName === '') throw new Error('tool name is required');
	const dir = join(root, safeName);
	mkdirSync(dir, { recursive: true });
	const manifestFile = join(dir, 'manifest.json');
	const entryFile = join(dir, 'tool.ts');
	const testFile = join(dir, 'tool.test.ts');
	const manifest = {
		name: safeName,
		description,
		version: '0.1.0',
		owner: '',
		schema: { input: {}, output: {} },
		permissions: ['none'],
		dryRun: 'node tool.ts --dry-run',
		test: 'node --test tool.test.ts',
		entry: 'tool.ts',
		status: 'candidate',
		triggers: []
	};
	const entryContent = [
		'// Candidate tool entry.',
		'if (process.argv.includes("--dry-run")) {',
		'\tconsole.log("dry-run ok");',
		'\tprocess.exit(0);',
		'}',
		'console.log("tool ran");'
	].join('\n');
	const testContent = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		"test('candidate passes', () => { assert.equal(1, 1); });"
	].join('\n');
	if (!existsSync(manifestFile)) writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
	if (!existsSync(entryFile)) writeFileSync(entryFile, entryContent + '\n', 'utf8');
	if (!existsSync(testFile)) writeFileSync(testFile, testContent + '\n', 'utf8');
	return { dir, manifestFile, entryFile, testFile };
}

export function defaultToolIndexPath(): string {
	const env = process.env.HARNESS_TOOL_INDEX;
	if (env && env.trim() !== '') return env.trim();
	const home = process.env.HOME ?? '';
	return join(home, '.local', 'share', 'agent-human-chat-environment', 'tool-index.json');
}
