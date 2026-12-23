export type PluginPanelProps = {
	roomId: string;
	participant: {
		id: string;
		username: string;
		display_name: string;
		kind: string;
	};
	roomArchived: boolean;
	revision: number;
};
