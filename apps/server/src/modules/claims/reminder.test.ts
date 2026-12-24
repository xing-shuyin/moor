import { describe, expect, it } from "vitest";
import {
	PARALLEL_REMINDER_INTERVAL_STEPS,
	findConflicts,
	nextParallelWorkReminder,
	renderClaimResult,
	renderParallelWork,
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

const peer: ParallelPeer = {
	conversationId: "c-peer",
	title: "Refactor API",
	running: true,
	paths: ["src/api/**", "src/api/routes.ts"],
	note: "splitting the router",
};

describe("renderParallelWork", () => {
	it("renders nothing when no other conversation is running", () => {
		expect(renderParallelWork({ peers: [], selfPaths: ["src/a.ts"] })).toBeNull();
	});

	it("lists running peers, their claims and overlaps with our claim", () => {
		const text = renderParallelWork({
			workspaceName: "keel",
			peers: [peer, { conversationId: "c-idle", title: "Write docs", running: true, paths: [] }],
			selfPaths: ["src/api/routes.ts", "src/ui/App.tsx"],
		});
		expect(text).toContain("[Parallel work]");
		expect(text).toContain('"Refactor API" (c-peer) is running · claims `src/api/**`, `src/api/routes.ts` — splitting the router');
		expect(text).toContain("overlaps your claim `src/api/routes.ts` ↔ their `src/api/**`");
		expect(text).toContain('"Write docs" (c-idle) is running · no paths claimed yet');
		expect(text).toContain("Your claims: `src/api/routes.ts`, `src/ui/App.tsx`");
		expect(text).toContain("claim_files");
	});

	it("appends one-shot notices after the state block", () => {
		const text = renderParallelWork({ peers: [peer], selfPaths: [], notices: ['"Docs" (c2) is running.'] });
		expect(text).toContain("[Parallel work] Other conversations are running");
		expect(text!.endsWith('[Parallel work] "Docs" (c2) is running.')).toBe(true);
	});
});

describe("findConflicts", () => {
	it("reports overlapping pairs and ignores peers without claims", () => {
		const conflicts = findConflicts(["src/api/routes.ts"], [
			peer,
			{ conversationId: "c3", title: "Other", running: true, paths: [] },
			{ conversationId: "c4", title: "UI", running: true, paths: ["src/ui/**"] },
		]);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]!.peer.conversationId).toBe("c-peer");
		expect(conflicts[0]!.overlaps).toEqual([
			["src/api/routes.ts", "src/api/**"],
			["src/api/routes.ts", "src/api/routes.ts"],
		]);
	});
});

describe("event notices", () => {
	it("names the conversation that started a turn", () => {
		expect(renderPeerStartedNotice({ peer: { conversationId: "c1", title: "Fix auth" } })).toBe(
			'"Fix auth" (c1) just started a turn in this workspace.',
		);
	});

	it("describes a claim with and without an overlap against the recipient", () => {
		const collided = renderPeerClaimNotice({
			claimer: { conversationId: "c1", title: "Fix auth", paths: ["src/api/token.ts"], note: "session refresh" },
			overlaps: [["src/api/token.ts", "src/api/**"]],
			recipientHasClaims: true,
		});
		expect(collided).toContain('"Fix auth" (c1) just claimed `src/api/token.ts` (session refresh)');
		expect(collided).toContain("overlapping your claim (`src/api/token.ts` ↔ `src/api/**`)");

		const disjoint = renderPeerClaimNotice({
			claimer: { conversationId: "c1", title: "Fix auth", paths: ["src/ui/**"], note: null },
			overlaps: [],
			recipientHasClaims: true,
		});
		expect(disjoint).toBe('"Fix auth" (c1) now claims `src/ui/**`; no overlap with your claims.');

		const noClaims = renderPeerClaimNotice({
			claimer: { conversationId: "c1", title: "Fix auth", paths: ["src/ui/**"], note: null },
			overlaps: [],
			recipientHasClaims: false,
		});
		expect(noClaims).toContain("Use claim_files if you also need to edit those paths.");
	});

	it("tells peers when policies are released, finished or removed", () => {
		const who = { conversationId: "c1", title: "Fix auth" };
		expect(renderPeerReleasedNotice({ who, paths: ["src/api/**"], reason: "released" })).toBe(
			'"Fix auth" (c1) released its claims `src/api/**`.',
		);
		expect(renderPeerReleasedNotice({ who, paths: ["src/api/**"], reason: "finished" })).toBe(
			'"Fix auth" (c1) finished its turn and released its claims `src/api/**` — those paths are free to edit now.',
		);
		expect(renderPeerReleasedNotice({ who, paths: [], reason: "finished" })).toBe(
			'"Fix auth" (c1) finished its turn and no longer holds any file claims.',
		);
		expect(renderPeerReleasedNotice({ who, paths: ["src/api/**"], reason: "removed" })).toBe(
			'"Fix auth" (c1) was removed; its claims `src/api/**` are released.',
		);
	});
});

