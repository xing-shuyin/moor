import { execFileSync } from "node:child_process";

/**
 * 拦截 bash 中自杀式重启 Moor 服务的写法：
 * 模型常误以为当前会话跑在别的服务里，去强杀“占用 80 端口的 Moor 进程”，
 * 结果把正在执行 bash 的宿主进程连同当前回合一起杀掉，导致工具结果永远写不回。
 */
export interface SelfKillCheck {
	readonly blocked: boolean;
	readonly reason?: string;
	readonly guidance?: string;
}

const KILL_CMD = /\b(Stop-Process|taskkill(?:\.exe)?|kill)\b/i;
const KEEL_HEALTH_POLL = /curl[^\n|;]*127\.0\.0\.1(?::\d+)?\/api\//i;
const OWN_PID_CACHE_TTL_MS = 10_000;

let cachedPids: { at: number; pids: number[] } | null = null;

/** 获取当前 Moor 服务进程及其父进程链 PID（排除 bash 自身短暂子进程，仅用于识别直接杀宿主）。 */
function currentHostPids(env: NodeJS.ProcessEnv): number[] {
	const now = Date.now();
	if (cachedPids && now - cachedPids.at < OWN_PID_CACHE_TTL_MS) return cachedPids.pids;
	const pids = new Set<number>([process.pid]);
	const ppid = process.ppid;
	if (ppid > 1) pids.add(ppid);
	// Windows 下沿 ParentProcessId 再往上追一层（node -> node 守护链）。
	if (process.platform === "win32") {
		try {
			const out = execFileSync(
				"powershell",
				[
					"-NoProfile",
					"-Command",
					`$p=${process.pid}; for($i=0;$i -lt 4 -and $p -gt 4;$i++){ $w=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue; if(-not $w){break}; Write-Output $w.ParentProcessId; $p=$w.ParentProcessId }`,
				],
				{ encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
			);
			for (const line of out.split(/\r?\n/)) {
				const n = Number(line.trim());
				if (Number.isInteger(n) && n > 4) pids.add(n);
			}
		} catch {
			// 查询失败不影响基础 process.pid 保护
		}
	}
	for (const key of ["MOOR_PID", "KEEL_PID", "SERVER_PID"]) {
		const n = Number(env[key]);
		if (Number.isInteger(n) && n > 4) pids.add(n);
	}
	const result = [...pids];
	cachedPids = { at: now, pids: result };
	return result;
}

export function checkBashSelfKill(command: string, env: NodeJS.ProcessEnv = process.env): SelfKillCheck {
	const cmd = command.trim();
	if (!cmd || !KILL_CMD.test(cmd)) return { blocked: false };

	// 1) 显式强杀 Moor 服务进程名
	if (/\b(Stop-Process|taskkill(?:\.exe)?)\b[^\n;]*(?:-Name|-IM|\/IM|--name|(?<!-)\bName\s+)[^\n;]*keel/i.test(cmd)) {
		return blocked("按名称强杀 Moor 相关进程可能直接终止当前正在执行该命令的 Moor 服务自身。");
	}

	// 2) 通过端口监听查询找 PID 再杀（典型的“重启 80 端口 Moor”写法）
	if (/Get-NetTCPConnection|netstat\s+-ano|lsof\s+-i|-LocalPort/i.test(cmd) && /Stop-Process|taskkill|\bkill\b/i.test(cmd)) {
		const portMatch = cmd.match(/-LocalPort\s+(\d+)|:(\d{2,5})\s/i);
		const port = portMatch ? Number(portMatch[1] ?? portMatch[2]) : null;
		const selfPorts = [Number(env.APP_PORT), Number(env.MOOR_PORT), Number(env.KEEL_PORT), Number(env.PORT)].filter((n) => Number.isInteger(n) && n > 0);
		if (port === null || port === 80 || selfPorts.includes(port)) {
			return blocked(
				`检测到通过端口（${port === null ? "未限定" : String(port)}）查找 PID 并强杀进程的命令，极可能杀掉当前 Moor 服务自身（bash 工具宿主），导致该工具调用永不返回。`,
			);
		}
	}

	// 3) 杀进程后轮询本机 Moor HTTP 接口等待恢复，且语义涉及重启/生效 —— 就是在重启当前服务
	if (KEEL_HEALTH_POLL.test(cmd) && /(重启|restart|让.*生效|守护|拉起|back up|after \$\{)/i.test(cmd)) {
		return blocked("检测到“强杀本机 Moor 进程 + 轮询 /api 等待重启”的命令，这杀掉的正是当前正在执行 bash 的 Moor 服务本身。");
	}

	// 4) 命令里硬编码的 PID 命中当前 Moor 进程链
	const hostPids = currentHostPids(env);
	const killPidMatch = cmd.match(/(?:-Id|\/PID|\/pid|\bkill\s+(?:-9\s+)?)\s*\$?([0-9]{2,7})/i);
	if (killPidMatch) {
		const target = Number(killPidMatch[1]);
		if (hostPids.includes(target)) {
			return blocked(`目标 PID ${target} 就是当前 Moor 服务（或它的父守护进程）自身，强杀会直接中断当前会话且工具结果无法保存。`);
		}
	}

	return { blocked: false };
}

function blocked(reason: string): SelfKillCheck {
	return {
		blocked: true,
		reason,
		guidance:
			"如需让修改后的 Moor 代码或插件生效，请改用官方重启接口（它会构建并由独立脚本安全重启、保留日志）：curl -s -X POST http://127.0.0.1/api/system/restart 。注意该接口同样会重启当前服务，调用后当前回合可能中断，请先确保代码已落盘并提前告知用户。若只是想验证插件或前端修改，优先使用热加载（如 manage_plugin）而无需重启。",
	};
}
