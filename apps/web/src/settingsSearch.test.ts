import { describe, expect, it } from "vitest";
import { DEFAULT_AUTO_SETTINGS, DEFAULT_SHORTCUT_SETTINGS } from "@app/protocol";
import { buildSettingsSearchIndex, escapeSelector, rankSearchEntries, scoreSearchEntry, type SettingSearchEntry } from "./settingsSearch";

const baseInput = {
	promptProfiles: [],
	extraPrompts: [],
	tools: [],
	skills: [],
	mcpServers: [],
	approvalRules: [],
	shortcuts: DEFAULT_SHORTCUT_SETTINGS,
	auto: DEFAULT_AUTO_SETTINGS,
	magpie: null,
};

function titles(query: string, entries = buildSettingsSearchIndex(baseInput)): string[] {
	return rankSearchEntries(entries, query).map((r) => r.entry.title);
}

describe("settingsSearch", () => {
	const index = buildSettingsSearchIndex(baseInput);

	it("indexes all settings sections with cross-category navigation targets", () => {
		const sections = new Set(index.map((e) => e.section));
		expect(sections.size).toBeGreaterThanOrEqual(9);
		for (const entry of index) {
			expect(entry.title.length).toBeGreaterThan(0);
			expect(entry.target.section).toBe(entry.section);
			expect(entry.target.selector.length).toBeGreaterThan(0);
		}
	});

	it("matches Chinese synonyms and English keywords outside current tab", () => {
		expect(titles("压缩")).toContain("自动压缩上下文（Auto Compact）");
		expect(titles("mermaid").some((t) => t.includes("富媒体"))).toBe(true);
		expect(titles("微压缩")[0]).toContain("微压缩");
		expect(titles("token 预算")).toContain("Token 预算上限");
		expect(titles("maxWallClockMin")[0]).toContain("总运行时长");
	});

	it("matches approval settings via '批准' synonym", () => {
		const top = rankSearchEntries(index, "批准")[0]?.entry;
		expect(top?.section).toBe("approval");
	});

	it("matches model provider settings that were previously unsearchable", () => {
		expect(titles("api key").some((_, i) => i < 5 && rankSearchEntries(index, "api key")[i].entry.section === "magpie")).toBe(true);
		const apiKeyEntry = index.find((e) => e.title === "供应商 API Key");
		expect(apiKeyEntry?.target.magpieSubTab).toBe("providers");
		expect(apiKeyEntry?.target.selector).toBe('[data-anchor="magpie-apikey"]');
	});

	it("targets context settings with context sub-tab switching", () => {
		const compact = index.find((e) => e.title.includes("自动压缩上下文"));
		expect(compact?.target.section).toBe("prompts");
		expect(compact?.target.promptSubTab).toBe("context");
		expect(compact?.target.selector).toBe('[data-anchor="ctx-autoCompact"]');
	});

	it("includes dynamic user data (skills, tools, MCP servers, approval rules, extra prompts, magpie models)", () => {
		const dyn = buildSettingsSearchIndex({
			...baseInput,
			skills: [{ name: "pdf-export", description: "导出 PDF 文档" } as never],
			tools: [{ name: "mcp__github__create_issue", description: "Create a GitHub issue", source: "mcp" } as never],
			mcpServers: [{ id: "mcp-1", name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], transport: "stdio", enabled: true } as never],
			approvalRules: [{ id: "rule-rm", label: "禁止递归删除", pattern: "rm -rf", enabled: true, action: "deny" } as never],
			extraPrompts: [{ id: "ep-1", name: "简洁回答风格", content: "少废话", enabled: true } as never],
			magpie: { models: [{ id: "prov/gpt-x", name: "GPT-X" }] } as never,
		});
		expect(titles("pdf-export", dyn)).toContain("pdf-export");
		expect(titles("github issue", dyn)).toContain("mcp__github__create_issue");
		expect(titles("递归删除", dyn)).toContain("禁止递归删除");
		const extra = rankSearchEntries(dyn, "简洁回答风格")[0]?.entry;
		expect(extra?.target.selector).toBe('[data-extra-prompt-id="ep-1"]');
		expect(extra?.target.promptSubTab).toBe("extra");
	});

	it("requires all space-separated terms to match and ranks exact title first", () => {
		const exact = scoreSearchEntry(index.find((e) => e.title === "强制压缩阈值")!, "强制压缩阈值");
		const loose = scoreSearchEntry(index.find((e) => e.title === "压缩摘要指令")!, "强制压缩阈值");
		expect(exact).not.toBeNull();
		expect(loose).toBeNull();
		expect(titles("强制 阈值")[0]).toBe("强制压缩阈值");
	});

	it("escapes quotes and backslashes for attribute selectors", () => {
		expect(escapeSelector('a"b\\c')).toBe('a\\"b\\\\c');
	});

	it("entries have unique ids", () => {
		const ids = index.map((e: SettingSearchEntry) => e.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});
