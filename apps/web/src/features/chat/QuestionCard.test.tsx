/// <reference types="@testing-library/jest-dom/vitest" />
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InteractionView } from "@app/protocol";
import { ApprovalCard, QuestionCard } from "./QuestionCard";

function approvalInteraction(): InteractionView {
	return {
		id: "int-1",
		conversationId: "conv-1",
		kind: "approval",
		createdAt: 1,
		questions: [],
		approval: { tool: "bash", command: "rm -rf ./dist", reason: "删除目录属于高风险操作" },
	} as unknown as InteractionView;
}

function questionInteraction(): InteractionView {
	return {
		id: "q-int-1",
		conversationId: "conv-1",
		kind: "question",
		createdAt: 1,
		questions: [
			{
				id: "framework",
				question: "选择技术栈",
				options: [{ label: "React" }, { label: "Vue" }],
				multiSelect: false,
				allowCustom: true,
			},
			{
				id: "features",
				question: "需要哪些能力",
				options: [{ label: "SSR模式" }, { label: "静态导出" }],
				multiSelect: true,
				allowCustom: false,
			},
		],
	} as unknown as InteractionView;
}

describe("ApprovalCard 交互", () => {
	it("渲染危险命令并按可访问名称区分批准与拒绝回调", async () => {
		const onDecide = vi.fn();
		const user = userEvent.setup();
		render(<ApprovalCard interaction={approvalInteraction()} onDecide={onDecide} />);

		expect(screen.getByRole("alertdialog", { name: "需要审批" })).toBeInTheDocument();
		expect(screen.getByText("rm -rf ./dist")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "批准并执行" }));
		expect(onDecide).toHaveBeenLastCalledWith(true);

		// 明确点击底部「拒绝」主按钮一次（不把页面上同 aria-label 的图标按钮数量写死进断言）
		onDecide.mockClear();
		const rejectButtons = screen.getAllByRole("button", { name: "拒绝" });
		const mainReject = rejectButtons.find((b) => b.textContent?.trim() === "拒绝") ?? rejectButtons[0]!;
		await user.click(mainReject);
		expect(onDecide).toHaveBeenCalledTimes(1);
		expect(onDecide).toHaveBeenLastCalledWith(false);
	});

	it("submitting 期间按钮禁用，阻止重复提交", () => {
		const onDecide = vi.fn();
		render(<ApprovalCard interaction={approvalInteraction()} submitting onDecide={onDecide} />);
		expect(screen.getByRole("button", { name: "批准并执行" })).toBeDisabled();
		for (const btn of screen.getAllByRole("button", { name: "拒绝" })) expect(btn).toBeDisabled();
	});
});

