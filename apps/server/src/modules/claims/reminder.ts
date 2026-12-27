import { claimPathsOverlap } from "./paths.js";

/** Another conversation sharing this workspace/root (or touching the same physical paths). */
export interface ParallelPeer {
	readonly conversationId: string;
	readonly title: string;
	readonly running: boolean;
	readonly paths: readonly string[];
	readonly note?: string | null;
	/** Physical root for resolving peer's relative claim paths. */
	readonly root?: string;
}

export interface ClaimConflict {
	readonly peer: ParallelPeer;
	/** Pairs of overlapping paths: `[selfPath, peerPath]`. */
	readonly overlaps: readonly (readonly [string, string])[];
}

/** A path this conversation waits on, with the conversations still holding it. */
export interface WaitingEntry {
	readonly path: string;
	readonly holders: readonly ParallelPeer[];
}

/** Minimum model steps between two full `[Parallel work]` state reminders while parallel work continues. */
export const PARALLEL_REMINDER_INTERVAL_STEPS = 10;

const MAX_PATHS = 6;

export function describePaths(paths: readonly string[], max = MAX_PATHS): string {
	if (paths.length === 0) return "(no paths claimed)";
	const shown = paths.slice(0, max).map((p) => `\`${p}\``);
	if (paths.length > max) shown.push(`+${paths.length - max} more`);
	return shown.join(", ");
}

function overlapPairs(
	selfPaths: readonly string[],
	peerPaths: readonly string[],
	selfRoot?: string,
	peerRoot?: string,
): [string, string][] {
	const pairs: [string, string][] = [];
	for (const selfPath of selfPaths) {
		for (const peerPath of peerPaths) {
			if (claimPathsOverlap(selfRoot, selfPath, peerRoot, peerPath)) pairs.push([selfPath, peerPath]);
		}
	}
	return pairs;
}

/** Peers whose claims overlap any of `selfPaths`, with the overlapping pairs. */
export function findConflicts(
	selfPaths: readonly string[],
	peers: readonly ParallelPeer[],
	selfRoot?: string,
): ClaimConflict[] {
	const conflicts: ClaimConflict[] = [];
	for (const peer of peers) {
		if (peer.paths.length === 0) continue;
		const overlaps = overlapPairs(selfPaths, peer.paths, selfRoot, peer.root);
		if (overlaps.length === 0) continue;
		conflicts.push({ peer, overlaps });
	}
	return conflicts;
}

/** Pair each waited path with the peers whose claims still overlap it (live derivation). */
export function waitingEntries(
	waits: readonly string[],
	peers: readonly ParallelPeer[],
	selfRoot?: string,
): WaitingEntry[] {
	return waits.map((path) => ({
		path,
		holders: peers.filter((peer) =>
			peer.paths.some((held) => claimPathsOverlap(peer.root, held, selfRoot, path)),
		),
	}));
}

function holderLabel(holders: readonly ParallelPeer[]): string {
	if (holders.length === 0) return "no active claim anymore";
	return holders.map((holder) => peerLabel(holder)).join(", ");
}

function renderWaitLine(entry: WaitingEntry): string {
	return `- ⏳ Waiting on: \`${entry.path}\` (held by ${holderLabel(entry.holders)}); you will be notified when it is released.`;
}

function peerLabel(peer: { readonly conversationId: string; readonly title: string }): string {
	return `"${peer.title}" (${peer.conversationId})`;
}

function renderPeer(peer: ParallelPeer, selfPaths: readonly string[], selfRoot?: string): string {
	const state = peer.running ? "is running" : "has a claim";
	const claimed =
		peer.paths.length > 0
			? `claims ${describePaths(peer.paths)}${peer.note ? ` — ${peer.note}` : ""}`
			: "no paths claimed yet";
	const lines = [`- ${peerLabel(peer)} ${state} · ${claimed}`];
	for (const [selfPath, peerPath] of overlapPairs(selfPaths, peer.paths, selfRoot, peer.root)) {
		lines.push(`  ⚠ overlaps your claim \`${selfPath}\` ↔ their \`${peerPath}\``);
	}
	return lines.join("\n");
}

