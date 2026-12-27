import { describe, expect, it } from "vitest";
import { FileClaimService } from "./service.js";

function createService(start = 1_000) {
	let now = start;
	const service = new FileClaimService({ now: () => now, ttlMs: 100 });
	return { service, tick: (ms: number) => { now += ms; } };
}

const base = { workspaceId: "ws1", title: "Fix auth" } as const;

describe("FileClaimService claims", () => {
	it("adds paths on repeated declare instead of replacing them, and replaces the note", () => {
		const { service } = createService();
		const first = service.declare({ ...base, conversationId: "c1", paths: ["src/a.ts"], note: "first" });
		expect(first.added).toEqual(["src/a.ts"]);
		const second = service.declare({ ...base, conversationId: "c2", paths: ["src/b.ts"] });
		expect(second.claim?.paths).toEqual(["src/b.ts"]);

		const again = service.declare({ ...base, conversationId: "c1", paths: ["src/a.ts", "src/b2.ts"], note: " second " });
		expect(again.added).toEqual(["src/b2.ts"]);
		expect(again.claimed).toEqual(["src/a.ts", "src/b2.ts"]);
		expect(again.claim?.paths).toEqual(["src/a.ts", "src/b2.ts"]);
		expect(again.claim?.note).toBe("second");

		// No note in a later declare keeps the previous intent.
		const kept = service.declare({ ...base, conversationId: "c1", paths: ["src/c.ts"] });
		expect(kept.claim?.note).toBe("second");
		expect(kept.added).toEqual(["src/c.ts"]);
	});

	it("claims only conflict-free paths and records blocked ones as waits", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**"] });

		const outcome = service.declare({ ...base, conversationId: "c2", paths: ["src/api/x.ts", "src/ui/App.tsx"] });
		expect(outcome.added).toEqual(["src/ui/App.tsx"]);
		expect(outcome.blocked).toEqual(["src/api/x.ts"]);
		expect(outcome.claim?.paths).toEqual(["src/ui/App.tsx"]);
		expect(service.waitingFor("c2")).toEqual(["src/api/x.ts"]);
	});

	it("touch claims a free path silently and never claims a path held by someone else", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**"] });

		const free = service.touch("c2", base, "src/ui/App.tsx");
		expect(free.blocked).toBe(false);
		expect(free.claim?.paths).toEqual(["src/ui/App.tsx"]);

		const blocked = service.touch("c2", base, "src/api/routes.ts");
		expect(blocked.blocked).toBe(true);
		expect(blocked.waitAdded).toBe(true);
		expect(blocked.holders.map((holder) => holder.conversationId)).toEqual(["c1"]);
		expect(blocked.claim?.paths).toEqual(["src/ui/App.tsx"]);
		expect(service.waitingFor("c2")).toEqual(["src/api/routes.ts"]);

		// Touching the same blocked path again does not add a duplicate wait.
		const again = service.touch("c2", base, "src/api/routes.ts");
		expect(again.waitAdded).toBe(false);
		expect(service.waitingFor("c2")).toEqual(["src/api/routes.ts"]);

		// A free touch clears a wait that was recorded earlier for the same path.
		service.dropPaths("c1", ["src/api/**"]);
		const freed = service.touch("c2", base, "src/api/routes.ts");
		expect(freed.blocked).toBe(false);
		expect(freed.claim?.paths).toEqual(["src/ui/App.tsx", "src/api/routes.ts"]);
		expect(service.waitingFor("c2")).toEqual([]);
	});

	it("keeps workspaces isolated", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/a.ts"] });
		const other = service.declare({ conversationId: "c2", title: "Other", workspaceId: "ws2", paths: ["src/a.ts"] });
		expect(other.blocked).toEqual([]);
		expect(other.claim?.paths).toEqual(["src/a.ts"]);
		expect(service.listIn("ws1").map((entry) => entry.conversationId)).toEqual(["c1"]);
	});
});

