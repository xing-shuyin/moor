/// <reference types="@testing-library/jest-dom/vitest" />
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationSummary, InteractionView, ServerEvent } from "@app/protocol";

/** Server truth for GET /api/interactions/pending, kept in sync by `emit`. */
let serverPending: InteractionView[] = [];

const mocks = vi.hoisted(() => ({
	apiGet: vi.fn(),
	apiPost: vi.fn(),
	events: new Set<(event: unknown) => void>(),
	statuses: new Set<(connected: boolean) => void>(),
	markLocal: vi.fn(),
	playSoundEvent: vi.fn(),
	notifyEvent: vi.fn(async () => true),
}));

vi.mock("../../api", () => ({
	api: { get: mocks.apiGet, post: mocks.apiPost },
	errorText: (err: unknown) => String((err as Error)?.message ?? err),
}));

vi.mock("../../ws", () => ({
	socket: {
		onEvent: (handler: (event: unknown) => void) => {
			mocks.events.add(handler);
			return () => mocks.events.delete(handler);
		},
		onStatus: (handler: (connected: boolean) => void) => {
			mocks.statuses.add(handler);
			handler(true);
			return () => mocks.statuses.delete(handler);
		},
	},
}));

vi.mock("../../sound", () => ({ playSoundEvent: mocks.playSoundEvent }));
vi.mock("../../notify", () => ({ notifyEvent: mocks.notifyEvent }));

import { GlobalQuestionPopup } from "./GlobalQuestionPopup";
import { markLocalInteractionAnswer } from "./interaction-origin";

function interaction(overrides: Partial<InteractionView> = {}): InteractionView {
	return {
		id: "int-1",
		conversationId: "conv-2",
		callId: "call-1",
		kind: "question",
		status: "pending",
		createdAt: 1,
		questions: [
			{
				id: "stack",
				question: "问题来自另一个对话",
				options: [{ label: "React" }, { label: "Vue" }],
			},
		],
		...overrides,
	} as InteractionView;
}

function conversations(): ConversationSummary[] {
	return [
		{ id: "conv-1", title: "当前正在看的对话", kind: "main" } as ConversationSummary,
		{ id: "conv-2", title: "另一条在等回答的对话", kind: "main" } as ConversationSummary,
	];
}

function emit(event: ServerEvent): void {
	if (event.channel === "interaction") {
		if (event.interaction.status === "pending") serverPending.push(event.interaction);
		else serverPending = serverPending.filter((item) => item.id !== event.interaction.id);
	}
	act(() => {
		for (const handler of [...mocks.events]) handler(event);
	});
}

function renderPopup(props: Partial<Parameters<typeof GlobalQuestionPopup>[0]> = {}) {
	const notify = props.notify ?? vi.fn();
	const onJump = props.onJump ?? vi.fn();
	render(
		<GlobalQuestionPopup
			mode="global"
			inlineConversationId="conv-1"
			conversations={conversations()}
			notify={notify}
			onJump={onJump}
			{...props}
		/>,
	);
	return { notify, onJump };
}

