<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';

	type Participant = {
		id: string;
		username: string;
		display_name: string;
		kind: string;
	};

	type PluginSetting = {
		id: string;
		name: string;
		description: string;
		order: number;
		enabled: boolean;
	};

	let loading = $state(true);
	let me = $state<Participant | null>(null);
	let plugins = $state<PluginSetting[]>([]);
	let error = $state('');
	let savingId = $state<string | null>(null);

	onMount(async () => {
		try {
			const response = await fetch('/api/me');
			if (response.ok) {
				const data = (await response.json()) as { participant?: Participant };
				me = data.participant ?? null;
			}
			if (me?.kind === 'human') await loadPlugins();
		} catch {
			error = 'Could not load settings.';
		} finally {
			loading = false;
		}
	});

	async function loadPlugins(): Promise<void> {
		error = '';
		try {
			const response = await fetch('/api/plugins');
			const data = (await response.json().catch(() => ({}))) as {
				plugins?: PluginSetting[];
				error?: string;
			};
			if (!response.ok) {
				error = data.error ?? 'Could not load plugins.';
				return;
			}
			plugins = data.plugins ?? [];
		} catch {
			error = 'Could not load plugins.';
		}
	}

	async function togglePlugin(plugin: PluginSetting): Promise<void> {
		if (savingId !== null) return;
		const nextEnabled = !plugin.enabled;
		savingId = plugin.id;
		error = '';
		try {
			const response = await fetch(`/api/plugins/${encodeURIComponent(plugin.id)}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ enabled: nextEnabled })
			});
			const data = (await response.json().catch(() => ({}))) as {
				plugin?: PluginSetting;
				error?: string;
			};
			const updated = data.plugin;
			if (!response.ok || !updated) {
				error = `Could not update ${plugin.name}: ${data.error ?? 'unknown error'}`;
				return;
			}
			plugins = plugins.map((entry) => (entry.id === plugin.id ? updated : entry));
		} catch {
			error = `Could not update ${plugin.name}: network error`;
		} finally {
			savingId = null;
		}
	}
</script>

<svelte:head>
	<title>Settings · agent-human-chat-environment</title>
</svelte:head>

<main class="settings-page">
	<header class="settings-head">
		<div>
			<p class="settings-kicker">agent-human-chat-environment</p>
			<h1>Settings</h1>
		</div>
		<a class="button-link" href={resolve('/')}>Back to chat</a>
	</header>

	{#if loading}
		<section class="settings-card">
			<p class="muted">Loading settings…</p>
		</section>
	{:else if !me}
		<section class="settings-card">
			<h2>Sign in required</h2>
			<p class="muted">Sign in as the human account to manage plugins.</p>
			<div><a class="button-link" href={resolve('/')}>Go to sign in</a></div>
		</section>
	{:else if me.kind !== 'human'}
		<section class="settings-card">
			<h2>Human settings only</h2>
			<p class="muted">Only the human account can enable or disable plugins.</p>
			<div><a class="button-link" href={resolve('/')}>Back to chat</a></div>
		</section>
	{:else}
		<section class="settings-card">
			<div>
				<h2>Plugins</h2>
				<p class="muted small">
					Enable or disable plugins for every room. Changes take effect immediately in open chats.
				</p>
			</div>
			{#if error}<p class="error">{error}</p>{/if}
			{#if plugins.length === 0}
				<p class="muted">No plugins are installed.</p>
			{:else}
				<div class="settings-list">
					{#each plugins as plugin (plugin.id)}
						<div class="settings-row">
							<div class="settings-row-copy">
								<div class="settings-row-title">
									<strong>{plugin.name}</strong>
									<span class="status-pill {plugin.enabled ? 'enabled' : 'disabled'}">
										{plugin.enabled ? 'Enabled' : 'Disabled'}
									</span>
								</div>
								<p class="muted small">{plugin.description}</p>
							</div>
							<button
								type="button"
								class="plugin-toggle {plugin.enabled ? 'on' : ''}"
								role="switch"
								aria-checked={plugin.enabled}
								aria-label="{plugin.enabled ? 'Disable' : 'Enable'} {plugin.name}"
								onclick={() => togglePlugin(plugin)}
								disabled={savingId !== null}
							>
								<span class="toggle-knob" aria-hidden="true"></span>
								<span>{savingId === plugin.id ? 'Saving…' : plugin.enabled ? 'On' : 'Off'}</span>
							</button>
						</div>
					{/each}
				</div>
			{/if}
		</section>
	{/if}
</main>
