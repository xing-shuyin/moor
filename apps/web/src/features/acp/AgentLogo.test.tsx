import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AgentLogo } from "./AgentLogo";

describe("AgentLogo", () => {
	it("renders the vendor logo mark for known providers and a generic glyph otherwise", () => {
		const { container } = render(
			<div>
				<AgentLogo agent="claude" />
				<AgentLogo agent="codex" />
				<AgentLogo agent="agy" />
				<AgentLogo agent="kimi" />
				<AgentLogo agent="opencode" />
				<AgentLogo agent="dsh" />
			</div>,
		);
		const logos = [...container.querySelectorAll("[data-agent-logo]")].map((el) => el.getAttribute("data-agent-logo"));
		expect(logos).toEqual(["claude", "openai", "google", "kimi", "opencode"]);
		// Unknown profile → generic bot glyph (no vendor mark, still an svg icon).
		const svgs = [...container.querySelectorAll("svg")];
		expect(svgs).toHaveLength(6);
		expect(svgs[5]!.getAttribute("data-agent-logo")).toBeNull();
	});

	it("gives each Gemini logo its own gradient id so multiple rows do not collide", () => {
		const { container } = render(
			<div>
				<AgentLogo agent="agy" />
				<AgentLogo agent="gemini" />
			</div>,
		);
		const ids = [...container.querySelectorAll("linearGradient")].map((el) => el.id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
	});
});
