import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChatMessage, ConversationEntriesPage } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { formatDuration } from "../../format";
import { formatCompactTokens } from "../chat/session-stats";
import { AnalysisChart } from "./AnalysisChart";
import {
	analyzeConversation,
	EMPTY_ANALYSIS,
	type ConversationAnalysis,
	type SegmentKind,
	type StepMetric,
	type TimelineSegment,
	type TurnAnalysis,
} from "./analyze";

/** Tool palette size; tool colors are assigned by the tool-time ranking (stable inside one conversation). */
const TOOL_COLOR_SLOTS = 8;

export type MetricId = "cost" | "cache" | "speed" | "ttft" | "context";

const METRIC_TABS: readonly { id: MetricId; label: string; hint: string }[] = [
	{ id: "cost", label: "花费额度", hint: "按模型步累计的花费（usage.costTotal 累计）" },
	{ id: "cache", label: "缓存命中率", hint: "每步 cacheRead / 提示 token（input + cacheRead + cacheWrite）" },
	{ id: "speed", label: "响应速度", hint: "每步输出速度（token/s），流式跨度过短时按整步时长计" },
	{ id: "ttft", label: "首次响应时间", hint: "每步首字延迟（请求开始 → 第一个 token）" },
	{ id: "context", label: "上下文占用", hint: "每步模型看到的上下文 token（提示 + 输出）" },
];

const SEGMENT_LABELS: Record<SegmentKind, string> = {
	prep: "准备",
	ttft: "首字延迟",
	output: "生成",
	tool: "工具",
	gap: "空档",
};

/** `$0` / `$0.0042` / `$1.25`. */
function formatCost(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "$0";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	if (value < 1) return `$${value.toFixed(3)}`;
	return `$${value.toFixed(2)}`;
}

function formatPercent(ratio: number | null): string {
	if (ratio === null || !Number.isFinite(ratio)) return "--";
	return `${Math.round(ratio * 100)}%`;
}

function formatSpeed(speed: number | null): string {
	if (speed === null || !Number.isFinite(speed)) return "--";
	return `${speed >= 100 ? Math.round(speed) : speed.toFixed(1)} tok/s`;
}

/** Segment tooltip: what ran, how long, and any tokens/errors attached to it. */
function segmentTip(segment: TimelineSegment): string {
	const parts = [`${segment.kind === "tool" ? segment.label : SEGMENT_LABELS[segment.kind]} · 约 ${formatDuration(segment.durationMs) || "0ms"}`];
	if (segment.toolName) parts.push(segment.parallel ? "并行批次" : "顺序执行");
	if (segment.tokens) parts.push(`${segment.tokens} tokens`);
	if (segment.stepIndex) parts.push(`第 ${segment.stepIndex} 步`);
	if (segment.isError) parts.push("失败");
	return parts.join(" · ");
}

/** Walk the transcript backwards until the whole branch is loaded (analysis needs every message). */
async function loadAllMessages(conversationId: string): Promise<ChatMessage[]> {
	const pages: ChatMessage[][] = [];
	let beforeSeq: number | null = null;
	let guard = 0;
	for (;;) {
		const query: string = `/api/conversations/${encodeURIComponent(conversationId)}/entries?limit=500${
			beforeSeq !== null ? `&beforeSeq=${beforeSeq}` : ""
		}`;
		const page: ConversationEntriesPage = await api.get<ConversationEntriesPage>(query);
		pages.unshift(page.entries.map((entry) => entry.message));
		guard += 1;
		if (!page.hasEarlier || page.nextBeforeSeq === null || page.nextBeforeSeq === undefined || guard >= 200) break;
		if (beforeSeq !== null && page.nextBeforeSeq >= beforeSeq) break;
		beforeSeq = page.nextBeforeSeq;
	}
	return pages.flat();
}

type LoadState =
	| { readonly status: "loading" }
	| { readonly status: "error"; readonly message: string }
	| { readonly status: "ready"; readonly analysis: ConversationAnalysis };

