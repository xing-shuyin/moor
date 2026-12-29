import type { SkillInfo } from "@app/protocol";
import { describe, expect, it, vi } from "vitest";
import { getSlashCommand, listSlashCommands, registerSlashCommand } from "./composer-registry";
import { buildSkillPrompt, registerSkillCommands, skillBodyOf } from "./skill-commands";

const skill = (over: Partial<SkillInfo> = {}): SkillInfo => ({
	name: "review",
	description: "审查代码",
	filePath: "",
	editable: true,
	content: "---\nname: review\ndescription: 审查代码\n---\n\n按清单逐项审查。",
	enabled: true,
	source: "project",
	...over,
});

describe("skill slash commands", () => {
	it("strips the SKILL.md frontmatter", () => {
		expect(skillBodyOf("---\nname: x\n---\n\n正文\n")).toBe("正文");
		expect(skillBodyOf("没有 frontmatter 的正文")).toBe("没有 frontmatter 的正文");
		expect(skillBodyOf(undefined)).toBe("");
	});

	it("builds the prompt from the skill header, body and arguments", () => {
		const prompt = buildSkillPrompt(skill({ filePath: ".pi/skills/review/SKILL.md" }), "看看 src/app.ts");
		expect(prompt).toContain("# review");
		expect(prompt).toContain("审查代码");
		expect(prompt).toContain("File: .pi/skills/review/SKILL.md");
		expect(prompt).toContain("按清单逐项审查。");
		expect(prompt).toContain("看看 src/app.ts");
		expect(prompt).not.toContain("name: review");
	});

	it("registers one command per skill, including disabled ones", async () => {
		const off = registerSkillCommands([skill(), skill({ name: "draft", description: "", enabled: false })]);
		const commands = listSlashCommands().filter((c) => c.source === "skill").map((c) => c.name);
		expect(commands).toContain("review");
		expect(commands).toContain("draft");

		const sendPrompt = vi.fn().mockResolvedValue(true);
		const command = getSlashCommand("draft");
		expect(command).toBeDefined();
		const kept = await command!.run({
			command: "draft",
			args: "写一封邮件",
			raw: "/draft 写一封邮件",
			conversationId: null,
			model: null,
			thinking: "off",
			permission: "workspace",
			models: [],
			notify: () => {},
			actions: { sendPrompt },
		});
		expect(kept).not.toBe(false);
		expect(sendPrompt).toHaveBeenCalledTimes(1);
		expect(sendPrompt.mock.calls[0]?.[0]).toContain("按清单逐项审查。");
		expect(sendPrompt.mock.calls[0]?.[0]).toContain("写一封邮件");

		off();
		expect(listSlashCommands().some((c) => c.source === "skill")).toBe(false);
	});

	it("skips names the composer cannot parse and never shadows built-in commands", () => {
		const offBuiltin = registerSlashCommand({
			name: "help",
			description: "内置帮助",
			source: "builtin",
			run: () => true,
		});
		const off = registerSkillCommands([skill({ name: "代码审查" }), skill({ name: "help" })]);
		expect(getSlashCommand("help")?.source).toBe("builtin");
		expect(listSlashCommands().filter((c) => c.source === "skill")).toHaveLength(0);
		off();
		offBuiltin();
	});
});
