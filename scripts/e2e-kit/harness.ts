/**
 * 一站式 E2E 宿主：临时目录 + 隔离服务端 + 浏览器 + 页面 + 断言器 + 失败现场包。
 *
 * 典型用法：
 *   await runE2E({ label: "mobile-ui", device: "mobile-390" }, async (e2e) => {
 *     await e2e.page.navigate(e2e.baseUrl);
 *     await e2e.page.click({ role: "button", name: "左侧栏" });
 *     e2e.check.check("drawer opened", await e2e.page.evaluate<boolean>(`!!document.querySelector(".open")`));
 *   });
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachBrowser, launchBrowser, type BrowserHandle } from "./browser.js";
import { createArtifacts, type Artifacts } from "./artifacts.js";
import { Checker } from "./check.js";
import { resolveDevice, type DeviceName, type DeviceProfile } from "./device.js";
import type { Page } from "./page.js";
import { REPO_ROOT } from "./net.js";
import { startE2EServer, type E2EServer, type E2EServerOptions } from "./server.js";

export interface E2EOptions {
	label: string;
	/** 设备档案（desktop / mobile-390 / mobile-360 / iphone-14 / pixel-7 或自定义 profile）；attach 模式下默认不覆盖设备自身 metrics */
	device?: DeviceName | DeviceProfile | string;
	/** 是否 headless（默认 true） */
	headless?: boolean;
	/** 已运行的 CDP 端点（真机 / 手动开的浏览器）；等价于设置 E2E_CDP_URL */
	attachCdp?: string;
	server?: Partial<Omit<E2EServerOptions, "dataDir">> & { dataDir?: string };
	/** 启动后是否通过 API 建一个临时工作区（默认 true） */
	workspace?: boolean;
	/** 是否产出失败现场包（默认 true；false 时目录为空且不落盘） */
	artifacts?: boolean;
	artifactsDir?: string;
	browserArgs?: string[];
	windowSize?: { width: number; height: number };
}

export interface E2E {
	readonly label: string;
	readonly baseUrl: string;
	readonly rootDir: string;
	readonly dataDir: string;
	readonly workspaceDir: string;
	readonly workspaceId: string;
	readonly page: Page;
	readonly browser: BrowserHandle;
	readonly server: E2EServer;
	readonly check: Checker;
	readonly artifacts: Artifacts;
	close(): Promise<void>;
}

export async function createE2E(options: E2EOptions): Promise<E2E> {
	const rootDir = await mkdtemp(join(tmpdir(), "app-e2e-"));
	const dataDir = options.server?.dataDir ?? join(rootDir, "data");
	const workspaceDir = join(rootDir, "workspace");
	await mkdir(dataDir, { recursive: true });
	await mkdir(workspaceDir, { recursive: true });

	const artifacts = await createArtifacts(options.label, { dir: options.artifactsDir, enabled: options.artifacts });

	const server = await startE2EServer({
		...options.server,
		dataDir,
		workspace: options.server?.workspace ?? workspaceDir,
		webDist: options.server?.webDist ?? join(REPO_ROOT, "apps/web/dist"),
	});

	let workspaceId = "";
	if (options.workspace !== false) {
		const workspace = await server.api<{ id: string }>("/api/workspaces", {
			method: "POST",
			json: { path: workspaceDir, name: options.label },
		});
		workspaceId = workspace.id;
	}

	const attachCdp = options.attachCdp ?? process.env.E2E_CDP_URL;
	const browser = attachCdp
		? await attachBrowser({ cdpBase: attachCdp, shotDir: artifacts.enabled ? artifacts.dir : undefined })
		: await launchBrowser({
				headless: options.headless,
				profileDir: join(rootDir, "chrome-profile"),
				extraArgs: options.browserArgs,
				windowSize: options.windowSize,
				shotDir: artifacts.enabled ? artifacts.dir : undefined,
			});

	const page = await browser.newPage({
		device: options.device === undefined ? undefined : resolveDevice(options.device),
		shotDir: artifacts.enabled ? artifacts.dir : undefined,
	});

	const check = new Checker();

	return {
		label: options.label,
		baseUrl: server.baseUrl,
		rootDir,
		dataDir,
		workspaceDir,
		workspaceId,
		page,
		browser,
		server,
		check,
		artifacts,
		async close() {
			try {
				await browser.close();
			} catch {}
			try {
				await server.stop();
			} catch {}
			await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
		},
	};
}

/**
 * 跑一个真机 E2E 场景：创建环境 → 执行 → 失败自动产出并打印现场包 → 无条件回收。
 * 返回进程退出码（0 / 1），同时写入 process.exitCode。
 */
export async function runE2E(options: E2EOptions, fn: (e2e: E2E) => Promise<void>): Promise<number> {
	let e2e: E2E | undefined;
	let error: unknown;
	try {
		e2e = await createE2E(options);
		console.log(`[e2e] ${options.label}: server ${e2e.baseUrl} · data ${e2e.dataDir}`);
		await fn(e2e);
		if (e2e.check.failures.length > 0) throw new Error(e2e.check.summary());
		console.log(`[e2e] ${options.label}: ${e2e.check.summary()}`);
	} catch (err) {
		error = err;
		console.error(`[e2e] ${options.label}: FAILED`);
		console.error(err instanceof Error ? err.stack ?? err.message : err);
		if (e2e?.artifacts.enabled) {
			try {
				await e2e.artifacts.dump({
					page: e2e.page,
					checker: e2e.check,
					error: err,
					serverLog: () => e2e!.server.log(),
					meta: { label: options.label, baseUrl: e2e.baseUrl, dataDir: e2e.dataDir },
				});
				console.error(`[e2e] artifacts: ${e2e.artifacts.dir}`);
			} catch (dumpError) {
				console.error("[e2e] failed to dump artifacts:", dumpError);
			}
		}
	} finally {
		try {
			await e2e?.close();
		} catch (closeError) {
			console.error("[e2e] close failed:", closeError);
		}
	}
	const code = error ? 1 : 0;
	process.exitCode = code;
	return code;
}
