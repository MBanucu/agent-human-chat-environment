// Pure outcome-scoring rules for the learning harness (WP5).
// No I/O and no clock reads: callers pass the current time so tests are
// deterministic. See docs/agent-harness-scoring.md for the rule table.

export type MemorySignal = 'win' | 'loss' | 'correction' | 'supersede';
export type MemoryStatus = 'active' | 'superseded' | 'retired';
export type EpisodeResult = 'success' | 'failure' | 'partial' | 'unknown';

export type MemoryScore = {
	confidence: number;
	status: MemoryStatus;
	uses: number;
	wins: number;
	losses: number;
	createdAt: number;
	lastUsedAt: number | null;
};

export type EpisodeOutcome = {
	result: EpisodeResult;
	hadCorrection: boolean;
};

export const INITIAL_CONFIDENCE = 0.6;
export const WIN_DELTA = 0.1;
export const LOSS_DELTA = 0.2;
export const RETIRE_UNUSED_MS = 30 * 24 * 60 * 60 * 1000;
export const PROMOTE_MIN_WINS = 2;
export const PROMOTE_MIN_CONFIDENCE = 0.8;

function clampConfidence(value: number): number {
	const clamped = Math.min(1, Math.max(0, value));
	return Math.round(clamped * 100) / 100;
}

export function newMemoryScore(createdAt: number): MemoryScore {
	return {
		confidence: INITIAL_CONFIDENCE,
		status: 'active',
		uses: 0,
		wins: 0,
		losses: 0,
		createdAt,
		lastUsedAt: null
	};
}

// Apply one feedback signal to an entry and return the new score. The input
// object is never changed.
export function applySignal(score: MemoryScore, signal: MemorySignal, nowMs: number): MemoryScore {
	if (signal === 'supersede') {
		return { ...score, status: 'superseded' };
	}
	if (signal === 'win') {
		return {
			...score,
			uses: score.uses + 1,
			wins: score.wins + 1,
			confidence: clampConfidence(score.confidence + WIN_DELTA),
			lastUsedAt: nowMs
		};
	}
	// 'loss' and 'correction' both lower confidence; correction is a loss
	// caused by a participant correction.
	return {
		...score,
		uses: score.uses + 1,
		losses: score.losses + 1,
		confidence: clampConfidence(score.confidence - LOSS_DELTA),
		lastUsedAt: nowMs
	};
}

// Map an episode outcome to the signal for the memories that were used.
// Unknown and partial results give no signal: the bridge records failed or
// unclassified turns as 'unknown' until an objective outcome is attached.
export function signalForUsedMemory(outcome: EpisodeOutcome): 'win' | 'loss' | null {
	if (outcome.hadCorrection) return 'loss';
	if (outcome.result === 'success') return 'win';
	if (outcome.result === 'failure') return 'loss';
	return null;
}

// Unused for the grace period, or already superseded, means retired.
export function retireIfStale(score: MemoryScore, nowMs: number): MemoryScore {
	if (score.status === 'superseded') return score;
	if (score.status !== 'active') return score;
	const anchor = score.lastUsedAt ?? score.createdAt;
	if (score.uses === 0 && nowMs - anchor >= RETIRE_UNUSED_MS) {
		return { ...score, status: 'retired' };
	}
	return score;
}

// An entry is promoted to the curated core memory only when it is active, has
// at least two wins, no losses and confidence at or above the threshold.
export function shouldPromote(score: MemoryScore): boolean {
	return (
		score.status === 'active' &&
		score.wins >= PROMOTE_MIN_WINS &&
		score.losses === 0 &&
		score.confidence >= PROMOTE_MIN_CONFIDENCE
	);
}
