/** Shared action bundle handed to every SCM tab (keeps the modal shell as the single API caller). */
export interface ScmContext {
	workspaceId: string;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	busy: string | null;
	/** Set or clear the shared busy key. */
	setBusy: (key: string | null) => void;
	/** POST helper bound to `/api/workspaces/:wid/scm/<suffix>`. */
	post: <T = { ok: boolean; message: string }>(suffix: string, body?: unknown) => Promise<T>;
	/** Run a mutation with busy tracking + toast + refresh of status/branches/stashes. */
	runAction: (key: string, label: string, fn: () => Promise<{ message?: string } | void>) => Promise<void>;
	/** Reload status/branches/stashes. */
	refresh: () => void;
	/** Local branch names (from the branch-info endpoint), for composer pickers. */
	branchNames: string[];
	/** Remote branch names (e.g. origin/main), excluding the symbolic HEAD entries. */
	remoteBranchNames: string[];
}
