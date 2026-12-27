import { textResult } from "@app/engine";
import type { ClaimFilesInput, ToolResult } from "@app/engine";
import {
	claimPathUnderRoot,
	claimPathsOverlap,
	normalizeClaimPath,
	normalizeClaimPaths,
	rootKey,
} from "./paths.js";
import {
	findConflicts,
	nextParallelWorkReminder,
	renderClaimResult,
	renderPeerClaimNotice,
	renderPeerReleasedNotice,
	renderPeerStartedNotice,
	renderPeerTouchedNotice,
	renderWaitResolvedNotice,
	renderWriteWarning,
	waitingEntries,
	type ParallelPeer,
	type ParallelWorkCursor,
} from "./reminder.js";
import type { FileClaimService, ResolvedWait } from "./service.js";

/** What kind of worker is doing parallel work: a chat conversation or a subagent run. */
export type ParallelKind = "conversation" | "subagent";

export interface ParallelParticipant {
	readonly workspaceId: string;
	readonly title: string;
	readonly root?: string;
	readonly kind: ParallelKind;
	/** False for read-only workers: they watch their peers but never claim paths. */
	readonly canClaim?: boolean;
}

/** Identity used to claim paths, record produced files and notify peers. */
export interface ParallelActor {
	readonly id: string;
	readonly title: string;
	readonly workspaceId: string;
	readonly root: string;
}

/**
 * Shared coordination state for everything doing parallel work in a workspace: chat conversations
 * and subagent runs alike. Both see each other as peers, claim paths through the same
 * {@link FileClaimService}, and get the same `[Parallel work]` reminders. The only difference is
 * that subagents have no `send_to_conversation`, so reminders drop that hint for them.
 */
export class ParallelWorkCoordinator {
	private readonly active = new Map<string, ParallelParticipant>();
	private readonly notices = new Map<string, string[]>();
	private readonly claims: FileClaimService;

	constructor(claims: FileClaimService) {
		this.claims = claims;
	}

	isActive(id: string): boolean {
		return this.active.has(id);
	}

	/** Register a participant as running: it becomes a peer of everyone else in the workspace. */
	enter(id: string, participant: ParallelParticipant): void {
		this.active.set(id, participant);
		// Nodal event: a new worker joined — peers learn about it on their next model step.
		this.notifyWorkspacePeers(participant.workspaceId, id, () =>
			renderPeerStartedNotice({ peer: { conversationId: id, title: participant.title } }),
		);
	}

	/** Unregister a participant: release its claims, tell peers and unblock waiters. */
	leave(id: string, reason: "finished" | "removed"): void {
		const meta = this.active.get(id);
		const claim = this.claims.get(id);
		const outcome = this.claims.release(id);
		this.notices.delete(id);
		this.active.delete(id);
		const workspaceId = meta?.workspaceId ?? claim?.workspaceId;
		if (!workspaceId) return;
		const actor = { conversationId: id, title: claim?.title ?? meta?.title ?? id };
		// Nodal event: this worker stopped — its claims are released, paths are free.
		this.notifyWorkspacePeers(workspaceId, id, () =>
			renderPeerReleasedNotice({ who: actor, paths: outcome.released, reason }),
		);
		this.notifyResolvedWaits(outcome.resolved, actor, reason);
	}

	clear(): void {
		this.notices.clear();
		this.active.clear();
	}

	/** Best-known physical root for a workspace from currently running participants. */
	rootForWorkspace(workspaceId: string): string {
		for (const meta of this.active.values()) {
			if (meta.workspaceId === workspaceId && meta.root) return meta.root;
		}
		return "";
	}

