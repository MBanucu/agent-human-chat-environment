#!/usr/bin/env node
// Offline checks for the harness outcome-scoring rules (WP5).
import {
	applySignal,
	INITIAL_CONFIDENCE,
	LOSS_DELTA,
	newMemoryScore,
	PROMOTE_MIN_CONFIDENCE,
	PROMOTE_MIN_WINS,
	retireIfStale,
	RETIRE_UNUSED_MS,
	shouldPromote,
	signalForUsedMemory,
	WIN_DELTA
} from './lib/harness-scoring.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const T0 = Date.UTC(2026, 11, 29, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

// Fixture 1: a new entry starts active at the initial confidence.
const fresh = newMemoryScore(T0);
check('new entry has initial confidence', fresh.confidence === INITIAL_CONFIDENCE);
check(
	'new entry is active with zero counters',
	fresh.status === 'active' && fresh.uses === 0 && fresh.wins === 0 && fresh.losses === 0
);

// Fixture 2: one win adds confidence, one use and the last-used time.
const afterWin = applySignal(fresh, 'win', T0 + 1000);
check('win raises confidence by 0.1', afterWin.confidence === 0.7);
check('win counts one use and one win', afterWin.uses === 1 && afterWin.wins === 1);
check('win records lastUsedAt', afterWin.lastUsedAt === T0 + 1000);
check('input score is unchanged', fresh.confidence === INITIAL_CONFIDENCE && fresh.uses === 0);

// Fixture 3: confidence is capped at 1 and floors at 0.
let capped = fresh;
for (let i = 0; i < 10; i += 1) capped = applySignal(capped, 'win', T0);
check('confidence caps at 1', capped.confidence === 1);
let floored = fresh;
for (let i = 0; i < 10; i += 1) floored = applySignal(floored, 'loss', T0);
check('confidence floors at 0', floored.confidence === 0);

// Fixture 4: loss and correction both lower confidence and count a loss.
const afterLoss = applySignal(fresh, 'loss', T0 + 2000);
check('loss lowers confidence by 0.2', afterLoss.confidence === 0.4);
check('loss counts one use and one loss', afterLoss.uses === 1 && afterLoss.losses === 1);
check('loss delta is 0.2', LOSS_DELTA === 0.2 && afterLoss.confidence === 0.4);
const afterCorrection = applySignal(fresh, 'correction', T0 + 3000);
check(
	'correction lowers confidence and counts a loss',
	afterCorrection.confidence === 0.4 && afterCorrection.losses === 1
);

// Fixture 5: supersede changes only the status.
const superseded = applySignal(afterWin, 'supersede', T0 + 4000);
check('supersede marks the entry superseded', superseded.status === 'superseded');
check(
	'supersede keeps confidence and counters',
	superseded.confidence === afterWin.confidence && superseded.wins === afterWin.wins
);

// Fixture 6: episode outcome to memory signal.
check(
	'success without correction scores a win',
	signalForUsedMemory({ result: 'success', hadCorrection: false }) === 'win'
);
check(
	'failure scores a loss',
	signalForUsedMemory({ result: 'failure', hadCorrection: false }) === 'loss'
);
check(
	'success with correction scores a loss',
	signalForUsedMemory({ result: 'success', hadCorrection: true }) === 'loss'
);
check(
	'partial without correction gives no signal',
	signalForUsedMemory({ result: 'partial', hadCorrection: false }) === null
);
check(
	'unknown result gives no signal',
	signalForUsedMemory({ result: 'unknown', hadCorrection: false }) === null
);
check(
	'unknown result with correction scores a loss',
	signalForUsedMemory({ result: 'unknown', hadCorrection: true }) === 'loss'
);

// Fixture 7: retirement after 30 unused days, using last use when present.
const unusedOld = retireIfStale(fresh, T0 + RETIRE_UNUSED_MS);
check('unused entry retires after 30 days', unusedOld.status === 'retired');
const unusedYoung = retireIfStale(fresh, T0 + RETIRE_UNUSED_MS - 1);
check('unused entry stays active before 30 days', unusedYoung.status === 'active');
const usedOld = retireIfStale(afterWin, T0 + 60 * DAY);
check('used entry does not retire', usedOld.status === 'active');
const usedLongAgo = applySignal(fresh, 'win', T0 + 1000);
const afterGrace = retireIfStale(usedLongAgo, T0 + 1000 + 10 * DAY);
check('entry is measured from its last use', afterGrace.status === 'active');
const supersededRetired = retireIfStale(superseded, T0);
check('superseded entry stays superseded', supersededRetired.status === 'superseded');

// Fixture 8: promotion needs two wins, no losses and confidence 0.8 or more.
let twoWins = applySignal(fresh, 'win', T0 + 1000);
twoWins = applySignal(twoWins, 'win', T0 + 2000);
check('two wins reach confidence 0.8', twoWins.confidence === 0.8);
check('two wins promote', shouldPromote(twoWins) === true);
check('one win does not promote', shouldPromote(applySignal(fresh, 'win', T0)) === false);
let winThenLoss = applySignal(fresh, 'win', T0);
winThenLoss = applySignal(winThenLoss, 'win', T0);
winThenLoss = applySignal(winThenLoss, 'loss', T0);
check('a loss blocks promotion', shouldPromote(winThenLoss) === false);
check('a superseded entry is not promoted', shouldPromote(superseded) === false);
check('a retired entry is not promoted', shouldPromote({ ...twoWins, status: 'retired' }) === false);
check(
	'promotion constants match the plan',
	PROMOTE_MIN_WINS === 2 && PROMOTE_MIN_CONFIDENCE === 0.8 && WIN_DELTA === 0.1
);

if (failed) {
	console.error('harness scoring checks failed');
	process.exit(1);
}
console.log('harness scoring checks passed');