function StatCard({ label, value, hint, icon }: { label: string; value: string; hint: string; icon: string }) {
	return (
		<div className="analysis-card" data-tip={hint}>
			<span className="analysis-card-label">
				<Icon name={icon} size={12} />
				{label}
			</span>
			<span className="analysis-card-value">{value}</span>
		</div>
	);
}

function TimelineRow({
	turn,
	scale,
	toolSlots,
	selected,
	onSelect,
}: {
	turn: TurnAnalysis;
	scale: number;
	toolSlots: ReadonlyMap<string, number>;
	selected: TimelineSegment | null;
	onSelect: (segment: TimelineSegment) => void;
}) {
	const pct = (ms: number) => `${Math.max(0, (ms / scale) * 100)}%`;
	return (
		<div className="analysis-turn">
			<div className="analysis-turn-head">
				<span className="analysis-turn-idx">轮 {turn.index}</span>
				<span className="analysis-turn-meta">
					{turn.steps} 步
					{turn.toolCalls > 0 ? ` · ${turn.toolCalls} 工具` : ""}
					{turn.costUSD > 0 ? ` · ${formatCost(turn.costUSD)}` : ""}
				</span>
				<span className="analysis-turn-dur">{formatDuration(turn.durationMs) || "0ms"}</span>
			</div>
			{turn.prompt && (
				<div className="analysis-turn-prompt" data-tip={turn.prompt}>
					{turn.prompt}
				</div>
			)}
			<div className="analysis-bar" role="list" aria-label={`第 ${turn.index} 轮时间分段`}>
				{turn.segments.length === 0 ? (
					<span className="analysis-bar-empty">无计时数据</span>
				) : (
					turn.segments.map((segment, index) => {
						const slot = segment.toolName ? toolSlots.get(segment.toolName) : undefined;
						const classes = [
							"analysis-seg",
							`kind-${segment.kind}`,
							segment.toolName ? `tool-c${slot ?? TOOL_COLOR_SLOTS - 1}` : "",
							segment.parallel ? "parallel" : "",
							segment.isError ? "failed" : "",
							selected === segment ? "selected" : "",
						]
							.filter(Boolean)
							.join(" ");
						return (
							<button
								key={`${turn.index}-${index}`}
								type="button"
								role="listitem"
								className={classes}
								style={{ width: pct(segment.barMs) }}
								data-tip={segmentTip(segment)}
								aria-label={segmentTip(segment)}
								onClick={() => onSelect(segment)}
							/>
						);
					})
				)}
			</div>
		</div>
	);
}

function buildToolOption(analysis: ConversationAnalysis): Record<string, unknown> | null {
	if (analysis.tools.length === 0) return null;
	const tools = analysis.tools.slice(0, 12).reverse();
	return {
		grid: { left: 6, right: 56, top: 8, bottom: 6, containLabel: true },
		tooltip: {
			trigger: "axis",
			axisPointer: { type: "shadow" },
			formatter: (params: unknown) => {
				const row = Array.isArray(params) ? params[0] : null;
				const stat = tools[(row as { dataIndex: number } | null)?.dataIndex ?? 0];
				if (!stat) return "";
				return [
					`<b>${stat.name}</b>`,
					`墙钟耗时：${formatDuration(stat.totalMs) || "0ms"}（占工具时间 ${formatPercent(stat.share)}）`,
					`调用：${stat.calls} 次 · 平均 ${formatDuration(stat.avgMs) || "0ms"} · 最长 ${formatDuration(stat.maxMs) || "0ms"}`,
					stat.errors > 0 ? `失败：${stat.errors} 次` : "",
				]
					.filter(Boolean)
					.join("<br/>");
			},
		},
		xAxis: { type: "value", axisLabel: { formatter: (v: number) => formatDuration(v) || "0" } },
		yAxis: { type: "category", data: tools.map((t) => t.name), axisLabel: { width: 96, overflow: "truncate" } },
		series: [
			{
				type: "bar",
				data: tools.map((t) => Math.round(t.totalMs)),
				barMaxWidth: 16,
				itemStyle: { borderRadius: [0, 4, 4, 0] },
				label: {
					show: true,
					position: "right",
					fontSize: 11,
					formatter: (params: { dataIndex: number }) => {
						const stat = tools[params.dataIndex];
						return stat ? `${formatDuration(stat.totalMs) || "0ms"} ×${stat.calls}` : "";
					},
				},
			},
		],
	};
}

