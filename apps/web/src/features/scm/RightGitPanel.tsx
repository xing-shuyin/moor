import type { Workspace } from "@app/protocol";
import { ScmWorkbench } from "./ScmWorkbench";

export interface RightGitPanelProps {
	workspace: Workspace | undefined;
	refreshToken: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** Enlarge the workbench into the Git modal (same content, bigger canvas). */
	onOpenScm?: () => void;
}

/**
 * Git tab of the right sidebar: the **complete** workbench inline (changes / history / branches /
 * GitHub review / GitHub issues). The maximize button only enlarges the same surface into a modal —
 * no capability is hidden behind it.
 */
export function RightGitPanel({ workspace, refreshToken, notify, onOpenScm }: RightGitPanelProps) {
	return (
		<ScmWorkbench
			workspace={workspace}
			refreshKey={refreshToken}
			notify={notify}
			variant="panel"
			{...(onOpenScm ? { onToggleFullscreen: onOpenScm } : {})}
		/>
	);
}
