import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { RichMessage } from "./RichMessage";
import { tDynamic, resetI18nForTests, setLocalePreference, t, useI18n, initI18n, getActiveLocale } from "./index";
import { describeErrorText } from "./describe-error";

function Probe() {
	const { t: tr, locale, formatNumber, formatRelativePast } = useI18n();
	return (
		<div>
			<span data-testid="loc">{locale}</span>
			<span data-testid="save">{tr("common.save")}</span>
			<span data-testid="num">{formatNumber(12345)}</span>
			<span data-testid="ago">{formatRelativePast(Date.now())}</span>
		</div>
	);
}

describe("web i18n runtime", () => {
	beforeEach(() => {
		resetI18nForTests("zh-CN");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		cleanup();
	});

	it("hot-switches locale without reload and preserves Chinese text verbatim", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		render(<Probe />);
		expect(screen.getByTestId("loc").textContent).toBe("zh-CN");
		expect(screen.getByTestId("save").textContent).toBe("保存");
		expect(document.documentElement.lang).toBe("zh-CN");

		await act(async () => {
			await setLocalePreference("en", { persist: false });
		});
		expect(screen.getByTestId("loc").textContent).toBe("en");
		expect(screen.getByTestId("save").textContent).toBe("Save");
		expect(document.documentElement.lang).toBe("en");
	});

	it("RichMessage maps whitelisted tags to React elements and escapes plain text", () => {
		resetI18nForTests("en");
		render(
			<RichMessage
				id="custom.msg"
				fallback={"Hello <b>{name}</b>, <link>details</link>"}
				params={{ name: "Moor <script>" }}
				tags={{
					b: (chunks) => <strong>{chunks}</strong>,
					link: (chunks) => <a href="#x">{chunks}</a>,
				}}
			/>,
		);
		expect(screen.getByText("Moor <script>").tagName).toBe("STRONG");
		expect(document.querySelector("script")).toBeNull();
		expect(screen.getByRole("link").textContent).toBe("details");
	});

	it("t() resolves keys and falls back safely", () => {
		expect(t("common.cancel")).toBe("取消");
		expect(tDynamic("nonexistent.key.xyz")).toContain("nonexistent.key.xyz");
	});

	it("describeErrorText localizes known codes and preserves raw message for unknown codes", () => {
		resetI18nForTests("zh-CN");
		expect(describeErrorText({ code: "turn_in_progress" })).toContain("回合");
		resetI18nForTests("en");
		expect(describeErrorText({ code: "turn_in_progress" })).toContain("turn is already running");
		expect(describeErrorText({ code: "custom_unknown_xyz", message: "Specific detail" })).toBe("Specific detail");
	});

	it("system locale resolution follows zh prefix only", async () => {
		vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-TW", "en-US"]);
		await initI18n("system");
		expect(getActiveLocale()).toBe("zh-CN");

		vi.spyOn(navigator, "languages", "get").mockReturnValue(["ja-JP", "en-US"]);
		await initI18n("system");
		expect(getActiveLocale()).toBe("en");
	});
});
