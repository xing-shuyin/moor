import { describe, expect, it } from "vitest";
import { ParallelWorkCoordinator, type ParallelActor } from "./coordinator.js";
import type { ParallelWorkCursor } from "./reminder.js";
import { FileClaimService } from "./service.js";

const workspaceId = "ws-1";
const root = "/repo";
const cursor = (): ParallelWorkCursor => ({ lastReminderStep: 0 });

function setup() {
	const claims = new FileClaimService();
	return { claims, parallel: new ParallelWorkCoordinator(claims) };
}

const mainActor: ParallelActor = { id: "c-main", title: "主对话", workspaceId, root };
const subActor: ParallelActor = { id: "sa-1", title: "子代理「重构 API」", workspaceId, root };

describe("ParallelWorkCoordinator", () => {
	it("treats subagent runs as peers of conversations and of each other", () => {
		const { parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: "主对话", root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: "子代理「a」", root, kind: "subagent" });
		parallel.enter("sa-2", { workspaceId, title: "子代理「b」", root, kind: "subagent" });

		expect(parallel.collectPeers(workspaceId, "sa-1", root).map((peer) => peer.conversationId).sort()).toEqual([
			"c-main",
			"sa-2",
		]);
		expect(parallel.collectPeers(workspaceId, "c-main", root).map((peer) => peer.conversationId).sort()).toEqual([
			"sa-1",
			"sa-2",
		]);
	});

	it("shares one claim table between conversations and subagents", () => {
		const { claims, parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: "主对话", root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: subActor.title, root, kind: "subagent" });

		parallel.claimFiles(subActor, { action: "claim", paths: ["src/api/routes.ts"], note: "splitting the router" });
		expect(claims.get("sa-1")?.paths).toEqual(["src/api/routes.ts"]);

		// The conversation writing the same file gets the wait + warning, and the subagent is told.
		const warning = parallel.touchProduced(mainActor, "src/api/routes.ts");
		expect(warning).toContain("is claimed by");
		expect(warning).toContain(subActor.title);
		expect(claims.get("c-main")?.paths ?? []).toEqual([]);
		expect(parallel.takeNotices("sa-1").join("\n")).toContain("主对话");
	});

	it("keeps the send_to_conversation hint for conversations but drops it for subagents", () => {
		const { parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: "主对话", root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: subActor.title, root, kind: "subagent" });

		const forSubagent = parallel.reminder("sa-1", { workspaceId, workspaceName: "keel", root, step: 1, cursor: cursor() });
		expect(forSubagent).toContain("[Parallel work]");
		expect(forSubagent).toContain("Other parallel work is running");
		expect(forSubagent).not.toContain("send_to_conversation");

		const forConversation = parallel.reminder("c-main", { workspaceId, workspaceName: "keel", root, step: 1, cursor: cursor() });
		expect(forConversation).toContain("Other conversations are running");
		expect(forConversation).toContain("send_to_conversation");
	});

	it("never tells a read-only participant to claim paths", () => {
		const { parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: "主对话", root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: subActor.title, root, kind: "subagent", canClaim: false });

		const text = parallel.reminder("sa-1", { workspaceId, workspaceName: "keel", root, step: 1, cursor: cursor() });
		expect(text).toContain("[Parallel work]");
		expect(text).not.toContain("claim_files");
		expect(text).not.toContain("send_to_conversation");
	});

	it("releases a finished subagent's claims and tells the peers waiting on them", () => {
		const { claims, parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: "主对话", root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: subActor.title, root, kind: "subagent" });
		parallel.claimFiles(subActor, { action: "claim", paths: ["src/api/routes.ts"] });
		parallel.touchProduced(mainActor, "src/api/routes.ts");
		parallel.takeNotices("c-main");

		parallel.leave("sa-1", "finished");

		expect(claims.get("sa-1")).toBeNull();
		expect(parallel.isActive("sa-1")).toBe(false);
		expect(parallel.collectPeers(workspaceId, "c-main", root)).toEqual([]);
		const notices = parallel.takeNotices("c-main").join("\n");
		expect(notices).toContain("released");
		expect(notices).toContain("src/api/routes.ts");
	});

	it("checkWriteBefore blocks active claims of others, allows own, and supports force override with holder notice", () => {
		const { parallel } = setup();
		parallel.enter("c-main", { workspaceId, title: mainActor.title, root, kind: "conversation" });
		parallel.enter("sa-1", { workspaceId, title: subActor.title, root, kind: "subagent" });
		parallel.claimFiles(mainActor, { action: "claim", paths: ["src/auth/login.ts"] });

		// Owner itself is allowed.
		expect(parallel.checkWriteBefore(mainActor, "src/auth/login.ts", false, undefined).allow).toBe(true);

		// Other worker is blocked without force and queued as waiting on release.
		const blocked = parallel.checkWriteBefore(subActor, "src/auth/login.ts", false, undefined);
		expect(blocked.allow).toBe(false);
		expect(blocked.message).toContain("src/auth/login.ts");

		// force=true without forceReason is refused by observe-tool; coordinator expects trimmed reason.
		const forced = parallel.checkWriteBefore(subActor, "src/auth/login.ts", true, "urgent hotfix");
		expect(forced.allow).toBe(true);
		expect(forced.message).toContain("urgent hotfix");
		const holderNotices = parallel.takeNotices("c-main").join("\n");
		expect(holderNotices).toContain("[Claim override]");
		expect(holderNotices).toContain("urgent hotfix");
	});
});