function buildBreakdownOption(analysis: ConversationAnalysis): Record<string, unknown> | null {
	const data = [
		{ name: "首字延迟", value: Math.round(analysis.segments.filter((s) => s.kind === "ttft").reduce((sum, s) => sum + s.barMs, 0)) },
		{ name: "生成输出", value: Math.round(analysis.segments.filter((s) => s.kind === "output").reduce((sum, s) => sum + s.barMs, 0)) },
		{ name: "工具执行", value: Math.round(analysis.toolMs) },
		{ name: "空档等待", value: Math.round(analysis.idleMs) },
	].filter((item) => item.value > 0);
	if (data.length === 0) return null;
	return {
		tooltip: {
			trigger: "item",
			formatter: (params: { name: string; value: number; percent: number }) =>
				`${params.name}<br/>${formatDuration(params.value) || "0ms"}（${Math.round(params.percent)}%）`,
		},
		legend: { bottom: 0, itemWidth: 10, itemHeight: 10, icon: "circle" },
		series: [
			{
				type: "pie",
				radius: ["42%", "68%"],
				center: ["50%", "44%"],
				padAngle: 2,
				itemStyle: { borderRadius: 3 },
				label: { show: false },
				data,
			},
		],
	};
}

function metricValue(metric: StepMetric, id: MetricId): number | null {
	switch (id) {
		case "cost":
			return metric.cumulativeCostUSD;
		case "cache":
			return metric.cacheHitRate === null ? null : metric.cacheHitRate * 100;
		case "speed":
			return metric.tokensPerSec;
		case "ttft":
			return metric.ttftMs;
		case "context":
			return metric.contextTokens;
	}
}

function formatMetric(id: MetricId, value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "--";
	switch (id) {
		case "cost":
			return formatCost(value);
		case "cache":
			return `${Math.round(value)}%`;
		case "speed":
			return `${value >= 100 ? Math.round(value) : value.toFixed(1)} tok/s`;
		case "ttft":
			return formatDuration(value) || "0ms";
		case "context":
			return formatCompactTokens(value);
	}
}

function axisFormatter(id: MetricId): (value: number) => string {
	switch (id) {
		case "cost":
			return (value) => formatCost(value);
		case "cache":
			return (value) => `${Math.round(value)}%`;
		case "ttft":
			return (value) => formatDuration(value) || "0";
		case "context":
			return (value) => formatCompactTokens(value);
		case "speed":
			return (value) => String(Math.round(value));
	}
}

interface MetricDataset {
	readonly id: MetricId;
	readonly label: string;
	readonly values: (number | null)[];
}

/** Metrics that actually have data, in tab order regardless of click order. */
function metricDatasets(analysis: ConversationAnalysis, ids: readonly MetricId[]): MetricDataset[] {
	return METRIC_TABS.filter((tab) => ids.includes(tab.id))
		.map((tab) => ({
			id: tab.id,
			label: tab.label,
			values: analysis.series.map((metric) => {
				const value = metricValue(metric, tab.id);
				return value === null || !Number.isFinite(value) ? null : Math.round(value * 1000) / 1000;
			}),
		}))
		.filter((dataset) => dataset.values.some((value) => value !== null));
}

/**
 * Several metrics have unrelated units (USD / % / tok/s / ms / tokens). Giving every one its own axis
 * beside a shared plot eats a small (mobile) chart alive in axis labels, so several selected metrics
 * become stacked rows instead: each row gets the full canvas width and exactly one y axis, and they
 * share the step axis (labels on the bottom row only) plus a linked crosshair.
 */
const METRIC_ROW_HEIGHT = 84;
const METRIC_ROW_GAP = 30;
const METRIC_TOP_PAD = 22;
const METRIC_BOTTOM_PAD = 44;
/** Height of the single-metric chart (a lone metric keeps the roomy one-row layout). */
const METRIC_SINGLE_HEIGHT = 260;

