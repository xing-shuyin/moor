import JSON5 from "json5";

/** Error raised when an ```echarts block cannot be turned into an ECharts option object. */
export class EChartsOptionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EChartsOptionError";
	}
}

/**
 * Strip common JS wrappers around an option literal (`option = {...}`, `const option = {...};`,
 * `export default {...}`) and accidental nested code fences. The result is still only parsed as data.
 */
export function stripEChartsOptionWrapper(source: string): string {
	let text = source.trim();
	const fence = text.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
	if (fence) text = fence[1]!.trim();
	text = text.replace(/^(?:export\s+default|(?:const|let|var)\s+option\s*=|option\s*=)\s*/i, "").trim();
	text = text.replace(/;\s*$/, "").trim();
	return text;
}

/**
 * Parse an ECharts option written as JSON / JSON5 (single quotes, unquoted keys, trailing commas and
 * comments are tolerated). Never evaluates JavaScript (formatter functions are rejected with a parse error).
 */
export function parseEChartsOption(source: string): Record<string, unknown> {
	const text = stripEChartsOptionWrapper(source);
	if (!text) throw new EChartsOptionError("图表配置为空");
	let parsed: unknown;
	try {
		parsed = JSON5.parse(text);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new EChartsOptionError(`配置解析失败（需要纯 JSON 配置，不支持函数）：${message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new EChartsOptionError("配置必须是一个对象，例如 { \"series\": [{ \"type\": \"bar\", \"data\": [1, 2, 3] }] }");
	}
	const option = parsed as Record<string, unknown>;
	const series = option.series;
	if (series === undefined && option.graphic === undefined) {
		throw new EChartsOptionError("配置缺少 series（没有可绘制的数据系列）");
	}
	if (series !== undefined && !Array.isArray(series) && (typeof series !== "object" || series === null)) {
		throw new EChartsOptionError("series 必须是数组或对象");
	}
	if (Array.isArray(series) && series.length === 0) {
		throw new EChartsOptionError("series 不能为空数组");
	}
	return option;
}

/**
 * ECharts 6 places a default horizontal legend at the bottom; when the option pins `grid.bottom`
 * too small the legend overlaps the x-axis labels. Give it enough room without touching explicit
 * legend positions or vertical legends.
 */
export function normalizeEChartsLayout(option: Record<string, unknown>): Record<string, unknown> {
	const rawLegends = Array.isArray(option.legend) ? option.legend : option.legend ? [option.legend] : [];
	const hasBottomLegend = rawLegends.some((legend) => {
		if (!legend || typeof legend !== "object") return false;
		const item = legend as Record<string, unknown>;
		if (item.show === false || item.orient === "vertical") return false;
		return item.top === undefined && item.bottom === undefined;
	});
	if (!hasBottomLegend) return option;
	const grid = option.grid;
	if (!grid || typeof grid !== "object" || Array.isArray(grid)) return option;
	const item = grid as Record<string, unknown>;
	if (typeof item.bottom !== "number" || item.bottom >= 56) return option;
	return { ...option, grid: { ...item, bottom: 56 } };
}

/** Short human-readable message for ECharts option / render failures. */
export function echartsErrorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "未知错误";
	const text = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, 3)
		.join(" · ");
	return text.length > 240 ? `${text.slice(0, 240)}…` : text || "未知错误";
}
