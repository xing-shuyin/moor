import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LanguagePanel } from "./LanguagePanel";
import { resetI18nForTests } from "./index";

describe("LanguagePanel", () => {
	beforeEach(() => {
		resetI18nForTests("zh-CN");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ locale: "zh-CN" }), { status: 200, headers: { "content-type": "application/json" } }),
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		cleanup();
	});

	it("renders hero preview and system/builtin radio cards, switches immediately on click", async () => {
		render(<LanguagePanel onOpenPlugins={() => {}} />);
		// System radio + 2 built-in radios present
		const radios = screen.getAllByRole("radio");
		expect(radios.length).toBeGreaterThanOrEqual(3);
		expect(screen.getAllByRole("radio", { checked: true }).length).toBeGreaterThanOrEqual(1);

		const enCard = document.querySelector<HTMLButtonElement>('[data-locale="en"]');
		expect(enCard).toBeTruthy();
		fireEvent.click(enCard!);

		await waitFor(() => {
			expect(document.documentElement.lang).toBe("en");
		});
		expect(enCard!.getAttribute("aria-checked")).toBe("true");
		// Hero preview now shows English bubble text
		expect(screen.getByText("Summarize today's progress for me")).toBeTruthy();
	});
});
