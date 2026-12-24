import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { describeError } from "../../infra/errors.js";

/** Locate the magpie CLI binary. Prefers an explicit override, then platform install locations, then PATH. */
export function locateMagpieBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
	const override = env.MAGPIE_BIN?.trim();
	if (override && isFile(override)) return override;

	const home = env.USERPROFILE || env.HOME || homedir();
	const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
	const candidates: string[] = [];

	if (platform === "win32") {
		candidates.push(
			join(localAppData, "Programs", "magpie", "magpie.exe"),
			join(localAppData, "Programs", "magpie", "magpie.cmd"),
			join(localAppData, "magpie", "magpie.exe"),
			join(home, ".local", "bin", "magpie.exe"),
		);
	} else {
		candidates.push(
			join(home, ".local", "bin", "magpie"),
			join(home, ".config", "magpie", "bin", "magpie"),
			"/opt/homebrew/bin/magpie",
			"/usr/local/bin/magpie",
			"/usr/bin/magpie",
		);
	}

	const pathVar = env.PATH || env.Path || "";
	const names = platform === "win32" ? ["magpie.exe", "magpie.cmd", "magpie.com", "magpie"] : ["magpie"];
	for (const dir of pathVar.split(delimiter)) {
		if (!dir) continue;
		for (const name of names) candidates.push(join(dir, name));
	}

	for (const candidate of candidates) {
		if (isFile(candidate)) return candidate;
	}
	return null;
}

function isFile(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isFile();
	} catch {
		return false;
	}
}

export interface MagpieRunOptions {
	input?: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

export interface MagpieRunResult {
	stdout: string;
	stderr: string;
	code: number;
}

/** Run the magpie CLI once, capturing output. Never throws for a non-zero exit code. */
export function runMagpie(binary: string, args: readonly string[], options: MagpieRunOptions = {}): Promise<MagpieRunResult> {
	const timeoutMs = options.timeoutMs ?? 30_000;
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(binary, [...args], {
				env: options.env ?? process.env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			resolve({ stdout: "", stderr: describeError(error), code: -1 });
			return;
		}
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ stdout, stderr, code });
		};
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {}
			stderr += `\n[magpie] timed out after ${timeoutMs}ms`;
			finish(-1);
		}, timeoutMs);

		child.stdout?.on("data", (buf: Buffer) => {
			stdout += buf.toString("utf8");
		});
		child.stderr?.on("data", (buf: Buffer) => {
			stderr += buf.toString("utf8");
		});
		child.on("error", (err) => {
			stderr += err.message;
			finish(-1);
		});
		child.on("close", (code) => finish(typeof code === "number" ? code : -1));
		if (options.input !== undefined) {
			child.stdin?.end(options.input);
		} else {
			child.stdin?.end();
		}
	});
}
