import type { SubagentRun } from "@app/protocol";

export interface SubagentTreeNode {
	readonly run: SubagentRun;
	readonly children: readonly SubagentTreeNode[];
}

/**
 * Build the nested subagent forest for one conversation:
 * - runs with no `parentSubagentId` (or whose parent is missing from the list) are roots;
 * - other runs are nested under their direct parent run (spawned by that subagent);
 * - siblings are ordered by start time (stable).
 */
export function buildSubagentForest(runs: readonly SubagentRun[], conversationId: string): SubagentTreeNode[] {
	const mine = runs.filter((run) => run.parentConversationId === conversationId).sort((a, b) => a.startedAt - b.startedAt);
	const byId = new Map(mine.map((run) => [run.id, run]));
	const childrenOf = new Map<string, SubagentRun[]>();
	const roots: SubagentRun[] = [];
	for (const run of mine) {
		const parentId = run.parentSubagentId;
		if (parentId && byId.has(parentId) && parentId !== run.id) {
			const list = childrenOf.get(parentId) ?? [];
			list.push(run);
			childrenOf.set(parentId, list);
		} else {
			roots.push(run);
		}
	}
	const visited = new Set<string>();
	const build = (run: SubagentRun): SubagentTreeNode => {
		visited.add(run.id);
		const children = (childrenOf.get(run.id) ?? [])
			.filter((child) => !visited.has(child.id))
			.map((child) => build(child));
		return { run, children };
	};
	return roots.filter((run) => !visited.has(run.id)).map((run) => build(run));
}
