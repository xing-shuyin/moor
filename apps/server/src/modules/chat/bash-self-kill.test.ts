import { describe, expect, it } from "vitest";
import { checkBashSelfKill } from "./bash-self-kill.js";
import { BashAbortRegistry } from "./bash-abort.js";
import type { ExecutionBackend } from "@app/engine";

describe("checkBashSelfKill", () => {
	it("拦截按监听端口强杀服务进程", () => {
		const cmd =
			"powershell -NoProfile -Command \"$p=(Get-NetTCPConnection -LocalPort 80 -State Listen).OwningProcess; Stop-Process -Id $p -Force\"";
		expect(checkBashSelfKill(cmd).blocked).toBe(true);
	});

	it("拦截 CIM 查找端口/Keel 进程并强杀，但不误伤普通指定 PID 或普通子进程", () => {
		expect(
			checkBashSelfKill("Stop-Process -Id (Get-NetTCPConnection -LocalPort 80).OwningProcess -Force").blocked,
		).toBe(true);
		expect(checkBashSelfKill("taskkill /IM keel-server.exe /F").blocked).toBe(true);
		expect(checkBashSelfKill("Stop-Process -Id 17432 -Force").blocked).toBe(false);
		expect(checkBashSelfKill("kill 12345").blocked).toBe(false);
		expect(checkBashSelfKill("Get-NetTCPConnection -LocalPort 8080 -State Listen").blocked).toBe(false);
	});

	it("拦截真实事故中的“硬编码 PID 强杀 + curl 轮询 80 端口等待恢复”命令", () => {
		const real = [
			'powershell -Command "Stop-Process -Id 17432 -Force -ErrorAction SilentlyContinue; Stop-Process -Id 18956 -Force -ErrorAction SilentlyContinue" 2>&1',
			"for i in $(seq 1 30); do",
			'  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1/api/plugins 2>/dev/null || true)',
			'  if [ "$code" = "200" ]; then echo "Keel server back up after ${i}s"; break; fi',
			"  sleep 1",
			"done",
		].join("\n");
		expect(checkBashSelfKill(real).blocked).toBe(true);
		expect(checkBashSelfKill(`Stop-Process -Id ${process.pid} -Force`).blocked).toBe(true);
	});

	it("包装 backend.exec 时不执行被拦截命令且返回指引", async () => {
		let called = false;
		const fake: ExecutionBackend = {
			kind: "local",
			cwd: process.cwd(),
			readFile: async () => "",
			writeFile: async () => {},
			listDir: async () => [],
			exec: async () => {
				called = true;
				return { exitCode: 0, stdout: "ran", stderr: "", timedOut: false, aborted: false };
			},
		};
		const wrapped = new BashAbortRegistry().wrap("conv_1", fake);
		const res = await wrapped.exec("Stop-Process -Id (Get-NetTCPConnection -LocalPort 80).OwningProcess -Force", {
			callId: "c1",
		});
		expect(called).toBe(false);
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("/api/system/restart");
	});
});
