/**
 * 浏览器驱动：本机 Chrome/Edge headless/有头，或 attach 到已运行浏览器 / 真机 CDP 端点。
 *
 * 真机接入（Android 举例）：
 *   adb forward tcp:9222 localabstract:chrome_devtools_remote
 *   E2E_CDP_URL=http://127.0.0.1:9222 npx tsx scripts/mobile-ui-e2e.ts
 * 此时不启动新浏览器、不改设备 metrics，直接复用手机上已打开的标签页。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpClient } from "./cdp.js";
import { resolveDevice, type DeviceProfile } from "./device.js";
import { freePort, sleep, waitForHttp } from "./net.js";
import { Page } from "./page.js";

export function resolveBrowserPath(explicit?: string): string {
	if (explicit) {
		if (!existsSync(explicit)) throw new Error(`Browser executable not found: ${explicit}`);
		return explicit;
	}
	const candidates =
		process.platform === "win32"
			? [
					"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
				]
			: process.platform === "darwin"
				? [
						"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
						"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
						"/Applications/Chromium.app/Contents/MacOS/Chromium",
					]
				: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"];
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	throw new Error(`Chrome/Edge not found (looked at: ${candidates.join(", ")}); set E2E_BROWSER to override`);
}

export interface BrowserTarget {
	type: string;
	url: string;
	title: string;
	ws: string;
}

export interface NewPageOptions {
	device?: DeviceProfile | string;
	shotDir?: string;
}

export interface BrowserHandle {
	readonly cdpBase: string;
	/** true = attach 到外部浏览器/真机（close 不会杀进程） */
	readonly attached: boolean;
	targets(): Promise<BrowserTarget[]>;
	newPage(options?: NewPageOptions): Promise<Page>;
	close(): Promise<void>;
}

export interface LaunchBrowserOptions {
	/** 默认 true（headless=new）；false 用于肉眼看界面 */
	headless?: boolean;
	profileDir?: string;
	executablePath?: string;
	extraArgs?: string[];
	windowSize?: { width: number; height: number };
	/** 打开的第一个空白页立即返回的 Page 选项 */
	shotDir?: string;
}

function isWin(): boolean {
	return process.platform === "win32";
}

function killTree(proc: ChildProcess | undefined): void {
	if (!proc?.pid) return;
	try {
		if (isWin()) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
		else proc.kill("SIGKILL");
	} catch {}
}

async function listTargets(cdpBase: string): Promise<BrowserTarget[]> {
	const res = await fetch(`${cdpBase}/json/list`);
	if (!res.ok) throw new Error(`CDP /json/list failed: ${res.status}`);
	const raw = (await res.json()) as Array<{ type?: string; url?: string; title?: string; webSocketDebuggerUrl?: string }>;
	return raw
		.filter((t) => t.webSocketDebuggerUrl)
		.map((t) => ({ type: t.type ?? "", url: t.url ?? "", title: t.title ?? "", ws: t.webSocketDebuggerUrl! }));
}

export async function launchBrowser(options: LaunchBrowserOptions = {}): Promise<BrowserHandle> {
	const executable = resolveBrowserPath(options.executablePath ?? process.env.E2E_BROWSER);
	const cdpPort = await freePort();
	const ownsProfile = !options.profileDir;
	const profileDir = options.profileDir ?? (await mkdtemp(join(tmpdir(), "app-e2e-chrome-")));
	const cdpBase = `http://127.0.0.1:${cdpPort}`;
	const headless = options.headless !== false;
	const size = options.windowSize ?? { width: 1200, height: 800 };

	const args = [
		...(headless ? ["--headless=new"] : []),
		"--disable-gpu",
		"--no-sandbox",
		"--disable-extensions",
		"--no-first-run",
		"--no-default-browser-check",
		"--hide-scrollbars",
		`--remote-debugging-port=${cdpPort}`,
		`--user-data-dir=${profileDir}`,
		`--window-size=${size.width},${size.height}`,
		...(options.extraArgs ?? []),
		"about:blank",
	];
	const proc = spawn(executable, args, { stdio: "ignore" });
	const clients: CdpClient[] = [];

	try {
		await waitForHttp(`${cdpBase}/json/version`, { timeoutMs: 20_000, label: "Chrome CDP endpoint" });
	} catch (error) {
		killTree(proc);
		throw new Error(`${(error as Error).message} (executable: ${executable})`);
	}

	const openPage = async (opts: NewPageOptions = {}): Promise<Page> => {
		const res = await fetch(`${cdpBase}/json/new?about:blank`, { method: "PUT" });
		if (!res.ok) throw new Error(`CDP /json/new failed: ${res.status}`);
		const target = (await res.json()) as { webSocketDebuggerUrl?: string };
		if (!target.webSocketDebuggerUrl) throw new Error("CDP /json/new returned no webSocketDebuggerUrl");
		const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
		clients.push(cdp);
		const page = new Page(cdp, { shotDir: opts.shotDir ?? options.shotDir });
		await page.enableDomains();
		await page.useDevice(resolveDevice(opts.device ?? "desktop"));
		return page;
	};

	return {
		cdpBase,
		attached: false,
		targets: () => listTargets(cdpBase),
		newPage: openPage,
		async close() {
			for (const cdp of clients.splice(0)) cdp.close();
			killTree(proc);
			await sleep(300);
			if (ownsProfile) await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
		},
	};
}

export interface AttachBrowserOptions {
	/** 例如 http://127.0.0.1:9222（adb forward 后的真机调试端口） */
	cdpBase: string;
	shotDir?: string;
}

export async function attachBrowser(options: AttachBrowserOptions): Promise<BrowserHandle> {
	const cdpBase = options.cdpBase.replace(/\/$/, "");
	await waitForHttp(`${cdpBase}/json/version`, { timeoutMs: 15_000, label: `CDP endpoint ${cdpBase}` });
	const clients: CdpClient[] = [];

	const openPage = async (opts: NewPageOptions = {}): Promise<Page> => {
		const targets = await listTargets(cdpBase);
		const page = targets.find((t) => t.type === "page") ?? targets[0];
		if (!page) throw new Error(`No page target at ${cdpBase} — open the app in the device browser first`);
		const cdp = await CdpClient.connect(page.ws);
		clients.push(cdp);
		const pageObj = new Page(cdp, { shotDir: opts.shotDir ?? options.shotDir });
		await pageObj.enableDomains();
		// attach 模式默认不覆盖设备 metrics（真机用自身视口）；只有显式传 device 才套档案
		if (opts.device) await pageObj.useDevice(resolveDevice(opts.device));
		return pageObj;
	};

	return {
		cdpBase,
		attached: true,
		targets: () => listTargets(cdpBase),
		newPage: openPage,
		async close() {
			for (const cdp of clients.splice(0)) cdp.close();
		},
	};
}
