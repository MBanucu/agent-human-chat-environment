// Skill registry and index (WP7).
// Skills stay Markdown with progressive disclosure: the index exposes only
// names and descriptions, and the full SKILL.md loads on demand through
// loadSkillContent(). Candidate skills live in a workspace; shared skills
// require a PR. A skill without an eval file cannot be promoted.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const SKILL_STATUSES = ['candidate', 'proven', 'shared', 'retired'] as const;
export type SkillStatus = (typeof SKILL_STATUSES)[number];

export type SkillMetadata = {
	name: string;
	description: string;
	version: string;
	owner: string;
	triggers: string[];
	references: string[];
	status: SkillStatus;
	eval: string | null;
	lastValidated: string | null;
	uses: number;
	successes: number;
	failures: number;
	path: string;
	skillFile: string;
};

export type SkillIndexEntry = {
	name: string;
	description: string;
};

export type SkillIndex = {
	generatedAt: string;
	skills: SkillIndexEntry[];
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

function unquote(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function toString(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
	return String(value);
}

function toStringArray(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value)) return value.map((v) => unquote(String(v))).filter((s) => s !== '');
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed === '') return [];
		if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
			const inner = trimmed.slice(1, -1).trim();
			if (inner === '') return [];
			return inner.split(',').map((s) => unquote(s)).filter((s) => s !== '');
		}
		return [unquote(trimmed)];
	}
	return [];
}

function toNumber(value: unknown): number {
	if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
	if (typeof value === 'string') {
		const n = Number(value.trim());
		return Number.isFinite(n) ? n : 0;
	}
	return 0;
}

function toStatus(value: unknown): SkillStatus {
	const s = toString(value).trim().toLowerCase();
	return (SKILL_STATUSES as readonly string[]).includes(s) ? (s as SkillStatus) : 'candidate';
}

function parseYaml(text: string): Record<string, unknown> {
	const lines = text.split(/\r?\n/);
	const result: Record<string, unknown> = {};
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (trimmed === '' || trimmed.startsWith('#')) {
			i += 1;
			continue;
		}
		const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!match) {
			i += 1;
			continue;
		}
		const key = match[1]!;
		const rest = match[2]!.trim();
		if (rest === '') {
			const items: string[] = [];
			let j = i + 1;
			while (j < lines.length && (lines[j]!.startsWith('  ') || lines[j]!.startsWith('\t'))) {
				const t = lines[j]!.trim();
				if (t.startsWith('- ')) items.push(unquote(t.slice(2)));
				else if (t === '-') items.push('');
				j += 1;
			}
			if (items.length > 0) {
				result[key] = items;
			} else {
				result[key] = null;
			}
			i = j;
			continue;
		}
		if (rest.startsWith('[') && rest.endsWith(']')) {
			const inner = rest.slice(1, -1).trim();
			result[key] =
				inner === ''
					? []
					: inner
							.split(',')
							.map((s) => unquote(s))
							.filter((s) => s !== '');
			i += 1;
			continue;
		}
		result[key] = unquote(rest);
		i += 1;
	}
	return result;
}

function parseFrontmatter(content: string): Record<string, unknown> {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return {};
	return parseYaml(match[1]!);
}

function detectEvalFile(dir: string): string | null {
	if (!existsSync(dir)) return null;
	let found: string | null = null;
	for (const entry of readdirSync(dir)) {
		if (entry.toLowerCase().startsWith('eval')) {
			found = entry;
			break;
		}
	}
	return found;
}

export function parseSkillMetadata(content: string, dir: string): SkillMetadata {
	const meta = parseFrontmatter(content);
	const name = toString(meta.name).trim() || basename(dir);
	const description = toString(meta.description).trim();
	const evalField = toString(meta.eval).trim();
	const evalFile = evalField !== '' ? evalField : detectEvalFile(dir);
	const lastValidatedRaw = meta.last_validated ?? meta.lastValidated;
	const lastValidated = toString(lastValidatedRaw).trim();
	return {
		name,
		description,
		version: toString(meta.version).trim() || '0.1.0',
		owner: toString(meta.owner).trim(),
		triggers: toStringArray(meta.triggers),
		references: toStringArray(meta.references),
		status: toStatus(meta.status),
		eval: evalFile === '' ? null : evalFile,
		lastValidated: lastValidated === '' ? null : lastValidated,
		uses: toNumber(meta.uses),
		successes: toNumber(meta.successes),
		failures: toNumber(meta.failures),
		path: dir,
		skillFile: join(dir, 'SKILL.md')
	};
}

