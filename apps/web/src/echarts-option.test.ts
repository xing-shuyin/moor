import { describe, expect, it } from "vitest";
import {
	EChartsOptionError,
	echartsErrorMessage,
	normalizeEChartsLayout,
	parseEChartsOption,
	stripEChartsOptionWrapper,
} from "./echarts-option";

describe("echarts option parsing", () => {
	it("parses a plain JSON option", () => {
		const option = parseEChartsOption(
			'{"title":{"text":"销量"},"xAxis":{"type":"category","data":["A","B"]},"yAxis":{"type":"value"},"series":[{"type":"bar","data":[1,2]}]}',
		);
		expect(option.title).toEqual({ text: "销量" });
		expect(Array.isArray(option.series)).toBe(true);
	});

	it("tolerates JSON5 syntax: unquoted keys, single quotes, trailing commas and comments", () => {
		const source = `{
			// 折线图
			title: { text: '趋势' },
			xAxis: { type: 'category', data: ['一', '二', '三'], },
			yAxis: { type: 'value' },
			series: [{ type: 'line', data: [3, 1, 2], },],
		}`;
		const option = parseEChartsOption(source);
		expect(option.title).toEqual({ text: "趋势" });
		expect((option.series as unknown[]).length).toBe(1);
	});

	it("strips JS wrappers and accidental outer code fences", () => {
		expect(stripEChartsOptionWrapper("option = { series: [] };")).toBe("{ series: [] }");
		expect(stripEChartsOptionWrapper("const option = { a: 1 }")).toBe("{ a: 1 }");
		expect(stripEChartsOptionWrapper("export default { a: 1 };")).toBe("{ a: 1 }");
		expect(stripEChartsOptionWrapper("```json\n{ \"a\": 1 }\n```")).toBe('{ "a": 1 }');
		const option = parseEChartsOption("const option = { series: [{ type: 'pie', data: [{ name: 'A', value: 1 }] }] };");
		expect(option.series).toBeTruthy();
	});

	it("rejects empty, non-object, series-less and JavaScript-containing input with helpful errors", () => {
		expect(() => parseEChartsOption("   ")).toThrow(EChartsOptionError);
		expect(() => parseEChartsOption("[1, 2, 3]")).toThrow(/必须是一个对象/);
		expect(() => parseEChartsOption("not an option")).toThrow(/配置解析失败/);
		expect(() => parseEChartsOption('{"title":{"text":"空"}}')).toThrow(/缺少 series/);
		expect(() => parseEChartsOption('{"series":[]}')).toThrow(/不能为空数组/);
		expect(() => parseEChartsOption('{"series":[{"type":"bar","data":[1]}]} trailing')).toThrow(/配置解析失败/);
	});

	it("never evaluates embedded JavaScript such as formatter functions", () => {
		let executed = false;
		(globalThis as Record<string, unknown>).__appEvalProbe = () => {
			executed = true;
			return 1;
		};
		const source = `{ series: [{ type: 'bar', data: [1] }], tooltip: { formatter: () => { globalThis.__appEvalProbe(); return ''; } } }`;
		expect(() => parseEChartsOption(source)).toThrow(EChartsOptionError);
		expect(executed).toBe(false);
		delete (globalThis as Record<string, unknown>).__appEvalProbe;
	});

	it("gives the default bottom legend enough room when grid.bottom is pinned too small", () => {
		const option = parseEChartsOption(
			`{"legend":{"data":["A","B"]},"grid":{"bottom":36},"xAxis":{"type":"category","data":["1"]},"yAxis":{"type":"value"},"series":[{"type":"bar","data":[1]},{"type":"line","data":[2]}]}`,
		);
		const normalized = normalizeEChartsLayout(option);
		expect((normalized.grid as Record<string, unknown>).bottom).toBe(56);
		expect((option.grid as Record<string, unknown>).bottom).toBe(36);
		// explicit top legend / vertical legend / large grid bottom are left untouched
		expect(normalizeEChartsLayout({ legend: { top: 0 }, grid: { bottom: 20 } })).toEqual({ legend: { top: 0 }, grid: { bottom: 20 } });
		expect(normalizeEChartsLayout({ legend: { orient: "vertical" }, grid: { bottom: 20 } })).toEqual({ legend: { orient: "vertical" }, grid: { bottom: 20 } });
		expect(normalizeEChartsLayout({ legend: {}, grid: { bottom: 72 } })).toEqual({ legend: {}, grid: { bottom: 72 } });
		expect(normalizeEChartsLayout({ legend: {}, grid: { bottom: 80 }, series: [] })).toMatchObject({ grid: { bottom: 80 } });
	});

	it("formats short error messages", () => {
		expect(echartsErrorMessage(new Error("line1\nline2\nline3\nline4"))).toBe("line1 · line2 · line3");
		expect(echartsErrorMessage("boom")).toBe("boom");
		expect(echartsErrorMessage(undefined)).toBe("未知错误");
	});
});
