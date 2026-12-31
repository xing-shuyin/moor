/// <reference types="@testing-library/jest-dom/vitest" />
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { GitHubConnectPanel } from "./ReviewTab";

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));

vi.mock("../../api", () => ({
	api: {
		get: vi.fn(),
		post: (...args: unknown[]) => postMock(...args),
		put: vi.fn(),
		patch: vi.fn(),
		del: vi.fn(),
	},
	errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));

describe("GitHubConnectPanel", () => {
	it("explains an unauthenticated gh and lets the user recheck", async () => {
		const onRecheck = vi.fn();
		render(
			<GitHubConnectPanel
				workspaceId="w1"
				ghStatus={{ available: false, code: "gh_not_authed", reason: "gh 尚未登录 GitHub。请执行 gh auth login。" }}
				loading={false}
				onRecheck={onRecheck}
			/>,
		);
		expect(screen.getByText("GitHub 集成未连接")).toBeInTheDocument();
		expect(screen.getByText(/gh 尚未登录 GitHub/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /一键登录 GitHub/ })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /重新检测/ }));
		expect(onRecheck).toHaveBeenCalledTimes(1);
	});

	it("starts the device-flow login and shows the one-time code", async () => {
		postMock.mockResolvedValueOnce({
			sessionId: "sess-1",
			userCode: "ABCD-1234",
			verificationUri: "https://github.com/login/device",
			expiresInSec: 900,
			intervalSec: 5,
		});
		const onRecheck = vi.fn();
		render(
			<GitHubConnectPanel
				workspaceId="w1"
				ghStatus={{ available: false, code: "gh_not_authed", reason: "not logged in" }}
				loading={false}
				onRecheck={onRecheck}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /一键登录 GitHub/ }));
		expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledWith("/api/workspaces/w1/github/login/start", {});
		expect(screen.getByRole("button", { name: /打开授权页/ })).toBeInTheDocument();
		expect(screen.getByText(/自动检测，无需刷新/)).toBeInTheDocument();
		// cancel stops the flow
		await userEvent.click(screen.getByRole("button", { name: "取消登录" }));
		expect(screen.queryByText("ABCD-1234")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /一键登录 GitHub/ })).toBeInTheDocument();
	});

	it("shows the platform install command when gh is missing", async () => {
		const command = "winget install --id GitHub.cli -e --accept-source-agreements --accept-package-agreements";
		render(
			<GitHubConnectPanel
				workspaceId="w1"
				ghStatus={{ available: false, code: "gh_missing", reason: "未找到 GitHub CLI（gh）。", platform: "windows", installCommand: command }}
				loading={false}
				onRecheck={() => {}}
			/>,
		);
		expect(screen.getByText(command)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /复制安装命令/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /一键登录 GitHub/ })).not.toBeInTheDocument();
	});

	it("shows the probing state while loading", () => {
		render(<GitHubConnectPanel workspaceId="w1" ghStatus={null} loading onRecheck={() => {}} />);
		expect(screen.getByText("正在检测 gh 与远端仓库…")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /重新检测/ })).toBeDisabled();
	});

	it("falls back to the raw reason and still offers a re-login for gh_error", () => {
		render(
			<GitHubConnectPanel
				workspaceId="w1"
				ghStatus={{ available: false, code: "gh_error", reason: "gh 命令失败（pr list）" }}
				loading={false}
				onRecheck={() => {}}
			/>,
		);
		expect(screen.getByText("gh 命令失败（pr list）")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /重新登录 GitHub/ })).toBeInTheDocument();
	});
});
