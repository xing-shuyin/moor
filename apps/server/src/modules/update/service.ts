import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { APP_VERSION } from "../../config.js";
import { describeError } from "../../infra/errors.js";
import type { EventBus } from "../../infra/events.js";
import { getSeaApi } from "../../runtime-sea.js";
import type { ServiceRestartManager } from "../terminal/restart.js";
import { extractFromArchive } from "./archive.js";

/** 安装版每 15 分钟自动检查一次更新。 */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/** 启动后延迟首次检查，避免拖慢冷启动。 */
const FIRST_CHECK_DELAY_MS = 15 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

const DEFAULT_REPO = "xing-shuyin/moor";

export type UpdatePhase =
	| "idle"
	| "checking"
	| "up-to-date"
	| "available"
	| "downloading"
	| "verifying"
	| "installing"
	| "restarting"
	| "error";

export interface UpdateStatus {
	/** 当前运行的版本号（不含 v 前缀）。 */
	currentVersion: string;
	/** 检测到的最新版本号；未检测到为 null。 */
	latestVersion: string | null;
	phase: UpdatePhase;
	/** 是否支持一键自动更新（仅安装版 SEA 二进制支持）。 */
	canInstall: boolean;
	/** 是否已经发现可安装的新版本。 */
	updateAvailable: boolean;
	releaseUrl: string | null;
	releaseNotes: string | null;
	publishedAt: string | null;
	/** 下载进度 0..1；无法估算时为 null。 */
	progress: number | null;
	step: string;
	error: string | null;
	checkedAt: number | null;
	nextCheckAt: number | null;
	startedAt: number | null;
	finishedAt: number | null;
}

export interface ReleaseInfo {
	version: string;
	releaseUrl: string | null;
	releaseNotes: string | null;
	publishedAt: string | null;
}