export interface ParallelWorkInput {
	readonly workspaceName?: string;
	readonly selfRoot?: string;
	readonly peers: readonly ParallelPeer[];
	readonly selfPaths: readonly string[];
	/** Paths this conversation waits on (blocked by another claim), with their live holders. */
	readonly waiting?: readonly WaitingEntry[];
	/** One-shot event notices queued since the previous step (peer started / claimed / released / finished). */
	readonly notices?: readonly string[];
	/** False for workers without `send_to_conversation` (subagents): never point them at messaging peers. */
	readonly canMessage?: boolean;
	/** False for workers that cannot claim paths (read-only subagents): never tell them to claim. */
	readonly canClaim?: boolean;
}

/**
 * Full parallel-work state block: who else is running in this workspace and what they claimed.
 * Rendered on demand by `nextParallelWorkReminder` (never every step).
 */
export function renderParallelWork(input: ParallelWorkInput): string | null {
	const { peers, selfPaths, waiting = [], notices = [] } = input;
	if (peers.length === 0 && waiting.length === 0 && notices.length === 0) return null;
	const lines: string[] = [];
	if (peers.length > 0) {
		const scope = input.workspaceName ? ` in workspace "${input.workspaceName}"` : "";
		// Subagents have no send_to_conversation: tell them to wait or pick free paths instead.
		const who = input.canMessage === false ? "Other parallel work is running" : "Other conversations are running";
		const hint =
			input.canMessage === false
				? "wait for release, or pick non-overlapping paths"
				: "message them with send_to_conversation, or wait";
		lines.push(
			input.canClaim === false
				? `[Parallel work] ${who}${scope} right now; the paths they claimed are listed below — do not edit them.`
				: `[Parallel work] ${who}${scope} right now. Coordinate before touching paths they claimed (${hint}); call claim_files with the paths you will modify so they can see your work.`,
		);
		if (selfPaths.length > 0) lines.push(`- Your claims: ${describePaths(selfPaths)}`);
		for (const entry of waiting) lines.push(renderWaitLine(entry));
		for (const peer of peers) lines.push(renderPeer(peer, selfPaths));
	} else if (waiting.length > 0) {
		lines.push(
			input.canMessage === false
				? "[Parallel work] You are waiting on paths claimed by other parallel work:"
				: "[Parallel work] You are waiting on paths claimed by other conversations:",
		);
		for (const entry of waiting) lines.push(renderWaitLine(entry));
	}
	for (const notice of notices) lines.push(`[Parallel work] ${notice}`);
	return lines.join("\n");
}

/** Per-turn cadence state (lives in the runtime closure for one turn, never persisted). */
export interface ParallelWorkCursor {
	/** 1-based model step at which the last full state reminder was emitted (0 = none yet this turn). */
	lastReminderStep: number;
}

export interface ParallelStepInput {
	/** Current 1-based model step. */
	readonly step: number;
	readonly workspaceName?: string;
	readonly selfPaths: readonly string[];
	readonly peers: readonly ParallelPeer[];
	/** Paths this conversation waits on (blocked by another claim), with their live holders. */
	readonly waiting?: readonly WaitingEntry[];
	/** One-shot event notices queued since the previous step. */
	readonly notices: readonly string[];
	readonly selfRoot?: string;
	/** False for workers without `send_to_conversation` (subagents). */
	readonly canMessage?: boolean;
	/** False for workers that cannot claim paths (read-only subagents). */
	readonly canClaim?: boolean;
}

/**
 * Decide what (if anything) to inject at this model step, and advance the cursor.
 *
 * - Precise triggers: queued event notices (a peer started / declared or released claims /
 *   finished its turn and freed its files) are delivered on the very next step, once.
 * - Full state block: on the first step that sees parallel work and then periodically, at most
 *   every PARALLEL_REMINDER_INTERVAL_STEPS steps — never every step.
 * - Nothing runs in parallel → null with zero token cost.
 */
