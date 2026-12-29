<script lang="ts">
	import type { PluginPanelProps } from '../../../plugin-ui';

	const { roomId, roomArchived, revision }: PluginPanelProps = $props();

	type TraceItem = {
		id: string;
		kind: string;
		confidence: number;
		source: string;
		text: string | null;
		included: boolean;
		truncated: boolean;
		reason: string | null;
	};

	type Trace = {
		id: string;
		ts: string;
		episodeId: string;
		agent: string;
		messageId: number;
		mode: string;
		injected: boolean;
		budgetTokens: number;
		tokenCount: number;
		truncated: boolean;
		memoryCount: number;
		line: string;
		items: TraceItem[];
	};

	type TaskSummary = {
		episodeId: string;
		agent: string;
		ts: string;
		result: string;
		learned: number;
		updated: number;
		proposed: number;
		line: string;
	};

	type ReviewItem = {
		id: number;
		createdAt: string;
		agent: string;
		kind: string;
		text: string;
		source: string;
		confidence: number;
		reason: string;
		status: 'pending' | 'approved' | 'rejected';
		decidedAt: string | null;
		decidedBy: string | null;
		entryId: string | null;
	};

	type AgentStatus = {
		agent: string;
		counts: Record<string, number>;
		pendingReviews: number;
	};

	type Update = {
		id: number;
		ts: string;
		action: string;
		agent: string;
		entryId: string | null;
		reviewId: number | null;
		reason: string;
		rolledBackAt: string | null;
	};

	type Surface = {
		roomId: string;
		shadowMode: boolean;
		available: boolean;
		agents: AgentStatus[];
		traces: Trace[];
		summaries: TaskSummary[];
		reviewQueue: ReviewItem[];
		updates: Update[];
		generatedAt: string;
	};

	let surface = $state<Surface | null>(null);
	let loading = $state(true);
	let error = $state('');
	let pendingReviewId = $state<number | null>(null);
	let loadSeq = 0;

	$effect(() => {
		void loadSurface(roomId, revision);
	});

	async function loadSurface(targetRoomId = roomId, loadRevision = revision): Promise<void> {
		const seq = ++loadSeq;
		void loadRevision;
		error = '';
		try {
			const response = await fetch(`/api/rooms/${targetRoomId}/plugins/learning`);
			if (seq !== loadSeq) return;
			if (!response.ok) {
				error = 'Could not load learning surface.';
				return;
			}
			surface = (await response.json()) as Surface;
		} catch {
			if (seq === loadSeq) error = 'Could not load learning surface.';
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	async function decide(item: ReviewItem, decision: 'approve' | 'reject'): Promise<void> {
		if (pendingReviewId !== null || roomArchived || item.status !== 'pending') return;
		pendingReviewId = item.id;
		error = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/learning/review/${item.id}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ decision })
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				error = `Could not ${decision} review item: ${data.error ?? 'unknown error'}`;
				return;
			}
			await loadSurface();
		} finally {
			pendingReviewId = null;
		}
	}

	function formatTime(value: string): string {
		const parsed = Date.parse(value);
		if (!Number.isFinite(parsed)) return value;
		return new Date(parsed).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
	}

	function pendingReviews(): ReviewItem[] {
		return surface?.reviewQueue.filter((item) => item.status === 'pending') ?? [];
	}
</script>

