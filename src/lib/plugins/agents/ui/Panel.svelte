<script lang="ts">
	import type { PluginPanelProps } from '../../../plugin-ui';

	const { roomId, participant, roomArchived, revision }: PluginPanelProps = $props();

	type SpawnedBySummary = {
		participant_id: string;
		username: string;
		display_name: string;
	};

	type AgentEntry = {
		participant_id: string;
		username: string;
		display_name: string;
		spawn_kind: string | null;
		model: string | null;
		spawned: boolean;
		workspace_path: string | null;
		herdr_tab_id: string | null;
		herdr_pane_id: string | null;
		spawned_at: string | null;
		terminated_at: string | null;
		closed_at: string | null;
		closable: boolean;
		spawned_by: SpawnedBySummary | null;
		freebuff_session_id: string | null;
	};

	type AgentModelOption = {
		key: string;
		name: string;
		available: boolean;
		locked_label: string | null;
	};

	type AgentModelGroup = {
		id: string;
		label: string;
		models: AgentModelOption[];
	};

	const isHuman = $derived(participant.kind === 'human');

	let agents = $state<AgentEntry[]>([]);
	let loaded = $state(false);
	let loadError = $state('');
	let spawning = $state(false);
	let spawnModel = $state('');
	let modelGroups = $state<AgentModelGroup[]>([]);
	let modelsLoading = $state(true);
	let modelsError = $state('');
	let modelsRoomId = $state<string | null>(null);
	let spawnError = $state('');
	let spawnNotice = $state('');
	let terminatingId = $state('');
	let terminateError = $state<{ id: string; text: string }>({ id: '', text: '' });
	let terminateNotice = $state('');
	let closingId = $state('');
	let closeError = $state<{ id: string; text: string }>({ id: '', text: '' });
	let closeNotice = $state('');
	let copyNotice = $state<{ id: string; text: string }>({ id: '', text: '' });
	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	let loadSeq = 0;
	let lastRoomId: string | null = null;

	$effect(() => {
		void loadAgents(roomId, revision);
	});

	$effect(() => {
		if (modelsRoomId !== roomId) {
			modelsRoomId = roomId;
			void loadModels(roomId);
		}
	});

	async function loadModels(targetRoomId: string): Promise<void> {
		modelGroups = [];
		modelsError = '';
		modelsLoading = true;
		spawnModel = '';
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(targetRoomId)}/plugins/agents/models`
			);
			if (modelsRoomId !== targetRoomId) return;
			const data = (await response.json().catch(() => ({}))) as {
				groups?: AgentModelGroup[];
				error?: string;
			};
			if (!response.ok || !Array.isArray(data.groups)) {
				modelsError = 'Could not load the model list. Spawning will use the default model.';
				return;
			}
			modelGroups = data.groups;
		} catch {
			if (modelsRoomId === targetRoomId) {
				modelsError = 'Could not load the model list. Spawning will use the default model.';
			}
		} finally {
			if (modelsRoomId === targetRoomId) modelsLoading = false;
		}
	}

	async function loadAgents(
		targetRoomId = roomId,
		loadRevision = revision
	): Promise<void> {
		void loadRevision;
		if (lastRoomId !== targetRoomId) {
			lastRoomId = targetRoomId;
			agents = [];
			loaded = false;
			loadError = '';
		}
		const seq = ++loadSeq;
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(targetRoomId)}/plugins/agents`
			);
			if (seq !== loadSeq) return;
			const data = (await response.json().catch(() => ({}))) as {
				agents?: AgentEntry[];
				error?: string;
			};
			if (!response.ok) {
				loadError = 'Could not load agents.';
				return;
			}
			if (seq !== loadSeq) return;
			agents = Array.isArray(data.agents) ? data.agents : [];
			loaded = true;
			loadError = '';
		} catch {
			if (seq === loadSeq) loadError = 'Could not load agents.';
		}
	}

	function spawnErrorMessage(code: string | undefined): string {
		switch (code) {
			case 'agent_spawn_in_progress':
				return 'A spawn is already running. Wait for it to finish.';
			case 'room_archived':
				return 'This room is archived, so it cannot spawn an agent.';
			case 'herdr_spawn_failed':
				return 'Could not start the agent in herdr. No agent was added.';
			case 'invalid_model':
				return 'Choose a model from the list.';
			case 'humans_only':
				return 'Only human viewers can spawn agents.';
			default:
				return 'Could not spawn an agent. Try again.';
		}
	}

	async function spawnAgent(): Promise<void> {
		if (!isHuman || spawning || roomArchived) return;
		spawning = true;
		spawnError = '';
		spawnNotice = '';
		const model = spawnModel.trim();
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(roomId)}/plugins/agents/spawn`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(model ? { model } : {})
				}
			);
			const data = (await response.json().catch(() => ({}))) as {
				agent?: AgentEntry;
				error?: string;
			};
			if (!response.ok) {
				spawnError = spawnErrorMessage(data.error);
				return;
			}
			const name = data.agent?.display_name || data.agent?.username || 'new agent';
			const modelSuffix = data.agent?.model ? ` on ${data.agent.model}` : '';
			spawnNotice = `Started ${name}${modelSuffix}. It appears below in the Herdr tab.`;
			await loadAgents();
		} catch {
			spawnError = spawnErrorMessage(undefined);
		} finally {
			spawning = false;
		}
	}

	function terminateErrorMessage(code: string | undefined): string {
		switch (code) {
			case 'agent_terminate_in_progress':
				return 'Termination is already running for this agent. Wait for it to finish.';
			case 'room_archived':
				return 'This room is archived, so it cannot terminate an agent.';
			case 'agent_not_found':
				return 'This agent no longer exists.';
			case 'agent_not_spawned':
				return 'This agent was not spawned by the plugin, so it cannot be terminated here.';
			case 'herdr_terminate_failed':
				return 'Could not close the agent in herdr. Nothing was changed.';
			case 'humans_only':
				return 'Only human viewers can terminate agents.';
			default:
				return 'Could not terminate the agent. Try again.';
		}
	}

	async function terminateAgent(agent: AgentEntry): Promise<void> {
		if (!isHuman || roomArchived || terminatingId) return;
		if (!agent.spawned || agent.terminated_at) return;
		terminatingId = agent.participant_id;
		terminateError = { id: '', text: '' };
		terminateNotice = '';
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(roomId)}/plugins/agents/${encodeURIComponent(agent.username)}/terminate`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}'
				}
			);
			const data = (await response.json().catch(() => ({}))) as {
				agent?: AgentEntry;
				error?: string;
			};
			if (!response.ok) {
				terminateError = { id: agent.participant_id, text: terminateErrorMessage(data.error) };
				return;
			}
			terminateNotice = `Terminated ${agent.display_name || agent.username}.`;
			await loadAgents();
		} catch {
			terminateError = { id: agent.participant_id, text: terminateErrorMessage(undefined) };
		} finally {
			if (terminatingId === agent.participant_id) terminatingId = '';
		}
	}

	function closeErrorMessage(code: string | undefined): string {
		switch (code) {
			case 'room_archived':
				return 'This room is archived, so it cannot close an agent.';
			case 'agent_not_found':
				return 'This agent no longer exists.';
			case 'agent_not_spawned':
				return 'This agent was not spawned by the plugin, so it cannot be closed here.';
			case 'agent_not_terminated':
				return 'Terminate the agent before closing it.';
			case 'agent_not_closable':
				return 'This existing agent has no token file, so it can only be closed after manual provisioning.';
			case 'agent_close_failed':
				return 'Could not close the agent. Try again.';
			case 'humans_only':
				return 'Only human viewers can close agents.';
			default:
				return 'Could not close the agent. Try again.';
		}
	}

	async function closeAgent(agent: AgentEntry): Promise<void> {
		if (!isHuman || roomArchived || closingId) return;
		if (!agent.closable) return;
		closingId = agent.participant_id;
		closeError = { id: '', text: '' };
		closeNotice = '';
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(roomId)}/plugins/agents/${encodeURIComponent(agent.username)}/close`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{}'
				}
			);
			const data = (await response.json().catch(() => ({}))) as {
				agent?: AgentEntry;
				error?: string;
			};
			if (!response.ok) {
				closeError = { id: agent.participant_id, text: closeErrorMessage(data.error) };
				return;
			}
			closeNotice = `Closed ${agent.display_name || agent.username}.`;
			await loadAgents();
		} catch {
			closeError = { id: agent.participant_id, text: closeErrorMessage(undefined) };
		} finally {
			if (closingId === agent.participant_id) closingId = '';
		}
	}

	function shellQuote(value: string): string {
		if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
		return `'${value.replace(/'/g, `'\\''`)}'`;
	}

	async function copyResume(agent: AgentEntry): Promise<void> {
		if (!agent.freebuff_session_id) return;
		const modelArg = agent.model ? ` --model ${shellQuote(agent.model)}` : '';
		const command = agent.workspace_path
			? `freebuff --continue ${agent.freebuff_session_id} --cwd ${agent.workspace_path}${modelArg}`
			: `${agent.freebuff_session_id}${modelArg}`;
		try {
			await navigator.clipboard.writeText(command);
			copyNotice = { id: agent.participant_id, text: 'Copied' };
		} catch {
			copyNotice = { id: agent.participant_id, text: 'Copy failed' };
		}
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			copyNotice = { id: '', text: '' };
		}, 1800);
	}

	function formatTime(value: string | null): string {
		if (!value) return '';
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return '';
		return date.toLocaleString();
	}
