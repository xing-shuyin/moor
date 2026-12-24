import { spawn } from "node:child_process";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { locateMagpieBinary } from "./cli.js";

export const MAGPIE_INSTALL_SCRIPT = "https://usemagpie.ai/install.sh";
export const MAGPIE_INSTALL_COMMAND = `curl -fsSL ${MAGPIE_INSTALL_SCRIPT} | sh`;

export interface InstallOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	arch?: string;
	timeoutMs?: number;
	onLog?: (line: string) => void;
}

function findSh(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
	if (platform !== "win32") return "/bin/sh";
	const candidates = [
		"C:\\Program Files\\Git\\bin\\sh.exe",
		"C:\\Program Files\\Git\\usr\\bin\\sh.exe",
		join(env.ProgramFiles || "C:\\Program Files", "Git", "bin", "sh.exe"),
	];
	for (const c of candidates) if (existsSync(c)) return c;
	return null;
}

function spawnCapture(file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; shell?: boolean }) {
	return new Promise<{ code: number; output: string }>((resolve) => {
		let output = "";
		let settled = false;
		const child = spawn(file, args, {
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			shell: options.shell ?? false,
		});
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code, output });
		};
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {}
			output += "\n[install] timed out";
			finish(-1);
		}, options.timeoutMs);
		child.stdout?.on("data", (b: Buffer) => (output += b.toString("utf8")));
		child.stderr?.on("data", (b: Buffer) => (output += b.toString("utf8")));
		child.on("error", (err) => {
			output += `\n${err.message}`;
			finish(-1);
		});
		child.on("close", (code) => finish(typeof code === "number" ? code : -1));
	});
}

async function downloadFile(url: string, target: string, timeoutMs: number): Promise<void> {
	const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok || !res.body) throw new Error(`download failed (${res.status}) for ${url}`);
	const tmp = `${target}.download`;
	await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmp));
	const info = await stat(tmp);
	if (info.size < 1024 * 1024) {
		await rm(tmp, { force: true });
		throw new Error(`downloaded file is unexpectedly small (${info.size} bytes)`);
	}
	await rm(target, { force: true }).catch(() => {});
	await rename(tmp, target);
}

/**
 * Install magpie automatically.
 * - POSIX: `curl -fsSL https://usemagpie.ai/install.sh | sh` (the official installer).
 * - Windows: the official installer is POSIX-only, so we still try it through Git's sh when present,
 *   then fall back to the official terminal build `magpie-cli-windows-<arch>.exe` from GitHub releases.
 */
export async function installMagpie(options: InstallOptions = {}): Promise<string> {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const timeoutMs = options.timeoutMs ?? 240_000;
	const log = options.onLog ?? (() => {});

	const existing = locateMagpieBinary(env, platform);
	if (existing) return existing;

	if (platform === "win32") {
		const sh = findSh(env, platform);
		if (sh) {
			log(`trying installer: ${MAGPIE_INSTALL_COMMAND} (via ${sh})`);
			const res = await spawnCapture(sh, ["-c", MAGPIE_INSTALL_COMMAND], { env, timeoutMs: Math.min(timeoutMs, 90_000) });
			log(res.output.trim());
			const afterScript = locateMagpieBinary(env, platform);
			if (afterScript) return afterScript;
		}
		const fileArch = arch === "arm64" ? "arm64" : "amd64";
		const url = `https://github.com/yetone/magpie-releases/releases/latest/download/magpie-cli-windows-${fileArch}.exe`;
		const home = env.USERPROFILE || homedir();
		const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
		const dir = join(localAppData, "Programs", "magpie");
		await mkdir(dir, { recursive: true });
		const target = join(dir, "magpie.exe");
		log(`downloading terminal build: ${url}`);
		await downloadFile(url, target, timeoutMs);
		const installed = locateMagpieBinary(env, platform) ?? (existsSync(target) ? target : null);
		if (!installed) throw new Error("magpie was downloaded but could not be located");
		return installed;
	}

	log(`installing with: ${MAGPIE_INSTALL_COMMAND}`);
	const res = await spawnCapture("/bin/sh", ["-c", MAGPIE_INSTALL_COMMAND], { env, timeoutMs });
	log(res.output.trim());
	const installed = locateMagpieBinary(env, platform);
	if (installed) {
		await chmod(installed, 0o755).catch(() => {});
		return installed;
	}
	throw new Error(`magpie installer exited with code ${res.code}. ${res.output.trim().slice(-500)}`);
}
