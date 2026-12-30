import type { ContentBlock } from "@app/protocol";
import { entryKey, type MessageEntryRef } from "../../quiet";
import type { AssistantFlowBlock, CapsuleSource } from "./MessageItem";

export type CapsuleRenderItem =
	| { readonly kind: "entry"; readonly entry: MessageEntryRef }
	| {
			readonly kind: "assistant-flow";
			readonly id: string;
			/** Last assistant entry of the run — carries the hover actions (copy / fork). */
			readonly entry: MessageEntryRef;
			readonly blocks: readonly AssistantFlowBlock[];
			/** Text body of the final assistant message (what the copy button copies). */
			readonly copyMarkdown: string;
	  };

function textOfAssistant(message: { content: readonly ContentBlock[] }): string {
	return message.content
		.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
		.map((b) => b.text)
		.join("\n\n");
}

function isBrokenAssistant(message: { errorMessage?: string; stopReason?: string }): boolean {
	return Boolean(message.errorMessage) || message.stopReason === "error";
}

/**
 * 极简模式渲染分组（跨消息合并胶囊）：
 * - 连续的助手步骤合并成一段 `assistant-flow`，其中正文块按内容顺序排列，相邻的思考 / 工具胶囊块
 *   （跨多条助手消息）合并进同一个胶囊流容器，形成一整片连续自动换行的胶囊墙；
 * - 用户消息 / 出错消息作为独立 `entry`，并截断当前助手段。
 */
export function buildCapsuleRenderItems(entries: readonly MessageEntryRef[]): CapsuleRenderItem[] {
	const out: CapsuleRenderItem[] = [];
	let run: MessageEntryRef[] = [];

	const flushRun = () => {
		if (run.length === 0) return;
		const runEntries = run;
		run = [];
		const blocks: AssistantFlowBlock[] = [];
		let capsules: CapsuleSource[] | null = null;
		const flushCapsules = () => {
			if (capsules && capsules.length > 0) {
				// Key by the FIRST source: new assistant steps append later capsules to the end of the same
				// capsule flow without changing its React key (DOM and expanded capsule state stay intact).
				// Prepend never merges into an existing flow because server pages are turn-aligned.
				blocks.push({ kind: "capsules", key: `caps-${capsules[0]!.id}`, sources: capsules });
			}
			capsules = null;
		};
		for (const entry of runEntries) {
			const msg = entry.message;
			if (msg.role !== "assistant") continue;
			const entryStableKey = entryKey(entry);
			// 每条助手消息内：正文在前、胶囊在后（与纯流式极简风格一致）；
			// 正文结束当前胶囊流；没有正文的后续步骤继续并入同一个胶囊流 → 跨多轮连续换行。
			const texts: Array<{ key: string; text: string }> = [];
			const caps: CapsuleSource[] = [];
			msg.content.forEach((block, index) => {
				if (block.type === "text") {
					if (block.text.trim()) texts.push({ key: `${entryStableKey}:t${index}`, text: block.text });
				} else if (block.type === "thinking") {
					if (block.thinking.trim()) caps.push({ id: `${entryStableKey}:b${index}`, message: msg, blocks: [block] });
				} else if (block.type === "tool_call") {
					caps.push({ id: `${entryStableKey}:b${index}`, message: msg, blocks: [block] });
				}
			});
			if (texts.length > 0) {
				flushCapsules();
				for (const t of texts) blocks.push({ kind: "text", key: t.key, text: t.text });
			}
			if (caps.length > 0) (capsules ??= []).push(...caps);
		}
		flushCapsules();
		if (blocks.length === 0) return;
		const last = runEntries[runEntries.length - 1]!;
		const copyMarkdown = last.message.role === "assistant" ? textOfAssistant(last.message) : "";
		out.push({
			kind: "assistant-flow",
			// Key by the FIRST assistant entry of the run using its stable render key: streaming later steps
			// append blocks to this flow without changing the key (no remount/flicker, expanded capsules
			// survive); replacing a live entry with its persisted copy keeps the same stableKey too.
			id: `flow-${entryKey(runEntries[0]!)}`,
			entry: last,
			blocks,
			copyMarkdown,
		});
	};

	for (const entry of entries) {
		const msg = entry.message;
		if (msg.role === "assistant") {
			const renderable =
				msg.content.some((b) => b.type !== "thinking") || Boolean(msg.errorMessage) || msg.stopReason === "error";
			if (!renderable) continue;
			if (isBrokenAssistant(msg)) {
				flushRun();
				out.push({ kind: "entry", entry });
			} else {
				run.push(entry);
			}
		} else {
			flushRun();
			out.push({ kind: "entry", entry });
		}
	}
	flushRun();
	return out;
}

/**
 * 进行中（还没写进 assistant entry）的胶囊落在哪里。
 *
 * 落盘顺序见 buildCapsuleRenderItems：同一条 assistant entry 里「正文在前、胶囊在后」，所以本步一旦开始
 * 输出正文，本步的思考胶囊和工具胶囊都要排到正文下方（落盘后它们就在正文下面），否则落盘瞬间整行会跳一下。
 * 正文还没开始（只有思考 / 工具）时，本步胶囊继续并入末尾那条胶囊流，落盘时它们本来就是并进同一条流的。
 */
export function placeLiveCapsules<TThinking, TTool>(input: {
	readonly thinking?: TThinking;
	readonly tools: readonly TTool[];
	/** 本步正文是否已经开始流式输出。 */
	readonly hasText: boolean;
	/** 末尾是否有可跟随的胶囊流。 */
	readonly flowAvailable: boolean;
}): {
	/** 追加到末尾胶囊流的胶囊。 */
	readonly flow?: { readonly thinking?: TThinking; readonly tools: readonly TTool[] };
	/** 单独成行显示在正文下方的思考胶囊。 */
	readonly rowThinking?: TThinking;
	/** 单独成行显示在正文下方的工具胶囊（内容仍由调用方从 live.tools 取）。 */
	readonly rowTools: boolean;
} {
	const { thinking, tools, hasText, flowAvailable } = input;
	if (hasText) {
		// 正文已经开始：本步胶囊一律排到正文下方（思考在前、工具在后，与落盘顺序一致）。
		return { ...(thinking !== undefined ? { rowThinking: thinking } : {}), rowTools: tools.length > 0 };
	}
	const flow =
		flowAvailable && (thinking !== undefined || tools.length > 0)
			? { ...(thinking !== undefined ? { thinking } : {}), tools }
			: undefined;
	if (flow) return { flow, rowTools: false };
	return { ...(thinking !== undefined ? { rowThinking: thinking } : {}), rowTools: tools.length > 0 };
}

/** Ids of the last assistant message before each user message (or at the end): the only assistant messages that get fork buttons. */
export function finalAssistantEntryIds(entries: readonly MessageEntryRef[]): Set<string> {
	const ids = new Set<string>();
	let lastAssistant: string | null = null;
	for (const entry of entries) {
		const role = entry.message.role;
		if (role === "assistant") {
			lastAssistant = entry.id;
		} else if (role === "user") {
			if (lastAssistant) ids.add(lastAssistant);
			lastAssistant = null;
		}
	}
	if (lastAssistant) ids.add(lastAssistant);
	return ids;
}
