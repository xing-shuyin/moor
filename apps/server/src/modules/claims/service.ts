import { claimsOverlap } from "./paths.js";

/**
 * Workspace-scoped parallel-work state: file claims ("who is editing which paths right now")
 * and waits ("paths this conversation wants to edit as soon as another conversation frees them").
 *
 * Purely in-memory runtime state, on purpose: claims and waits live for as long as the owning
 * conversation's turn runs (released on turn end / conversation delete), exactly like active
 * turns and inbox queues. Nothing is persisted, so a restart never resurrects dead state.
 *
 * Wait status is never stored as a snapshot: whether a waited path is still blocked is always
 * derived from the live claims table, so multi-party releases cannot leave stale "waiting on X".
 */
export interface FileClaim {
	readonly conversationId: string;
	/** Conversation title at claim time (shown to other conversations). */
	readonly title: string;
	readonly workspaceId: string;
	/** Normalized claimed paths (files, directories or globs). */
	readonly paths: readonly string[];
	/** One-line intent, if the model provided one. */
	readonly note: string | null;
	readonly updatedAt: number;
}

interface ClaimEntry extends FileClaim {
	readonly expiresAt: number;
}

interface WaitEntry {
	readonly workspaceId: string;
	readonly paths: Set<string>;
}

export interface FileClaimInput {
	readonly conversationId: string;
	readonly title: string;
	readonly workspaceId: string;
	/** Normalized paths requested by the caller. */
	readonly paths: readonly string[];
	readonly note?: string;
}

export interface ClaimOutcome {
	/** Own claim after the upsert (null when nothing is held). */
	readonly claim: FileClaim | null;
	/** Requested paths this conversation holds now (new + already held). */
	readonly claimed: readonly string[];
	/** Requested paths that were added to the claim just now. */
	readonly added: readonly string[];
	/** Requested paths blocked by another conversation's claim; recorded as waits, not held. */
	readonly blocked: readonly string[];
}

export interface TouchOutcome {
	readonly claim: FileClaim | null;
	/** True when another conversation already claims the produced path. */
	readonly blocked: boolean;
	/** True when this touch added a fresh wait entry (lets callers dedupe peer notices). */
	readonly waitAdded: boolean;
	/** Other conversations whose claims overlap the produced path. */
	readonly holders: readonly FileClaim[];
}

export interface ResolvedWait {
	readonly conversationId: string;
	readonly path: string;
}

export interface ReleaseOutcome {
	/** Paths actually removed from the releasing conversation's claim. */
	readonly released: readonly string[];
	/** Wait entries that are free now (no other claim overlaps them) and were dropped. */
	readonly resolved: readonly ResolvedWait[];
}

export interface DropOutcome extends ReleaseOutcome {
	/** Own claim after dropping paths (null when nothing is left). */
	readonly claim: FileClaim | null;
}

/** Safety net for turns that hang forever; normal turns release their claims when they end. */
const CLAIM_TTL_MS = 30 * 60 * 1000;

export class FileClaimService {
	private readonly entries = new Map<string, ClaimEntry>();
	private readonly waits = new Map<string, WaitEntry>();
	private readonly now: () => number;
	private readonly ttlMs: number;

	constructor(options: { now?: () => number; ttlMs?: number } = {}) {
		this.now = options.now ?? Date.now;
		this.ttlMs = options.ttlMs ?? CLAIM_TTL_MS;
	}