export function discoverSkills(roots: string[]): SkillMetadata[] {
	const out: SkillMetadata[] = [];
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
			const skillFile = join(dir, 'SKILL.md');
			if (!existsSync(skillFile)) continue;
			let content: string;
			try {
				content = readFileSync(skillFile, 'utf8');
			} catch {
				continue;
			}
			out.push(parseSkillMetadata(content, dir));
		}
	}
	return out;
}

export function buildSkillIndex(skills: SkillMetadata[]): SkillIndex {
	return {
		generatedAt: new Date().toISOString(),
		skills: skills.map((skill) => ({ name: skill.name, description: skill.description }))
	};
}

export function writeSkillIndex(path: string, index: SkillIndex): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(index, null, 2) + '\n', 'utf8');
	try {
		// Keep the index readable but not world-writable.
		statSync(path);
	} catch {
		// ignore
	}
}

export function readSkillIndex(path: string): SkillIndex | null {
	if (!existsSync(path)) return null;
	try {
		const raw = readFileSync(path, 'utf8');
		const parsed = JSON.parse(raw) as SkillIndex;
		if (!parsed || !Array.isArray(parsed.skills)) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function findSkill(skills: SkillMetadata[], name: string): SkillMetadata | undefined {
	return skills.find((skill) => skill.name === name);
}

export function loadSkillContent(skill: SkillMetadata): string {
	return readFileSync(skill.skillFile, 'utf8');
}

export function candidateRoot(workspace = process.cwd()): string {
	return join(workspace, '.agents', 'skills');
}

export function sharedRoot(workspace = process.cwd()): string {
	return join(workspace, 'templates', 'agent-workspace', '.agents', 'skills');
}

export function userRoot(home = process.env.HOME ?? ''): string {
	return join(home, '.agents', 'skills');
}

export function promotionReadiness(skill: SkillMetadata): PromotionReadiness {
	const missing: string[] = [];
	if (skill.name.trim() === '') missing.push('name');
	if (skill.description.trim() === '') missing.push('description');
	if (!skill.eval) missing.push('eval file');
	return { ready: missing.length === 0, missing };
}

export function planPromotion(candidate: SkillMetadata, targetRoot: string): PromotionPlan {
	const readiness = promotionReadiness(candidate);
	const targetDir = join(targetRoot, candidate.name);
	const files = ['SKILL.md'];
	if (candidate.eval) files.push(candidate.eval);
	return {
		ready: readiness.ready,
		missing: readiness.missing,
		candidateDir: candidate.path,
		targetDir,
		files
	};
}

export function createCandidateSkill(
	root: string,
	name: string,
	description: string
): { dir: string; skillFile: string; evalFile: string } {
	const safeName = name.trim().replace(/[^A-Za-z0-9._-]/g, '-');
	if (safeName === '') throw new Error('skill name is required');
	const dir = join(root, safeName);
	mkdirSync(dir, { recursive: true });
	const skillFile = join(dir, 'SKILL.md');
	const evalFile = join(dir, 'eval.md');
	const content = [
		'---',
		`name: ${safeName}`,
		`description: "${description.replace(/"/g, '\\"')}"`,
		'version: 0.1.0',
		'owner: ""',
		'triggers: []',
		'references: []',
		'status: candidate',
		'eval: eval.md',
		'uses: 0',
		'successes: 0',
		'failures: 0',
		'---',
		'',
		`# ${safeName}`,
		'',
		'Describe the procedure here.',
		''
	].join('\n');
	const evalContent = [
		'# Eval',
		'',
		'Describe how this skill is evaluated. A skill without an eval file',
		'cannot be promoted.',
		''
	].join('\n');
	if (!existsSync(skillFile)) writeFileSync(skillFile, content, 'utf8');
	if (!existsSync(evalFile)) writeFileSync(evalFile, evalContent, 'utf8');
	return { dir, skillFile, evalFile };
}

export function defaultSkillIndexPath(): string {
	const env = process.env.HARNESS_SKILL_INDEX;
	if (env && env.trim() !== '') return env.trim();
	const home = process.env.HOME ?? '';
	return join(home, '.local', 'share', 'agent-human-chat-environment', 'skill-index.json');
}
