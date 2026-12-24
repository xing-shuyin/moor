// Hidden, user-level supervisor for the local Keel server.
// Started by scripts\keel-service.vbs through Windows Task Scheduler at logon.
// - Runs the server on http://127.0.0.1:80 with APP_NAME=keel (same data as before).
// - Restarts the server if it exits unexpectedly.
// - Stops the server tree when the parent launcher exits (e.g. scheduled task stopped).
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const port = 80;
const host = "127.0.0.1";
const dataDir = join(root, "data");
const logDir = join(dataDir, "logs");
const serviceLog = join(logDir, "service.log");
const serverLog = join(logDir, "server.log");
mkdirSync(logDir, { recursive: true });

const tsxCli = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const serverEntry = join(root, "apps", "server", "src", "main.ts");
const webDist = join(root, "apps", "web", "dist");
const env = {
	...process.env,
	APP_NAME: "keel",
	APP_PORT: String(port),
	APP_HOST: host,
	APP_DATA_DIR: dataDir,
	APP_WORKSPACE: root,
	APP_WEB_DIST: webDist,
};
const serverArgs = [
	tsxCli,
	serverEntry,
	"--port",
	String(port),
	"--host",
	host,
	"--data-dir",
	dataDir,
	"--workspace",
	root,
	"--web-dist",
	webDist,
];

const parentPid = process.ppid;
let child = null;
let stopping = false;

function log(line) {
	try {
		appendFileSync(serviceLog, `[${new Date().toISOString()}] ${line}\n`);
	} catch {
		// ignore logging failures
	}
}

function logServer(chunk) {
	try {
		appendFileSync(serverLog, chunk);
	} catch {
		// ignore logging failures
	}
}

function parentAlive() {
	if (!parentPid || parentPid <= 0) return false;
	try {
		process.kill(parentPid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function killChildTree() {
	if (!child || child.exitCode !== null || !child.pid) return;
	try {
		spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	} catch {
		try {
			child.kill();
		} catch {
			// ignore
		}
	}
}

function sleep(ms) {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

// The scheduled-task root process is wscript.exe (our parent). If the task is stopped, wscript.exe is
// terminated; tear down the server tree instead of leaving an orphan holding port 80 / the DB lock.
const parentWatch = setInterval(() => {
	if (!stopping && !parentAlive()) {
		stopping = true;
		log(`parent launcher (pid ${parentPid}) exited; stopping server`);
		killChildTree();
	}
}, 1000);
parentWatch.unref();

while (!stopping) {
	log(`starting keel server on http://${host}:${port} (supervisor pid ${process.pid}, node ${process.execPath})`);
	child = spawn(process.execPath, serverArgs, {
		cwd: root,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdout?.on("data", logServer);
	child.stderr?.on("data", logServer);
	const result = await new Promise((resolveExit) => {
		child.once("exit", (code, signal) => resolveExit({ code, signal }));
		child.once("error", (error) => resolveExit({ code: null, signal: null, error }));
	});
	if (stopping) break;
	log(`keel server exited (code=${result.code}, signal=${result.signal}); restarting in 5s`);
	await sleep(5000);
	if (!parentAlive()) stopping = true;
}
clearInterval(parentWatch);
killChildTree();
process.exit(0);
