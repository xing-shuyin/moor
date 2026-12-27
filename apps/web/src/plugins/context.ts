import { getTheme, subscribeTheme } from "../theme";

export interface PluginContextSnapshot {
	activeConversationId: string | null;
	activeWorkspaceId: string | null;
	theme: string;
}

type Listener = (ctx: PluginContextSnapshot) => void;

const normalize = (v: string | null | undefined): string | null => (v ? v : null);

let current: PluginContextSnapshot = { activeConversationId: null, activeWorkspaceId: null, theme: getTheme() };
const listeners = new Set<Listener>();

subscribeTheme(() => {
	const theme = getTheme();
	if (theme !== current.theme) updatePluginContext({ theme });
});

export function bootstrapPluginContext(init?: Partial<PluginContextSnapshot>): void {
	if (init) {
		current = {
			...current,
			...init,
			activeConversationId: init.activeConversationId !== undefined ? normalize(init.activeConversationId) : current.activeConversationId,
			activeWorkspaceId: init.activeWorkspaceId !== undefined ? normalize(init.activeWorkspaceId) : current.activeWorkspaceId,
			theme: getTheme(),
		};
	} else {
		current = { ...current, theme: getTheme() };
	}
	for (const l of listeners) l(current);
}

export function getPluginContextSnapshot(): PluginContextSnapshot {
	return current;
}

export function updatePluginContext(patch: Partial<PluginContextSnapshot>): void {
	current = {
		...current,
		...patch,
		activeConversationId: patch.activeConversationId !== undefined ? normalize(patch.activeConversationId) : current.activeConversationId,
		activeWorkspaceId: patch.activeWorkspaceId !== undefined ? normalize(patch.activeWorkspaceId) : current.activeWorkspaceId,
	};
	for (const l of listeners) l(current);
}

export function subscribePluginContext(cb: Listener): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}
