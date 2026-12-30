import { useState } from "react";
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
	AnalysisChart: () => <div data-testid="chart" />,
}));

import { topBarSlotEntries, type TopBarSlotParams } from "../../components/slot-entries/topbar";
import { ConversationAnalysisModal } from "./ConversationAnalysisModal";

function page(entries: ConversationEntriesPage["entries"] = []): ConversationEntriesPage {
	return { entries, hasEarlier: false, nextBeforeSeq: null, totalEntries: entries.length, leafId: null, messageCount: entries.length };
}

/** Mirrors `App.tsx`: the top-bar menu row only starts the dialog, the modal lives outside the `Dropdown`. */
function Harness({ conversationId = "conv-1", conversationTitle = "示例对话" }: { conversationId?: string | null; conversationTitle?: string }) {
	const [target, setTarget] = useState<{ id: string; title?: string } | null>(null);
	const params: TopBarSlotParams = {
		leftCollapsed: false,
		rightCollapsed: false,
		toggleLeft: () => {},
		toggleRight: () => {},
		bgTaskRunning: 0,
		bgTasksOpen: false,
		onOpenBgTasks: () => {},
		conversationId,
		conversationTitle,
		onOpenAnalysis: (id, title) => setTarget({ id, title }),
	};
	const more = topBarSlotEntries(params).find((entry) => entry.id === "topbar.more")!;
	return (
		<>
			{more.render()}
			{target && (
				<ConversationAnalysisModal
					conversationId={target.id}
					conversationTitle={target.title}
					onClose={() => setTarget(null)}
				/>
			)}
		</>
	);
}

afterEach(() => {
	get.mockReset();
});

describe("对话分析入口（顶栏「更多」菜单）", () => {
	it("菜单关闭后分析弹窗仍然打开", async () => {
		get.mockResolvedValue(page());
		render(<Harness />);

		await userEvent.click(screen.getByRole("button", { name: "更多" }));
		await userEvent.click(await screen.findByRole("button", { name: "对话分析" }));

		// 菜单自己收起来了……
		await waitFor(() => expect(screen.queryByRole("button", { name: "对话分析" })).not.toBeInTheDocument());
		// ……但弹窗还在（回归：弹窗状态此前挂在菜单行里，随菜单卸载一起丢失）
		await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
		expect(await screen.findByText("这个对话还没有可分析的消息。")).toBeInTheDocument();
		expect(get.mock.calls[0]![0]).toContain("/api/conversations/conv-1/entries");
	});

	it("子代理 / ACP 视图下把入口显示为不可用", async () => {
		render(<Harness conversationId={null} />);
		await userEvent.click(screen.getByRole("button", { name: "更多" }));
		expect(await screen.findByText("当前视图不可用")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "对话分析" })).not.toBeInTheDocument();
	});
});
