import { describe, expect, it } from "vitest";
import type { AutoCheck, AutoCharter } from "@app/protocol";
import { applyCheckChange } from "./charter.js";
import { parseQuestionDraft } from "../tools-plugin.js";

function baseCharter(): AutoCharter {
	return {
		version: 1,
		goal: "实现 add",
		constraints: [],
		checks: [
			{ id: "C1", desc: "行为检查", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] },
			{ id: "C2", desc: "静态检查", expect: { file: "impl.mjs", contains: "return a + b" } },
		],
		milestones: [{ id: "M1", title: "实现", brief: "b", checks: ["C1"], review: "auto" }],
		done: ["C1", "C2"],
		budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
	};
}

describe("parseQuestionDraft defaults & checkChange", () => {
	const baseOption = { id: "ok", label: "可以", reversible: true };

	it("treats omitted blocking as non-blocking when defaultOptionId is given, blocking otherwise", () => {
		const withDefault = parseQuestionDraft({ question: "可以继续吗？", options: [baseOption], defaultOptionId: "ok" });
		expect(withDefault.ok).toBe(true);
		if (withDefault.ok) {
			expect(withDefault.draft.blocking).toBe(false);
			expect(withDefault.draft.defaultOptionId).toBe("ok");
		}
		const withoutDefault = parseQuestionDraft({ question: "可以继续吗？", options: [baseOption] });
		expect(withoutDefault.ok).toBe(true);
		if (withoutDefault.ok) expect(withoutDefault.draft.blocking).toBe(true);
		const explicitBlocking = parseQuestionDraft({ question: "可以继续吗？", options: [baseOption], defaultOptionId: "ok", blocking: true });
		expect(explicitBlocking.ok).toBe(true);
		if (explicitBlocking.ok) expect(explicitBlocking.draft.blocking).toBe(true);
		const nonBlockingWithoutDefault = parseQuestionDraft({ question: "q", options: [baseOption], blocking: false });
		expect(nonBlockingWithoutDefault.ok).toBe(false);
	});

	it("keeps only id/label/reversible(/checkChange) on options — a stray description is dropped", () => {
		const parsed = parseQuestionDraft({
			question: "可以继续吗？",
			options: [{ id: "ok", label: "可以", reversible: true, description: "旧字段，应当被丢弃" }],
			blocking: true,
		});
		expect(parsed.ok).toBe(true);
		if (parsed.ok) expect(parsed.draft.options[0]).toEqual(baseOption);
	});

	it("accepts checkChange only on blocking options and never as defaultOptionId", () => {
		const checkChange: AutoCheck = { id: "C1", desc: "新描述", cmd: "npx vitest run --reporter=json", reporter: "json", minTests: 1 };
		const ok = parseQuestionDraft({
			question: "更新 C1？",
			options: [
				{ id: "fix", label: "更新 C1", reversible: true, checkChange },
				{ id: "keep", label: "保持现状", reversible: true },
			],
			blocking: true,
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) expect(ok.draft.options[0]!.checkChange).toEqual(checkChange);

		const nonBlocking = parseQuestionDraft({
			question: "更新 C1？",
			options: [
				{ id: "fix", label: "更新 C1", reversible: true, checkChange },
				{ id: "keep", label: "保持", reversible: true },
			],
			defaultOptionId: "keep",
			blocking: false,
		});
		expect(nonBlocking.ok).toBe(false);
		if (!nonBlocking.ok) expect(nonBlocking.error).toContain("blocking: true");

		const defaultCheckChange = parseQuestionDraft({
			question: "更新 C1？",
			options: [{ id: "fix", label: "更新 C1", reversible: true, checkChange }],
			defaultOptionId: "fix",
			blocking: true,
		});
		expect(defaultCheckChange.ok).toBe(false);
		if (!defaultCheckChange.ok) expect(defaultCheckChange.error).toContain("checkChange");

		const malformed = parseQuestionDraft({
			question: "更新 C1？",
			options: [{ id: "fix", label: "更新", reversible: true, checkChange: { id: "C1" } }],
			blocking: true,
		});
		expect(malformed.ok).toBe(false);
	});
});

describe("applyCheckChange", () => {
	it("replaces an existing check after full charter validation and rejects unknown/denied checks", () => {
		const charter = baseCharter();
		const updated: AutoCheck = { ...charter.checks[0]!, desc: "更新后的行为检查" };
		const applied = applyCheckChange(charter, updated);
		expect(applied.ok).toBe(true);
		if (applied.ok) {
			expect(applied.charter.checks[0]!.desc).toBe("更新后的行为检查");
			expect(applied.charter.checks[1]!.id).toBe("C2");
		}

		const unknown = applyCheckChange(charter, { ...updated, id: "C9" });
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) expect(unknown.errors.join("\n")).toContain('没有检查 "C9"');

		const denied = applyCheckChange(charter, { ...updated, cmd: "npm install left-pad", reporter: "json", minTests: 1, successMarker: undefined });
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.errors.join("\n")).toContain("checks.C1.cmd");

		const invalidShape = applyCheckChange(charter, { id: "C1", desc: "缺判据" });
		expect(invalidShape.ok).toBe(false);
	});
});
