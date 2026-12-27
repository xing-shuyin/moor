import type { CoreToolResultMessage } from "@app/engine";
import { TranscriptRepository } from "../../infra/db/transcript-repository.js";
import type { AppDatabase } from "../../infra/db/index.js";

const INTERRUPTED_TOOL_TEXT =
	"工具执行被 Keel 服务重启中断，未产生结果。服务已恢复，如需继续执行该操作请重新发起（注意不要强杀当前 Keel 服务自身进程）。";

/**
 * 进程重启（如自杀式重启）会把正在执行的回合打断，留下未闭合的 tool_call。
 * 启动时沿各根会话当前分支扫描，为缺少 tool_result 的 tool_call 补一条 isError 结果，
 * 既恢复前端“运行中”状态，也保证后续请求满足模型接口的 tool_use 配对约束。
 */
export async function recoverInterruptedToolCalls(db: AppDatabase): Promise<number> {
	const repo = new TranscriptRepository(db);
	const rows = db
		.prepare("SELECT id FROM transcripts WHERE kind = 'conversation' ORDER BY updated_at DESC")
		.all() as Array<{ id: string }>;

	let repaired = 0;
	for (const { id } of rows) {
		const transcript = await repo.open(id);
		try {
			const branch = transcript.getBranchPath();
			const answered = new Set<string>();
			const pending = new Map<string, { callId: string; toolName: string }>();

			for (const entry of branch) {
				if (entry.type !== "message") continue;
				const msg = entry.message as unknown as {
					role?: string;
					callId?: string;
					content?: unknown;
				};
				if (msg.role === "tool_result" && msg.callId) {
					answered.add(msg.callId);
					pending.delete(msg.callId);
					continue;
				}
				if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
				for (const raw of msg.content) {
					const block = raw as { type?: string; callId?: string; name?: string };
					if (block?.type !== "tool_call" || !block.callId) continue;
					if (answered.has(block.callId)) continue;
					pending.set(block.callId, { callId: block.callId, toolName: block.name || "bash" });
				}
			}

			for (const { callId, toolName } of pending.values()) {
				const message: CoreToolResultMessage = {
					role: "tool_result",
					callId,
					toolName,
					content: [{ type: "text", text: INTERRUPTED_TOOL_TEXT }],
					isError: true,
					timestamp: Date.now(),
				};
				await transcript.appendMessage(message);
				repaired++;
			}
		} finally {
			transcript.release();
		}
	}
	return repaired;
}
