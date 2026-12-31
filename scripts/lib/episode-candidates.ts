// Deterministic extraction of explicit MEMORY proposal lines from an agent's
// final chat answer. Every proposal is a non-recallable candidate that requires
// owner approval, carries its episode provenance in the maintainer, and is
// parsed without an LLM judge so extraction is reproducible and testable.
import { MEMORY_KINDS, type MemoryKind } from './learning-store.ts';

export const MEMORY_PROPOSAL_MARKER = 'MEMORY:';
export const MAX_EPISODE_MEMORY_CANDIDATES = 3;
export const MAX_MEMORY_CANDIDATE_TEXT_CHARS = 500;
const DEFAULT_SOURCE = 'agent-reported';

export type EpisodeMemoryCandidate = {
	kind: MemoryKind;
	confidence: number;
	text: string;
	source: string;
	requiresApproval: true;
};

function normalizeText(value: string): string {
	return value.replace(/\s+/g, ' ').trim();
}

// Parses lines of the form:
//   MEMORY: <kind> | <confidence 0-1> | <text> | source: <source>
// Lines that do not match are ignored rather than guessed at. At most three
// valid proposals are kept per answer, and duplicate normalized texts collapse
// to the first occurrence.
export function parseEpisodeMemoryCandidates(text: string): EpisodeMemoryCandidate[] {
	if (!text) return [];
	const candidates: EpisodeMemoryCandidate[] = [];
	const seen = new Set<string>();
	let fenceMarker: string | null = null;
	for (const rawLine of text.split(/\r?\n/)) {
		if (candidates.length >= MAX_EPISODE_MEMORY_CANDIDATES) break;
		const line = rawLine.trim();
		const fence = line.match(/^(`{3,}|~{3,})/);
		if (fence) {
			const marker = fence[1]?.[0] ?? '';
			if (fenceMarker === null) fenceMarker = marker;
			else if (fenceMarker === marker) fenceMarker = null;
			continue;
		}
		if (fenceMarker !== null) continue;
		if (!line.startsWith(MEMORY_PROPOSAL_MARKER)) continue;
		const body = line.slice(MEMORY_PROPOSAL_MARKER.length).trim();
		const parts = body.split('|');
		if (parts.length < 3 || parts.length > 4) continue;
		const kind = parts[0]?.trim().toLowerCase();
		if (!kind || !(MEMORY_KINDS as readonly string[]).includes(kind)) continue;
		const confidencePart = parts[1]?.trim() ?? '';
		if (!confidencePart) continue;
		const confidence = Number(confidencePart);
		if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) continue;
		const candidateText = normalizeText(parts[2] ?? '');
		if (!candidateText || candidateText.length > MAX_MEMORY_CANDIDATE_TEXT_CHARS) continue;
		let source = DEFAULT_SOURCE;
		if (parts.length === 4) {
			const sourcePart = (parts[3] ?? '').trim();
			if (!/^source\s*:/i.test(sourcePart)) continue;
			const parsedSource = sourcePart.replace(/^source\s*:/i, '').trim();
			if (!parsedSource) continue;
			source = normalizeText(parsedSource).slice(0, 200);
		}
		const dedupeKey = `${kind}\u0000${candidateText.toLowerCase()}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		candidates.push({
			kind: kind as MemoryKind,
			confidence,
			text: candidateText,
			source,
			requiresApproval: true
		});
	}
	return candidates;
}