/** 去掉 `v` 前缀与构建元数据。 */
export function normalizeVersion(raw: string): string {
	return raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0（预发布版低于同号正式版）。 */
export function compareVersions(a: string, b: string): number {
	const left = parseVersion(a);
	const right = parseVersion(b);
	for (let i = 0; i < 3; i += 1) {
		const diff = (left.numbers[i] ?? 0) - (right.numbers[i] ?? 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	if (left.prerelease === right.prerelease) return 0;
	if (!left.prerelease) return 1;
	if (!right.prerelease) return -1;
	return left.prerelease > right.prerelease ? 1 : -1;
}

function parseVersion(raw: string): { numbers: number[]; prerelease: string } {
	const text = normalizeVersion(raw);
	const dash = text.indexOf("-");
	const core = dash === -1 ? text : text.slice(0, dash);
	const prerelease = dash === -1 ? "" : text.slice(dash + 1);
	const numbers = core.split(".").map((part) => {
		const value = Number.parseInt(part, 10);
		return Number.isFinite(value) ? value : 0;
	});
	return { numbers, prerelease };
}

function repoSlug(): string {
	const configured = process.env.MOOR_UPDATE_REPO?.trim();
	return configured && configured.length > 0 ? configured : DEFAULT_REPO;
}

function assetBaseUrl(repo: string): string {
	const configured = process.env.MOOR_RELEASE_URL?.trim();
	if (configured && configured.length > 0) return configured.replace(/\/+$/, "");
	return `https://github.com/${repo}/releases/latest/download`;
}

function userAgent(): string {
	return `moor/${APP_VERSION}`;
}

/** 当前平台对应的发布资产名：归档、未压缩二进制、归档内可执行文件名。 */
export function releaseAssetNames(platform = process.platform, arch = process.arch): { archive: string; raw: string; binary: string } {
	const bare = `moor-${platform}-${arch}`;
	if (platform === "win32") {
		return { archive: `${bare}.zip`, raw: `${bare}.exe`, binary: `${bare}.exe` };
	}
	return { archive: `${bare}.tar.gz`, raw: bare, binary: bare };
}

/** 最新 release：优先走 GitHub API（带发布说明），失败时退回 releases/latest 重定向解析 tag。 */
export async function fetchLatestRelease(repo = repoSlug()): Promise<ReleaseInfo> {
	const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
	try {
		const res = await fetch(apiUrl, {
			headers: { accept: "application/vnd.github+json", "user-agent": userAgent() },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (res.ok) {
			const json = (await res.json()) as { tag_name?: string; body?: string | null; html_url?: string; published_at?: string };
			const tag = typeof json.tag_name === "string" ? json.tag_name.trim() : "";
			if (tag) {
				return {
					version: normalizeVersion(tag),
					releaseUrl: typeof json.html_url === "string" ? json.html_url : null,
					releaseNotes: typeof json.body === "string" && json.body.trim() ? json.body.trim() : null,
					publishedAt: typeof json.published_at === "string" ? json.published_at : null,
				};
			}
		}
	} catch {
		// 落到重定向解析
	}

	const res = await fetch(`https://github.com/${repo}/releases/latest`, {
		redirect: "manual",
		headers: { "user-agent": userAgent() },
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const location = res.headers.get("location") ?? "";
	const matched = /\/releases\/tag\/([^/?#]+)/.exec(location);
	if (!matched?.[1]) throw new Error(`无法获取最新版本信息（HTTP ${res.status}）`);
	const tag = decodeURIComponent(matched[1]);
	return {
		version: normalizeVersion(tag),
		releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
		releaseNotes: null,
		publishedAt: null,
	};
}

export class UpdateService {
	private status: UpdateStatus;
	private timer: NodeJS.Timeout | null = null;
	private checking = false;
	private installing = false;

	constructor(
		private readonly opts: {
			dataDir: string;
			events: EventBus;
			restart: ServiceRestartManager;
			currentVersion?: string;
			checkIntervalMs?: number;
		},
	) {
		this.status = {
			currentVersion: normalizeVersion(opts.currentVersion ?? APP_VERSION),
			latestVersion: null,
			phase: "idle",
			canInstall: this.canInstall(),
			updateAvailable: false,
			releaseUrl: null,
			releaseNotes: null,
			publishedAt: null,
			progress: null,
			step: "",
			error: null,
			checkedAt: null,
			nextCheckAt: null,
			startedAt: null,
			finishedAt: null,
		};
	}

	/** 仅安装版（SEA 单文件二进制）支持自动更新。 */
	canInstall(): boolean {
		return Boolean(getSeaApi()) && fs.existsSync(process.execPath);
	}

	getStatus(): UpdateStatus {
		return { ...this.status, canInstall: this.canInstall() };
	}

	/** 启动周期检查（安装版才会真正启动定时器）。 */
	start(): void {
		if (this.timer) return;
		if (!getSeaApi()) return;
		const interval = this.opts.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS;
		const first = setTimeout(() => void this.check().catch(() => undefined), FIRST_CHECK_DELAY_MS);
		first.unref?.();
		this.timer = setInterval(() => {
			if (this.installing) return;
			void this.check().catch(() => undefined);
		}, interval);
		this.timer.unref?.();
		this.status.nextCheckAt = Date.now() + FIRST_CHECK_DELAY_MS;
	}

	stop(): void {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	async check(): Promise<UpdateStatus> {
		if (this.installing) return this.getStatus();
		if (this.checking) return this.getStatus();
		this.checking = true;
		this.patch({ phase: "checking", step: "正在检查更新…", error: null, progress: null });
		try {
			const release = await fetchLatestRelease();
			const checkedAt = Date.now();
			const nextCheckAt = this.timer ? checkedAt + (this.opts.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS) : null;
			const newer = compareVersions(release.version, this.status.currentVersion) > 0;
			this.patch({
				phase: newer ? "available" : "up-to-date",
				latestVersion: release.version,
				updateAvailable: newer,
				releaseUrl: release.releaseUrl,
				releaseNotes: release.releaseNotes,
				publishedAt: release.publishedAt,
				checkedAt,
				nextCheckAt,
				step: newer ? `发现新版本 v${release.version}` : "已是最新版本",
				finishedAt: null,
			});
		} catch (error) {
			this.patch({
				phase: "error",
				error: describeError(error),
				step: "检查更新失败",
				checkedAt: Date.now(),
				nextCheckAt: this.timer ? Date.now() + (this.opts.checkIntervalMs ?? UPDATE_CHECK_INTERVAL_MS) : null,
			});
		} finally {
			this.checking = false;
		}
		return this.getStatus();
	}

	/** 在后台启动更新任务：下载 → 校验 → 安装 → 重启服务。 */
	startInstall(): UpdateStatus {
		if (this.installing) return this.getStatus();
		if (!this.canInstall()) throw new Error("当前不是安装版，无法自动更新");
		const latest = this.status.latestVersion;
		if (!latest || compareVersions(latest, this.status.currentVersion) <= 0) throw new Error("没有可安装的新版本");
		this.installing = true;
		this.patch({
			phase: "downloading",
			step: "准备下载…",
			progress: 0,
			error: null,
			startedAt: Date.now(),
			finishedAt: null,
		});
		void this.runInstall(latest);
		return this.getStatus();
	}

	private patch(next: Partial<UpdateStatus>): void {
		this.status = { ...this.status, ...next };
		this.opts.events.publish({ channel: "update", type: "status_changed" });
	}

	private async runInstall(version: string): Promise<void> {
		const workDir = path.join(this.opts.dataDir, "update");
		let succeeded = false;
		try {
			fs.mkdirSync(workDir, { recursive: true });
			const repo = repoSlug();
			const base = assetBaseUrl(repo);
			const names = releaseAssetNames();

			const downloaded = await this.downloadAsset(base, names, workDir);

			this.patch({ phase: "verifying", step: "正在校验安装包…", progress: null });
			const expected = await this.fetchChecksum(base, downloaded.name);
			const actual = sha256File(downloaded.path);
			if (actual !== expected) throw new Error(`安装包校验失败（期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);

			this.patch({ phase: "installing", step: "正在安装新版本…", progress: null });
			installBinary({
				archivePath: downloaded.path,
				archiveName: downloaded.name,
				binaryName: names.binary,
				expectedVersion: version,
				workDir,
			});

			this.patch({
				phase: "restarting",
				step: `已安装 v${version}，正在重启服务…`,
				progress: null,
				finishedAt: Date.now(),
			});
			succeeded = true;
			this.opts.restart.start();
		} catch (error) {
			this.patch({
				phase: "error",
				step: "更新失败",
				progress: null,
				error: describeError(error),
				finishedAt: Date.now(),
			});
		} finally {
			if (!succeeded) this.installing = false;
			this.cleanup(workDir);
		}
	}

	private cleanup(workDir: string): void {
		try {
			for (const entry of fs.readdirSync(workDir)) {
				if (entry.startsWith("download-")) fs.rmSync(path.join(workDir, entry), { force: true });
			}
		} catch {
			// 清理失败不影响结果
		}
	}

	/** 依次尝试归档与未压缩二进制（与 install.sh 的 fallback 行为一致）。 */
	private async downloadAsset(
		base: string,
		names: { archive: string; raw: string; binary: string },
		workDir: string,
	): Promise<{ name: string; path: string }> {
		let lastError: unknown = new Error("下载失败");
		for (const name of [names.archive, names.raw]) {
			const url = `${base}/${name}`;
			const dest = path.join(workDir, `download-${Date.now()}-${name}`);
			this.patch({ phase: "downloading", step: `正在下载 ${name}…`, progress: 0 });
			try {
				await this.download(url, dest);
				return { name, path: dest };
			} catch (error) {
				fs.rmSync(dest, { force: true });
				lastError = error;
				if (!(error instanceof HttpStatusError && error.status === 404)) throw error;
			}
		}
		throw lastError;
	}

	private async download(url: string, dest: string): Promise<void> {
		const res = await fetch(url, {
			headers: { "user-agent": userAgent() },
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
		if (!res.ok) throw new HttpStatusError(res.status, `下载失败（HTTP ${res.status}）`);
		if (!res.body) throw new Error("下载响应为空");
		const total = Number.parseInt(res.headers.get("content-length") ?? "", 10);
		let received = 0;
		let lastPublish = 0;
		const counter = new Transform({
			transform: (chunk: Buffer, _encoding, callback) => {
				received += chunk.length;
				const now = Date.now();
				if (Number.isFinite(total) && total > 0 && now - lastPublish > 500) {
					lastPublish = now;
					const ratio = Math.min(1, received / total);
					this.patch({ progress: ratio, step: `正在下载…${Math.floor(ratio * 100)}%` });
				}
				callback(null, chunk);
			},
		});
		await pipeline(Readable.fromWeb(res.body as never), counter, fs.createWriteStream(dest));
		this.patch({ progress: 1 });
	}

	private async fetchChecksum(base: string, assetName: string): Promise<string> {
		const res = await fetch(`${base}/SHA256SUMS`, {
			headers: { "user-agent": userAgent() },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`无法获取校验文件 SHA256SUMS（HTTP ${res.status}）`);
		const text = await res.text();
		for (const line of text.split(/\r?\n/)) {
			const matched = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
			if (matched?.[2]?.trim() === assetName) return matched[1]!.toLowerCase();
		}
		throw new Error(`SHA256SUMS 中没有 ${assetName} 的校验值`);
	}
}

class HttpStatusError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "HttpStatusError";
	}
}

function sha256File(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * 把下载好的安装包替换到当前可执行文件位置。
 * macOS 需要在替换前给临时文件重签（对正在运行的二进制做 codesign 会被内核 SIGKILL）。
 */
function installBinary(input: {
	archivePath: string;
	archiveName: string;
	binaryName: string;
	expectedVersion: string;
	workDir: string;
}): void {
	const { archivePath, archiveName, binaryName, expectedVersion, workDir } = input;
	const target = fs.realpathSync(process.execPath);
	if (!/^moor[^/\\]*$/i.test(path.basename(target))) {
		throw new Error(`当前可执行文件不是 moor 安装文件（${target}），已取消自动更新`);
	}
	const dir = path.dirname(target);
	const staged = path.join(dir, `.moor-update-${Date.now()}`);
	const smokeDataDir = path.join(workDir, `smoke-${Date.now()}`);
	try {
		const binary = extractFromArchive(archiveName, fs.readFileSync(archivePath), binaryName);
		fs.writeFileSync(staged, binary, { mode: 0o755 });
		fs.chmodSync(staged, 0o755);

		if (process.platform === "darwin") {
			// 新二进制必须重新签名，否则 macOS 会拒绝启动。
			const signed = spawnSync("codesign", ["--sign", "-", "--force", staged], { encoding: "utf8" });
			if (signed.status !== 0) throw new Error(`重新签名失败: ${(signed.stderr || signed.stdout || "").trim()}`);
			spawnSync("xattr", ["-dr", "com.apple.quarantine", staged], { encoding: "utf8" });
		}

		// 用隔离的数据目录自检，避免新版资源提前覆盖线上运行中的旧版。
		const smoke = spawnSync(staged, ["--version", "--data-dir", smokeDataDir], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, APP_DATA_DIR: smokeDataDir },
		});
		if (smoke.status !== 0) {
			throw new Error(`新版本自检失败: ${(smoke.stderr || smoke.stdout || `exit ${smoke.status}`).trim().slice(0, 300)}`);
		}
		const reported = normalizeVersion(smoke.stdout);
		if (reported !== normalizeVersion(expectedVersion)) {
			throw new Error(`新版本自检失败: 版本号为 ${reported || "(空)"}，与发布版本 ${expectedVersion} 不一致`);
		}

		if (process.platform === "win32") {
			// 运行中的 exe 不能覆盖，但可以先改名再放入新文件。
			const backup = `${target}.old`;
			fs.rmSync(backup, { force: true });
			fs.renameSync(target, backup);
			try {
				fs.renameSync(staged, target);
			} catch (error) {
				fs.renameSync(backup, target);
				throw error;
			}
		} else {
			// 同目录 rename 是原子替换，运行中的旧 inode 继续可用。
			fs.renameSync(staged, target);
		}
	} catch (error) {
		fs.rmSync(staged, { force: true });
		throw error;
	} finally {
		fs.rmSync(smokeDataDir, { recursive: true, force: true });
	}
}
