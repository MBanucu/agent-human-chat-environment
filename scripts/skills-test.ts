#!/usr/bin/env node
// Offline checks for the skill registry and index (WP7).
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	buildSkillIndex,
	candidateRoot,
	createCandidateSkill,
	defaultSkillIndexPath,
	discoverSkills,
	findSkill,
	loadSkillContent,
	promotionReadiness,
	readSkillIndex,
	writeSkillIndex
} from './lib/skill-registry.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'skills-test-'));

try {
	// 1. A skill directory with SKILL.md is discovered with parsed metadata.
	const skillDir = join(root, 'demo-skill');
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, 'SKILL.md'),
		[
			'---',
			'name: demo-skill',
			'description: "A demo skill for tests."',
			'version: 1.2.3',
			'owner: freebuff-26',
			'triggers: [demo, test]',
			'references: [references/a.md]',
			'status: proven',
			'eval: eval.md',
			'uses: 4',
			'successes: 3',
			'failures: 1',
			'---',
			'',
			'# Demo',
			'',
			'Full body here.'
		].join('\n'),
		'utf8'
	);
	writeFileSync(join(skillDir, 'eval.md'), '# Eval\n', 'utf8');

	const skills = discoverSkills([root]);
	check('discovers one skill', skills.length === 1, String(skills.length));
	const skill = skills[0]!;
	check('parses name and description', skill.name === 'demo-skill' && skill.description === 'A demo skill for tests.');
	check('parses version, owner, status', skill.version === '1.2.3' && skill.owner === 'freebuff-26' && skill.status === 'proven');
	check('parses triggers and references', skill.triggers.join(',') === 'demo,test' && skill.references.join(',') === 'references/a.md');
	check('parses counters', skill.uses === 4 && skill.successes === 3 && skill.failures === 1);
	check('detects eval file', skill.eval === 'eval.md');

	// 2. The index lists names and descriptions only.
	const index = buildSkillIndex(skills);
	check('index has one entry', index.skills.length === 1);
	const keys = Object.keys(index.skills[0]!);
	check('index entry has only name and description', keys.length === 2 && keys.includes('name') && keys.includes('description'), keys.join(','));
	check('index entry name and description match', index.skills[0]!.name === 'demo-skill' && index.skills[0]!.description === 'A demo skill for tests.');

	// 3. Index round-trips through disk.
	const indexPath = join(root, 'skill-index.json');
	writeSkillIndex(indexPath, index);
	const readBack = readSkillIndex(indexPath);
	check('index round-trips', readBack !== null && readBack.skills.length === 1 && readBack.skills[0]!.name === 'demo-skill');

	// 4. Full SKILL.md loads on demand.
	const content = loadSkillContent(skill);
	check('loads full skill content on demand', content.includes('Full body here.') && content.includes('name: demo-skill'));

	// 5. findSkill resolves by name.
	const found = findSkill(skills, 'demo-skill');
	check('findSkill resolves by name', found !== undefined && found.path === skillDir);

	// 6. A candidate scaffold is created in the workspace with an eval file.
	const candRoot = join(root, 'workspace', '.agents', 'skills');
	const created = createCandidateSkill(candRoot, 'new-candidate', 'A candidate skill.');
	check('candidate skill file created', existsSync(created.skillFile));
	check('candidate eval file created', existsSync(created.evalFile));
	const candSkills = discoverSkills([candRoot]);
	check('candidate discovered', candSkills.length === 1 && candSkills[0]!.status === 'candidate');
	check('candidate has eval file', candSkills[0]!.eval !== null);

	// 7. Promotion readiness fails without an eval file.
	const noEvalDir = join(root, 'no-eval-skill');
	mkdirSync(noEvalDir, { recursive: true });
	writeFileSync(join(noEvalDir, 'SKILL.md'), '---\nname: no-eval\ndescription: no eval here\nstatus: candidate\n---\n', 'utf8');
	const noEvalSkills = discoverSkills([root]);
	// find the no-eval one among root's skills (root contains demo-skill + no-eval-skill)
	const noEvalSkill = noEvalSkills.find((s) => s.name === 'no-eval')!;
	const readiness = promotionReadiness(noEvalSkill);
	check('promotion blocked without eval file', readiness.ready === false && readiness.missing.includes('eval file'), readiness.missing.join(','));

	// 8. Promotion readiness passes with eval file.
	const ready = promotionReadiness(skill);
	check('promotion ready with eval file', ready.ready === true, ready.missing.join(','));

	// 9. candidateRoot returns the workspace candidate path.
	check('candidateRoot path', candidateRoot('/tmp/ws') === '/tmp/ws/.agents/skills' || candidateRoot('/tmp/ws').endsWith('.agents/skills'));

	// 10. defaultSkillIndexPath honors env override.
	const prev = process.env.HARNESS_SKILL_INDEX;
	process.env.HARNESS_SKILL_INDEX = join(root, 'custom-index.json');
	check('index path honors env', defaultSkillIndexPath() === join(root, 'custom-index.json'));
	if (prev === undefined) delete process.env.HARNESS_SKILL_INDEX;
	else process.env.HARNESS_SKILL_INDEX = prev;
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	process.exitCode = 1;
}
console.log(failed ? 'FAILED' : 'ALL PASS');