/** Canvas height for `rows` stacked metric rows — matches the grid tops/heights the option builds. */
export function metricChartHeight(rows: number): number {
	if (rows <= 1) return METRIC_SINGLE_HEIGHT;
	return METRIC_TOP_PAD + rows * METRIC_ROW_HEIGHT + (rows - 1) * METRIC_ROW_GAP + METRIC_BOTTOM_PAD;
}

function metricAxis(dataset: MetricDataset, opts: { gridIndex?: number; labelled?: boolean } = {}): Record<string, unknown> {
	return {
		type: "value",
		...(opts.gridIndex === undefined ? {} : { gridIndex: opts.gridIndex }),
		// the row label sits above its own axis, so rows never crowd each other's axis names
		...(opts.labelled ? { name: dataset.label, nameGap: 10, nameTextStyle: { align: "left" } } : {}),
		scale: dataset.id !== "cache",
		min: dataset.id === "cache" ? 0 : undefined,
		max: dataset.id === "cache" ? 100 : undefined,
		...(opts.labelled ? { splitNumber: 2 } : {}),
		axisLabel: { formatter: axisFormatter(dataset.id) },
	};
}

/** Exported for tests: the option is pure data, so layout can be asserted without a browser. */
export function buildMetricOption(analysis: ConversationAnalysis, ids: readonly MetricId[]): Record<string, unknown> | null {
	const series = analysis.series;
	if (series.length === 0 || ids.length === 0) return null;
	const datasets = metricDatasets(analysis, ids);
	if (datasets.length === 0) return null;
	const steps = series.map((metric) => `#${metric.index}`);
	const zoom = series.length > 30;
	const tooltip = {
		trigger: "axis",
		formatter: (params: unknown) => {
			const row = Array.isArray(params) ? params[0] : null;
			const index = (row as { dataIndex?: number } | null)?.dataIndex ?? 0;
			const metric = series[index];
			if (!metric) return "";
			const shown = new Set(datasets.map((dataset) => dataset.id));
			const lines = [
				`<b>第 ${metric.index} 步</b>（轮 ${metric.turnIndex}）`,
				...datasets.map((dataset) => `${dataset.label}：${formatMetric(dataset.id, metricValue(metric, dataset.id))}`),
				metric.durationMs !== null ? `步时长：${formatDuration(metric.durationMs) || "0ms"}` : "",
				// details of metrics that are not already listed above
				!shown.has("ttft") && metric.ttftMs !== null ? `首字：${formatDuration(metric.ttftMs) || "0ms"}` : "",
				!shown.has("speed") && metric.tokensPerSec !== null ? `速度：${formatSpeed(metric.tokensPerSec)}` : "",
				!shown.has("cache") && metric.cacheHitRate !== null ? `缓存：${Math.round(metric.cacheHitRate * 100)}%` : "",
				!shown.has("context") && metric.contextTokens !== null ? `上下文：${formatCompactTokens(metric.contextTokens)} tokens` : "",
				!shown.has("cost") && metric.costUSD > 0
					? `本步花费：${formatCost(metric.costUSD)} · 累计 ${formatCost(metric.cumulativeCostUSD)}`
					: "",
			];
			return lines.filter(Boolean).join("<br/>");
		},
	};
	const lineSeries = (dataset: MetricDataset, extra: Record<string, unknown>) => ({
		type: "line",
		name: dataset.label,
		data: dataset.values,
		connectNulls: true,
		showSymbol: series.length <= 60,
		symbolSize: 5,
		smooth: 0.25,
		lineStyle: { width: 2 },
		...extra,
	});
	// The step axis can hold hundreds of steps: let ECharts thin the labels instead of drawing every
	// `#n` on top of its neighbours.
	const stepLabel = { interval: "auto" as const, hideOverlap: true };

	if (datasets.length === 1) {
		const dataset = datasets[0]!;
		return {
			grid: { left: 6, right: 18, top: 18, bottom: zoom ? 34 : 8, containLabel: true },
			tooltip,
			xAxis: { type: "category", data: steps, boundaryGap: false, axisLabel: stepLabel },
			yAxis: metricAxis(dataset),
			dataZoom: zoom
				? [
						{ type: "inside", throttle: 50 },
						{ type: "slider", height: 14, bottom: 6, borderColor: "transparent" },
					]
				: undefined,
			series: [lineSeries(dataset, { areaStyle: { opacity: 0.12 } })],
		};
	}

	const rows = datasets.length;
	return {
		grid: datasets.map((_, index) => ({
			left: 6,
			right: 14,
			top: METRIC_TOP_PAD + index * (METRIC_ROW_HEIGHT + METRIC_ROW_GAP),
			height: METRIC_ROW_HEIGHT,
			containLabel: true,
		})),
		// hovering any row puts the crosshair on the same step in every row
		axisPointer: { link: [{ xAxisIndex: "all" }] },
		tooltip,
		xAxis: datasets.map((_, index) => ({
			gridIndex: index,
			type: "category",
			data: steps,
			boundaryGap: false,
			axisLine: { show: index === rows - 1 },
			axisTick: { show: false },
			axisLabel: index === rows - 1 ? stepLabel : { show: false },
		})),
		yAxis: datasets.map((dataset, index) => metricAxis(dataset, { gridIndex: index, labelled: true })),
		dataZoom: zoom
			? [
					{ type: "inside", xAxisIndex: "all", throttle: 50 },
					{ type: "slider", xAxisIndex: "all", height: 14, bottom: 4, borderColor: "transparent" },
				]
			: undefined,
		series: datasets.map((dataset, index) => lineSeries(dataset, { xAxisIndex: index, yAxisIndex: index })),
	};
}