	/**
	 * Participants relevant to parallel coordination for `selfId` in `root`:
	 * - running workers in the same workspace OR same physical root directory;
	 * - any worker (running or not) holding claims that physically overlap this root.
	 */
	collectPeers(workspaceId: string, selfId: string, root: string): ParallelPeer[] {
		const peers = new Map<string, ParallelPeer>();
		const selfRoot = rootKey(root);
		const claimPathsFor = (id: string): readonly string[] => this.claims.get(id)?.paths ?? [];

		for (const [id, meta] of this.active) {
			if (id === selfId) continue;
			const metaRoot = meta.root ? rootKey(meta.root) : rootKey(this.rootForWorkspace(meta.workspaceId));
			if (meta.workspaceId !== workspaceId && (!selfRoot || metaRoot !== selfRoot)) continue;
			const claim = this.claims.get(id);
			peers.set(id, {
				conversationId: id,
				title: claim?.title ?? meta.title,
				running: true,
				paths: claimPathsFor(id),
				note: claim?.note ?? null,
				root: meta.root ?? this.rootForWorkspace(meta.workspaceId),
			});
		}
		// Also surface claim holders from other workspaces whose paths overlap something under our root
		// (e.g. a `pi-web-ui` conversation editing `D:\keel` files).
		for (const claim of this.claims.allActive()) {
			if (claim.conversationId === selfId || peers.has(claim.conversationId)) continue;
			const touchesOurRoot = claim.paths.some((p) => {
				const abs = normalizeClaimPath(root, p);
				if (!abs) return false;
				return claimPathsOverlap(root, abs, root, claim.root ? claimPathUnderRoot(claim.root, p) : p);
			});
			const sameRoot = selfRoot !== "" && rootKey(claim.root ?? this.rootForWorkspace(claim.workspaceId)) === selfRoot;
			if (!sameRoot && !touchesOurRoot) continue;
			peers.set(claim.conversationId, {
				conversationId: claim.conversationId,
				title: claim.title,
				running: this.active.has(claim.conversationId),
				paths: claim.paths,
				note: claim.note,
				root: claim.root,
			});
		}
		return [...peers.values()];
	}

	/**
	 * Throttled parallel-work reminder for the current model step (see `nextParallelWorkReminder`):
	 * event-driven on state changes and collision notices, one all-clear line when parallel work
	 * ends, otherwise a periodic nudge every PARALLEL_REMINDER_INTERVAL_STEPS — never every step.
	 */
	reminder(
		selfId: string,
		input: {
			readonly workspaceId: string;
			readonly workspaceName?: string;
			readonly root: string;
			readonly step: number;
			readonly cursor: ParallelWorkCursor;
		},
	): string | null {
		const peers = this.collectPeers(input.workspaceId, selfId, input.root);
		const notices = this.takeNotices(selfId);
		const self = this.claims.get(selfId);
		const waiting = waitingEntries(this.claims.waitingFor(selfId), peers, input.root);
		return nextParallelWorkReminder(input.cursor, {
			step: input.step,
			...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
			selfPaths: self?.paths ?? [],
			peers,
			waiting,
			notices,
			selfRoot: input.root,
			canMessage: this.canMessage(selfId),
			canClaim: this.active.get(selfId)?.canClaim !== false,
		});
	}

	takeNotices(id: string): string[] {
		const queued = this.notices.get(id);
		if (!queued || queued.length === 0) return [];
		this.notices.delete(id);
		return queued;
	}

	pushNotice(id: string, text: string): void {
		const queued = this.notices.get(id) ?? [];
		queued.push(text);
		this.notices.set(id, queued);
	}

	/**
	 * Queue one-shot `[Parallel work]` notices for every other running worker in the same
	 * workspace (delivered on that worker's next model step).
	 */
	notifyWorkspacePeers(
		workspaceId: string,
		selfId: string,
		build: (recipient: {
			conversationId: string;
			title: string;
			paths: readonly string[];
			root?: string;
			canMessage: boolean;
		}) => string,
	): void {
		const selfMeta = this.active.get(selfId);
		const selfRoot = selfMeta?.root ?? this.rootForWorkspace(workspaceId);
		const selfRootKey = rootKey(selfRoot);
		for (const [id, meta] of this.active) {
			if (id === selfId) continue;
			const metaRootKey = rootKey(meta.root ?? this.rootForWorkspace(meta.workspaceId));
			if (meta.workspaceId !== workspaceId && (!selfRootKey || metaRootKey !== selfRootKey)) continue;
			const claim = this.claims.get(id);
			const text = build({
				conversationId: id,
				title: claim?.title ?? meta.title,
				paths: claim?.paths ?? [],
				...(claim?.root ?? meta.root ? { root: claim?.root ?? meta.root } : {}),
				canMessage: this.canMessage(id),
			});
			if (text) this.pushNotice(id, text);
		}
	}

