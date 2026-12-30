/// <reference types="@testing-library/jest-dom/vitest" />
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BlockPreview, LiveBlockPreview, previewLine } from "./BlockPreview";
import { LiveTextBuffer } from "./live-stream";

describe("previewLine", () => {
	it("collapses whitespace and strips markdown markers for prose", () => {
		expect(previewLine("第一行\n\n  第二行  ", { markdown: true })).toBe("第一行 第二行");
		expect(previewLine("**重点** 与 `代码` 片段", { markdown: true })).toBe("重点 与 代码 片段");
	});

	it("keeps raw tool arguments intact", () => {
		expect(previewLine("npm run test:e2e -- --watch")).toBe("npm run test:e2e -- --watch");
	});
});

describe("BlockPreview", () => {
	it("shows the collapsed header content on a single line", () => {
		render(<BlockPreview text={"思考第一句。\n思考第二句。"} markdown />);
		expect(screen.getByText("思考第一句。 思考第二句。")).toBeInTheDocument();
	});

	it("keeps the newest characters while a live buffer streams", () => {
		const buffer = new LiveTextBuffer();
		render(<LiveBlockPreview buffer={buffer} />);
		act(() => buffer.append("一开始的思考"));
		expect(screen.getByText("一开始的思考")).toBeInTheDocument();
		act(() => buffer.append("，然后继续往下想"));
		expect(screen.getByText("一开始的思考，然后继续往下想")).toBeInTheDocument();
	});

	it("renders nothing for empty text", () => {
		const { container } = render(<BlockPreview text={"   \n  "} />);
		expect(container).toBeEmptyDOMElement();
	});
});
