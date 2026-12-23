<script lang="ts">
	import type { PluginPanelProps } from '../../../plugin-ui';

	const { roomId, roomArchived, revision }: PluginPanelProps = $props();

	type PollOption = {
		index: number;
		label: string;
		votes: number;
	};

	type Poll = {
		id: number;
		room_id: string;
		question: string;
		options: PollOption[];
		total_votes: number;
		my_vote: number | null;
		created_by: {
			id: string;
			username: string;
			display_name: string;
			kind: string;
		};
		created_at: string;
	};

	let polls = $state<Poll[]>([]);
	let loaded = $state(false);
	let loadError = $state('');
	let formError = $state('');
	let pollError = $state('');
	let creating = $state(false);
	let votingPollId = $state<number | null>(null);
	let newQuestion = $state('');
	let newOptions = $state<string[]>(['', '']);
	let loadSeq = 0;

	const canCreate = $derived(
		!roomArchived &&
			!creating &&
			newQuestion.trim().length > 0 &&
			newOptions.length >= 2 &&
			newOptions.every((option) => option.trim().length > 0)
	);

	$effect(() => {
		void loadPolls(roomId, revision);
	});

	async function loadPolls(targetRoomId = roomId, loadRevision = revision): Promise<void> {
		const seq = ++loadSeq;
		void loadRevision;
		loadError = '';
		try {
			const response = await fetch(`/api/rooms/${targetRoomId}/plugins/polls`);
			if (seq !== loadSeq) return;
			if (!response.ok) {
				loadError = 'Could not load polls.';
				return;
			}
			const data = (await response.json()) as { polls?: Poll[] };
			if (seq !== loadSeq) return;
			polls = data.polls ?? [];
			loaded = true;
		} catch {
			if (seq === loadSeq) loadError = 'Could not load polls.';
		}
	}

	function updateOption(index: number, value: string): void {
		newOptions[index] = value;
	}

	function addOption(): void {
		if (newOptions.length < 10) newOptions = [...newOptions, ''];
	}

	function removeOption(index: number): void {
		if (newOptions.length > 2) newOptions = newOptions.filter((_, i) => i !== index);
	}

	async function createPoll(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!canCreate) return;
		creating = true;
		formError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/polls`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					question: newQuestion.trim(),
					options: newOptions.map((option) => option.trim())
				})
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				formError = `Could not create poll: ${data.error ?? 'unknown error'}`;
				return;
			}
			newQuestion = '';
			newOptions = ['', ''];
			await loadPolls();
		} finally {
			creating = false;
		}
	}

	async function vote(poll: Poll, optionIndex: number): Promise<void> {
		if (roomArchived || votingPollId !== null || poll.my_vote === optionIndex) return;
		votingPollId = poll.id;
		pollError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/polls/${poll.id}/votes`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ option_index: optionIndex })
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				pollError = `Could not vote: ${data.error ?? 'unknown error'}`;
				return;
			}
			await loadPolls();
		} finally {
			votingPollId = null;
		}
	}

	function percent(option: PollOption, poll: Poll): number {
		if (poll.total_votes === 0) return 0;
		return Math.round((option.votes / poll.total_votes) * 100);
	}

	function formatDateTime(value: string): string {
		return new Date(value).toLocaleString();
	}
</script>

