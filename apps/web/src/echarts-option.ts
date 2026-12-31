import { t } from "./i18n";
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
	if (!text) throw new EChartsOptionError(t("display.echarts.empty"));
	let parsed: unknown;
	try {
		parsed = JSON5.parse(text);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new EChartsOptionError(t("display.echarts.parseFailed", { detail: message }));
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new EChartsOptionError(t("display.echarts.mustObject"));
	}
	const option = parsed as Record<string, unknown>;
	const series = option.series;
	if (series === undefined && option.graphic === undefined) {
		throw new EChartsOptionError(t("display.echarts.missingSeries"));
	}
	if (series !== undefined && !Array.isArray(series) && (typeof series !== "object" || series === null)) {
		throw new EChartsOptionError(t("display.echarts.seriesType"));
	}
	if (Array.isArray(series) && series.length === 0) {
		throw new EChartsOptionError(t("display.echarts.seriesEmpty"));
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
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : t("display.echarts.unknownError");
	const text = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, 3)
		.join(" · ");
	return text.length > 240 ? `${text.slice(0, 240)}…` : text || t("display.echarts.unknownError");
}