describe("GlobalQuestionPopup 全局问卷弹窗", () => {
	beforeEach(() => {
		serverPending = [];
		mocks.apiGet.mockReset().mockImplementation(async (url: string) =>
			url === "/api/interactions/pending" ? serverPending.map((item) => item) : null,
		);
		mocks.apiPost.mockReset().mockResolvedValue({ ok: true });
		mocks.events.clear();
		mocks.statuses.clear();
		mocks.markLocal.mockReset();
		mocks.playSoundEvent.mockReset();
		mocks.notifyEvent.mockReset();
	});

	it("inline 模式不弹出属于其他对话的问卷", () => {
		renderPopup({ mode: "inline" });
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction() });
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(mocks.playSoundEvent).not.toHaveBeenCalled();
	});

	it("全局模式弹出其他对话的问卷，显示来源对话名并给出跳转按钮", async () => {
		const user = userEvent.setup();
		const { onJump } = renderPopup();
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction() });

		expect(await screen.findByText("另一条在等回答的对话", { selector: ".q-global-source-title" })).toBeInTheDocument();
		expect(screen.getByText("问题来自另一个对话")).toBeInTheDocument();
		// 弹窗路径自己补一次提示音 / 系统通知（当前对话的卡片由 ChatView 负责）
		expect(mocks.playSoundEvent).toHaveBeenCalledWith("question");

		await user.click(screen.getByRole("button", { name: /前往对话/ }));
		expect(onJump).toHaveBeenCalledWith("conv-2");
	});

	it("当前正在看的对话仍走内联卡片，不重复弹窗", () => {
		renderPopup({ inlineConversationId: "conv-2" });
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction() });
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("被别的视图遮住的当前对话由 ChatView 负责提示音，弹窗照常弹出但不重复响", async () => {
		renderPopup({ inlineConversationId: null, chatConversationId: "conv-2" });
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction({ id: "int-muted" }) });
		expect(await screen.findByText("问题来自另一个对话")).toBeInTheDocument();
		expect(mocks.playSoundEvent).not.toHaveBeenCalled();
	});

	it("不用跳回原对话就能直接回答，提交走 respond 接口", async () => {
		const user = userEvent.setup();
		renderPopup();
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction({ id: "int-answer" }) });
		await screen.findByText("问题来自另一个对话");

		await user.click(screen.getByRole("button", { name: /Vue/ }));
		await user.click(screen.getByRole("button", { name: "提交" }));

		await waitFor(() =>
			expect(mocks.apiPost).toHaveBeenCalledWith("/api/interactions/int-answer/respond", { answers: { stack: "Vue" } }),
		);
	});

	it("其他端回答后弹窗自动消失并提示", async () => {
		const { notify } = renderPopup();
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction({ id: "int-remote" }) });
		await screen.findByText("问题来自另一个对话");

		emit({
			channel: "interaction",
			conversationId: "conv-2",
			interaction: interaction({ id: "int-remote", status: "answered", answers: { stack: "React" } }),
		});

		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(notify).toHaveBeenCalledWith("该问卷已在其他端被回答", "info");
	});

	it("本端提交后的 resolved 回执不会提示「已在其他端」，但依然收起弹窗", async () => {
		const { notify } = renderPopup();
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction({ id: "int-local" }) });
		await screen.findByText("问题来自另一个对话");

		markLocalInteractionAnswer("int-local");
		emit({
			channel: "interaction",
			conversationId: "conv-2",
			interaction: interaction({ id: "int-local", status: "answered", answers: { stack: "Vue" } }),
		});

		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(notify).not.toHaveBeenCalled();
	});

	it("关掉弹窗不取消问卷，右下角提示还能重新打开", async () => {
		const user = userEvent.setup();
		renderPopup();
		emit({ channel: "interaction", conversationId: "conv-2", interaction: interaction({ id: "int-dismiss" }) });
		await screen.findByText("问题来自另一个对话");

		await user.click(screen.getByRole("button", { name: "关闭" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(mocks.apiPost).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: /1 个待回答问卷/ }));
		expect(await screen.findByText("问题来自另一个对话")).toBeInTheDocument();
	});

	it("来源对话不在侧栏已加载列表里时补拉对话标题", async () => {
		mocks.apiGet.mockImplementation(async (url: string) =>
			url === "/api/interactions/pending" ? serverPending.map((item) => item) : ({ id: "conv-9", title: "归档里的对话" } as ConversationSummary),
		);
		renderPopup();
		emit({
			channel: "interaction",
			conversationId: "conv-9",
			interaction: interaction({ id: "int-9", conversationId: "conv-9" }),
		});

		expect(await screen.findByText("归档里的对话", { selector: ".q-global-source-title" })).toBeInTheDocument();
		expect(mocks.apiGet).toHaveBeenCalledWith("/api/conversations/conv-9");
	});

	it("刷新页面后按接口补齐仍然待决的问卷", async () => {
		serverPending = [interaction({ id: "int-7" })];
		renderPopup();
		expect(await screen.findByText("问题来自另一个对话")).toBeInTheDocument();
	});
});
