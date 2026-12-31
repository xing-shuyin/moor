import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { validateManifest } from "./manifest.js";
import { readArchiveEntries } from "./archive-codec.js";

export interface ArchiveInstallResult {
	sourceDir: string;
	cleanup: () => Promise<void>;
}

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50MB 下载上限

/**
 * 把用户提供的插件来源解析为包含 manifest.json 的目录，支持：
 * 1. 本地目录（原样返回，不 cleanup）
 * 2. 本地 .zip / .tar.gz / .tgz / .tar 文件
 * 3. HTTP(S) 链接：
 *    - 直接压缩包链接（.zip / .tar.gz / .tgz / GitHub archive / release asset）
 *    - GitHub 仓库地址（https://github.com/<owner>/<repo>[/tree/<branch>/<subpath>]）自动推导 archive zip
 * 解压完全由纯 Node `archive-codec` 完成（零外部 tar 依赖，Windows/macOS/Linux/安装版 SEA 行为一致）。
 */
export async function resolveInstallSource(source: string): Promise<ArchiveInstallResult> {
	const trimmed = source.trim();
	if (!trimmed) throw new Error("source is required");

	if (/^https?:\/\//i.test(trimmed)) {
		return downloadAndExtract(trimmed);
	}

	const abs = resolve(trimmed);
	const st = await stat(abs).catch(() => null);
	if (!st) throw new Error(`Install source not found: ${abs}`);
	if (st.isDirectory()) return { sourceDir: abs, cleanup: async () => {} };
	if (st.isFile()) return extractArchiveBuffer(await readFile(abs), abs);

	throw new Error(`Unsupported install source: ${abs}`);
}

async function downloadAndExtract(urlStr: string): Promise<ArchiveInstallResult> {
	const candidates = candidateUrls(urlStr);
	let lastErr: unknown = null;
	for (const u of candidates) {
		try {
			const res = await fetch(u, {
				redirect: "follow",
				headers: { "User-Agent": "moor-plugin-installer", Accept: "*/*" },
				signal: AbortSignal.timeout(30_000),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${u}`);
			const lenHeader = Number(res.headers.get("content-length") ?? "0");
			if (lenHeader > MAX_DOWNLOAD_BYTES) throw new Error(`Download exceeds 50MB limit (${lenHeader} bytes)`);
			const buf = Buffer.from(await res.arrayBuffer());
			if (buf.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("Download exceeds 50MB limit");
			const ctype = (res.headers.get("content-type") || "").toLowerCase();
			if (ctype.includes("application/json") && (buf[0] === 0x7b || buf[0] === 0x5b)) {
				throw new Error("Expected plugin archive but got a JSON response");
			}
			return await extractArchiveBuffer(buf, u);
		} catch (err) {
			lastErr = err;
		}
	}
	throw new Error(`Failed to download plugin from ${urlStr}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

/** 支持 github.com/<owner>/<repo>[/tree/<branch>/<subdir>]、releases/latest 与 codeload 链接。 */
export function candidateUrls(raw: string): string[] {
	const u = new URL(raw);
	if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return [raw];
	const parts = u.pathname.split("/").filter(Boolean);
	if (parts.length < 2) return [raw];
	const owner = parts[0]!;
	const repo = parts[1]!.replace(/\.git$/, "");
	if (parts[2] === "releases" && parts[3] === "latest") {
		return [
			raw,
			`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`,
			`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`,
		];
	}
	if (parts[2] === "tree" && parts[3]) {
		const branch = parts[3]!;
		return [`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encodeURIComponent(branch)}`];
	}
	if (parts[2] === "releases" && parts[3] === "download") return [raw];
	return [
		`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`,
		`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`,
		raw.replace(/\/+$/, "") + "/archive/HEAD.zip",
	];
}

async function extractArchiveBuffer(buf: Buffer, sourceLabel: string): Promise<ArchiveInstallResult> {
	const rootDir = await mkdtemp(join(tmpdir(), "app-plugin-extract-"));
	try {
		const entries = readArchiveEntries(buf);
		if (entries.length === 0) throw new Error("Archive is empty");

		// 安全解压：校验 realpath 不逃逸 rootDir（即使目录大小写/规范化差异也安全）
		const rootReal = await realpath(rootDir);
		for (const entry of entries) {
			const target = resolve(rootReal, entry.name);
			const rel = relative(rootReal, target);
			if (rel.startsWith("..") || isAbsolute(rel)) {
				throw new Error(`Unsafe archive path escapes destination: ${entry.name}`);
			}
			if (entry.isDir) {
				await mkdir(target, { recursive: true });
			} else {
				await mkdir(dirname(target), { recursive: true });
				await writeFile(target, entry.data);
			}
		}
		const sourceDir = await findPluginRoot(rootReal, sourceLabel);
		return {
			sourceDir,
			cleanup: () => rm(rootDir, { recursive: true, force: true }).catch(() => {}),
		};
	} catch (err) {
		await rm(rootDir, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
}

/** 在解压目录中定位唯一的插件根（含合法 manifest.json）；支持 GitHub 顶层 wrapper 目录、子目录、压缩包直接平铺。 */
export async function findPluginRoot(extractDir: string, sourceLabel: string): Promise<string> {
	const found: string[] = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > 5) return;
		const entries = await readdir(dir, { withFileTypes: true });
		for (const e of entries) {
			if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "__MACOSX") continue;
			const full = join(dir, e.name);
			if (e.isDirectory()) await walk(full, depth + 1);
			else if (e.name === "manifest.json" && e.isFile()) {
				try {
					const raw = JSON.parse(await readFile(full, "utf8")) as { id?: string };
					if (raw && typeof raw.id === "string" && raw.id) found.push(dir);
				} catch {
					// 非插件 manifest，忽略
				}
			}
		}
	};
	await walk(extractDir, 0);
	if (found.length === 0) {
		throw new Error(`Archive from ${sourceLabel} does not contain a plugin manifest.json`);
	}
	if (found.length > 1) {
		const rootReal = await realpath(extractDir);
		const shallow = found.filter((d) => relative(rootReal, d).split(/[\\/]/).length <= 1);
		if (shallow.length === 1) return shallow[0]!;
		throw new Error(
			`Archive contains multiple plugin manifests (${found.map((d) => relative(extractDir, d)).join(", ")}). Provide a URL pointing to a single plugin directory or archive.`,
		);
	}
	return found[0]!;
}

/** 安装前校验 manifest schema 与 id（GitHub 解压出的 wrapper 目录名由安装器改名，不强制等于 wrapper 名）。 */
export async function validateExtractedPlugin(sourceDir: string): Promise<{ id: string; name: string }> {
	const raw = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));
	const validated = validateManifest(raw, String(raw?.id ?? ""));
	return { id: validated.id, name: validated.name };
}
