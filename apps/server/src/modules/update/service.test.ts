import { describe, expect, it, vi } from "vitest";
import type { EventBus } from "../../infra/events.js";
import type { ServiceRestartManager } from "../terminal/restart.js";
import { UpdateService, compareVersions, normalizeVersion, releaseAssetNames } from "./service.js";

describe("normalizeVersion", () => {
	it("去掉 v 前缀与构建元数据", () => {
		expect(normalizeVersion("v0.1.1")).toBe("0.1.1");
		expect(normalizeVersion(" 0.2.0+abc123 ")).toBe("0.2.0");
	});
});

describe("compareVersions", () => {
	it("按语义化版本比较", () => {
		expect(compareVersions("0.1.1", "0.1.0")).toBe(1);
		expect(compareVersions("0.1.0", "0.1.1")).toBe(-1);
		expect(compareVersions("v0.1.0", "0.1.0")).toBe(0);
		expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
		expect(compareVersions("1.0.0", "0.99.99")).toBe(1);
	});

	it("预发布版低于同号正式版", () => {
		expect(compareVersions("0.1.0-beta.1", "0.1.0")).toBe(-1);
		expect(compareVersions("0.1.0", "0.1.0-beta.1")).toBe(1);
	});
});

describe("releaseAssetNames", () => {
	it("POSIX 平台使用 tar.gz 归档", () => {
		expect(releaseAssetNames("darwin", "arm64")).toEqual({
			archive: "moor-darwin-arm64.tar.gz",
			raw: "moor-darwin-arm64",
			binary: "moor-darwin-arm64",
		});
		expect(releaseAssetNames("linux", "x64").archive).toBe("moor-linux-x64.tar.gz");
	});

	it("Windows 使用 zip 归档与 .exe", () => {
		expect(releaseAssetNames("win32", "x64")).toEqual({
			archive: "moor-win32-x64.zip",
			raw: "moor-win32-x64.exe",
			binary: "moor-win32-x64.exe",
		});
	});
});

function createService(events: EventBus, currentVersion = "0.1.0"): UpdateService {
	return new UpdateService({
		dataDir: "/tmp/moor-update-test",
		events,
		restart: { start: vi.fn() } as unknown as ServiceRestartManager,
		currentVersion,
	});
}

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

describe("UpdateService", () => {
	it("检测到新版本时进入 available 并广播 update 事件", async () => {
		const publish = vi.fn();
		const service = createService({ publish } as unknown as EventBus);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				jsonResponse({
					tag_name: "v0.2.0",
					html_url: "https://github.com/xing-shuyin/moor/releases/tag/v0.2.0",
					body: "### 更新内容\n- 修复若干问题",
					published_at: "2025-01-02T03:04:05Z",
				}),
			),
		);
		try {
			const status = await service.check();
			expect(status.phase).toBe("available");
			expect(status.latestVersion).toBe("0.2.0");
			expect(status.updateAvailable).toBe(true);
			expect(status.releaseNotes).toContain("修复若干问题");
			expect(status.checkedAt).toBeTypeOf("number");
			expect(publish).toHaveBeenCalledWith({ channel: "update", type: "status_changed" });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("版本不高于当前版本时进入 up-to-date", async () => {
		const service = createService({ publish: vi.fn() } as unknown as EventBus);
		vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ tag_name: "v0.1.0" })));
		try {
			const status = await service.check();
			expect(status.phase).toBe("up-to-date");
			expect(status.updateAvailable).toBe(false);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("检查失败时记录错误", async () => {
		const service = createService({ publish: vi.fn() } as unknown as EventBus);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("boom", { status: 500 })),
		);
		try {
			const status = await service.check();
			expect(status.phase).toBe("error");
			expect(status.error).toBeTruthy();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("非安装版拒绝启动更新任务", async () => {
		const service = createService({ publish: vi.fn() } as unknown as EventBus);
		vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ tag_name: "v0.2.0" })));
		try {
			await service.check();
			expect(service.canInstall()).toBe(false);
			expect(() => service.startInstall()).toThrow(/不是安装版/);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
