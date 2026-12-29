#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	buildToolIndex,
	checkTool,
	createCandidateTool,
	discoverTools,
	findTool,
	loadManifest,
	promotionReadiness,
	readToolIndex,
	writeToolIndex
} from './lib/tool-registry.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'tools-test-'));

try {
	// 1. Manifest parsing + discovery.
	const toolDir = join(root, 'demo-tool');
	mkdirSync(toolDir, { recursive: true });
	const manifest = {
		name: 'demo-tool',
		description: 'A demo tool.',
		version: '1.0.0',
		owner: 'freebuff-26',
		schema: { input: { type: 'object' }, output: { type: 'string' } },
		permissions: ['fs:read'],
		dryRun: 'node tool.ts --dry-run',
		test: 'node --test tool.test.ts',
		entry: 'tool.ts',
		status: 'proven',
		triggers: ['demo']
	};
	writeFileSync(join(toolDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
	writeFileSync(join(toolDir, 'tool.ts'), 'if (process.argv.includes("--dry-run")) { console.log("dry-run ok"); process.exit(0); }\nconsole.log("ran");\n', 'utf8');
	writeFileSync(join(toolDir, 'tool.test.ts'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n", 'utf8');

	const tools = discoverTools([root]);
	check('discovers one tool', tools.length === 1, String(tools.length));
	const tool = tools[0]!;
	check('parses name and description', tool.name === 'demo-tool' && tool.description === 'A demo tool.');
	check('parses permissions', tool.permissions.join(',') === 'fs:read');
	check('parses dryRun and test', tool.dryRun === 'node tool.ts --dry-run' && tool.test === 'node --test tool.test.ts');
	check('parses schema', Object.keys(tool.schema).length === 2);
	check('parses status', tool.status === 'proven');

	// 2. Index lists names and descriptions only.
	const index = buildToolIndex(tools);
	check('index has one entry', index.tools.length === 1);
	const keys = Object.keys(index.tools[0]!);
	check('index entry has only name and description', keys.length === 2 && keys.includes('name') && keys.includes('description'), keys.join(','));
	const indexPath = join(root, 'tool-index.json');
	writeToolIndex(indexPath, index);
	const readBack = readToolIndex(indexPath);
	check('index round-trips', readBack !== null && readBack.tools.length === 1);

	// 3. Manifest loads on demand.
	const manifestText = loadManifest(tool);
	check('loads manifest on demand', manifestText.includes('"demo-tool"'));

	// 4. findTool resolves by name.
	check('findTool resolves', findTool(tools, 'demo-tool') !== undefined);

	// 5. Check suite passes for a candidate with passing tests.
	const result = checkTool(tool);
	check('check suite ok', result.ok === true, JSON.stringify(result.dryRun.code) + '/' + JSON.stringify(result.test.code));
	check('dry-run ok', result.dryRun.ok === true);
	check('test ok', result.test.ok === true);

	// 6. Promotion readiness passes with full manifest.
	check('promotion ready', promotionReadiness(tool).ready === true, promotionReadiness(tool).missing.join(','));

	// 7. Promotion readiness fails without schema/permissions/dry-run/test.
	const badDir = join(root, 'bad-tool');
	mkdirSync(badDir, { recursive: true });
	writeFileSync(join(badDir, 'manifest.json'), JSON.stringify({ name: 'bad-tool', description: 'bad' }, null, 2), 'utf8');
	const badTools = discoverTools([root]);
	const badTool = badTools.find((t) => t.name === 'bad-tool')!;
	const badReadiness = promotionReadiness(badTool);
	check('promotion blocked when incomplete', badReadiness.ready === false && badReadiness.missing.length >= 4, badReadiness.missing.join(','));

	// 8. Candidate scaffold created with manifest, entry, test.
	const candRoot = join(root, 'workspace', '.agents', 'tools');
	const created = createCandidateTool(candRoot, 'new-tool', 'A candidate tool.');
	check('candidate manifest created', existsSync(created.manifestFile));
	check('candidate entry created', existsSync(created.entryFile));
	check('candidate test created', existsSync(created.testFile));
	const candTools = discoverTools([candRoot]);
	check('candidate discovered', candTools.length === 1);
	const candTool = candTools[0]!;
	check('candidate check suite passes', checkTool(candTool).ok === true);
	check('candidate promotion ready', promotionReadiness(candTool).ready === true);
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) process.exitCode = 1;
console.log(failed ? 'FAILED' : 'ALL PASS');
