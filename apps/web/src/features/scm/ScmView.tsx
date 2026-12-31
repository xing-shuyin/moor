import type { Workspace } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ScmWorkbench } from "./ScmWorkbench";

export interface ScmViewProps {
	workspace: Workspace | undefined;
	refreshKey?: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
}

/**
 * Enlarged Git view: the exact same `ScmWorkbench` as the right-sidebar Git tab, opened in a modal.
 * Every capability already lives in the sidebar — this is only a bigger canvas (and a fullscreen
 * sheet on mobile, where the sidebar itself is fullscreen too, so the toggle is hidden there).
 */
export function ScmView({ workspace, refreshKey, notify, onClose }: ScmViewProps) {
	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="git" size={14} /> Git / SCM
				</span>
			}
			meta={workspace ? `${workspace.kind === "ssh" ? "SSH · " : ""}${workspace.name}` : undefined}
			onClose={onClose}
			size="xl"
			flushBody
			className="scm-modal"
		>
			<ScmWorkbench
				workspace={workspace}
				refreshKey={refreshKey}
				notify={notify}
				variant="modal"
				fullscreen
				onToggleFullscreen={onClose}
			/>
		</Modal>
	);
}