	/**
	 * Upsert claims: conflict-free requested paths are added to the conversation's claim (existing
	 * paths are kept), paths overlapping another conversation's claim are NOT claimed and are
	 * recorded as waits instead. `note` replaces the previous note when provided.
	 */
	declare(input: FileClaimInput): ClaimOutcome {
		this.prune();
		const workspaceId = input.workspaceId;
		const claimed: string[] = [];
		const added: string[] = [];
		const blocked: string[] = [];
		const existing = this.entries.get(input.conversationId);
		const heldKeys = new Set((existing?.paths ?? []).map((p) => p.toLowerCase()));

		for (const raw of input.paths) {
			const path = raw;
			const key = path.toLowerCase();
			const holders = this.holdersOf(workspaceId, input.conversationId, path);
			if (holders.length > 0) {
				if (!blocked.includes(path)) blocked.push(path);
				continue;
			}
			if (!claimed.includes(path)) claimed.push(path);
			if (!heldKeys.has(key)) {
				heldKeys.add(key);
				added.push(path);
			}
		}

		for (const path of blocked) this.addWait(input.conversationId, workspaceId, path);
		for (const path of claimed) this.dropWaitPath(input.conversationId, path);

		let entry: ClaimEntry | null = existing ?? null;
		if (added.length > 0 || existing) {
			const at = this.now();
			const note = input.note?.trim() ? input.note.trim() : (existing?.note ?? null);
			entry = {
				conversationId: input.conversationId,
				title: input.title,
				workspaceId,
				paths: [...(existing?.paths ?? []), ...added],
				note,
				updatedAt: at,
				expiresAt: at + this.ttlMs,
			};
			this.entries.set(input.conversationId, entry);
		}
		return { claim: entry ? toClaim(entry) : null, claimed, added, blocked };
	}

	/**
	 * Record a file produced by `write` / `edit`: a free path is appended to the claim silently;
	 * a path claimed by another conversation is not claimed — the conversation waits on it instead.
	 */
	touch(
		conversationId: string,
		info: { readonly title: string; readonly workspaceId: string },
		path: string,
	): TouchOutcome {
		this.prune();
		const holders = this.holdersOf(info.workspaceId, conversationId, path);
		if (holders.length > 0) {
			const waitAdded = this.addWait(conversationId, info.workspaceId, path);
			const claim = this.entries.get(conversationId);
			return { claim: claim ? toClaim(claim) : null, blocked: true, waitAdded, holders: holders.map(toClaim) };
		}
		this.dropWaitPath(conversationId, path);
		const existing = this.entries.get(conversationId);
		const at = this.now();
		const has = existing?.paths.some((p) => p.toLowerCase() === path.toLowerCase()) ?? false;
		let entry: ClaimEntry;
		if (!existing) {
			entry = {
				conversationId,
				title: info.title,
				workspaceId: info.workspaceId,
				paths: [path],
				note: null,
				updatedAt: at,
				expiresAt: at + this.ttlMs,
			};
		} else if (has) {
			entry = { ...existing, title: info.title, updatedAt: at, expiresAt: at + this.ttlMs };
		} else {
			entry = {
				...existing,
				title: info.title,
				paths: [...existing.paths, path],
				updatedAt: at,
				expiresAt: at + this.ttlMs,
			};
		}
		this.entries.set(conversationId, entry);
		return { claim: toClaim(entry), blocked: false, waitAdded: false, holders: [] };
	}

	/** Drop specific paths from the claim (and own waits on them); resolves freed waits elsewhere. */
	dropPaths(conversationId: string, paths: readonly string[]): DropOutcome {
		this.prune();
		const drop = new Set(paths.map((p) => p.toLowerCase()));
		for (const path of paths) this.dropWaitPath(conversationId, path);
		const entry = this.entries.get(conversationId);
		if (!entry) return { claim: null, released: [], resolved: [] };
		const released = entry.paths.filter((p) => drop.has(p.toLowerCase()));
		const remaining = entry.paths.filter((p) => !drop.has(p.toLowerCase()));
		let claim: FileClaim | null = null;
		if (remaining.length === 0) {
			this.entries.delete(conversationId);
		} else if (released.length > 0) {
			const at = this.now();
			const updated: ClaimEntry = { ...entry, paths: remaining, updatedAt: at, expiresAt: at + this.ttlMs };
			this.entries.set(conversationId, updated);
			claim = toClaim(updated);
		} else {
			claim = toClaim(entry);
		}
		const resolved = released.length > 0 ? this.resolveFreed(entry.workspaceId) : [];
		return { claim, released, resolved };
	}