	/**
	 * Tell workers whose wait just cleared that the path is free. Running peers get the notice on
	 * their next step; idle participants keep it queued so it is delivered on their next step
	 * instead of being dropped.
	 */
	notifyResolvedWaits(
		resolved: readonly ResolvedWait[],
		actor: { conversationId: string; title: string },
		reason: "released" | "finished" | "removed",
	): void {
		for (const entry of resolved) {
			this.pushNotice(entry.conversationId, renderWaitResolvedNotice({ path: entry.path, freedBy: actor, reason }));
		}
	}

	/** Host implementation of the `claim_files` tool for a running worker. */
	claimFiles(actor: ParallelActor, input: ClaimFilesInput): ToolResult {
		const { id, title, workspaceId, root } = actor;
		const peers = this.collectPeers(workspaceId, id, root);
		const peerData = peers.map((peer) => ({
			conversationId: peer.conversationId,
			title: peer.title,
			paths: peer.paths,
		}));
		const waiting = () => waitingEntries(this.claims.waitingFor(id), peers, root);
		const canMessage = this.canMessage(id);

		if (input.action === "list") {
			const self = this.claims.get(id);
			const selfPaths = self?.paths ?? [];
			return textResult(
				renderClaimResult({
					action: "list",
					selfPaths,
					selfRoot: root,
					note: self?.note ?? null,
					peers,
					conflicts: findConflicts(selfPaths, peers, root),
					waiting: waiting(),
					canMessage,
				}),
				false,
				{ action: "list", paths: selfPaths, peers: peerData },
			);
		}

		if (input.action === "release") {
			const raw = input.paths ?? [];
			const outcome =
				raw.length === 0
					? this.claims.release(id)
					: this.claims.dropPaths(id, normalizeClaimPaths(root, raw));
			const who = { conversationId: id, title };
			if (outcome.released.length > 0) {
				// Nodal event: paths were freed — tell the peers and the waiting subscribers.
				this.notifyWorkspacePeers(workspaceId, id, () =>
					renderPeerReleasedNotice({ who, paths: outcome.released, reason: "released" }),
				);
				this.notifyResolvedWaits(outcome.resolved, who, "released");
			}
			const self = this.claims.get(id);
			const selfPaths = self?.paths ?? [];
			return textResult(
				renderClaimResult({
					action: "release",
					selfPaths,
					selfRoot: root,
					note: self?.note ?? null,
					peers,
					conflicts: findConflicts(selfPaths, peers, root),
					waiting: waiting(),
					canMessage,
				}),
				false,
				{ action: "release", paths: selfPaths, peers: peerData },
			);
		}

		const paths = normalizeClaimPaths(root, input.paths ?? []);
		if (paths.length === 0) {
			return textResult("None of the given paths could be used as a claim. Pass workspace-relative files, directories or globs.", true);
		}
		const outcome = this.claims.declare({ conversationId: id, title, workspaceId, root, paths, note: input.note });
		const self = outcome.claim;
		const selfPaths = self?.paths ?? [];
		// Conflict-free requested paths are claimed; blocked ones became waits instead.
		const conflicts = findConflicts(outcome.blocked, peers, root);
		if (self) {
			this.notifyWorkspacePeers(workspaceId, id, (recipient) => {
				const overlaps =
					recipient.paths.length === 0
						? []
						: findConflicts(self.paths, [
								{
									conversationId: recipient.conversationId,
									title: recipient.title,
									running: true,
									paths: recipient.paths,
									note: null,
									...(recipient.root ? { root: recipient.root } : {}),
								},
							], root).flatMap((conflict) => conflict.overlaps);
				return renderPeerClaimNotice({
					claimer: { conversationId: id, title, paths: self.paths, note: self.note },
					overlaps,
					recipientHasClaims: recipient.paths.length > 0,
					recipientCanMessage: recipient.canMessage,
				});
			});
		}
		return textResult(
			renderClaimResult({
				action: "claim",
				selfPaths,
				selfRoot: root,
				note: self?.note ?? null,
				peers,
				conflicts,
				waiting: waiting(),
				canMessage,
			}),
			false,
			{
				action: "claim",
				paths: selfPaths,
				blocked: outcome.blocked,
				peers: peerData,
				conflicts: conflicts.map((conflict) => ({
					conversationId: conflict.peer.conversationId,
					title: conflict.peer.title,
					overlaps: conflict.overlaps.map(([mine, theirs]) => [mine, theirs]),
				})),
			},
		);
	}

