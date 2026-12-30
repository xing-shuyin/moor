import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ConversationSummary, Workspace } from "@app/protocol";
import { Sidebar } from "./Sidebar";

const workspaces: Workspace[] = [{ id: "ws1", name: "moor", kind: "local", path: "D:/moor", createdAt: 1 }];

function conv(id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary {
	return {
		id,
		title: id,
		workspaceId: "ws1",
		model: null,
		createdAt: 1,
		updatedAt: id === "acp1" ? 30 : 20,
		preview: "",
		messageCount: 0,
		kind: "main",
		...extra,
	};
}

function renderSidebar(conversations: ConversationSummary[]) {
	const props = {
		workspaces,
		activeWorkspaceId: "ws1",
		conversations,
		loadedWorkspaces: new Set(["ws1"]),
		hasMoreConversations: {},
		activeId: null,
		onSelectConversation: vi.fn(),
		onSelectWorkspace: vi.fn(),
		onNew: vi.fn(),
		onNewInWorkspace: vi.fn(),
		onRename: vi.fn(),
		onRenameWorkspace: vi.fn(),
		onDeleteWorkspace: vi.fn(),
		onArchiveWorkspace: vi.fn(),
		onDelete: vi.fn(),
		onArchive: vi.fn(),
		onFork: vi.fn(),
		onReferenceConversation: vi.fn(),
		onOpenWorkspaces: vi.fn(),
		onOpenImport: vi.fn(),
		onOpenSchedules: vi.fn(),
		schedulesOpen: false,
		onOpenArchive: vi.fn(),
		archiveOpen: false,
		onNewAcpChat: vi.fn(),
		onOpenSettings: vi.fn(),
		settingsOpen: false,
		onToggleTheme: vi.fn(),
		theme: "silk-dark",
		collapsed: false,
	};
	const { container } = render(<Sidebar {...props} />);
	return { ...props, container };
}

describe("Sidebar unified ACP conversation rows", () => {
	it("renders ACP chats inside their project group with an agent badge and trims ACP-only context menu items", async () => {
		const user = userEvent.setup();
		const props = renderSidebar([
			conv("acp1", { kind: "acp", agent: "claude", title: "查一下代码" }),
			conv("main1", { title: "普通对话" }),
		]);

		// Both appear under the project; no standalone "ACP 对话" section header exists.
		expect(screen.getByText("查一下代码")).toBeTruthy();
		expect(screen.getByText("普通对话")).toBeTruthy();
		expect(screen.getByText("claude")).toBeTruthy();
		expect(screen.queryByText("独立对话")).toBeNull();

		await user.pointer({ keys: "[MouseRight]", target: screen.getByText("查一下代码") });
		expect(await screen.findByText("重命名")).toBeTruthy();
		expect(screen.getByText("归档")).toBeTruthy();
		expect(screen.queryByText("引用")).toBeNull();
		expect(screen.queryByText("分支")).toBeNull();

		await user.keyboard("{Escape}");
		// Clicking the row selects it like a normal conversation (context menu header has the same title).
		await user.click(screen.getAllByText("查一下代码")[0]!);
		expect(props.onSelectConversation).toHaveBeenCalledWith("acp1");
	});

	it("shows the provider logo as the row icon of ACP conversations", () => {
		const { container } = renderSidebar([
			conv("acp1", { kind: "acp", agent: "claude", title: "查一下代码" }),
			conv("acp2", { kind: "acp", agent: "codex", title: "修个 bug" }),
			conv("main1", { title: "普通对话" }),
		]);

		const logos = [...container.querySelectorAll("[data-agent-logo]")].map((el) => el.getAttribute("data-agent-logo"));
		expect(logos).toEqual(["claude", "openai"]);
		// Main-engine conversations keep the plain chat glyph.
		const rows = [...container.querySelectorAll(".conv-row")];
		expect(rows).toHaveLength(3);
		expect(rows[2]!.querySelector("[data-agent-logo]")).toBeNull();
	});
});