	/** Release everything this conversation holds (claim + waits) and resolve freed waits elsewhere. */
	release(conversationId: string): ReleaseOutcome {
		this.prune();
		const entry = this.entries.get(conversationId);
		const waitWorkspaceId = this.waits.get(conversationId)?.workspaceId;
		this.entries.delete(conversationId);
		this.waits.delete(conversationId);
		const released = entry?.paths ?? [];
		const workspaceId = entry?.workspaceId ?? waitWorkspaceId;
		const resolved = released.length > 0 && workspaceId ? this.resolveFreed(workspaceId) : [];
		return { released, resolved };
	}

	/** Paths this conversation is currently waiting on (still blocked by someone else's claim). */
	waitingFor(conversationId: string): string[] {
		this.prune();
		return [...(this.waits.get(conversationId)?.paths ?? [])];
	}

	get(conversationId: string): FileClaim | null {
		this.prune();
		const entry = this.entries.get(conversationId);
		return entry ? toClaim(entry) : null;
	}

	/** Active claims in one workspace (all conversations), oldest declaration first. */
	listIn(workspaceId: string): FileClaim[] {
		this.prune();
		return [...this.entries.values()]
			.filter((entry) => entry.workspaceId === workspaceId)
			.sort((a, b) => a.updatedAt - b.updatedAt)
			.map(toClaim);
	}

	/** Active claims in one workspace owned by other conversations. */
	peersOf(workspaceId: string, conversationId: string): FileClaim[] {
		return this.listIn(workspaceId).filter((claim) => claim.conversationId !== conversationId);
	}

	/** Test hook / shutdown cleanup. */
	clear(): void {
		this.entries.clear();
		this.waits.clear();
	}

	/**
	 * Silent cleanup: expired claims are dropped (TTL safety net), and waits whose blockers are gone
	 * are dropped without emitting release notices — expiry never sends events.
	 */
	private prune(): void {
		const at = this.now();
		for (const [conversationId, entry] of this.entries) {
			if (entry.expiresAt <= at) this.entries.delete(conversationId);
		}
		for (const [conversationId, wait] of this.waits) {
			for (const path of [...wait.paths]) {
				if (this.holdersOf(wait.workspaceId, conversationId, path).length === 0) wait.paths.delete(path);
			}
			if (wait.paths.size === 0) this.waits.delete(conversationId);
		}
	}

	/** Other conversations' claims (same workspace) that overlap `path`. */
	private holdersOf(workspaceId: string, conversationId: string, path: string): ClaimEntry[] {
		const holders: ClaimEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.workspaceId !== workspaceId || entry.conversationId === conversationId) continue;
			if (entry.paths.some((held) => claimsOverlap(held, path))) holders.push(entry);
		}
		return holders;
	}

	/** Remove waits in `workspaceId` that no longer overlap any foreign claim; report them. */
	private resolveFreed(workspaceId: string): ResolvedWait[] {
		const resolved: ResolvedWait[] = [];
		for (const [conversationId, wait] of this.waits) {
			if (wait.workspaceId !== workspaceId) continue;
			for (const path of [...wait.paths]) {
				if (this.holdersOf(workspaceId, conversationId, path).length > 0) continue;
				wait.paths.delete(path);
				resolved.push({ conversationId, path });
			}
			if (wait.paths.size === 0) this.waits.delete(conversationId);
		}
		return resolved;
	}

	private addWait(conversationId: string, workspaceId: string, path: string): boolean {
		let wait = this.waits.get(conversationId);
		if (!wait) {
			wait = { workspaceId, paths: new Set() };
			this.waits.set(conversationId, wait);
		}
		const key = path;
		if (wait.paths.has(key)) return false;
		wait.paths.add(key);
		return true;
	}

	private dropWaitPath(conversationId: string, path: string): void {
		const wait = this.waits.get(conversationId);
		if (!wait) return;
		wait.paths.delete(path);
		if (wait.paths.size === 0) this.waits.delete(conversationId);
	}
}

function toClaim(entry: ClaimEntry): FileClaim {
	return {
		conversationId: entry.conversationId,
		title: entry.title,
		workspaceId: entry.workspaceId,
		paths: entry.paths,
		note: entry.note,
		updatedAt: entry.updatedAt,
	};
}
