import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConversationEntriesPage } from "@app/protocol";

const get = vi.fn();

vi.mock("../../api", () => ({
	api: { get: (url: string) => get(url) },
	errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

vi.mock("./AnalysisChart", () => ({
	AnalysisChart: ({ option, height }: { option: Record<string, unknown>; height?: number }) => {
		const xAxis = option.xAxis as unknown;
		const xAxes = (Array.isArray(xAxis) ? xAxis : xAxis ? [xAxis] : []) as Array<{
			axisLabel?: { interval?: unknown; hideOverlap?: boolean; show?: boolean };
		}>;
		const lastX = xAxes[xAxes.length - 1];
		const yAxis = option.yAxis as unknown;
		return (
			<div
				data-testid="chart"
				data-series={String(Array.isArray(option.series) ? option.series.length : 0)}
				data-axes={String(Array.isArray(yAxis) ? yAxis.length : 1)}
				data-grids={String(Array.isArray(option.grid) ? option.grid.length : 1)}
				data-xlabelled={String(xAxes.filter((axis) => axis.axisLabel?.show !== false).length)}
				data-xinterval={String(lastX?.axisLabel?.interval ?? "")}
				data-xhide={String(lastX?.axisLabel?.hideOverlap ?? "")}
				data-height={String(height ?? "")}
			/>
		);
	},
}));

import { ConversationAnalysisModal, metricChartHeight } from "./ConversationAnalysisModal";

function page(entries: ConversationEntriesPage["entries"], hasEarlier = false, nextBeforeSeq: number | null = null): ConversationEntriesPage {
	return { entries, hasEarlier, nextBeforeSeq, totalEntries: entries.length, leafId: null, messageCount: entries.length };
}

const MESSAGES: ConversationEntriesPage["entries"] = [
	{ id: "1", seq: 1, message: { role: "user", content: "看看时间都花哪了", timestamp: 0 } },
	{
		id: "2",
		seq: 2,
		message: {
			role: "assistant",
			content: [{ type: "text", text: "先查一下" }],
			stopReason: "tool_use",
			timestamp: 2_000,
			timing: { ttftMs: 400, durationMs: 2_000 },
			usage: { input: 100, output: 40, cacheRead: 300, cacheWrite: 0, totalTokens: 440, costTotal: 0.02 },
		},
	},
	{
		id: "3",
		seq: 3,
		message: { role: "tool_result", callId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 5_000 },
	},
];

afterEach(() => {
	get.mockReset();
});

describe("ConversationAnalysisModal", () => {
	it("renders stat cards and one timeline segment per phase", async () => {
		get.mockResolvedValue(page(MESSAGES));
		render(<ConversationAnalysisModal conversationId="conv-1" onClose={() => {}} />);

		await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
		await waitFor(() => expect(document.querySelectorAll(".analysis-seg").length).toBe(3));

		// ttft + output + one tool segment
		expect(document.querySelectorAll(".analysis-seg.kind-ttft")).toHaveLength(1);
		expect(document.querySelectorAll(".analysis-seg.kind-output")).toHaveLength(1);
		expect(document.querySelectorAll(".analysis-seg.kind-tool")).toHaveLength(1);
		// 模型 2s + 工具 3s → 5s total (stat card + timeline row)
		expect(screen.getAllByText("5.00s").length).toBeGreaterThanOrEqual(1);
		expect(screen.getAllByTestId("chart").length).toBeGreaterThanOrEqual(2);

		// clicking a segment shows its detail line
		const tool = document.querySelector(".analysis-seg.kind-tool")!;
		await userEvent.click(tool as HTMLElement);
		expect(await screen.findByText("bash")).toBeInTheDocument();
		expect(screen.getByText("约 3.00s")).toBeInTheDocument();
	});

	it("loads earlier pages until the whole transcript is fetched", async () => {
		get.mockResolvedValueOnce(page(MESSAGES.slice(1), true, 2)).mockResolvedValueOnce(page(MESSAGES.slice(0, 1)));
		render(<ConversationAnalysisModal conversationId="conv-2" onClose={() => {}} />);
		await waitFor(() => expect(document.querySelectorAll(".analysis-seg").length).toBe(3));
		expect(get).toHaveBeenCalledTimes(2);
		expect(get.mock.calls[1]![0]).toContain("beforeSeq=2");
	});

	it("surfaces load errors with a retry action", async () => {
		get.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(page(MESSAGES));
		render(<ConversationAnalysisModal conversationId="conv-3" onClose={() => {}} />);
		expect(await screen.findByText(/分析失败：boom/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "重试" }));
		await waitFor(() => expect(document.querySelectorAll(".analysis-seg").length).toBe(3));
	});

	it("shows the empty state for a conversation without messages", async () => {
		get.mockResolvedValue(page([]));
		render(<ConversationAnalysisModal conversationId="conv-4" onClose={() => {}} />);
		expect(await screen.findByText("这个对话还没有可分析的消息。")).toBeInTheDocument();
	});

	it("explains a flat-zero cost chart when no step carries a price", async () => {
		get.mockResolvedValue(
			page([
				{ id: "1", seq: 1, message: { role: "user", content: "旧消息", timestamp: 0 } },
				{
					id: "2",
					seq: 2,
					message: {
						role: "assistant",
						content: [{ type: "text", text: "只有 tokens，没有花费" }],
						stopReason: "stop",
						timestamp: 2_000,
						timing: { ttftMs: 100, durationMs: 2_000 },
						// tokens without costTotal — what transcripts written before cost tracking look like
						usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140 },
					},
				},
			]),
		);
		render(<ConversationAnalysisModal conversationId="conv-5" onClose={() => {}} />);
		expect(await screen.findByText(/这些消息没有记录花费/)).toBeInTheDocument();

		// other metric toggles keep their chart
		await userEvent.click(screen.getByRole("button", { name: "缓存命中率" }));
		expect(screen.queryByText(/这些消息没有记录花费/)).not.toBeInTheDocument();
		expect(screen.getAllByTestId("chart").length).toBeGreaterThanOrEqual(1);
	});

	it("stacks several metrics as full-width rows and thins out overlapping step labels", async () => {
		get.mockResolvedValue(page(MESSAGES));
		render(<ConversationAnalysisModal conversationId="conv-6" onClose={() => {}} />);
		await waitFor(() => expect(document.querySelectorAll(".analysis-seg").length).toBe(3));

		// the metric timeline is the last chart in the dialog (tool bars → breakdown pie → metric timeline)
		const metricChart = () => [...document.querySelectorAll<HTMLElement>('[data-testid="chart"]')].at(-1);

		// defaults to the cost curve alone, on one axis, with auto-thinned x labels
		expect(screen.getByRole("button", { name: "花费额度" })).toHaveAttribute("aria-pressed", "true");
		expect(metricChart()?.dataset.series).toBe("1");
		expect(metricChart()?.dataset.axes).toBe("1");
		expect(metricChart()?.dataset.grids).toBe("1");
		expect(metricChart()?.dataset.xinterval).toBe("auto");
		expect(metricChart()?.dataset.xhide).toBe("true");

		// a second metric gets its own full-width row (own grid + own axis) instead of stacking axes sideways
		await userEvent.click(screen.getByRole("button", { name: "上下文占用" }));
		expect(screen.getByRole("button", { name: "花费额度" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("button", { name: "上下文占用" })).toHaveAttribute("aria-pressed", "true");
		expect(metricChart()?.dataset.series).toBe("2");
		expect(metricChart()?.dataset.axes).toBe("2");
		expect(metricChart()?.dataset.grids).toBe("2");
		// the shared step axis only carries labels on the bottom row, and the chart grows to fit both rows
		expect(metricChart()?.dataset.xlabelled).toBe("1");
		expect(metricChart()?.dataset.height).toBe(String(metricChartHeight(2)));

		// deselecting goes back to one curve; the last remaining metric cannot be switched off
		await userEvent.click(screen.getByRole("button", { name: "上下文占用" }));
		expect(metricChart()?.dataset.series).toBe("1");
		expect(metricChart()?.dataset.grids).toBe("1");
		expect(metricChart()?.dataset.height).toBe("260");
		await userEvent.click(screen.getByRole("button", { name: "花费额度" }));
		expect(screen.getByRole("button", { name: "花费额度" })).toHaveAttribute("aria-pressed", "true");
		expect(metricChart()?.dataset.series).toBe("1");
	});
});
