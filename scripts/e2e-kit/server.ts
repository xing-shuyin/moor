/**
 * 隔离服务端启动器：两种模式
 * - process：spawn `apps/server/src/main.ts`（真实 CLI 路径，随机端口 + 临时 --data-dir + --web-dist）
 * - inprocess：进程内 `startApp` + 假模型网关（可注入剧本模型，零子进程开销，端口 0 无 TOCTOU）
 *
 * 两者都保证：不碰默认 `data/`、可被 `stop()` 完整回收、保留服务端日志供失败现场包使用。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { startApp, type AppHandle } from "../../apps/server/src/start-app.js";
import { startFakeGateway, type FakeGateway, type FakeGatewayOptions, type ReplySource } from "../../apps/server/testkit/fake-gateway.js";
import { FakeMagpieService } from "../../apps/server/testkit/fake-magpie.js";
import { freePort, REPO_ROOT, sleep, waitForHttp } from "./net.js";

export type ServerMode = "process" | "inprocess";

export interface E2EServerScript {
	reply: ReplySource;
	match?: RegExp;
	before?: Promise<unknown>;
	repeat?: boolean;
}

export interface E2EServerOptions {
	mode?: ServerMode;
	/** 必填：隔离数据目录（由 harness 或脚本自己创建） */
	dataDir: string;
	/** 构建产物目录，默认 apps/web/dist */
	webDist?: string;
	/** 拷进 <dataDir>/plugins 的示例插件目录（绝对路径） */
	plugins?: string[];
	/** 默认工作区目录（不传则用服务端默认值；传了可避免继承宿主 APP_WORKSPACE） */
	workspace?: string;
	/** 启动前种子钩子（如直接写 SQLite） */
	prepare?: (dataDir: string) => Promise<void> | void;
	env?: Record<string, string>;
	host?: string;
	port?: number;
	/** 健康检查路径（默认 /api/health） */
	healthPath?: string;
	healthTimeoutMs?: number;
	/** inprocess 模式的假网关配置 */
	gateway?: FakeGatewayOptions;
	/** inprocess 模式的剧本模型响应 */
	scripts?: E2EServerScript[];
	/** 把服务端输出实时转发到当前进程 stdout/stderr */
	echo?: boolean;
}

export interface E2EServer {
	readonly baseUrl: string;
	readonly dataDir: string;
	readonly mode: ServerMode;
	readonly fake?: FakeGateway;
	readonly app?: AppHandle;
	api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T>;
	log(): string;
	stop(): Promise<void>;
}

function isWin(): boolean {
	return process.platform === "win32";
}

/** 宿主环境里的 APP_ / KEEL_ 配置会破坏测试隔离（例如 APP_PLUGINS_DIR 指向真实 data/plugins），一律剔除。 */
const ISOLATED_ENV_PATTERN = /^(?:APP|KEEL)_(?:NAME|PORT|HOST|DATA_DIR|PLUGINS_DIR|WEB_DIST|WORKSPACE)$/i;

/**
 * 把 process 模式下的子进程 env 中剔除 APP_PLUGINS_DIR / APP_DATA_DIR 等宿主覆盖变量后，
 * 还要保证 spawn 不继承宿主残留的 `--data-dir` 参数之外的路径：
 * 注意 `main.ts` 的 `loadConfig` 优先级是 CLI flag > APP_<name>，因此显式传 CLI flag 最稳妥。
 */

function isolatedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (ISOLATED_ENV_PATTERN.test(key)) continue;
		env[key] = value;
	}
	return { ...env, ...(extra ?? {}) };
}

export async function startE2EServer(options: E2EServerOptions): Promise<E2EServer> {
	const mode = options.mode ?? "process";
	const host = options.host ?? "127.0.0.1";
	const webDist = options.webDist ?? join(REPO_ROOT, "apps/web/dist");
	const dataDir = options.dataDir;
	await mkdir(dataDir, { recursive: true });

	if (options.plugins?.length) {
		await mkdir(join(dataDir, "plugins"), { recursive: true });
		for (const source of options.plugins) await cp(source, join(dataDir, "plugins", basename(source)), { recursive: true });
	}
	if (options.prepare) await options.prepare(dataDir);

	let log = "";
	const appendLog = (chunk: string, stream: "out" | "err"): void => {
		log += chunk;
		if (options.echo) (stream === "err" ? process.stderr : process.stdout).write(chunk);
	};

	const makeApi = (baseUrl: string) => async <T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> => {
		const { json, ...rest } = init ?? {};
		const headers = { "content-type": "application/json", ...(rest.headers as Record<string, string> | undefined) };
		const res = await fetch(`${baseUrl}${path}`, {
			...rest,
			headers,
			body: json !== undefined ? JSON.stringify(json) : rest.body,
		});
		if (!res.ok) throw new Error(`${rest.method ?? "GET"} ${path} failed (${res.status}): ${await res.text()}`);
		if (res.status === 204) return undefined as T;
		const text = await res.text();
		return (text ? JSON.parse(text) : undefined) as T;
	};

	if (mode === "inprocess") {
		const fake = await startFakeGateway(options.gateway ?? {});
		for (const script of options.scripts ?? []) {
			fake.enqueue(script.reply, { match: script.match, before: script.before, repeat: script.repeat });
		}
		const app = await startApp({
			port: options.port ?? 0,
			host,
			dataDir,
			config: {
				webDist,
				pluginsDir: join(dataDir, "plugins"),
				...(options.workspace ? { defaultWorkspace: options.workspace } : {}),
			},
			magpie: new FakeMagpieService(fake),
			autostartExternal: false,
			acquireLock: false,
		});
		const baseUrl = app.baseUrl;
		await waitForHttp(`${baseUrl}${options.healthPath ?? "/api/health"}`, { timeoutMs: options.healthTimeoutMs ?? 20_000, label: "in-process server health" });
		return {
			baseUrl,
			dataDir,
			mode,
			fake,
			app,
			api: makeApi(baseUrl),
			log: () => log,
			async stop() {
				try {
					await app.close();
				} finally {
					await fake.close();
				}
			},
		};
	}

	const port = options.port ?? (await freePort(host));
	const baseUrl = `http://${host}:${port}`;
	const proc: ChildProcess = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			join(REPO_ROOT, "apps/server/src/main.ts"),
			"--port",
			String(port),
			"--host",
			host,
			"--data-dir",
			dataDir,
			"--plugins-dir",
			join(dataDir, "plugins"),
			"--web-dist",
			webDist,
			...(options.workspace ? ["--workspace", options.workspace] : []),
		],
		{
			cwd: REPO_ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			env: isolatedEnv(options.env),
		},
	);
	proc.stdout?.on("data", (chunk) => appendLog(String(chunk), "out"));
	proc.stderr?.on("data", (chunk) => appendLog(String(chunk), "err"));

	try {
		await waitForHttp(`${baseUrl}${options.healthPath ?? "/api/health"}`, { timeoutMs: options.healthTimeoutMs ?? 30_000, label: "server health" });
	} catch (error) {
		throw new Error(`${(error as Error).message}\n--- server log ---\n${log}`);
	}

	return {
		baseUrl,
		dataDir,
		mode,
		api: makeApi(baseUrl),
		log: () => log,
		async stop() {
			if (!proc.pid) return;
			try {
				if (isWin()) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
				else proc.kill("SIGKILL");
			} catch {}
			await sleep(400);
		},
	};
}
