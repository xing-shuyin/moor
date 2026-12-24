import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openAppDatabase } from "../../infra/db/index.js";
import { appendPromptHistory, normalizePromptHistory, PromptHistoryService } from "./service.js";

describe("prompt history", () => {
	it("records text and references, skips consecutive duplicates and caps the list", () => {
		let history = appendPromptHistory(
			[],
			"  看一下 ",
			[
				{ id: "r1", kind: "file", path: "src/app.ts", label: "app.ts" },
				{
					id: "r2",
					kind: "lines",
					path: "src/app.ts",
					label: "app.ts:3-4,9",
					ranges: [
						{ start: 3, end: 4 },
						{ start: 9, end: 9 },
					],
				},
			],
			2,
			1,
		);
		expect(history).toHaveLength(1);
		expect(history[0]!.text).toBe("看一下");
		expect(history[0]!.refs.map((r) => r.kind)).toEqual(["file", "lines"]);
		expect(history[0]!.refs[1]!.ranges).toEqual([
			{ start: 3, end: 4 },
			{ start: 9, end: 9 },
		]);

		// Same text + same refs immediately repeated -> no duplicate entry.
		history = appendPromptHistory(history, "看一下", history[0]!.refs, 2, 2);
		expect(history).toHaveLength(1);

		// Same text but different references is a distinct history entry.
		history = appendPromptHistory(history, "看一下", [{ kind: "file", path: "README.md", label: "README.md" }], 2, 3);
		expect(history).toHaveLength(2);
		history = appendPromptHistory(history, "第三条", [], 2, 4);
		expect(history.map((e) => e.text)).toEqual(["看一下", "第三条"]);
	});

	it("normalizes persisted entries and drops malformed refs", () => {
		const normalized = normalizePromptHistory([
			{ text: "  hello ", refs: [{ kind: "file", path: "a.ts", label: "a.ts" }], ts: 10 },
			{ text: "weird", refs: [{ kind: "nope", path: "x" }, null] },
			{ text: "" },
			"garbage",
		]);
		expect(normalized).toHaveLength(2);
		expect(normalized[0]!.text).toBe("hello");
		expect(normalized[0]!.refs[0]).toMatchObject({ kind: "file", path: "a.ts", label: "a.ts" });
		expect(typeof normalized[0]!.refs[0]!.id).toBe("string");
		expect(normalized[1]!.refs).toEqual([]);
	});

	it("persists per workspace in SQLite and clears independently", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-prompt-history-test-"));
		const { db } = openAppDatabase(dir);
		const service = new PromptHistoryService(db);
		const ref = { id: "ref_1", kind: "file" as const, path: "src/main.ts", label: "main.ts" };
		await service.append({ workspaceId: "ws_a", text: "第一个", refs: [ref] });
		await service.append({ workspaceId: "ws_a", text: "第一个", refs: [ref] });
		await service.append({ workspaceId: "ws_b", text: "另一个项目" });
		await service.append({ text: "全局" });

		expect((await service.get("ws_a")).map((e) => e.text)).toEqual(["第一个"]);
		expect((await service.get("ws_a"))[0]!.refs[0]).toMatchObject({ id: "ref_1", kind: "file", path: "src/main.ts" });
		expect((await service.get("ws_b")).map((e) => e.text)).toEqual(["另一个项目"]);
		expect((await service.get())).toHaveLength(1);
		expect((await service.get())[0]!.text).toBe("全局");

		const stored = db.prepare("SELECT DISTINCT workspace_key FROM prompt_history ORDER BY workspace_key").all() as Array<{ workspace_key: string }>;
		expect(stored.map((r) => r.workspace_key)).toEqual(["global", "ws_a", "ws_b"]);

		await service.clear("ws_a");
		expect(await service.get("ws_a")).toEqual([]);
		expect((await service.get("ws_b")).map((e) => e.text)).toEqual(["另一个项目"]);
	});
});