	/**
	 * File-production hook for successful `write` / `edit`: a free path joins this worker's claim
	 * silently; a path claimed by someone else leaves the claim alone, records a wait (and tells
	 * the holder once), and returns a warning line to append to the tool result.
	 */
	touchProduced(actor: ParallelActor, path: string): string | null {
		const normalized = normalizeClaimPath(actor.root, path);
		if (!normalized) return null;
		const outcome = this.claims.touch(
			actor.id,
			{ title: actor.title, workspaceId: actor.workspaceId, root: actor.root },
			normalized,
		);
		if (!outcome.blocked) return null;
		if (outcome.waitAdded) {
			for (const holder of outcome.holders) {
				if (!this.active.has(holder.conversationId)) continue;
				this.pushNotice(
					holder.conversationId,
					renderPeerTouchedNotice({ writer: { conversationId: actor.id, title: actor.title }, path: normalized }),
				);
			}
		}
		return renderWriteWarning({
			path: normalized,
			holders: outcome.holders.map((holder) => ({ conversationId: holder.conversationId, title: holder.title })),
			canMessage: this.canMessage(actor.id),
		});
	}

	/**
	 * Pre-write guard for `write` / `edit`: block writes that overlap another worker's active claim
	 * unless `force=true` with a non-empty `forceReason`. When forced, record an override notice for
	 * the claim holders and log the bypass on our own notice queue so the tool result surfaces it.
	 */
	checkWriteBefore(
		actor: ParallelActor,
		rawPath: string,
		force: boolean,
		forceReason: string | undefined,
	): { allow: boolean; message?: string } {
		const normalized = normalizeClaimPath(actor.root, rawPath);
		if (!normalized) return { allow: true };
		const holders = this.claims.holdersFor(actor.workspaceId, actor.id, normalized, actor.root);
		if (holders.length === 0) return { allow: true };
		const holderNames = holders.map((h) => `"${h.title}" (${h.conversationId})`).join(", ");
		if (!force) {
			// Queue a wait entry via touch so the writer is notified when the claim is released.
			this.claims.touch(
				actor.id,
				{ title: actor.title, workspaceId: actor.workspaceId, root: actor.root },
				normalized,
			);
			return {
				allow: false,
				message:
					`Write blocked: ${normalized} is actively claimed by ${holderNames}. ` +
					`Coordinate with them (send_to_conversation), pick a non-overlapping file, or wait for their release notice. ` +
					`Do NOT retry with force=true unless bypassing is genuinely required — if you must override, retry with force=true and a non-empty forceReason.`,
			};
		}
		const reason = (forceReason ?? "").trim();
		for (const holder of holders) {
			if (!this.active.has(holder.conversationId)) continue;
			this.pushNotice(
				holder.conversationId,
				`[Claim override] ${actor.title} (${actor.id}) force-wrote ${normalized} despite your claim. Reason: ${reason}`,
			);
		}
		return {
			allow: true,
			message: `Force-wrote ${normalized} over active claim(s) of ${holderNames}. Reason: ${reason}`,
		};
	}

	/** Subagents have no `send_to_conversation`; reminders must not point them at it. */
	private canMessage(id: string): boolean {
		return this.active.get(id)?.kind !== "subagent";
	}
}