<div class="polls-plugin">
	{#if roomArchived}
		<p class="muted small">Polls are read-only while the room is archived.</p>
	{:else}
		<form class="poll-create" onsubmit={createPoll}>
			<label class="poll-field">
				<span class="muted small">Question</span>
				<input
					placeholder="Ask the room…"
					maxlength="240"
					bind:value={newQuestion}
					autocomplete="off"
				/>
			</label>
			<div class="poll-options-edit">
				{#each newOptions as option, index (index)}
					<div class="poll-option-row">
						<input
							placeholder={`Option ${index + 1}`}
							maxlength="120"
							value={option}
							oninput={(event) => updateOption(index, event.currentTarget.value)}
							autocomplete="off"
						/>
						{#if newOptions.length > 2}
							<button
								type="button"
								class="poll-remove-option"
								aria-label={`Remove option ${index + 1}`}
								onclick={() => removeOption(index)}>×</button
							>
						{/if}
					</div>
				{/each}
			</div>
			<div class="poll-create-actions">
				<button
					type="button"
					class="poll-add-option"
					onclick={addOption}
					disabled={newOptions.length >= 10}>+ Option</button
				>
				<button type="submit" disabled={!canCreate}>
					{creating ? 'Creating…' : 'Create poll'}
				</button>
			</div>
			{#if formError}<p class="error small">{formError}</p>{/if}
		</form>
	{/if}

	{#if pollError}<p class="error small">{pollError}</p>{/if}
	{#if loadError}
		<p class="error small">{loadError}</p>
	{:else if !loaded}
		<p class="muted small">Loading polls…</p>
	{:else if polls.length === 0}
		<p class="muted small">No polls yet. Anyone in the room can start one.</p>
	{:else}
		<div class="poll-list">
			{#each polls as poll (poll.id)}
				<article class="poll-card">
					<div class="poll-card-head">
						<strong>{poll.question}</strong>
						<span class="poll-id">#{poll.id}</span>
					</div>
					<div class="poll-meta muted small">
						<span>{poll.created_by.display_name}</span>
						<span>{formatDateTime(poll.created_at)}</span>
					</div>
					<div class="poll-vote-options">
						{#each poll.options as option (option.index)}
							<button
								type="button"
								class="poll-option {poll.my_vote === option.index ? 'chosen' : ''}"
								aria-pressed={poll.my_vote === option.index}
								disabled={roomArchived || votingPollId !== null}
								onclick={() => vote(poll, option.index)}
							>
								<span class="poll-option-fill" style={`width: ${percent(option, poll)}%`}></span>
								<span class="poll-option-label">
									{option.label}
									{#if poll.my_vote === option.index}
										<span class="poll-check">your vote</span>
									{/if}
								</span>
								<span class="poll-option-count">{option.votes}</span>
							</button>
						{/each}
					</div>
					<div class="poll-card-foot muted small">
						<span>{poll.total_votes} vote{poll.total_votes === 1 ? '' : 's'}</span>
						{#if poll.my_vote !== null && !roomArchived}
							<span>You can change your vote.</span>
						{/if}
					</div>
				</article>
			{/each}
		</div>
	{/if}
</div>

<style>
	.polls-plugin {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
	}

	.poll-create {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.55rem;
		background: rgba(13, 22, 38, 0.55);
	}

	.poll-field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.poll-options-edit {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}

	.poll-option-row {
		display: flex;
		gap: 0.3rem;
	}

	.poll-option-row input {
		flex: 1;
		min-width: 0;
	}

	.polls-plugin input {
		font-size: 0.78rem;
		padding: 0.42rem 0.5rem;
	}

	.poll-remove-option {
		font-size: 0.76rem;
		padding: 0.2rem 0.45rem;
	}

	.poll-create-actions {
		display: flex;
		justify-content: space-between;
		gap: 0.35rem;
	}

	.poll-create-actions button {
		font-size: 0.73rem;
		padding: 0.32rem 0.45rem;
	}

	.poll-list {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.poll-card {
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.55rem;
		background: var(--panel-2);
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}

	.poll-card-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.3rem;
		font-size: 0.82rem;
	}

	.poll-card-head strong {
		overflow-wrap: anywhere;
	}

	.poll-id {
		color: var(--muted);
		font-size: 0.64rem;
		white-space: nowrap;
	}

	.poll-meta,
	.poll-card-foot {
		display: flex;
		justify-content: space-between;
		gap: 0.35rem;
		flex-wrap: wrap;
	}

	.poll-vote-options {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}

	.poll-option {
		position: relative;
		overflow: hidden;
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.35rem;
		width: 100%;
		text-align: left;
		font-size: 0.76rem;
		padding: 0.42rem 0.5rem;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: transparent;
		color: inherit;
		cursor: pointer;
	}

	.poll-option:disabled {
		cursor: default;
		opacity: 0.85;
	}

	.poll-option.chosen {
		border-color: var(--accent);
	}

	.poll-option-fill {
		position: absolute;
		left: 0;
		top: 0;
		bottom: 0;
		background: rgba(99, 179, 237, 0.18);
		pointer-events: none;
	}

	.poll-option-label,
	.poll-option-count {
		position: relative;
		z-index: 1;
	}

	.poll-option-label {
		overflow-wrap: anywhere;
	}

	.poll-check {
		margin-left: 0.35rem;
		font-size: 0.62rem;
		color: var(--accent);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}

	.poll-option-count {
		color: var(--muted);
		font-size: 0.7rem;
		white-space: nowrap;
	}
</style>
