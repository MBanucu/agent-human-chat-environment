# Shared team store (WP12)

WP12 adds a separate shared memory bank for facts and rules the whole team
relies on. It lives in the same `learning.db` as the private banks, under a
distinct bank id, and changes only through an append-only proposal plus owner
approval.

## Bank and scope

- Shared bank id: `shared:team` (scope `shared` in `memory_banks`, row agent
  `team`).
- Private banks remain `private:<agent>`; no private lookup can address the
  shared bank and no shared lookup can read a private bank.
- Shared recall returns only `active` entries. Pending `candidate` proposals
  and rejected, superseded or retired entries stay out of recall and remain
  visible in `list-shared` and the audit trace.

## Write rule

Shared writes are **append-only proposals with owner approval**:

1. Any agent may call `propose-shared` / `store.proposeShared(agent, input)` /
   MCP `learning_propose_shared`. The proposal is appended as a `candidate`
   entry; it never changes an existing shared fact.
2. Only the shared owner can call `decide-shared` (`approve`, `reject`,
   `retire`) / `store.decideShared(actor, id, decision)` / MCP
   `learning_decide_shared`. Any other actor gets `StorePermissionError`.
3. `approve` turns a candidate `active`. `reject` turns a candidate `rejected`.
   `retire` turns an active or candidate entry `retired`. Repeating the same
   decision is idempotent and adds no audit line; conflicting transitions
   (approving a rejected entry, for example) fail with `StoreValidationError`.
4. A proposal may name an active shared entry in `supersedes`. Approval then
   marks the old entry `superseded` with `superseded_by` set to the new entry
   and ends its validity, in the same transaction. The old entry is never
   edited in place by an agent.
5. Private `update` and `forget` operate only on `private:<agent>` banks. A
   private agent that passes a shared id gets `StoreNotFoundError`; private
   agents cannot edit, forget or approve shared facts.

The default owner is `michael`. Set `LEARNING_SHARED_OWNER` (or construct
`new LearningStore(dbPath, { sharedOwner })`) to use another owner name.

## CLI

```sh
# append a candidate proposal
node scripts/learning.ts propose-shared --agent freebuff-26 --kind rule \
  --text "Check raw PR diffs before merging" --source "pr:#122" --json

# inspect pending and active shared entries
node scripts/learning.ts list-shared --status candidate --json
node scripts/learning.ts recall-shared "raw PR diffs" --json

# owner decisions
node scripts/learning.ts decide-shared --actor michael --id mem_... --decision approve
node scripts/learning.ts decide-shared --actor michael --id mem_... --decision reject
node scripts/learning.ts decide-shared --actor michael --id mem_... --decision retire

# provenance and audit
node scripts/learning.ts trace-shared --id mem_... --json
node scripts/learning.ts get-shared --id mem_...
```

`propose-shared` accepts `--confidence`, `--idempotency-key` and
`--supersedes`. `recall-shared` accepts `--limit` and `--kind`.
`status` lists private banks and the shared bank together.

## MCP

The learning MCP server exposes the same operations as
`learning_propose_shared`, `learning_recall_shared`, `learning_list_shared`,
`learning_decide_shared` and `learning_trace_shared`.

## Audit and safety

Every proposal, approval, rejection, retirement and supersede writes a memory
audit row with the acting participant; `trace-shared` returns proposer and
owner events with before/after snapshots. Text and source pass through the
same secret redaction as private memories. Shared reads and writes never touch
Hermes `MEMORY.md` or `USER.md`.

## Migration

Older databases had `memory_banks.scope CHECK (scope IN ('private'))`. On open,
`LearningStore` rebuilds only the `memory_banks` table with the wider scope
check, preserving every existing bank row and keeping foreign keys valid;
private entries are untouched. The migration is idempotent and runs inside a
transaction with foreign keys disabled for the table swap.

## Files

- `scripts/lib/learning-store.ts`: shared bank schema, migration, proposal,
  recall/list/get/trace and owner decision methods.
- `scripts/lib/learning-helper.ts`: `LearningService` shared wrappers with
  citations.
- `scripts/learning.ts`: `propose-shared`, `recall-shared`, `list-shared`,
  `get-shared`, `trace-shared`, `decide-shared`.
- `scripts/learning-mcp.ts`: `learning_*_shared` MCP tools.
- `scripts/shared-team-store-test.ts`: hermetic checks, registered as
  `npm run test:shared` in the `test` and `test:ci` chains.

## Checks

```sh
npm run test:shared
npm run test:learning
npm run test:surface
npm run verify
```

The tests use temporary databases; they never open the live learning DB or the
live service.
