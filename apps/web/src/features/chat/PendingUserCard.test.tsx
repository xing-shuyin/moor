/// <reference types="@testing-library/jest-dom/vitest" />
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PendingUserMessage } from "@app/protocol";
import { PendingUserCard } from "./PendingUserCard";
import { composerRefsFromText } from "./composer-refs";

describe("PendingUserCard", () => {
	const item: PendingUserMessage = {
		id: "q1",
		text: "看下 @.app/uploads/pic.png 和 @src/a.ts#L3-L5 以及 @conv:c2",
		mode: "steer",
		createdAt: 1,
		attachments: [
			{ path: ".app/uploads/pic.png", name: "pic.png", size: 12, mimeType: "image/png", kind: "image" },
		],
	};

	it("renders compact card with image preview, clickable refs and withdraw/delete actions (no dashed bubble)", async () => {
		const onWithdraw = vi.fn();
		const onDelete = vi.fn();
		const onPreviewFile = vi.fn();
		const user = userEvent.setup();
		const { container } = render(
			<PendingUserCard
				item={item}
				workspaceId="w1"
				onWithdraw={onWithdraw}
				onDelete={onDelete}
				onPreviewFile={onPreviewFile}
			/>,
		);
		expect(container.querySelector(".pending-card.steer")).toBeTruthy();
		expect(container.querySelector(".msg-user-body")).toBeNull();
		expect(screen.getByRole("img", { name: "pic.png" })).toHaveAttribute(
			"src",
			"/api/workspaces/w1/attachments/raw?path=.app%2Fuploads%2Fpic.png",
		);
		const refBtn = screen.getByRole("button", { name: "@src/a.ts#L3-L5" });
		await user.click(refBtn);
		expect(onPreviewFile).toHaveBeenCalledWith("src/a.ts");

		await user.click(screen.getByRole("button", { name: "撤回插队消息" }));
		expect(onWithdraw).toHaveBeenCalledTimes(1);

		// Delete requires a second confirming click.
		await user.click(screen.getByRole("button", { name: "删除插队消息" }));
		expect(onDelete).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "确认删除" }));
		expect(onDelete).toHaveBeenCalledTimes(1);
	});

	it("rebuilds atomic refs (including image path and conversation ref) from text", () => {
		const refs = composerRefsFromText("看图 @.app/uploads/pic.png @`conv:abc` @src/x.ts#L1-2");
		expect(refs.map((r) => r.kind)).toEqual(["file", "conversation", "lines"]);
		expect(refs[0]!.path).toBe(".app/uploads/pic.png");
		expect(refs[1]!.path).toBe("conv:abc");
		expect(refs[2]!.ranges).toEqual([{ start: 1, end: 2 }]);
	});
});
