// Review-queue decisions for the learning harness. Approving a low-confidence
// candidate turns its candidate memory entry into active memory; rejecting it
// marks the entry rejected. Both decisions keep the memory audit trail.
import {
	StoreNotFoundError,
	StoreValidationError,
	type LearningStore,
	type MemoryEntry
} from './learning-store.ts';
import { MaintenanceError, type MaintenanceStore, type ReviewQueueItem } from './learning-maintenance.ts';

export type ReviewDecision = 'approved' | 'rejected';

export type ReviewDecisionInput = {
	store: LearningStore;
	maintenance: MaintenanceStore;
	reviewId: number;
	decision: ReviewDecision;
	actor: string;
	nowMs?: number;
};

export type ReviewDecisionResult = {
	item: ReviewQueueItem;
	entry: MemoryEntry;
	alreadyDecided: boolean;
};

export function parseReviewDecision(value: unknown): ReviewDecision {
	if (value === 'approve' || value === 'approved') return 'approved';
	if (value === 'reject' || value === 'rejected') return 'rejected';
	throw new MaintenanceError('decision must be approve or reject');
}

function reviewEntryError(message: string): never {
	throw new MaintenanceError(message);
}

export function decideReviewItem(input: ReviewDecisionInput): ReviewDecisionResult {
	const { store, maintenance, reviewId, decision, actor } = input;
	if (!Number.isInteger(reviewId) || reviewId < 1) throw new MaintenanceError('review id must be a positive integer');
	if (decision !== 'approved' && decision !== 'rejected') {
		throw new MaintenanceError('decision must be approved or rejected');
	}
	const nowMs = input.nowMs ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const item = maintenance.getReviewItem(reviewId);
	if (item.status === decision) {
		if (!item.entryId) reviewEntryError(`review item ${reviewId} has no memory entry`);
		const existing = store.get(item.agent, item.entryId);
		if (!existing) throw new StoreNotFoundError(`memory not found for review item ${reviewId}`);
		return { item, entry: existing, alreadyDecided: true };
	}
	if (item.status !== 'pending') {
		reviewEntryError(`review item ${reviewId} is already ${item.status}`);
	}
	if (!item.entryId) reviewEntryError(`review item ${reviewId} has no memory entry`);
	const before = store.get(item.agent, item.entryId);
	if (!before) throw new StoreNotFoundError(`memory not found for review item ${reviewId}`);
	if (before.bankId !== item.bankId) reviewEntryError(`review item ${reviewId} entry bank does not match`);
	if (before.status !== 'candidate') {
		reviewEntryError(`review item ${reviewId} entry is ${before.status}, not candidate`);
	}
	const nextStatus = decision === 'approved' ? 'active' : 'rejected';
	const after: MemoryEntry = {
		...before,
		status: nextStatus,
		validUntil: nextStatus === 'active' ? null : (before.validUntil ?? at),
		updatedAt: at
	};
	const updated = store.restoreEntrySnapshot(item.agent, before.id, after, { actor, nowMs });
	if (!updated) throw new StoreNotFoundError(`memory not found for review item ${reviewId}`);
	try {
		const decided = maintenance.decideReview(reviewId, decision, actor, at);
		return { item: decided, entry: updated, alreadyDecided: false };
	} catch (error) {
		try {
			store.restoreEntrySnapshot(item.agent, before.id, before, { actor, nowMs });
		} catch {
			// Keep the original decision error; the stored entry remains audited.
		}
		if (error instanceof MaintenanceError || error instanceof StoreValidationError) throw error;
		throw new MaintenanceError(`review decision failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}
