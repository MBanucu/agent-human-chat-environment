#!/usr/bin/env node
// Hermetic tests for the board first-owner refusal rule.
import { DatabaseSync } from 'node:sqlite';
import {
    canChangeBoardOwner,
    createBoardCard,
    migrateBoard,
    updateBoardCard
} from '../src/lib/plugins/board/model.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failed = true;
}

const db = new DatabaseSync(':memory:');
db.exec(`
    CREATE TABLE rooms (id TEXT PRIMARY KEY);
    CREATE TABLE participants (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL
    );
`);
migrateBoard(db);
db.prepare('INSERT INTO rooms (id) VALUES (?)').run('room-test');
const insertParticipant = db.prepare(
    'INSERT INTO participants (id, username, display_name, kind) VALUES (?, ?, ?, ?)'
);
insertParticipant.run('p-hermes', 'hermes', 'Hermes', 'agent');
insertParticipant.run('p-muse', 'muse', 'Muse', 'agent');
insertParticipant.run('p-human', 'michael', 'Michael', 'human');

const created = createBoardCard(db, {
    roomId: 'room-test',
    title: 'Task card',
    details: '',
    owner: null,
    status: 'todo',
    createdBy: 'p-human'
});
check('card is created unowned', created.created && created.card.owner === null);
if (!created.created) process.exit(1);
const cardId = created.card.id;

const claimed = updateBoardCard(db, 'room-test', cardId, { owner: 'hermes' }, 'hermes');
check(
    'first claim assigns the owner on an unowned card',
    claimed.status === 'updated' && claimed.card.owner === 'hermes'
);

const secondClaim = updateBoardCard(
    db,
    'room-test',
    cardId,
    { owner: 'muse', title: 'Hijacked', status: 'doing' },
    'muse'
);
check(
    'a second claim by another name is refused',
    secondClaim.status === 'owner_conflict' && secondClaim.owner === 'hermes',
    secondClaim.status
);

const afterRefusal = updateBoardCard(db, 'room-test', cardId, {}, 'muse');
check(
    'refused claim leaves the card unchanged',
    afterRefusal.status === 'updated' &&
        afterRefusal.card.owner === 'hermes' &&
        afterRefusal.card.title === 'Task card' &&
        afterRefusal.card.status === 'todo'
);

const releaseByOther = updateBoardCard(db, 'room-test', cardId, { owner: null }, 'muse');
check(
    'another name cannot clear the owner',
    releaseByOther.status === 'owner_conflict' && releaseByOther.owner === 'hermes'
);

const humanOverride = updateBoardCard(db, 'room-test', cardId, { owner: 'muse' }, 'michael');
check(
    'a human name that is not the owner is also refused',
    humanOverride.status === 'owner_conflict' && humanOverride.owner === 'hermes'
);

const otherNameSameOwner = updateBoardCard(
    db,
    'room-test',
    cardId,
    { owner: 'hermes', status: 'doing' },
    'muse'
);
check(
    'another name may update status while sending the same owner',
    otherNameSameOwner.status === 'updated' &&
        otherNameSameOwner.card.owner === 'hermes' &&
        otherNameSameOwner.card.status === 'doing'
);

const handoff = updateBoardCard(db, 'room-test', cardId, { owner: 'muse' }, 'hermes');
check(
    'the current owner can hand the card to another name',
    handoff.status === 'updated' && handoff.card.owner === 'muse'
);

const ownerRelease = updateBoardCard(db, 'room-test', cardId, { owner: null }, 'muse');
check(
    'the current owner can clear the owner',
    ownerRelease.status === 'updated' && ownerRelease.card.owner === null
);

const unownedClaim = updateBoardCard(db, 'room-test', cardId, { owner: 'muse' }, 'muse');
check(
    'a cleared card can be claimed again',
    unownedClaim.status === 'updated' && unownedClaim.card.owner === 'muse'
);

check(
    'owner matching ignores case, whitespace and a leading at-sign',
    canChangeBoardOwner(' @Hermes ', 'muse', 'hermes') &&
        canChangeBoardOwner('Hermes', 'hermes', 'muse') &&
        !canChangeBoardOwner('Hermes', 'muse', 'michael')
);

const missing = updateBoardCard(db, 'room-test', 9999, { title: 'Missing' }, 'hermes');
check('updating a missing card returns not_found', missing.status === 'not_found');

if (failed) {
    console.error('Board ownership test failed.');
    process.exit(1);
}
console.log('All board ownership checks passed.');