</script>

<div class="agents-plugin">
	<div class="agents-head">
		<h2 class="agents-title">Agents</h2>
		<p class="muted small agents-intro">
			Spawning starts a new read-only-managed freebuff participant and a herdr pane. Terminating
			closes its herdr tab and revokes its token. Closing removes a terminated agent, or an existing
			manually provisioned agent with a token file, from this list and revokes its token. Watch agents below in the Herdr monitor tab.
		</p>
	</div>

	{#if roomArchived}
		<p class="muted small agents-archived">
			This room is archived. Agents are read-only and spawning is disabled.
		</p>
	{/if}

	{#if isHuman}
		<div class="agents-spawn-row">
			<select
				class="agents-spawn-model"
				aria-label="Model"
				bind:value={spawnModel}
				disabled={spawning || roomArchived || modelsLoading}
			>
				<option value="">{modelsLoading ? 'Loading models…' : 'Default model'}</option>
				{#each modelGroups as group (group.id)}
					<optgroup label={group.label}>
						{#each group.models as option (option.key)}
							<option value={option.name} disabled={!option.available}>
								{option.available
									? option.name
									: `${option.name} — ${option.locked_label ?? 'Unavailable'}`}
							</option>
						{/each}
					</optgroup>
				{/each}
			</select>
			<button
				type="button"
				class="agents-spawn"
				onclick={spawnAgent}
				disabled={spawning || roomArchived}
			>
				{spawning ? 'Spawning…' : 'Spawn freebuff agent'}
			</button>
			<span class="muted small agents-spawn-hint">Starts a new herdr session.</span>
		</div>
		{#if modelsError}
			<p class="muted small agents-models-error">{modelsError}</p>
		{/if}
	{:else}
		<p class="muted small agents-human-only">Spawning is available to human viewers only.</p>
	{/if}

	<div class="agents-notices" aria-live="polite">
		{#if spawnError}
			<p class="error small agents-notice">{spawnError}</p>
		{/if}
		{#if spawnNotice}
			<p class="agents-success small agents-notice">{spawnNotice}</p>
		{/if}
		{#if terminateNotice}
			<p class="agents-success small agents-notice">{terminateNotice}</p>
		{/if}
		{#if closeNotice}
			<p class="agents-success small agents-notice">{closeNotice}</p>
		{/if}
	</div>

	{#if loadError}
		<p class="error small">{loadError}</p>
	{:else if !loaded}
		<p class="muted small">Loading agents…</p>
	{:else if agents.length === 0}
		<p class="muted small">No agents in this room yet.</p>
	{:else}
		<div class="agents-list" role="list" aria-label="Room agents">
			{#each agents as agent (agent.participant_id)}
				<article class="agent-card" role="listitem">
					<div class="agent-card-head">
						<div class="agent-identity">
							<strong class="agent-name">{agent.display_name}</strong>
							<span class="agent-username muted small">@{agent.username}</span>
						</div>
						<span
							class="agent-badge {agent.terminated_at
								? 'terminated'
								: agent.spawned
									? 'spawned'
									: 'existing'}"
						>
							{agent.terminated_at ? 'TERMINATED' : agent.spawned ? 'spawned' : 'existing'}
						</span>
					</div>
					<dl class="agent-meta">
						{#if agent.spawn_kind}
							<div class="agent-meta-row">
								<dt>Kind</dt>
								<dd>{agent.spawn_kind}</dd>
							</div>
						{/if}
						{#if agent.model}
							<div class="agent-meta-row">
								<dt>Model</dt>
								<dd>{agent.model}</dd>
							</div>
						{/if}
						{#if agent.workspace_path}
							<div class="agent-meta-row">
								<dt>Workspace</dt>
								<dd class="agent-path">{agent.workspace_path}</dd>
							</div>
						{/if}
						{#if agent.freebuff_session_id}
							<div class="agent-meta-row">
								<dt>Freebuff session</dt>
								<dd class="agent-session">
									<code class="agent-session-id">{agent.freebuff_session_id}</code>
									<button
										type="button"
										class="agent-copy"
										onclick={() => void copyResume(agent)}
									>
										{copyNotice.id === agent.participant_id
											? copyNotice.text
											: 'Copy resume'}
									</button>
								</dd>
							</div>
						{/if}
						{#if agent.herdr_tab_id || agent.herdr_pane_id}
							<div class="agent-meta-row">
								<dt>Herdr</dt>
								<dd>
									{#if agent.herdr_tab_id}tab {agent.herdr_tab_id}{/if}{#if agent.herdr_tab_id && agent.herdr_pane_id}
										·{/if}{#if agent.herdr_pane_id}
										pane {agent.herdr_pane_id}{/if}
								</dd>
							</div>
						{/if}
						{#if agent.spawned_by?.display_name}
							<div class="agent-meta-row">
								<dt>Spawned by</dt>
								<dd>{agent.spawned_by.display_name}</dd>
							</div>
						{/if}
						{#if formatTime(agent.spawned_at)}
							<div class="agent-meta-row">
								<dt>Spawned at</dt>
								<dd>{formatTime(agent.spawned_at)}</dd>
							</div>
						{/if}
						{#if formatTime(agent.terminated_at)}
							<div class="agent-meta-row">
								<dt>Terminated at</dt>
								<dd>{formatTime(agent.terminated_at)}</dd>
							</div>
						{/if}
					</dl>
					{#if isHuman && !roomArchived && agent.spawned && !agent.terminated_at}
						<div class="agent-actions">
							<button
								type="button"
								class="agent-terminate"
								onclick={() => void terminateAgent(agent)}
								disabled={terminatingId === agent.participant_id}
							>
								{terminatingId === agent.participant_id ? 'Terminating…' : 'Terminate agent'}
							</button>
						</div>
					{:else if isHuman && !roomArchived && agent.closable}
						<div class="agent-actions">
							<button
								type="button"
								class="agent-close"
								onclick={() => void closeAgent(agent)}
								disabled={closingId === agent.participant_id}
							>
								{closingId === agent.participant_id ? 'Closing…' : 'Close agent'}
							</button>
						</div>
					{/if}
					{#if terminateError.id === agent.participant_id}
						<p class="error small agents-notice">{terminateError.text}</p>
					{/if}
					{#if closeError.id === agent.participant_id}
						<p class="error small agents-notice">{closeError.text}</p>
					{/if}
				</article>
			{/each}
		</div>
	{/if}
</div>

<style>
	.agents-plugin {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		min-width: 0;
		max-width: 100%;
	}

	.agents-head {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		min-width: 0;
	}

	.agents-title {
		margin: 0;
		font-size: 0.78rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--muted);
	}

	.agents-intro,
	.agents-archived,
	.agents-human-only {
		margin: 0;
		overflow-wrap: anywhere;
	}

	.agents-spawn-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem;
		min-width: 0;
	}

	.agents-spawn {
		font-size: 0.73rem;
		padding: 0.34rem 0.55rem;
		border-radius: 7px;
		border: 1px solid var(--accent);
		background: rgba(88, 166, 255, 0.16);
		color: inherit;
		cursor: pointer;
	}

	.agents-spawn:hover:not(:disabled),
	.agents-spawn:focus-visible {
		background: rgba(88, 166, 255, 0.26);
	}

	.agents-spawn:disabled {
		opacity: 0.55;
		cursor: default;
	}

	.agents-spawn-hint {
		min-width: 0;
	}

	.agents-notices {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.agents-notices:empty {
		display: none;
	}

	.agents-notice {
		margin: 0;
		overflow-wrap: anywhere;
	}

	.agents-success {
		color: #68d391;
	}

	.agents-list {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
	}

	.agent-card {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
		min-width: 0;
		border: 1px solid var(--border);
		border-radius: 9px;
		padding: 0.45rem 0.5rem;
		background: var(--panel-2);
	}

	.agent-card-head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.35rem;
		min-width: 0;
	}

	.agent-identity {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}

	.agent-name {
		font-size: 0.8rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.agent-username {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.agent-badge {
		flex-shrink: 0;
		font-size: 0.6rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 0.08rem 0.34rem;
		border-radius: 999px;
		border: 1px solid var(--border);
	}

	.agent-badge.spawned {
		color: #68d391;
		border-color: rgba(104, 211, 145, 0.5);
	}

	.agent-badge.existing {
		color: #90cdf4;
		border-color: rgba(144, 205, 244, 0.4);
	}

	.agent-badge.terminated {
		color: #feb2b2;
		border-color: rgba(254, 178, 178, 0.5);
	}

	.agent-actions {
		display: flex;
		justify-content: flex-end;
	}

	.agent-terminate {
		font-size: 0.66rem;
		padding: 0.22rem 0.45rem;
		border-radius: 7px;
		border: 1px solid rgba(245, 101, 101, 0.65);
		background: rgba(245, 101, 101, 0.12);
		color: #feb2b2;
		cursor: pointer;
	}

	.agent-terminate:hover:not(:disabled),
	.agent-terminate:focus-visible {
		background: rgba(245, 101, 101, 0.24);
	}

	.agent-terminate:disabled {
		opacity: 0.55;
		cursor: default;
	}

	.agents-spawn-model {
		font-size: 0.66rem;
		font-family: inherit;
		padding: 0.24rem 0.45rem;
		border-radius: 8px;
		border: 1px solid var(--border);
		background: transparent;
		color: inherit;
		min-width: 11rem;
		max-width: 17rem;
	}

	.agents-models-error {
		margin: 0.25rem 0 0;
	}

	.agents-spawn-model:disabled {
		opacity: 0.55;
	}

	.agent-close {
		font-size: 0.66rem;
		padding: 0.22rem 0.45rem;
		border-radius: 7px;
		border: 1px solid var(--border);
		background: transparent;
		color: inherit;
		cursor: pointer;
	}

	.agent-close:hover:not(:disabled),
	.agent-close:focus-visible {
		background: rgba(88, 166, 255, 0.16);
	}

	.agent-close:disabled {
		opacity: 0.55;
		cursor: default;
	}

	.agent-meta {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		margin: 0;
		font-size: 0.66rem;
		min-width: 0;
	}

	.agent-meta-row {
		display: flex;
		gap: 0.35rem;
		min-width: 0;
	}

	.agent-meta-row dt {
		flex: 0 0 auto;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.03em;
		font-size: 0.58rem;
		padding-top: 0.05rem;
	}

	.agent-meta-row dd {
		margin: 0;
		min-width: 0;
		color: #cbd5e1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.agent-meta-row dd.agent-path {
		overflow-wrap: anywhere;
		white-space: normal;
		word-break: break-word;
	}

	.agent-meta-row dd.agent-session {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.3rem;
		overflow-wrap: anywhere;
		white-space: normal;
		word-break: break-word;
		user-select: text;
	}

	.agent-session-id {
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		user-select: all;
	}

	.agent-copy {
		flex-shrink: 0;
		font-size: 0.6rem;
		padding: 0.08rem 0.34rem;
		border-radius: 6px;
		border: 1px solid var(--border);
		background: transparent;
		color: inherit;
		cursor: pointer;
	}

	.agent-copy:hover,
	.agent-copy:focus-visible {
		background: rgba(88, 166, 255, 0.16);
	}

	@media (max-height: 640px) {
		.agents-plugin {
			gap: 0.35rem;
		}

		.agent-card {
			padding: 0.32rem 0.4rem;
			gap: 0.2rem;
		}

		.agents-intro {
			display: none;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.agents-spawn {
			transition: none;
		}
	}
</style>
