import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { EChartsType } from "echarts/core";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { echartsErrorMessage, normalizeEChartsLayout, parseEChartsOption } from "../../echarts-option";
import { useTheme, type ThemeId } from "../../theme";
import { RichHeader, ViewTabs, readPalette, useCopy, useNearViewport, type RichPalette } from "./RichShared";
import { useI18n } from "../../i18n";

/* ------------------------------------------------------------------ echarts loader */

type EChartsCore = typeof import("echarts/core");

let echartsPromise: Promise<EChartsCore> | null = null;

/** Lazily load echarts core plus the common chart/component modules (split into its own chunk). */
function loadECharts(): Promise<EChartsCore> {
	if (!echartsPromise) {
		echartsPromise = Promise.all([
			import("echarts/core"),
			import("echarts/charts"),
			import("echarts/components"),
			import("echarts/features"),
			import("echarts/renderers"),
		])
			.then(([core, charts, components, features, renderers]) => {
				core.use([
					charts.LineChart,
					charts.BarChart,
					charts.PieChart,
					charts.ScatterChart,
					charts.EffectScatterChart,
					charts.RadarChart,
					charts.GaugeChart,
					charts.HeatmapChart,
					charts.GraphChart,
					charts.SankeyChart,
					charts.FunnelChart,
					charts.TreemapChart,
					charts.SunburstChart,
					charts.CandlestickChart,
					charts.BoxplotChart,
					charts.LinesChart,
					charts.TreeChart,
					charts.PictorialBarChart,
					charts.ThemeRiverChart,
					charts.ParallelChart,
					charts.ChordChart,
					charts.CustomChart,
					components.TitleComponent,
					components.TooltipComponent,
					components.AxisPointerComponent,
					components.LegendComponent,
					components.GridComponent,
					components.DatasetComponent,
					components.TransformComponent,
					components.ToolboxComponent,
					components.DataZoomComponent,
					components.DataZoomInsideComponent,
					components.DataZoomSliderComponent,
					components.VisualMapComponent,
					components.VisualMapContinuousComponent,
					components.VisualMapPiecewiseComponent,
					components.GeoComponent,
					components.CalendarComponent,
					components.GraphicComponent,
					components.PolarComponent,
					components.RadarComponent,
					components.SingleAxisComponent,
					components.ParallelComponent,
					components.TimelineComponent,
					components.MarkPointComponent,
					components.MarkLineComponent,
					components.MarkAreaComponent,
					components.AriaComponent,
					components.BrushComponent,
					components.MatrixComponent,
					features.LabelLayout,
					features.UniversalTransition,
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

/** Series palette derived from the active theme tokens. */
function readSeriesColors(palette: RichPalette): string[] {
	const cs = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
	const read = (name: string) => cs?.getPropertyValue(name).trim() ?? "";
	const colors = [
		"--accent",
		"--info-blue",
		"--amber",
		"--plugin-purple",
		"--red",
		"--term-cyan",
		"--term-bright-green",
		"--term-bright-yellow",
	]
		.map(read)
		.filter(Boolean);
	return colors.length > 0 ? colors : [palette.accent, palette.blue, palette.amber, palette.purple, palette.red, palette.green];
}

/** ECharts theme matching the active Silk theme (axes, legend, tooltip, radar, dataZoom, gauge...). */
function buildEChartsTheme(palette: RichPalette): Record<string, unknown> {
	const tooltipBg = palette.dark ? "rgba(29, 32, 39, 0.96)" : "rgba(255, 255, 255, 0.97)";
	const valueAxis = {
		axisLine: { show: false },
		axisTick: { show: false },
		axisLabel: { color: palette.dim },
		splitLine: { lineStyle: { color: palette.borderSoft } },
		nameTextStyle: { color: palette.dim },
	};
	return {
		color: readSeriesColors(palette),
		backgroundColor: "transparent",
		darkMode: palette.dark,
		textStyle: { fontFamily: palette.sans, color: palette.text },
		title: {
			textStyle: { color: palette.strong, fontSize: 15, fontWeight: 650 },
			subtextStyle: { color: palette.dim, fontSize: 12 },
		},
		legend: {
			textStyle: { color: palette.dim },
			pageTextStyle: { color: palette.dim },
			pageIconColor: palette.accent,
			pageIconInactiveColor: palette.faint,
		},
		tooltip: {
			backgroundColor: tooltipBg,
			borderColor: palette.border,
			borderWidth: 1,
			textStyle: { color: palette.text, fontSize: 12 },
			extraCssText: `border-radius: 10px; box-shadow: 0 10px 28px ${palette.shadowColor}; backdrop-filter: blur(12px);`,
		},
		axisPointer: {
			lineStyle: { color: palette.faint },
			crossStyle: { color: palette.faint },
			label: { backgroundColor: palette.elev2, color: palette.text },
		},
		categoryAxis: {
			axisLine: { show: true, lineStyle: { color: palette.border } },
			axisTick: { show: false },
			axisLabel: { color: palette.dim },
			splitLine: { show: false },
			nameTextStyle: { color: palette.dim },
		},
		valueAxis,
		logAxis: valueAxis,
		timeAxis: valueAxis,
		radar: {
			axisName: { color: palette.dim },
			axisLine: { lineStyle: { color: palette.border } },
			splitLine: { lineStyle: { color: palette.border } },
			splitArea: {
				areaStyle: {
					color: [palette.dark ? "rgba(255,255,255,0.025)" : "rgba(17,24,39,0.02)", "transparent"],
				},
			},
		},
		visualMap: { textStyle: { color: palette.dim } },
		dataZoom: {
			textStyle: { color: palette.dim },
			borderColor: palette.border,
			fillerColor: palette.accentSoft,
			handleStyle: { color: palette.elev2, borderColor: palette.accent },
			moveHandleStyle: { color: palette.elev2, borderColor: palette.accent },
			dataBackground: { lineStyle: { color: palette.faint }, areaStyle: { color: palette.borderSoft } },
			selectedDataBackground: { lineStyle: { color: palette.accent }, areaStyle: { color: palette.accentSoft } },
		},
		timeline: {
			lineStyle: { color: palette.border },
			label: { color: palette.dim },
			controlStyle: { color: palette.dim, borderColor: palette.faint },
		},
		toolbox: {
			iconStyle: { borderColor: palette.faint },
			emphasis: { iconStyle: { borderColor: palette.accent } },
		},
		graphic: { textStyle: { fill: palette.text } },
		gauge: { title: { color: palette.dim }, detail: { color: palette.text } },
	};
}

/* ------------------------------------------------------------------ chart canvas */

interface EChartsCanvasProps {
	option: Record<string, unknown>;
	theme: ThemeId;
	className: string;
	onStatus?: (status: { error: string | null; ready: boolean }) => void;
	instanceRef?: MutableRefObject<EChartsType | null>;
}

/** Mounts one ECharts instance in a host element, re-creating it when the option or theme changes. */
function EChartsCanvas({ option, theme, className, onStatus, instanceRef }: EChartsCanvasProps) {
	const hostRef = useRef<HTMLDivElement>(null);
	const statusRef = useRef(onStatus);
	statusRef.current = onStatus;

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		let cancelled = false;
		let chart: EChartsType | null = null;
		let observer: ResizeObserver | null = null;
		void loadECharts()
			.then((echarts) => {
				if (cancelled) return;
				const palette = readPalette(theme);
				const themeName = `app-${theme}`;
				echarts.registerTheme(themeName, buildEChartsTheme(palette));
				chart = echarts.init(host, themeName, { renderer: "canvas" });
				if (instanceRef) instanceRef.current = chart;
				chart.setOption(option as Parameters<EChartsType["setOption"]>[0], { notMerge: true });
				observer = new ResizeObserver(() => chart?.resize());
				observer.observe(host);
				statusRef.current?.({ error: null, ready: true });
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				statusRef.current?.({ error: echartsErrorMessage(error), ready: false });
			});
		return () => {
			cancelled = true;
			observer?.disconnect();
			chart?.dispose();
			chart = null;
			if (instanceRef) instanceRef.current = null;
		};
	}, [option, theme, instanceRef]);

	return <div ref={hostRef} className={className} />;
}

/* ------------------------------------------------------------------ echarts block */

export function EChartsBlock({ source }: { source: string }) {
	const { t } = useI18n();
	const theme = useTheme();
	const [rootRef, near] = useNearViewport<HTMLDivElement>();
	const [view, setView] = useState<"preview" | "source">("preview");
	const [zoomed, setZoomed] = useState(false);
	const [option, setOption] = useState<Record<string, unknown> | null>(null);
	const [parseError, setParseError] = useState<string | null>(null);
	const [status, setStatus] = useState<{ error: string | null; ready: boolean }>({ error: null, ready: false });
	const { copied, copy } = useCopy(source);
	const chartRef = useRef<EChartsType | null>(null);

	useEffect(() => {
		if (view !== "preview" || !near) return;
		let cancelled = false;
		const timer = window.setTimeout(() => {
			if (cancelled) return;
			try {
				const next = normalizeEChartsLayout(parseEChartsOption(source));
				setOption(next);
				setParseError(null);
				setStatus({ error: null, ready: false });
			} catch (error) {
				setOption(null);
				setParseError(echartsErrorMessage(error));
				setStatus({ error: null, ready: false });
			}
		}, 220);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [source, view, near]);

	const error = parseError ?? status.error;
	const canRender = Boolean(option) && !error;

	const downloadPng = () => {
		const chart = chartRef.current;
		if (!chart) return;
		const url = chart.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: readPalette(theme).elev });
		const anchor = document.createElement("a");
		anchor.href = url;
		anchor.download = "app-chart.png";
		document.body.appendChild(anchor);
		anchor.click();
		anchor.remove();
	};

	return (
		<div ref={rootRef} className="md-rich md-rich-echarts">
			<RichHeader icon="chart" title={t("chat.echarts.title")}>
				<ViewTabs value={view} onChange={setView} first={t("chat.rich.tabChart")} second={t("chat.rich.tabSource")} />
				{canRender && status.ready && (
					<button type="button" className="md-rich-btn" data-tip={t("chat.rich.downloadPng")} aria-label={t("chat.rich.downloadPng")} onClick={downloadPng}>
						<Icon name="download" size={13} />
					</button>
				)}
				{canRender && (
					<button type="button" className="md-rich-btn" data-tip={t("chat.rich.zoomIn")} aria-label={t("chat.rich.zoomIn")} onClick={() => setZoomed(true)}>
						<Icon name="maximize" size={13} />
					</button>
				)}
				<button
					type="button"
					className={`md-rich-btn${copied ? " copied" : ""}`}
					data-tip={copied ? t("common.copied") : t("chat.rich.copySource")}
					aria-label={t("chat.rich.copySource")}
					onClick={() => void copy()}
				>
					<Icon name={copied ? "check" : "copy"} size={13} />
				</button>
			</RichHeader>
			{view === "source" ? (
				<pre className="md-rich-source">{source}</pre>
			) : (
				<div className={`md-rich-body${error ? " has-error" : ""}`}>
					{error ? (
						<>
							<div className="md-rich-error" role="alert">
								<Icon name="x" size={12} />
								<span>{t("chat.rich.chartFailed", { error })}</span>
							</div>
							<pre className="md-rich-source">{source}</pre>
						</>
					) : option ? (
						<>
							<EChartsCanvas option={option} theme={theme} className="md-echarts-canvas" instanceRef={chartRef} onStatus={setStatus} />
							{!status.ready && (
								<div className="md-echarts-loading">
									<Icon name="spinner" size={13} className="spin" /> {t("chat.rich.rendering")}
								</div>
							)}
						</>
					) : !near ? (
						<div className="md-echarts-loading">{t("chat.rich.scrollToLoadChart")}</div>
					) : (
						<div className="md-echarts-loading">
							<Icon name="spinner" size={13} className="spin" /> {t("chat.rich.parsingConfig")}
						</div>
					)}
				</div>
			)}
			{zoomed && option && !error && (
				<Modal title={t("chat.echarts.title")} meta={t("chat.rich.charCount", { count: source.length })} onClose={() => setZoomed(false)} size="lg" flushBody>
					<div className="md-rich-modal-echarts">
						<EChartsCanvas option={option} theme={theme} className="md-echarts-canvas" />
					</div>
				</Modal>
			)}
		</div>
	);
}
