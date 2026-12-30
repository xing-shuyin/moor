/// <reference types="@testing-library/jest-dom/vitest" />
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { QuestionItem } from "@app/protocol";
import { ChatQuestionReanswerContext, QuestionReanswerControl } from "./question-reanswer";

const questions: QuestionItem[] = [
	{
		id: "framework",
		question: "选择技术栈",
		options: [{ label: "React" }, { label: "Vue" }],
		allowCustom: true,
	},
];

describe("QuestionReanswerControl 交互", () => {
	it("没有宿主上下文时不渲染按钮（只读转录视图）", () => {
		render(<QuestionReanswerControl callId="call_1" questions={questions} answers={{ framework: "React" }} />);
		expect(screen.queryByRole("button", { name: /重答问卷/ })).toBeNull();
	});

	it("点开后预填旧答案，改成新答案提交后把 (callId, answers) 交给宿主", async () => {
		const reanswer = vi.fn().mockResolvedValue(undefined);
		const user = userEvent.setup();
		render(
			<ChatQuestionReanswerContext.Provider value={{ reanswer }}>
				<QuestionReanswerControl callId="call_1" questions={questions} answers={{ framework: "React" }} />
			</ChatQuestionReanswerContext.Provider>,
		);

		await user.click(screen.getByRole("button", { name: /重答问卷/ }));
		expect(screen.getByRole("button", { name: /React/ })).toHaveAttribute("aria-pressed", "true");

		await user.click(screen.getByRole("button", { name: /Vue/ }));
		await user.click(screen.getByRole("button", { name: "提交" }));

		expect(reanswer).toHaveBeenCalledTimes(1);
		expect(reanswer).toHaveBeenCalledWith("call_1", { framework: "Vue" });
	});

	it("自定义文本答案回填到「其他」输入框；回合进行中按钮禁用", async () => {
		const user = userEvent.setup();
		const { unmount } = render(
			<ChatQuestionReanswerContext.Provider value={{ reanswer: vi.fn().mockResolvedValue(undefined) }}>
				<QuestionReanswerControl callId="call_1" questions={questions} answers={{ framework: "Svelte" }} />
			</ChatQuestionReanswerContext.Provider>,
		);
		await user.click(screen.getByRole("button", { name: /重答问卷/ }));
		expect(screen.getByRole("textbox", { name: "其他回答" })).toHaveValue("Svelte");
		unmount();

		render(
			<ChatQuestionReanswerContext.Provider value={{ reanswer: vi.fn().mockResolvedValue(undefined), disabled: true }}>
				<QuestionReanswerControl callId="call_2" questions={questions} answers={{ framework: "Svelte" }} />
			</ChatQuestionReanswerContext.Provider>,
		);
		expect(screen.getByRole("button", { name: /重答问卷/ })).toBeDisabled();
	});
});
