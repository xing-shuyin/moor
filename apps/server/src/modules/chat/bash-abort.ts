import type { ExecOptions, ExecResult, ExecutionBackend } from "@app/engine";
import { checkBashSelfKill } from "./bash-self-kill.js";

/**
 * 人工终止单个 bash 命令时透传给 AI 的提示：明确告诉模型这是用户主动点击关闭，
 * 不是命令自身故障，也不要因此重跑原命令（除非用户另有指示）。
 */
export const MANUAL_BASH_ABORT_NOTE =
	"[aborted] 该 bash 任务是由用户（人类）主动点击「关闭」按钮人工终止的，并非命令自身出错或异常退出。请不要将其当作工具故障排查，也不要自动重试原命令；如需继续，请先询问用户下一步怎么做。";

interface ActiveBash {
	readonly controller: AbortController;
	readonly command: string;
}

/**
 * 管理主对话回合内正在执行的 bash 进程：按 callId 维度做局部取消，
 * 不影响外层 turn 的 AbortSignal（关闭后回合继续，由模型处理该工具结果）。
 */
export class BashAbortRegistry {
	private readonly active = new Map<string, Map<string, ActiveBash>>();

	/** 包装会话的 ExecutionBackend，拦截带 callId 的 exec 并支持单命令取消。 */
	wrap(conversationId: string, backend: ExecutionBackend): ExecutionBackend {
		if (backend.kind !== "local") return backend;
		const self = this;
		return {
			kind: backend.kind,
			cwd: backend.cwd,
			readFile: (p) => backend.readFile(p),
			writeFile: (p, content) => backend.writeFile(p, content),
			listDir: (p) => backend.listDir(p),
			async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
				const check = checkBashSelfKill(command);
				if (check.blocked) {
					return {
						exitCode: 1,
						stdout: "",
						stderr: `${check.reason}\n${check.guidance}`,
						timedOut: false,
						aborted: false,
					};
				}
				const callId = opts?.callId;
				if (!callId || opts?.signal?.aborted) return backend.exec(command, opts);

				const controller = new AbortController();
				const signal = opts.signal
					? AbortSignal.any([opts.signal, controller.signal])
					: controller.signal;
				let perConv = self.active.get(conversationId);
				if (!perConv) {
					perConv = new Map();
					self.active.set(conversationId, perConv);
				}
				const bucket = perConv;
				bucket.set(callId, { controller, command });
				try {
					const res = await backend.exec(command, { ...opts, signal });
					// 外层整轮 abort 优先按普通中止返回；只有本按钮主动触发的局部中止才带人工提示。
					if (controller.signal.aborted && !opts.signal?.aborted) {
						return { ...res, aborted: true, abortNote: MANUAL_BASH_ABORT_NOTE };
					}
					return res;
				} finally {
					bucket.delete(callId);
					if (bucket.size === 0) self.active.delete(conversationId);
				}
			},
		};
	}

	/** 取消指定会话中仍在运行的某个 bash 工具调用；不存在或已结束时返回 false。 */
	cancel(conversationId: string, callId: string): boolean {
		const entry = this.active.get(conversationId)?.get(callId);
		if (!entry) return false;
		entry.controller.abort();
		return true;
	}

	/** 测试与诊断用：列出当前在跑的 bash callId 列表。 */
	listActive(conversationId: string): string[] {
		return Array.from(this.active.get(conversationId)?.keys() ?? []);
	}
}
