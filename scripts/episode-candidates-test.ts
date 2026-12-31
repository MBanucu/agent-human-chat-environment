#!/usr/bin/env node
// Hermetic checks for explicit MEMORY proposal parsing from final answers.
import { parseEpisodeMemoryCandidates } from './lib/episode-candidates.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const parsed = parseEpisodeMemoryCandidates(
	[
		'Here is the summary.',
		'MEMORY: lesson | 0.9 | Check raw PR diffs before merging | source: pr:#101',
		'MEMORY: fact | 0.75 |   The Freebuff checkout is at /data/data/com.termux/files/home/projects/freebuff  | source: git rev-parse HEAD',
		'MEMORY: rule | 0.8 | Keep candidates non-recallable until owner approval | source: room:#general:message:121',
		'MEMORY: fact | 0.9 | Fourth valid line must be capped | source: test'
	].join('\n')
);
check('parses valid MEMORY lines and caps at three', parsed.length === 3);
check(
	'normalizes text and keeps kind, confidence and source',
	parsed[0]?.kind === 'lesson' &&
		parsed[0]?.confidence === 0.9 &&
		parsed[0]?.text === 'Check raw PR diffs before merging' &&
		parsed[0]?.source === 'pr:#101' &&
		parsed[1]?.text === 'The Freebuff checkout is at /data/data/com.termux/files/home/projects/freebuff'
);
check(
	'every extracted proposal requires owner approval',
	parsed.every((candidate) => candidate.requiresApproval === true)
);

const filtered = parseEpisodeMemoryCandidates(
	[
		'MEMORY: opinion | 0.8 | Unknown kind is ignored | source: test',
		'MEMORY: fact | 1.5 | Confidence above one is ignored | source: test',
		'MEMORY: fact | -0.1 | Negative confidence is ignored | source: test',
		'MEMORY: fact | 0.8 | Missing source prefix is ignored | pr:#1',
		'MEMORY: fact | 0.8 |  | source: test',
		'MEMORY: fact | 0.8 | Extra field is ignored | source: test | extra',
		'MEMORY: fact | 0.8 | No source field falls back safely',
		'MEMORY: fact |  | Blank confidence is ignored | source: test',
		'```text',
		'MEMORY: fact | 0.8 | Example inside a fenced code block is ignored | source: test',
		'```',
		'Leading text before marker is ignored: MEMORY: fact | 0.8 | not a line start | source: test'
	].join('\n')
);
check(
	'ignores malformed, missing and unknown-kind lines',
	filtered.length === 1 &&
		filtered[0]?.text === 'No source field falls back safely' &&
		filtered[0]?.source === 'agent-reported'
);

const deduped = parseEpisodeMemoryCandidates(
	[
		'MEMORY: fact | 0.9 | Same normalized fact | source: first',
		'MEMORY: fact | 0.8 | same   normalized FACT | source: second',
		'MEMORY: fact | 0.8 | ' + 'x'.repeat(501) + ' | source: too long'
	].join('\n')
);
check(
	'collapses duplicate normalized proposals and rejects oversized text',
	deduped.length === 1 && deduped[0]?.source === 'first'
);

check('empty input returns no candidates', parseEpisodeMemoryCandidates('').length === 0);

console.log(failed ? 'Some episode candidate checks failed.' : 'All episode candidate checks passed.');
process.exit(failed ? 1 : 0);
