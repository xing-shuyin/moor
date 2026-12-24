#!/usr/bin/env node
/**
 * Standalone restart helper for the global Keel service.
 *
 * Spawned detached by the running server AFTER compilation succeeds. Runs outside the
 * server's process tree so ending the scheduled task does not kill this script mid-restart.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logDir = path.join(root, "data", "logs");
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, "restart.log");

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
	const idx = args.indexOf(name);
	return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const taskName = argValue("--task", "KeelServer");
const port = Number(argValue("--port", process.env.PORT || "80"));
const host = process.env.HOST || "127.0.0.1";
const delayMs = Number(argValue("--delay", "1500"));

function log(message) {
	const line = `[${new Date().toISOString()}] ${message}\n`;
	try {
		fs.appendFileSync(logFile, line, "utf8");
	} catch {}
	process.stdout.write(line);
}

async function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function healthPid() {
	try {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 2000);
		const res = await fetch(`http://${host}:${port}/api/health`, { signal: ctrl.signal });
		clearTimeout(timer);
		if (!res.ok) return null;
		const body = await res.json();
		return typeof body.pid === "number" ? body.pid : -1;
	} catch {
		return null;
	}
}

function psJson(script) {
	return run("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, timeout: 15000 });
}

async function findKeelPids() {
	const script = [
		`Get-CimInstance Win32_Process -Filter "Name='node.exe'"`,
		`| Where-Object { $_.CommandLine -and ($_.CommandLine -like '*keel-service.mjs*' -or $_.CommandLine -like '*apps/server/src/main.ts*') -and $_.ProcessId -ne ${process.pid} }`,
		// Kill the supervisor before its descendants so it cannot respawn the server.
		`| Sort-Object @{ Expression = { if ($_.CommandLine -like '*keel-service.mjs*') { 0 } else { 1 } } }`,
		`| Select-Object -ExpandProperty ProcessId | ConvertTo-Json -Compress`,
	].join(" ");
	try {
		const { stdout } = await psJson(script);
		const trimmed = String(stdout).trim();
		if (!trimmed) return [];
		const parsed = JSON.parse(trimmed);
		return (Array.isArray(parsed) ? parsed : [parsed]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
	} catch (err) {
		log(`find pids warning: ${err instanceof Error ? err.message : String(err)}`);
		return [];
	}
}

// IMPORTANT: never use `taskkill /T` here. This helper is a child of the running server
// (spawned with detached:true, which on Windows only detaches the console, not the parent
// chain), so killing the supervisor/server tree with /T would kill the helper itself and
// leave the service down. Kill single PIDs instead: the supervisor first (so it cannot
// respawn the server), then the launcher and server processes.
async function killPid(pid) {
	try {
		await run("taskkill.exe", ["/PID", String(pid), "/F"], { windowsHide: true, timeout: 10000 });
		log(`taskkill pid=${pid}`);
	} catch (err) {
		log(`taskkill pid=${pid} warning: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function main() {
	log(`restart started (task=${taskName}, port=${port})`);
	if (delayMs > 0) await sleep(delayMs);

	const oldPid = await healthPid();
	log(`current health pid=${oldPid}`);

	if (process.platform === "win32") {
		// Stop the current service processes one PID at a time (see killPid comment).
		for (const pid of await findKeelPids()) {
			await killPid(pid);
		}
		await sleep(1000);
		for (const pid of await findKeelPids()) {
			await killPid(pid);
		}
		await sleep(500);

		// Make sure Task Scheduler sees the old instance as finished before /Run.
		try {
			await run("schtasks.exe", ["/End", "/TN", taskName], { windowsHide: true, timeout: 10000 });
			log(`schtasks /End ${taskName}`);
		} catch (err) {
			log(`schtasks /End warning: ${err instanceof Error ? err.message : String(err)}`);
		}
	} else {
		for (const pid of await findKeelPids()) await killPid(pid);
	}

	// Wait until a DIFFERENT pid answers /api/health (up to 60s).
	// Re-issue schtasks /Run every 10s in case IgnoreNew swallowed an early start attempt.
	const deadline = Date.now() + 60_000;
	let lastRunAt = 0;
	while (Date.now() < deadline) {
		if (process.platform === "win32" && Date.now() - lastRunAt >= 10_000) {
			lastRunAt = Date.now();
			try {
				await run("schtasks.exe", ["/Run", "/TN", taskName], { windowsHide: true, timeout: 10000 });
				log(`schtasks /Run ${taskName}`);
			} catch (err) {
				log(`schtasks /Run warning: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await sleep(1500);
		const pid = await healthPid();
		if (pid !== null && pid !== oldPid) {
			log(`service is back online, new pid=${pid}`);
			return;
		}
	}
	throw new Error("服务在 60 秒内未恢复响应，请检查 data/logs/service.log");
}

main().catch((err) => {
	log(`restart FAILED: ${err instanceof Error ? err.stack || err.message : String(err)}`);
	process.exit(1);
});