describe("renderClaimResult", () => {
	it("reports conflicts, remaining parallel work and the quiet case", () => {
		const conflicted = renderClaimResult({
			action: "claim",
			selfPaths: ["src/api/routes.ts"],
			note: "fix 404",
			peers: [peer, { conversationId: "c-ui", title: "Tweak UI", running: true, paths: ["src/ui/**"] }],
			conflicts: findConflicts(["src/api/routes.ts"], [peer]),
		});
		expect(conflicted).toContain("Claims now: `src/api/routes.ts`.");
		expect(conflicted).toContain("Intent: fix 404");
		expect(conflicted).toContain("Conflicts with other conversations");
		expect(conflicted).toContain('"Refactor API" (c-peer) is running — splitting the router');
		expect(conflicted).toContain('"Tweak UI" (c-ui) is running · claims `src/ui/**`');
		expect(conflicted).toContain("send_to_conversation");

		const quiet = renderClaimResult({ action: "claim", selfPaths: ["src/a.ts"], note: null, peers: [], conflicts: [] });
		expect(quiet).toContain("No other conversation is running in this workspace.");

		const listed = renderClaimResult({ action: "list", selfPaths: [], note: null, peers: [], conflicts: [] });
		expect(listed).toContain("You have no active claims.");

		const released = renderClaimResult({ action: "release", selfPaths: [], note: null, peers: [], conflicts: [] });
		expect(released).toContain("Released all claims.");
	});
});

describe("nextParallelWorkReminder cadence", () => {
	const cursor = (): ParallelWorkCursor => ({ lastReminderStep: 0 });
	const step = (over: Partial<Parameters<typeof nextParallelWorkReminder>[1]> = {}) => ({
		step: 1,
		workspaceName: "keel",
		selfPaths: ["src/api/routes.ts"],
		peers: [peer],
		notices: [],
		...over,
	});

	it("stays silent and stateless when nothing runs in parallel", () => {
		const state = cursor();
		expect(nextParallelWorkReminder(state, step({ peers: [] }))).toBeNull();
		expect(state.lastReminderStep).toBe(0);
	});

	it("renders the state block on the first parallel step, then only every N steps", () => {
		const state = cursor();
		expect(nextParallelWorkReminder(state, step({ step: 1 }))).toContain("[Parallel work] Other conversations are running");
		expect(state.lastReminderStep).toBe(1);
		for (let at = 2; at <= PARALLEL_REMINDER_INTERVAL_STEPS; at += 1) {
			expect(nextParallelWorkReminder(state, step({ step: at }))).toBeNull();
		}
		expect(nextParallelWorkReminder(state, step({ step: 1 + PARALLEL_REMINDER_INTERVAL_STEPS }))).toContain(
			"[Parallel work] Other conversations are running",
		);
		expect(nextParallelWorkReminder(state, step({ step: 2 + PARALLEL_REMINDER_INTERVAL_STEPS }))).toBeNull();
	});

	it("delivers queued event notices on the very next step as one-liners", () => {
		const state = cursor();
		nextParallelWorkReminder(state, step({ step: 1 }));
		expect(nextParallelWorkReminder(state, step({ step: 2 }))).toBeNull();
		const notified = nextParallelWorkReminder(state, step({ step: 3, notices: ['"Docs" (c2) finished its turn.'] }));
		expect(notified).toBe('[Parallel work] "Docs" (c2) finished its turn.');
		expect(nextParallelWorkReminder(state, step({ step: 4 }))).toBeNull();
	});

	it("merges event notices into the state block when the periodic reminder is due", () => {
		const state = cursor();
		nextParallelWorkReminder(state, step({ step: 1 }));
		const due = nextParallelWorkReminder(
			state,
			step({ step: 1 + PARALLEL_REMINDER_INTERVAL_STEPS, notices: ['"Docs" (c2) finished its turn.'] }),
		);
		expect(due).toContain("[Parallel work] Other conversations are running");
		expect(due).toContain('[Parallel work] "Docs" (c2) finished its turn.');
	});

	it("forgets the cadence once parallel work ends, so the next peer gets a full block immediately", () => {
		const state = cursor();
		nextParallelWorkReminder(state, step({ step: 1 }));
		expect(nextParallelWorkReminder(state, step({ step: 2, peers: [] }))).toBeNull();
		expect(state.lastReminderStep).toBe(0);
		expect(nextParallelWorkReminder(state, step({ step: 3 }))).toContain("[Parallel work] Other conversations are running");
	});

	it("still delivers notices when no peer is running anymore", () => {
		const state = cursor();
		const text = nextParallelWorkReminder(state, step({ step: 1, peers: [], notices: ['"Docs" (c2) finished its turn.'] }));
		expect(text).toBe('[Parallel work] "Docs" (c2) finished its turn.');
		expect(state.lastReminderStep).toBe(0);
	});
});