describe("QuestionCard 交互", () => {
	it("多题向导：单选后自动进入下一题，多选勾选后提交合并答案", async () => {
		const onSubmit = vi.fn();
		const user = userEvent.setup();
		render(<QuestionCard interaction={questionInteraction()} onSubmit={onSubmit} onSkip={vi.fn()} />);

		expect(screen.getByText("1 / 2")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "上一题" })).toBeDisabled();
		// 未作答时「下一步」禁用
		expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();

		await user.click(screen.getByRole("button", { name: /React/ }));
		expect(screen.getByText("2 / 2")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "下一题" })).toBeDisabled();

		await user.click(screen.getByRole("button", { name: /SSR模式/ }));
		await user.click(screen.getByRole("button", { name: "提交" }));
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith({ framework: "React", features: ["SSR模式"] });
	});

	it("极简问卷：只渲染问题与选项文字，旧数据里的 header / 选项 description 一律不显示", () => {
		const legacy = {
			id: "q-int-legacy",
			conversationId: "conv-1",
			kind: "question",
			createdAt: 1,
			questions: [
				{
					id: "framework",
					header: "技术栈",
					question: "选择技术栈",
					options: [{ label: "React", description: "函数式 + 生态最大" }, { label: "Vue" }],
					allowCustom: false,
				},
			],
		} as unknown as InteractionView;
		render(<QuestionCard interaction={legacy} onSubmit={vi.fn()} onSkip={vi.fn()} />);

		expect(screen.getByText("选择技术栈")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /React/ })).toBeInTheDocument();
		expect(screen.queryByText("技术栈")).not.toBeInTheDocument();
		expect(screen.queryByText("函数式 + 生态最大")).not.toBeInTheDocument();
	});

	it("单选「其他」输入自定义答案后回上一题再回来，草稿保留", async () => {
		const onSubmit = vi.fn();
		const user = userEvent.setup();
		render(<QuestionCard interaction={questionInteraction()} onSubmit={onSubmit} onSkip={vi.fn()} />);

		const otherInput = screen.getByRole("textbox", { name: "其他回答" });
		await user.type(otherInput, "Svelte");
		await user.click(screen.getByRole("button", { name: "下一步" }));

		await user.click(screen.getByRole("button", { name: /静态导出/ }));
		await user.click(screen.getByRole("button", { name: "上一题" }));
		expect(screen.getByRole("textbox", { name: "其他回答" })).toHaveValue("Svelte");

		await user.click(screen.getByRole("button", { name: "下一题" }));
		await user.click(screen.getByRole("button", { name: "提交" }));
		expect(onSubmit).toHaveBeenCalledWith({ framework: "Svelte", features: ["静态导出"] });
	});

	it("多选题可勾选多项并在切回时保持 aria-pressed 选中态", async () => {
		const user = userEvent.setup();
		render(<QuestionCard interaction={questionInteraction()} onSubmit={vi.fn()} onSkip={vi.fn()} />);

		await user.click(screen.getByRole("button", { name: /Vue/ }));
		await user.click(screen.getByRole("button", { name: /SSR模式/ }));
		const btn = screen.getByRole("button", { name: /SSR模式/ });
		expect(btn).toHaveAttribute("aria-pressed", "true");
		await user.click(btn); // 再次点击取消勾选
		expect(btn).toHaveAttribute("aria-pressed", "false");
	});

	it("收起与展开预览状态切换，取消提问触发 onSkip", async () => {
		const onSkip = vi.fn();
		const user = userEvent.setup();
		render(<QuestionCard interaction={questionInteraction()} onSubmit={vi.fn()} onSkip={onSkip} />);

		await user.click(screen.getByRole("button", { name: "收起提问" }));
		expect(screen.getByRole("button", { name: "展开提问" })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "展开提问" }));
		expect(screen.getByText("选择技术栈")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "取消提问" }));
		expect(onSkip).toHaveBeenCalledTimes(1);
	});

	it("submitting 期间提交按钮禁用不触发回调；恢复正常后可正常提交一次", async () => {
		const onSubmit = vi.fn();
		const user = userEvent.setup();
		const { rerender } = render(<QuestionCard interaction={questionInteraction()} onSubmit={onSubmit} onSkip={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: /React/ }));
		await user.click(screen.getByRole("button", { name: /静态导出/ }));
		rerender(<QuestionCard interaction={questionInteraction()} submitting onSubmit={onSubmit} onSkip={vi.fn()} />);
		const submitBtn = screen.getByRole("button", { name: "提交中…" });
		expect(submitBtn).toBeDisabled();
		await user.click(submitBtn);
		expect(onSubmit).not.toHaveBeenCalled();

		// 恢复非 submitting 后，同一按钮点击一次必须恰好触发一次回调
		rerender(<QuestionCard interaction={questionInteraction()} submitting={false} onSubmit={onSubmit} onSkip={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: "提交" }));
		expect(onSubmit).toHaveBeenCalledTimes(1);
	});

	it("点击「跳过」清空当前题草稿并跳到下一题/直接提交空草稿（覆盖 skipQuestion 分支）", async () => {
		const onSubmit = vi.fn();
		const user = userEvent.setup();
		render(<QuestionCard interaction={questionInteraction()} onSubmit={onSubmit} onSkip={vi.fn()} />);

		// 第一题用「其他」输入（不会自动跳页），再点跳过：应清掉草稿并前进到第 2 题，而不提交
		await user.type(screen.getByRole("textbox", { name: "其他回答" }), "待跳过的草稿");
		await user.click(screen.getByRole("button", { name: "跳过" }));
		expect(onSubmit).not.toHaveBeenCalled();
		expect(screen.getByText("2 / 2")).toBeInTheDocument();

		// 最后一题直接点跳过：以空草稿提交（或当前草稿），提交按钮路径被真实执行
		await user.click(screen.getByRole("button", { name: "跳过" }));
		expect(onSubmit).toHaveBeenCalledTimes(1);
	});
});