export function nextParallelWorkReminder(cursor: ParallelWorkCursor, input: ParallelStepInput): string | null {
	const { step, selfPaths, peers, notices, waiting = [] } = input;
	if (peers.length === 0 && waiting.length === 0 && notices.length === 0) {
		// Parallel work is gone: forget the cadence so the next peer triggers a full block right away.
		cursor.lastReminderStep = 0;
		return null;
	}
	const hasParallel = peers.length > 0 || waiting.length > 0;
	const due = hasParallel && (cursor.lastReminderStep === 0 || step - cursor.lastReminderStep >= PARALLEL_REMINDER_INTERVAL_STEPS);
	if (due) {
		cursor.lastReminderStep = step;
		return renderParallelWork({ workspaceName: input.workspaceName, selfRoot: input.selfRoot, peers, selfPaths, waiting, notices, canMessage: input.canMessage, canClaim: input.canClaim });
	}
	if (notices.length === 0) return null;
	return notices.map((notice) => `[Parallel work] ${notice}`).join("\n");
}

// ---- event notices (delivered to the peers' next step) ----

/** A conversation started a turn in the same workspace. */
export function renderPeerStartedNotice(input: { readonly peer: { readonly conversationId: string; readonly title: string } }): string {
	return `${peerLabel(input.peer)} just started a turn in this workspace.`;
}

/**
 * A conversation declared its file claims. `overlaps` holds `[claimerPath, recipientPath]` pairs
 * against the receiving conversation's own claims (empty = no collision).
 */
export function renderPeerClaimNotice(input: {
	readonly claimer: { readonly conversationId: string; readonly title: string; readonly paths: readonly string[]; readonly note?: string | null };
	readonly overlaps: readonly (readonly [string, string])[];
	readonly recipientHasClaims: boolean;
	/** False for workers without `send_to_conversation` (subagents). */
	readonly recipientCanMessage?: boolean;
}): string {
	const { claimer, overlaps } = input;
	const head = `${peerLabel(claimer)} now claims ${describePaths(claimer.paths)}${claimer.note ? ` (${claimer.note})` : ""}`;
	if (overlaps.length === 0) {
		return input.recipientHasClaims
			? `${head}; no overlap with your claims.`
			: `${head}. Use claim_files if you also need to edit those paths.`;
	}
	const pairs = overlaps.map(([claimerPath, recipientPath]) => `\`${claimerPath}\` ↔ \`${recipientPath}\``);
	const advice =
		input.recipientCanMessage === false
			? "Avoid editing the overlapping paths, or wait until the claim is released."
			: "Avoid editing the overlapping paths, or agree on a split via send_to_conversation.";
	return `${peerLabel(claimer)} just claimed ${describePaths(claimer.paths)}${claimer.note ? ` (${claimer.note})` : ""}, overlapping your claim (${pairs.join("; ")}). ${advice}`;
}

/** A conversation stopped holding some or all of its claims (released, finished its turn, or was removed). */
export function renderPeerReleasedNotice(input: {
	readonly who: { readonly conversationId: string; readonly title: string };
	readonly paths: readonly string[];
	readonly reason: "released" | "finished" | "removed";
}): string {
	const { who, paths, reason } = input;
	const had = paths.length > 0 ? ` ${describePaths(paths)}` : "";
	if (reason === "released") {
		return `${peerLabel(who)} released its claims${had}.`;
	}
	if (reason === "removed") {
		return `${peerLabel(who)} was removed; its claims${had} are released.`;
	}
	return paths.length > 0
		? `${peerLabel(who)} finished its turn and released its claims${had} — those paths are free to edit now.`
		: `${peerLabel(who)} finished its turn and no longer holds any file claims.`;
}

const reasonVerb: Record<"released" | "finished" | "removed", string> = {
	released: "released it",
	finished: "finished its turn and released it",
	removed: "was removed and released it",
};

/** A waited path is no longer blocked by any other conversation's claim. */
export function renderWaitResolvedNotice(input: {
	readonly path: string;
	readonly freedBy: { readonly conversationId: string; readonly title: string };
	readonly reason: "released" | "finished" | "removed";
}): string {
	return `\`${input.path}\` is free now — ${peerLabel(input.freedBy)} ${reasonVerb[input.reason]}. You can claim and edit it now.`;
}

