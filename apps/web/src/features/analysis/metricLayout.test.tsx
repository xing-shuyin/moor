import { describe, expect, it } from "vitest";
import * as echarts from "echarts";
import type { ConversationAnalysis, StepMetric } from "./analyze";
import { buildMetricOption, metricChartHeight } from "./ConversationAnalysisModal";

/**
 * Layout guard for the stacked metric timeline: renders the real option through ECharts' SVG renderer
 * (no canvas needed) and measures the result, so "several axes squeezed the plot area" / "labels
 * overlapping" regressions fail here instead of being spotted on a phone.
 */

const STEPS = 235;
const CHART_WIDTH = 356; // a phone: 390 viewport minus modal padding

function steps(count: number): StepMetric[] {
	return Array.from({ length: count }, (_, i) => ({
		index: i + 1,
		turnIndex: Math.floor(i / 60) + 1,
		at: 1_700_000_000_000 + i * 1000,
		ttftMs: 500 + ((i * 37) % 800),
		durationMs: 1200 + ((i * 53) % 1500),
		outputTokens: 200 + ((i * 17) % 400),
		tokensPerSec: 60 + ((i * 7) % 90),
		cacheHitRate: 0.4 + ((i * 13) % 60) / 100,
		contextTokens: 20_000 + i * 800,
		costUSD: i % 5 === 0 ? 0.0021 : 0,
		cumulativeCostUSD: i * 0.0004,
	}));
}

function analysisOf(series: StepMetric[]): ConversationAnalysis {
	return {
		turns: [],
		segments: [],
		tools: [],
		series,
		totalMs: 0,
		wallMs: 0,
		modelMs: 0,
		toolMs: 0,
		idleMs: 0,
		steps: series.length,
		toolCalls: 0,
		toolErrors: 0,
		modelErrors: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		promptTokens: 0,
		cacheHitRate: null,
		costUSD: 0,
		pricedSteps: 0,
		peakContextTokens: null,
		avgTtftMs: null,
		avgTokensPerSec: null,
		hasTiming: true,
	};
}

interface SvgText {
	x: number;
	y: number;
	text: string;
}

function render(ids: ("cost" | "cache" | "speed" | "ttft" | "context")[], series = steps(STEPS)) {
	const option = buildMetricOption(analysisOf(series), ids)!;
	const height = metricChartHeight(ids.length);
	const chart = echarts.init(null as unknown as HTMLElement, undefined, { renderer: "svg", ssr: true, width: CHART_WIDTH, height });
	chart.setOption(option as Parameters<typeof chart.setOption>[0]);
	const svg = chart.renderToSVGString();
	chart.dispose();
	const texts: SvgText[] = [...svg.matchAll(/<text[^>]*transform="translate\(([-\d.]+) ([-\d.]+)\)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({
		x: Number(m[1]),
		y: Number(m[2]),
		text: m[3]!,
	}));
	// horizontal grid lines: `M x1 y L x2 y`
	const gridLines = [...svg.matchAll(/<path[^>]*d="M([-\d.]+) ([\d.-]+)L([-\d.]+) ([\d.-]+)"/g)]
		.map((m) => ({ x1: Number(m[1]), x2: Number(m[3]), y: Number(m[2]) }))
		.filter((line) => line.x2 - line.x1 > 80);
	return { svg, height, texts, gridLines };
}

describe("指标时间线多曲线布局", () => {
	it("lays several metrics out as full-width rows instead of compressing the plot", () => {
		const { height, gridLines, texts } = render(["cache", "ttft", "context"]);
		expect(height).toBe(metricChartHeight(3));

		// 3 rows → 3 separate grids, each starting at its own y
		const rowTops = [...new Set(gridLines.map((line) => Math.round(line.y)))].sort((a, b) => a - b);
		expect(rowTops.length).toBeGreaterThanOrEqual(3);

		// each row keeps most of the phone width for the curve (one left axis, not stacked axes)
		const spans = gridLines.map((line) => line.x2 - line.x1);
		expect(Math.min(...spans)).toBeGreaterThan(CHART_WIDTH * 0.5);

		// row labels sit at distinct heights — they used to collide at the top of the chart
		const labels = ["缓存命中率", "首次响应时间", "上下文占用"].map((label) => texts.find((t) => t.text === label));
		expect(labels.every(Boolean)).toBe(true);
		const ys = labels.map((t) => Math.round(t!.y));
		expect(new Set(ys).size).toBe(3);
	});

	it("thins the step labels so they cannot overlap on a long conversation", () => {
		const { texts } = render(["cache", "ttft"]);
		const stepLabels = texts.filter((t) => /^#\d+$/.test(t.text)).sort((a, b) => a.x - b.x);
		expect(stepLabels.length).toBeGreaterThan(0);
		expect(stepLabels.length).toBeLessThan(STEPS / 3);
		for (let i = 1; i < stepLabels.length; i += 1) {
			expect(stepLabels[i]!.x - stepLabels[i - 1]!.x).toBeGreaterThan(24);
		}
	});

	it("keeps the single-metric chart as one roomy row", () => {
		const { height, gridLines, texts } = render(["cost"]);
		expect(height).toBe(260);
		expect(gridLines.length).toBeGreaterThan(0);
		expect(texts.some((t) => t.text === "花费额度")).toBe(false);
	});
});
