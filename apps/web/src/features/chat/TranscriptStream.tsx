import { useMemo } from "react";
import type { ContentBlock, MessageEntry, ToolResultMessage } from "@app/protocol";
import { toQuietSettings, type DisplaySettings } from "../../display";
import { entryKey, foldQuiet, type MessageEntryRef, type QuietDisplayItem, type QuietSettings } from "../../quiet";
import { AssistantFlow, DISABLED_ACTIONS, DISABLED_NOCOPY_ACTIONS, MessageItem } from "./MessageItem";
import { buildCapsuleRenderItems, finalAssistantEntryIds } from "./capsule-blocks";
import { QuietFoldRow } from "./ChatView";
import { useI18n } from "../../i18n";

export interface TranscriptStreamProps {
	entries: readonly MessageEntry[];
	display: DisplaySettings;
	/** Quiet-mode expanded fold ids (caller owns the state so it can reset when switching transcripts). */
	expandedFolds: ReadonlySet<string>;
	onToggleFold: (id: string) => void;
	/** Optional file-preview handler for `@path` references / edit-box refs. */
	onPreviewFile?: (path: string) => void;
	className?: string;
}

/**
 * Read-only transcript rendered with the normal chat message components (MessageItem / AssistantFlow /
 * QuietFoldRow) and the same folding rules, honoring the chat display mode (普通 / 极简 / 安静折叠 / 安静).
 * Used by views that show a full conversation-like transcript outside the main ChatView
 * (e.g. the auto-mode session viewer).
 */
export function TranscriptStream({ entries, display, expandedFolds, onToggleFold, onPreviewFile, className }: TranscriptStreamProps) {
	const { t } = useI18n();
	const entryRefs = useMemo<MessageEntryRef[]>(
		() =>
			entries.map((entry) => ({
				id: entry.id,
				message: entry.message,
				...(entry.stableKey ? { stableKey: entry.stableKey } : {}),
			})),
		[entries],
	);
	const mode = display.mode;
	const quietEnabled = mode === "quiet";
	const quiet: QuietSettings = toQuietSettings(display);

	const toolResults = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of entryRefs) {
			if (entry.message.role === "tool_result") map.set(entry.message.callId, entry.message);
		}
		return map;
	}, [entryRefs]);

	const toolDurations = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < entryRefs.length; i++) {
			const msg = entryRefs[i]!.message;
			if (msg.role !== "assistant") continue;
			const calls = msg.content.filter((b): b is Extract<ContentBlock, { type: "tool_call" }> => b.type === "tool_call");
			if (calls.length === 0) continue;
			for (const call of calls) {
				for (let j = i + 1; j < entryRefs.length; j++) {
					const next = entryRefs[j]!.message;
					if (next.role === "assistant" || next.role === "user") break;
					if (next.role === "tool_result" && next.callId === call.callId) {
						const ms = next.timestamp - msg.timestamp;
						if (Number.isFinite(ms) && ms >= 0) map.set(call.callId, ms);
						break;
					}
				}
			}
		}
		return map;
	}, [entryRefs]);

	const callIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entryRefs) {
			if (entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "tool_call") ids.add(block.callId);
		}
		return ids;
	}, [entryRefs]);

	// A tool_result whose tool_call is already in the transcript is represented inside that call's card/pill
	// in every display mode; standalone tool_result rows are only a fallback for orphan results.
	const visibleEntries = useMemo<MessageEntryRef[]>(
		() => entryRefs.filter((entry) => !(entry.message.role === "tool_result" && callIds.has(entry.message.callId))),
		[entryRefs, callIds],
	);

	const displayItems = useMemo<QuietDisplayItem[]>(
		() => (quietEnabled ? foldQuiet(visibleEntries) : visibleEntries.map((entry) => ({ kind: "entry", entry }))),
		[visibleEntries, quietEnabled],
	);
	const capsuleRenderItems = useMemo(() => buildCapsuleRenderItems(visibleEntries), [visibleEntries]);
	const finalAssistantIds = useMemo(() => finalAssistantEntryIds(visibleEntries), [visibleEntries]);
	const actionsForEntry = (entry: MessageEntryRef) =>
		entry.message.role === "assistant" && !finalAssistantIds.has(entry.id) ? DISABLED_NOCOPY_ACTIONS : DISABLED_ACTIONS;

	const empty = visibleEntries.length === 0;

	return (
		<div className={`transcript-stream ${className ?? ""}`}>
			{empty ? <div className="chat-loading">{t("chat.transcript.empty")}</div> : null}
			{!empty && quietEnabled
				? displayItems.map((item) =>
						item.kind === "fold" ? (
							<QuietFoldRow
								key={item.id}
								item={item}
								style={quiet.style}
								expanded={expandedFolds.has(item.id)}
								onToggle={() => onToggleFold(item.id)}
								renderEntry={(entry) => (
									<MessageItem
										key={entryKey(entry)}
										entry={entry}
										display="capsule"
										toolResults={toolResults}
										toolDurations={toolDurations}
										onPreviewFile={onPreviewFile}
										compact
										actions={DISABLED_NOCOPY_ACTIONS}
									/>
								)}
							/>
						) : (
							<MessageItem
								key={entryKey(item.entry)}
								entry={item.entry}
								display="capsule"
								toolResults={toolResults}
								toolDurations={toolDurations}
								onPreviewFile={onPreviewFile}
								actions={actionsForEntry(item.entry)}
							/>
						),
					)
				: !empty && mode === "capsule"
					? capsuleRenderItems.map((item) =>
							item.kind === "assistant-flow" ? (
								<AssistantFlow
									key={item.id}
									entryId={item.entry.id}
									blocks={item.blocks}
									copyMarkdown={item.copyMarkdown}
									toolResults={toolResults}
									toolDurations={toolDurations}
									onPreviewFile={onPreviewFile}
									actions={actionsForEntry(item.entry)}
								/>
							) : (
								<MessageItem
									key={entryKey(item.entry)}
									entry={item.entry}
									display="capsule"
									toolResults={toolResults}
									toolDurations={toolDurations}
									onPreviewFile={onPreviewFile}
									actions={actionsForEntry(item.entry)}
								/>
							),
						)
					: !empty
						? displayItems.map((item) =>
								item.kind === "fold" ? null : (
									<MessageItem
										key={entryKey(item.entry)}
										entry={item.entry}
										display="normal"
										toolResults={toolResults}
										toolDurations={toolDurations}
										onPreviewFile={onPreviewFile}
										actions={actionsForEntry(item.entry)}
									/>
								),
							)
						: null}
		</div>
	);
}