/** A conversation wrote / edited a path that the recipient claims. */
export function renderPeerTouchedNotice(input: {
	readonly writer: { readonly conversationId: string; readonly title: string };
	readonly path: string;
}): string {
	return `${peerLabel(input.writer)} just wrote \`${input.path}\`, which you claim.`;
}

/** Appended to a `write` / `edit` result when the path is currently claimed by another conversation. */
export function renderWriteWarning(input: {
	readonly path: string;
	readonly holders: readonly { readonly conversationId: string; readonly title: string }[];
	/** False for workers without `send_to_conversation` (subagents). */
	readonly canMessage?: boolean;
}): string {
	const who = input.holders.map((holder) => peerLabel(holder)).join(", ");
	const advice =
		input.canMessage === false
			? "Wait for the release, or pick a non-overlapping path."
			: "Coordinate via send_to_conversation if you need it sooner.";
	return `⚠ \`${input.path}\` is claimed by ${who} — you are waiting on it and will be notified when released. ${advice}`;
}

// ---- claim_files tool result ----

export interface ClaimToolResult {
	readonly action: "claim" | "release" | "list";
	/** Own claimed paths after the operation. */
	readonly selfPaths: readonly string[];
	readonly note: string | null;
	readonly peers: readonly ParallelPeer[];
	/** Conflicts between the requested paths and peer claims (blocked, recorded as waits). */
	readonly conflicts: readonly ClaimConflict[];
	/** Paths this conversation is waiting on (live holders derived). */
	readonly waiting?: readonly WaitingEntry[];
	/** Physical root of this conversation's cwd for cross-workspace path matching. */
	readonly selfRoot?: string;
	/** False for workers without `send_to_conversation` (subagents). */
	readonly canMessage?: boolean;
}

/** Model-visible result text of `claim_files`. */
export function renderClaimResult(input: ClaimToolResult): string {
	const lines: string[] = [];
	if (input.action === "claim") {
		lines.push(
			input.selfPaths.length > 0
				? `Claims now: ${describePaths(input.selfPaths, 20)}.`
				: "You hold no claims.",
		);
		if (input.note) lines.push(`Intent: ${input.note}`);
	} else if (input.action === "release") {
		lines.push(
			input.selfPaths.length > 0
				? `Released; remaining claims: ${describePaths(input.selfPaths, 20)}.`
				: "Released all claims.",
		);
	} else {
		lines.push(
			input.selfPaths.length > 0
				? `Your claims: ${describePaths(input.selfPaths, 20)}${input.note ? ` — ${input.note}` : ""}`
				: "You have no active claims.",
		);
	}

	if (input.conflicts.length > 0) {
		lines.push(
			"",
			input.canMessage === false
				? "Conflicts with other parallel work (not claimed; recorded as waiting — do not edit these until they are released):"
				: "Conflicts with other conversations (not claimed; recorded as waiting — do not edit these until you coordinate):",
		);
		for (const conflict of input.conflicts) {
			const pairs = conflict.overlaps.map(([selfPath, peerPath]) => `\`${selfPath}\` ↔ \`${peerPath}\``);
			lines.push(
				`- ${peerLabel(conflict.peer)} ${conflict.peer.running ? "is running" : "has a claim"}${conflict.peer.note ? ` — ${conflict.peer.note}` : ""}: ${pairs.join("; ")}`,
			);
		}
		lines.push(
			input.canMessage === false
				? "Pick non-overlapping paths, or wait until the claim is released."
				: "Message them with send_to_conversation to agree who edits what, or pick non-overlapping paths.",
		);
	}

	const waiting = input.waiting ?? [];
	if (waiting.length > 0) {
		lines.push("", "Waiting on (you will be notified as soon as they are released):");
		for (const entry of waiting) lines.push(renderWaitLine(entry));
	}

	const others = input.peers.filter((peer) => !input.conflicts.some((c) => c.peer.conversationId === peer.conversationId));
	if (input.peers.length === 0) {
		lines.push("", "No other conversation is running in this workspace.");
	} else if (others.length > 0) {
		lines.push("", "Other parallel work in this workspace:");
		for (const peer of others) lines.push(renderPeer(peer, input.selfPaths, input.selfRoot));
	}
	return lines.join("\n");
}
