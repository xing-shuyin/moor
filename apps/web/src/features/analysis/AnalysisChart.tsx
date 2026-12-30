import { useEffect, useRef } from "react";
import type { EChartsType } from "echarts/core";
import { useTheme } from "../../theme";
import { readPalette } from "../chat/RichShared";

/**
 * Minimal ECharts host for the analysis panel. Keeps its own lazy chunk registration (only the chart
 * types analysis needs) instead of importing `features/chat/EChartsBlock.tsx`, so the analysis feature
 * stays independent of the chat feature's rich-markdown blocks.
 */

type EChartsCore = typeof import("echarts/core");

let echartsPromise: Promise<EChartsCore> | null = null;

function loadECharts(): Promise<EChartsCore> {
	if (!echartsPromise) {
		echartsPromise = Promise.all([
			import("echarts/core"),
			import("echarts/charts"),
			import("echarts/components"),
			import("echarts/renderers"),
		])
			.then(([core, charts, components, renderers]) => {
				core.use([
					charts.LineChart,
					charts.BarChart,
					charts.PieChart,
					components.TooltipComponent,
					components.AxisPointerComponent,
					components.LegendComponent,
					components.GridComponent,
					components.DataZoomComponent,
					components.DataZoomInsideComponent,
					components.MarkLineComponent,
					renderers.CanvasRenderer,
				]);
				return core;
			})
			.catch((error: unknown) => {
				echartsPromise = null;
				throw error;
			});
	}
	return echartsPromise;
}

/** Series colors read from the active theme tokens (same tokens the status bar uses). */
function readSeriesColors(): string[] {
	const cs = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
	const read = (name: string) => cs?.getPropertyValue(name).trim() ?? "";
	const colors = ["--accent", "--info-blue", "--amber", "--plugin-purple", "--red", "--term-cyan", "--term-bright-green"]
		.map(read)
		.filter(Boolean);
	return colors.length > 0 ? colors : ["#6b8afd", "#4aa8ff", "#f0a13a", "#a97bff", "#f26b6b", "#35c8d6", "#4ad48a"];
}

function buildTheme(theme: string): Record<string, unknown> {
	const palette = readPalette(theme as Parameters<typeof readPalette>[0]);
	const valueAxis = {
		axisLine: { show: false },
		axisTick: { show: false },
		axisLabel: { color: palette.dim, fontSize: 11 },
		splitLine: { lineStyle: { color: palette.borderSoft } },
		nameTextStyle: { color: palette.dim, fontSize: 11 },
	};
	return {
		color: readSeriesColors(),
		backgroundColor: "transparent",
		darkMode: palette.dark,
		textStyle: { fontFamily: palette.sans, color: palette.text },
		legend: { textStyle: { color: palette.dim, fontSize: 11 } },
		tooltip: {
			backgroundColor: palette.dark ? "rgba(29, 32, 39, 0.96)" : "rgba(255, 255, 255, 0.97)",
			borderColor: palette.border,
			borderWidth: 1,
			textStyle: { color: palette.text, fontSize: 12 },
			extraCssText: `border-radius: 10px; box-shadow: 0 10px 28px ${palette.shadowColor}; backdrop-filter: blur(12px);`,
		},
		axisPointer: { lineStyle: { color: palette.faint }, label: { backgroundColor: palette.elev2, color: palette.text } },
		categoryAxis: {
			axisLine: { show: true, lineStyle: { color: palette.border } },
			axisTick: { show: false },
			axisLabel: { color: palette.dim, fontSize: 11 },
			splitLine: { show: false },
			nameTextStyle: { color: palette.dim, fontSize: 11 },
		},
		valueAxis,
		dataZoom: {
			borderColor: palette.border,
			fillerColor: palette.accentSoft,
			textStyle: { color: palette.dim, fontSize: 10 },
			handleStyle: { color: palette.elev2, borderColor: palette.accent },
			moveHandleStyle: { color: palette.elev2, borderColor: palette.accent },
		},
	};
}

export interface AnalysisChartProps {
	readonly option: Record<string, unknown>;
	readonly className?: string;
	readonly height?: number;
}

/** Mounts one ECharts instance, re-creating it on option/theme changes and resizing with its container. */
export function AnalysisChart({ option, className, height = 240 }: AnalysisChartProps) {
	const theme = useTheme();
	const hostRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		let cancelled = false;
		let chart: EChartsType | null = null;
		let observer: ResizeObserver | null = null;
		void loadECharts()
			.then((echarts) => {
				if (cancelled) return;
				const themeName = `app-analysis-${theme}`;
				echarts.registerTheme(themeName, buildTheme(theme));
				chart = echarts.init(host, themeName, { renderer: "canvas" });
				chart.setOption(option as Parameters<EChartsType["setOption"]>[0], { notMerge: true });
				observer = new ResizeObserver(() => chart?.resize());
				observer.observe(host);
			})
			.catch(() => {
				/* the modal keeps working without charts (cards + timeline stay visible) */
			});
		return () => {
			cancelled = true;
			observer?.disconnect();
			chart?.dispose();
			chart = null;
		};
	}, [option, theme]);

	return <div ref={hostRef} className={className ?? "analysis-chart"} style={{ height }} />;
}