export interface ConversationAnalysisModalProps {
	readonly conversationId: string | null;
	readonly conversationTitle?: string;
	readonly onClose: () => void;
}

/**
 * Conversation analytics dialog: segmented per-turn timeline (where the time went), tool statistics,
 * and per-step metric timelines (cumulative cost / cache hit rate / speed / first-token latency /
 * context occupancy). All numbers are derived from the persisted transcript on the client.
 */
export function ConversationAnalysisModal({ conversationId, conversationTitle, onClose }: ConversationAnalysisModalProps) {
	const [state, setState] = useState<LoadState>({ status: "loading" });
	/** Metric timelines to overlay; at least one stays on so the chart never goes blank. */
	const [metrics, setMetrics] = useState<MetricId[]>(["cost"]);
	const [selected, setSelected] = useState<TimelineSegment | null>(null);

	const toggleMetric = (id: MetricId) => {
		setMetrics((prev) => {
			if (!prev.includes(id)) return [...prev, id];
			return prev.length === 1 ? prev : prev.filter((item) => item !== id);
		});
	};

	const load = useCallback(() => {
		if (!conversationId) {
			setState({ status: "ready", analysis: EMPTY_ANALYSIS });
			return;
		}
		let cancelled = false;
		setState({ status: "loading" });
		setSelected(null);
		void loadAllMessages(conversationId)
			.then((messages) => {
				if (cancelled) return;
				setState({ status: "ready", analysis: analyzeConversation(messages) });
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setState({ status: "error", message: errorText(error) });
			});
		return () => {
			cancelled = true;
		};
	}, [conversationId]);

	useEffect(() => load(), [load]);

	const analysis = state.status === "ready" ? state.analysis : EMPTY_ANALYSIS;

	/** Stable tool→color slot map by the tool-time ranking. */
	const toolSlots = useMemo(() => {
		const map = new Map<string, number>();
		analysis.tools.forEach((tool, index) => map.set(tool.name, index % TOOL_COLOR_SLOTS));
		return map;
	}, [analysis.tools]);

	const scale = useMemo(() => Math.max(1, ...analysis.turns.map((turn) => turn.durationMs)), [analysis.turns]);
	const toolOption = useMemo(() => buildToolOption(analysis), [analysis]);
	const breakdownOption = useMemo(() => buildBreakdownOption(analysis), [analysis]);
	const metricOption = useMemo(() => buildMetricOption(analysis, metrics), [analysis, metrics]);
	const metricRows = useMemo(() => metricDatasets(analysis, metrics).length, [analysis, metrics]);
	/** True when the chart shows nothing but a cost curve that has no priced steps behind it. */
	const costWithoutPrices = metrics.length === 1 && metrics[0] === "cost" && analysis.pricedSteps === 0;

	const fastestStep = analysis.series.reduce<StepMetric | null>((min, s) => (s.ttftMs !== null && (!min || (min.ttftMs ?? Infinity) > s.ttftMs) ? s : min), null);

	return (
		<Modal
			title="对话分析"
			meta={conversationTitle ? `${conversationTitle} · ${analysis.turns.length} 轮 / ${analysis.steps} 步` : `${analysis.turns.length} 轮 / ${analysis.steps} 步`}
			onClose={onClose}
			size="xl"
		>
			<div className="analysis-body">
				{state.status === "loading" && (
					<div className="analysis-state">
						<Icon name="spinner" size={14} className="spin" /> 正在读取对话转录并计算…
					</div>
				)}
				{state.status === "error" && (
					<div className="analysis-state err" role="alert">
						<Icon name="alert" size={14} /> 分析失败：{state.message}
						<button type="button" className="btn sm" onClick={() => load()}>
							重试
						</button>
					</div>
				)}
				{state.status === "ready" && analysis.turns.length === 0 && (
					<div className="analysis-state">这个对话还没有可分析的消息。</div>
				)}
				{state.status === "ready" && analysis.turns.length > 0 && (
					<>
						<div className="analysis-cards">
							<StatCard
								icon="clock"
								label="总耗时"
								value={formatDuration(analysis.totalMs) || "0ms"}
								hint={`分段合计（模型 ${formatDuration(analysis.modelMs) || "0ms"} + 工具 ${formatDuration(analysis.toolMs) || "0ms"} + 空档 ${formatDuration(analysis.idleMs) || "0ms"}）；墙钟跨度 ${formatDuration(analysis.wallMs) || "0ms"}`}
							/>
							<StatCard
								icon="cpu"
								label="模型耗时"
								value={formatDuration(analysis.modelMs) || "0ms"}
								hint={`${analysis.steps} 个模型步${analysis.hasTiming ? "" : "（历史消息没有计时数据）"}`}
							/>
							<StatCard
								icon="tool"
								label="工具耗时"
								value={formatDuration(analysis.toolMs) || "0ms"}
								hint={`${analysis.toolCalls} 次工具调用${analysis.toolErrors > 0 ? `，${analysis.toolErrors} 次失败` : ""}（按时间戳差分估算）`}
							/>
							<StatCard
								icon="database"
								label="缓存命中率"
								value={formatPercent(analysis.cacheHitRate)}
								hint={`缓存读取 ${formatCompactTokens(analysis.cacheReadTokens)} / 提示 ${formatCompactTokens(analysis.promptTokens)} tokens`}
							/>
							<StatCard
								icon="timer"
								label="平均首字"
								value={analysis.avgTtftMs === null ? "--" : formatDuration(analysis.avgTtftMs) || "0ms"}
								hint={
									fastestStep?.ttftMs != null
										? `最快第 ${fastestStep.index} 步 ${formatDuration(fastestStep.ttftMs) || "0ms"}`
										: "没有首字计时数据"
								}
							/>
							<StatCard
								icon="zap"
								label="平均速度"
								value={formatSpeed(analysis.avgTokensPerSec)}
								hint={`输出 ${formatCompactTokens(analysis.outputTokens)} tokens`}
							/>
							<StatCard
								icon="layers"
								label="上下文峰值"
								value={analysis.peakContextTokens === null ? "--" : formatCompactTokens(analysis.peakContextTokens)}
								hint="单步最大的 提示 + 输出 token 数"
							/>
							<StatCard
								icon="chart"
								label="总花费"
								value={formatCost(analysis.costUSD)}
								hint={`输入 ${formatCompactTokens(analysis.inputTokens)} · 缓存写 ${formatCompactTokens(analysis.cacheWriteTokens)} · 输出 ${formatCompactTokens(analysis.outputTokens)} tokens`}
							/>
						</div>

						<section className="analysis-section">
							<header className="analysis-section-head">
								<h4>时间分段（每轮一柱）</h4>
								<span className="analysis-hint">
									墙钟缩放：最长一轮 = {formatDuration(scale) || "0ms"}；点击分段查看详情
								</span>
							</header>
							<div className="analysis-legend">
								<span className="analysis-legend-item">
									<i className="analysis-swatch kind-ttft" /> 首字延迟
								</span>
								<span className="analysis-legend-item">
									<i className="analysis-swatch kind-output" /> 生成输出
								</span>
								<span className="analysis-legend-item">
									<i className="analysis-swatch kind-tool tool-c0" /> 工具执行
								</span>
								<span className="analysis-legend-item">
									<i className="analysis-swatch kind-gap" /> 准备 / 空档
								</span>
							</div>
							<div className="analysis-timeline">
								{analysis.turns.map((turn) => (
									<TimelineRow
										key={turn.index}
										turn={turn}
										scale={scale}
										toolSlots={toolSlots}
										selected={selected}
										onSelect={setSelected}
									/>
								))}
							</div>
							{selected && (
								<div className="analysis-selected">
									<span className="analysis-selected-label">
										{selected.kind === "tool" ? selected.toolName : SEGMENT_LABELS[selected.kind]}
									</span>
									<span>约 {formatDuration(selected.durationMs) || "0ms"}</span>
									{selected.stepIndex !== undefined && <span>第 {selected.stepIndex} 步</span>}
									{selected.tokens !== undefined && <span>{selected.tokens} tokens</span>}
									{selected.parallel && <span>并行批次（柱宽按调用数均分）</span>}
									{selected.isError && <span className="err">失败</span>}
								</div>
							)}
						</section>

						<section className="analysis-section">
							<header className="analysis-section-head">
								<h4>工具统计</h4>
								<span className="analysis-hint">
									{analysis.tools.length > 0
										? `${analysis.tools.length} 种工具 · ${analysis.toolCalls} 次调用`
										: "这个对话还没有工具调用"}
								</span>
							</header>
							<div className="analysis-chart-grid">
								<div className="analysis-chart-card">
									<div className="analysis-chart-title">各类型工具耗时（墙钟）</div>
									{toolOption ? <AnalysisChart option={toolOption} height={Math.max(180, analysis.tools.length * 26 + 40)} /> : <div className="analysis-empty">暂无工具调用</div>}
								</div>
								<div className="analysis-chart-card">
									<div className="analysis-chart-title">耗时构成</div>
									{breakdownOption ? <AnalysisChart option={breakdownOption} height={260} /> : <div className="analysis-empty">暂无计时数据</div>}
								</div>
							</div>
						</section>

						<section className="analysis-section">
							<header className="analysis-section-head">
								<h4>指标时间线</h4>
								<span className="analysis-hint">可多选叠加对比</span>
								<div className="analysis-tabs" role="group" aria-label="指标时间线（可多选叠加）">
									{METRIC_TABS.map((tab) => {
										const on = metrics.includes(tab.id);
										return (
											<button
												key={tab.id}
												type="button"
												aria-pressed={on}
												className={`analysis-tab${on ? " active" : ""}`}
												data-tip={tab.hint}
												onClick={() => toggleMetric(tab.id)}
											>
												{tab.label}
											</button>
										);
									})}
								</div>
							</header>
							{costWithoutPrices ? (
								<div className="analysis-empty">
									这些消息没有记录花费：升级前的历史消息不含每步花费，模型未公布价格时也算不出来。
								</div>
							) : metricOption ? (
								<AnalysisChart option={metricOption} height={metricChartHeight(metricRows)} />
							) : (
								<div className="analysis-empty">这一步指标还没有数据（历史消息没有计时 / 用量）。</div>
							)}
						</section>
					</>
				)}
			</div>
		</Modal>
	);
}