describe("FileClaimService release", () => {
	it("dropPaths removes only the given paths and resolves waits only when nothing else blocks them", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**", "docs/**"] });
		service.declare({ ...base, conversationId: "c2", paths: ["src/api/routes.ts"] }); // blocked → waits
		service.declare({ ...base, conversationId: "c3", paths: ["src/api/token.ts"] }); // blocked → waits

		const partial = service.dropPaths("c1", ["src/api/**"]);
		expect(partial.released).toEqual(["src/api/**"]);
		expect(partial.claim?.paths).toEqual(["docs/**"]);
		expect(partial.resolved.map((entry) => entry.conversationId).sort()).toEqual(["c2", "c3"]);
		expect(service.waitingFor("c2")).toEqual([]);
		expect(service.waitingFor("c3")).toEqual([]);
	});

	it("keeps a wait while the path is still blocked and resolves it once the blocker is gone", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**", "docs/**"] });
		service.declare({ ...base, conversationId: "c3", paths: ["src/api/routes.ts"] }); // blocked → waits

		const unrelated = service.dropPaths("c1", ["docs/**"]);
		expect(unrelated.released).toEqual(["docs/**"]);
		expect(unrelated.resolved).toEqual([]);
		expect(service.waitingFor("c3")).toEqual(["src/api/routes.ts"]);

		const freeing = service.release("c1");
		expect(freeing.released).toEqual(["src/api/**"]);
		expect(freeing.resolved).toEqual([{ conversationId: "c3", path: "src/api/routes.ts" }]);
		expect(service.waitingFor("c3")).toEqual([]);
	});

	it("release clears own waits and reports released paths", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**"] });
		service.declare({ ...base, conversationId: "c2", paths: ["src/api/x.ts"] }); // blocked → waits

		const own = service.release("c2");
		expect(own.released).toEqual([]);
		expect(service.waitingFor("c2")).toEqual([]);

		const outcome = service.release("c1");
		expect(outcome.released).toEqual(["src/api/**"]);
		expect(service.get("c1")).toBeNull();
		expect(service.release("c1")).toEqual({ released: [], resolved: [] });
	});

	it("releasing a path also drops the releaser's own wait on it", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**"] });
		service.declare({ ...base, conversationId: "c2", paths: ["src/api/x.ts"] }); // wait
		service.dropPaths("c2", ["src/api/x.ts"]);
		expect(service.waitingFor("c2")).toEqual([]);
	});
});

describe("FileClaimService TTL", () => {
	it("silently drops expired claims and any waits they were blocking", () => {
		const { service, tick } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/api/**"] });
		service.declare({ ...base, conversationId: "c2", paths: ["src/api/x.ts"] }); // wait on c1
		expect(service.waitingFor("c2")).toEqual(["src/api/x.ts"]);

		tick(150);
		expect(service.get("c1")).toBeNull();
		expect(service.waitingFor("c2")).toEqual([]);
		// Expiry is silent: a later release reports nothing resolved for the already-dropped wait.
		expect(service.release("c1")).toEqual({ released: [], resolved: [] });
	});

	it("refreshes the lease on declare / touch", () => {
		const { service, tick } = createService();
		service.declare({ ...base, conversationId: "c1", paths: ["src/a.ts"] });
		tick(60);
		service.touch("c1", base, "src/b.ts");
		tick(60);
		expect(service.get("c1")?.paths).toEqual(["src/a.ts", "src/b.ts"]);
		tick(60);
		expect(service.get("c1")).toBeNull();
	});
});

describe("FileClaimService cross-workspace physical root", () => {
	it("blocks relative paths across different workspaceIds sharing the same physical root", () => {
		const { service } = createService();
		const root = "D:/keel";
		const first = service.declare({ ...base, conversationId: "c1", workspaceId: "ws-keel", root, paths: ["apps/web/src/App.tsx"] });
		expect(first.blocked).toEqual([]);
		const other = service.declare({
			conversationId: "c2",
			title: "Other workspace",
			workspaceId: "ws-pi",
			root,
			paths: ["apps/web/src/**"],
		});
		expect(other.claimed).toEqual([]);
		expect(other.blocked).toEqual(["apps/web/src/**"]);
		expect(service.waitingFor("c2")).toEqual(["apps/web/src/**"]);
	});

	it("resolves cross-workspace waits when the foreign claim is released", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", workspaceId: "ws-keel", root: "D:/keel", paths: ["src/a.ts"] });
		service.declare({ ...base, conversationId: "c2", workspaceId: "ws-pi", root: "D:/keel", paths: ["src/a.ts"] });
		expect(service.waitingFor("c2")).toEqual(["src/a.ts"]);
		const released = service.release("c1");
		expect(released.resolved).toEqual([{ conversationId: "c2", path: "src/a.ts" }]);
		expect(service.waitingFor("c2")).toEqual([]);
	});

	it("does not collide relative paths from unrelated physical roots", () => {
		const { service } = createService();
		service.declare({ ...base, conversationId: "c1", workspaceId: "ws-keel", root: "D:/keel", paths: ["src/a.ts"] });
		const other = service.declare({
			conversationId: "c2",
			title: "Other repo",
			workspaceId: "ws-other",
			root: "D:/other",
			paths: ["src/a.ts"],
		});
		expect(other.blocked).toEqual([]);
		expect(other.claimed).toEqual(["src/a.ts"]);
	});
});