describe("waiting state", () => {
	it("derives live holders for each waited path", () => {
		const entries = waitingEntries(["src/api/routes.ts", "docs/x.md"], [peer, { conversationId: "c-ui", title: "UI", running: true, paths: ["docs/**"] }]);
		expect(entries[0]!.holders.map((holder) => holder.conversationId)).toEqual(["c-peer"]);
		expect(entries[1]!.holders.map((holder) => holder.conversationId)).toEqual(["c-ui"]);
	});

	it("renders the waiting section in the state block and in claim_files results", () => {
		const waiting = waitingEntries(["src/api/routes.ts"], [peer]);
		const block = renderParallelWork({ peers: [peer], selfPaths: ["src/ui/App.tsx"], waiting });
		expect(block).toContain("- Your claims: `src/ui/App.tsx`");
		expect(block).toContain('- ⏳ Waiting on: `src/api/routes.ts` (held by "Refactor API" (c-peer)); you will be notified when it is released.');

		const result = renderClaimResult({
			action: "list",
			selfPaths: ["src/ui/App.tsx"],
			note: null,
			peers: [peer],
			conflicts: [],
			waiting,
		});
		expect(result).toContain("Waiting on (you will be notified as soon as they are released):");
		expect(result).toContain("`src/api/routes.ts` (held by \"Refactor API\" (c-peer))");
	});

	it("renders a waiting-only block when only waits remain", () => {
		const waiting = waitingEntries(["src/api/routes.ts"], [peer]);
		const block = renderParallelWork({ peers: [], selfPaths: [], waiting });
		expect(block).toContain("[Parallel work] You are waiting on paths claimed by other conversations:");
		expect(block).toContain("`src/api/routes.ts`");
	});

	it("describes a write collision, the holder notice and the release notice", () => {
		const warning = renderWriteWarning({
			path: "src/api/routes.ts",
			holders: [{ conversationId: "c-peer", title: "Refactor API" }],
		});
		expect(warning).toContain("⚠ `src/api/routes.ts` is claimed by \"Refactor API\" (c-peer)");
		expect(warning).toContain("waiting on it and will be notified when released");

		expect(renderPeerTouchedNotice({ writer: { conversationId: "c1", title: "Fix auth" }, path: "src/api/routes.ts" })).toBe(
			'"Fix auth" (c1) just wrote `src/api/routes.ts`, which you claim.',
		);

		const freedBy = { conversationId: "c-peer", title: "Refactor API" };
		expect(renderWaitResolvedNotice({ path: "src/api/routes.ts", freedBy, reason: "released" })).toBe(
			'`src/api/routes.ts` is free now — "Refactor API" (c-peer) released it. You can claim and edit it now.',
		);
		expect(renderWaitResolvedNotice({ path: "src/api/routes.ts", freedBy, reason: "finished" })).toContain(
			'"Refactor API" (c-peer) finished its turn and released it',
		);
		expect(renderWaitResolvedNotice({ path: "src/api/routes.ts", freedBy, reason: "removed" })).toContain(
			'"Refactor API" (c-peer) was removed and released it',
		);
	});
});
