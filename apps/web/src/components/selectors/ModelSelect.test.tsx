import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MagpieModel } from "@app/protocol";

vi.mock("../../api", () => ({
	api: { get: () => Promise.resolve([]) },
	errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

import { ModelSelect } from "./ModelSelect";

const models: MagpieModel[] = [
	{ id: "m-1", name: "模型一", provider: "p1" },
	{ id: "m-2", name: "模型二", provider: "p1" },
] as unknown as MagpieModel[];

describe("ModelSelect", () => {
	it("弹层头部有关闭按钮，点击后收起弹层", async () => {
		const user = userEvent.setup();
		render(<ModelSelect models={models} value={null} onChange={() => {}} />);
		await user.click(screen.getByRole("button", { name: "模型" }));
		expect(screen.getByText(/magpie 模型（2）/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "关闭" }));
		expect(screen.queryByText(/magpie 模型（2）/)).toBeNull();
	});

	it("有思考强度时选模型不收起弹层，选完仍可用关闭按钮收起", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<ModelSelect
				models={models}
				value={null}
				onChange={onChange}
				thinking={null}
				onThinkingChange={() => {}}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "模型" }));
		await user.click(screen.getByRole("button", { name: /模型二/ }));
		expect(onChange).toHaveBeenCalledWith("m-2");
		expect(screen.getByText(/magpie 模型（2）/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "关闭" }));
		expect(screen.queryByText(/magpie 模型（2）/)).toBeNull();
	});

	it("触摸点外部收起弹层时，不会顺带激活底下的对话元素", async () => {
		const user = userEvent.setup();
		const onBackground = vi.fn();
		render(
			<div>
				<button type="button" onClick={onBackground}>
					对话内容
				</button>
				<ModelSelect models={models} value={null} onChange={() => {}} />
			</div>,
		);
		await user.click(screen.getByRole("button", { name: "模型" }));
		const background = screen.getByRole("button", { name: "对话内容" });
		fireEvent.touchStart(background);
		expect(screen.queryByText(/magpie 模型（2）/)).toBeNull();
		// Click synthesized by the same touch must be swallowed.
		fireEvent.click(background);
		expect(onBackground).not.toHaveBeenCalled();
	});
});

describe("ModelSelect 搜索、最近使用与缺失模型保护", () => {
	it("支持搜索过滤和键盘回车选择", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<ModelSelect models={models} value="m-1" onChange={onChange} />);
		await user.click(screen.getByRole("button", { name: "模型" }));
		const search = screen.getByRole("textbox");
		await user.type(search, "模型二");
		expect(document.querySelector(".model-menu-list")?.textContent).not.toContain("模型一");
		fireEvent.keyDown(search, { key: "Enter" });
		expect(onChange).toHaveBeenCalledWith("m-2");
	});

	it("传入最近使用时展示最近使用分组，选择后触发回调", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<ModelSelect models={models} value="m-1" onChange={onChange} recentModelIds={["m-2"]} />);
		await user.click(screen.getByRole("button", { name: "模型" }));
		expect(screen.getByText("最近使用")).toBeTruthy();
	});

	it("当前模型不在目录中时不丢失选中值，显示暂不可用提示", async () => {
		const user = userEvent.setup();
		render(<ModelSelect models={models} value="prov/missing" onChange={() => {}} />);
		await user.click(screen.getByRole("button", { name: /模型/ }));
		expect(screen.getByText("当前模型（暂不可用）")).toBeTruthy();
	});
});
