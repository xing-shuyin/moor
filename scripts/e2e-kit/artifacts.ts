/**
 * 失败现场包：截图 / DOM / 无障碍快照 / 控制台日志 / 服务端日志 / 断言清单。
 * 默认落在仓库 `.tmp/e2e/<date>-<label>/`（已 gitignore，按 docs/dev-conventions.md 用完可删）。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Checker } from "./check.js";
import type { Page } from "./page.js";
import { REPO_ROOT } from "./net.js";

export interface ArtifactsDumpContext {
	page?: Page;
	checker?: Checker;
	error?: unknown;
	serverLog?: () => string;
	meta?: Record<string, unknown>;
}

export interface Artifacts {
	readonly dir: string;
	readonly enabled: boolean;
	file(name: string): string;
	writeText(name: string, text: string): Promise<string>;
	writeJson(name: string, data: unknown): Promise<string>;
	dump(context: ArtifactsDumpContext): Promise<void>;
}

export interface ArtifactsOptions {
	dir?: string;
	enabled?: boolean;
}

function stamp(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export async function createArtifacts(label: string, options: ArtifactsOptions = {}): Promise<Artifacts> {
	const enabled = options.enabled ?? true;
	const dir = enabled
		? (options.dir ?? process.env.E2E_ARTIFACTS_DIR ?? join(REPO_ROOT, ".tmp", "e2e", `${stamp()}-${label}`))
		: "";
	if (enabled) await mkdir(dir, { recursive: true });

	const file = (name: string) => join(dir, name);
	const writeText = async (name: string, text: string): Promise<string> => {
		if (!enabled) return "";
		const target = file(name);
		await mkdir(dir, { recursive: true });
		await writeFile(target, text, "utf8");
		return target;
	};
	const writeJson = (name: string, data: unknown) => writeText(name, JSON.stringify(data, null, "\t"));

	return {
		dir,
		enabled,
		file,
		writeText,
		writeJson,
		async dump(context) {
			if (!enabled) return;
			const lines: string[] = [`label dir: ${dir}`, `time: ${new Date().toISOString()}`];
			if (context.error) lines.push("", String((context.error as Error)?.stack ?? context.error));
			await writeText("error.txt", lines.join("\n"));
			if (context.checker) {
				await writeJson("checks.json", context.checker.results);
				await writeText("checks-summary.txt", context.checker.summary());
			}
			if (context.serverLog) await writeText("server.log", context.serverLog());
			if (context.meta) await writeJson("meta.json", context.meta);
			const page = context.page;
			if (page) {
				try {
					await page.screenshot("screenshot");
				} catch {}
				try {
					const html = await page.evaluate<string>(`document.documentElement ? document.documentElement.outerHTML : ""`);
					await writeText("page.html", html.slice(0, 200_000));
				} catch {}
				try {
					await writeText("a11y.txt", await page.ariaSnapshot());
				} catch {}
				try {
					const consoleLines = page.consoleMessages.map((m) => `[${m.level}] ${m.text}`);
					for (const err of page.pageErrors) consoleLines.push(`[pageerror] ${err}`);
					await writeText("console.log", consoleLines.join("\n"));
				} catch {}
			}
		},
	};
}