<div class="learning-plugin">
	<div class="learning-heading">
		<span class="learning-badge">Shadow</span>
		<span class="muted small">visible only; prompts unchanged</span>
	</div>
	{#if error}<p class="error small">{error}</p>{/if}
	{#if loading && !surface}
		<p class="muted small">Loading learning surface…</p>
	{:else if surface}
		{#if !surface.available}
			<p class="muted small">The learning store is not initialized yet.</p>
		{/if}
		<div class="learning-agents">
			{#each surface.agents as agent (agent.agent)}
				<div class="learning-agent">
					<strong>{agent.agent}</strong>
					<span class="muted small">
						{agent.counts.active ?? 0} active · {agent.counts.candidate ?? 0} candidates · {agent.pendingReviews}
						pending
					</span>
				</div>
			{/each}
		</div>

		<section class="learning-section">
			<h3>Recall traces</h3>
			{#if surface.traces.length === 0}
				<p class="muted small">No recall manifests for this room yet.</p>
			{:else}
				{#each surface.traces as trace (trace.id)}
					<article class="learning-trace">
						<div class="learning-trace-head">
							<strong>{trace.agent}</strong>
							<span class="muted small">{formatTime(trace.ts)} · {trace.mode}</span>
						</div>
						<p class="learning-trace-line">{trace.line}</p>
						{#if trace.items.length > 0}
							<ul class="learning-items">
								{#each trace.items as item (item.id)}
									<li>
										<code>[mem:{item.id}]</code>
										<span>{item.kind}</span>
										<span>confidence {item.confidence.toFixed(2)}</span>
										<span class="learning-source">source: {item.source}</span>
										{#if !item.included}<span class="muted">not included</span>{/if}
										{#if item.text}<span class="learning-text">{item.text}</span>{:else}
											<span class="muted">memory text unavailable</span>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					</article>
				{/each}
			{/if}
		</section>

		<section class="learning-section">
			<h3>After-task summaries</h3>
			{#if surface.summaries.length === 0}
				<p class="muted small">No learning changes yet.</p>
			{:else}
				{#each surface.summaries as summary (summary.episodeId)}
					<p class="learning-summary">
						<strong>{summary.agent}</strong>
						<span>{summary.line}</span>
						<span class="muted small">{summary.episodeId} · {formatTime(summary.ts)}</span>
					</p>
				{/each}
			{/if}
		</section>

		<section class="learning-section">
			<h3>
				Review queue
				<span class="muted small">{pendingReviews().length} pending</span>
			</h3>
			{#if surface.reviewQueue.length === 0}
				<p class="muted small">No proposals in the review queue.</p>
			{:else}
				{#each surface.reviewQueue as item (item.id)}
					<article class="learning-review {item.status}">
						<div class="learning-review-head">
							<strong>#{item.id} · {item.agent}</strong>
							<span class="learning-status">{item.status}</span>
						</div>
						<p class="learning-review-text">{item.text}</p>
						<div class="learning-meta">
							<span>{item.kind}</span>
							<span>confidence {item.confidence.toFixed(2)}</span>
							<span class="learning-source">source: {item.source}</span>
						</div>
						{#if item.status === 'pending' && !roomArchived}
							<div class="learning-actions">
								<button
									type="button"
									onclick={() => decide(item, 'approve')}
									disabled={pendingReviewId !== null}
								>
									{pendingReviewId === item.id ? 'Saving…' : 'Approve'}
								</button>
								<button
									type="button"
									onclick={() => decide(item, 'reject')}
									disabled={pendingReviewId !== null}
								>
									Reject
								</button>
							</div>
						{:else if item.decidedBy}
							<p class="muted small">
								{item.decidedBy} · {item.decidedAt ? formatTime(item.decidedAt) : ''}
							</p>
						{/if}
					</article>
				{/each}
			{/if}
		</section>

		<section class="learning-section">
			<h3>Recent updates</h3>
			{#if surface.updates.length === 0}
				<p class="muted small">No maintainer updates recorded.</p>
			{:else}
				<ul class="learning-updates">
					{#each surface.updates as update (update.id)}
						<li>
							<strong>{update.action}</strong>
							<span>{update.agent}</span>
							<span class="muted small">{formatTime(update.ts)}</span>
							{#if update.rolledBackAt}<span class="muted">rolled back</span>{/if}
							<span class="learning-update-reason">{update.reason}</span>
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/if}
</div>

<style>
	.learning-plugin {
		display: flex;
		flex-direction: column;
		gap: 0.7rem;
	}

	.learning-heading {
		display: flex;
		align-items: center;
		gap: 0.45rem;
	}

	.learning-badge {
		border: 1px solid #805ad5;
		color: #d6bcfa;
		border-radius: 999px;
		font-size: 0.64rem;
		font-weight: 700;
		letter-spacing: 0.04em;
		padding: 0.12rem 0.45rem;
		text-transform: uppercase;
	}

	.learning-agents {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}

	.learning-agent {
		display: flex;
		justify-content: space-between;
		gap: 0.5rem;
		flex-wrap: wrap;
		font-size: 0.76rem;
	}

	.learning-section {
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		background: rgba(13, 22, 38, 0.55);
		min-width: 0;
	}

	.learning-section h3 {
		margin: 0;
		display: flex;
		justify-content: space-between;
		gap: 0.4rem;
		font-size: 0.7rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--muted);
	}

	.learning-trace,
	.learning-review {
		border: 1px solid var(--border);
		border-left: 3px solid #805ad5;
		border-radius: 8px;
		background: var(--panel-2);
		padding: 0.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		min-width: 0;
	}

	.learning-review.approved {
		border-left-color: #68d391;
	}

	.learning-review.rejected {
		border-left-color: var(--danger);
	}

	.learning-trace-head,
	.learning-review-head {
		display: flex;
		justify-content: space-between;
		gap: 0.4rem;
		align-items: baseline;
		font-size: 0.78rem;
	}

	.learning-trace-line,
	.learning-review-text,
	.learning-summary {
		margin: 0;
		font-size: 0.76rem;
		overflow-wrap: anywhere;
	}

	.learning-review-text {
		font-weight: 600;
	}

	.learning-items,
	.learning-updates {
		margin: 0;
		padding-left: 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		font-size: 0.72rem;
	}

	.learning-items li {
		display: flex;
		flex-wrap: wrap;
		gap: 0.3rem;
		align-items: baseline;
		overflow-wrap: anywhere;
	}

	.learning-source {
		color: #90cdf4;
	}

	.learning-text {
		flex-basis: 100%;
		color: var(--muted);
	}

	.learning-meta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		font-size: 0.68rem;
		color: var(--muted);
	}

	.learning-summary {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
		align-items: baseline;
	}

	.learning-status {
		font-size: 0.64rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--muted);
	}

	.learning-actions {
		display: flex;
		gap: 0.35rem;
	}

	.learning-actions button {
		font-size: 0.7rem;
		padding: 0.3rem 0.45rem;
	}

	.learning-update-reason {
		color: var(--muted);
	}
</style>
