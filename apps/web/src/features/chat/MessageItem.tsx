import type { MessageKey } from "./../../i18n";
import { tDynamic } from "./../../i18n";
import { Fragment, memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type {
	AssistantMessage,
	ChatMessage,
	ContentBlock,
	QuestionAnswers,
	QuestionItem,
	SubagentRun,
	ToolResultMessage,
	UserMessage,
} from "@app/protocol";
import { Icon } from "../../components/Icon";
import { t, useI18n } from "../../i18n";
import { Slot } from "../../slots";
import { BlockPreview, LiveBlockPreview } from "./BlockPreview";
import { type LiveTextBuffer, useLiveText } from "./live-stream";
import { BashCloseButton } from "./bash-close";
import { QuestionReanswerControl } from "./question-reanswer";
import { copyText } from "../../clipboard";
import { ImageLightbox } from "../attachments/ImageLightbox";
import { formatDuration } from "../../format";
import { highlightSource, languageForPath, markdownToPlainText } from "../../markdown";
import { plainTextOfMessage, type MessageEntryRef } from "../../quiet";
import { SubagentCard, subagentStatusIcon, subagentStatusLabel } from "./SubagentCard";
import { MarkdownBody } from "./MarkdownBody";
import { MessageText } from "./text-refs";
import { UserMessageEditor } from "./UserMessageEditor";
import type { ComposerRef } from "./composer-refs";
import {
	acpTaskIdOfToolCall,
	codemodeCodeOfToolCall,
	commandOfToolCall,
	diffLines,
	editTextsOfToolCall,
	previewableToolPath,
	toolArgChips,
	writeContentOfToolCall,
} from "./tool-detail";
import { ToolDiffBlock, ToolResultView } from "./ToolResultView";
import { LiveThinkingText, ThinkingMarkdown } from "./ThinkingMarkdown";
import { toolDisplayName, toolVisual } from "./tool-meta";
import { nonZeroExitCodeOfToolResult } from "./tool-result";

export { formatDuration };

/** Auxiliary structured text blocks injected for the model (not human prose; hidden from bubbles). */
const AUX_TEXT_BLOCK_RE = /^\s*<(?:vision-bridge|file\s|image\s|attachment\s)/;

function isAuxTextBlock(text: string): boolean {
	return AUX_TEXT_BLOCK_RE.test(text);
}

function userText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.map((b) => (b.type === "text" && !isAuxTextBlock(b.text) ? b.text : ""))
		.filter(Boolean)
		.join("\n");
}

function userImages(message: UserMessage): { data: string; mimeType: string }[] {
	if (typeof message.content === "string") return [];
	return message.content.filter(
		(b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image",
	);
}

function blocksText(blocks: readonly ContentBlock[]): string {
	return blocks
		.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function argsSummary(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const candidate =
		(typeof args.path === "string" && args.path) ||
		(typeof args.command === "string" && args.command) ||
		(typeof args.pattern === "string" && args.pattern) ||
		"";
	if (candidate) return candidate.length > 64 ? `${candidate.slice(0, 64)}…` : candidate;
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json.length > 64 ? `${json.slice(0, 64)}…` : json;
}

/** Ticking elapsed milliseconds while `startedAt` is set and no final `durationMs` is known yet. */
function useElapsedMs(startedAt?: number, durationMs?: number): number | undefined {
	const [, setTick] = useState(0);
	const running = durationMs === undefined && startedAt !== undefined;
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => setTick((t) => t + 1), 250);
		return () => window.clearInterval(timer);
	}, [running]);
	return durationMs ?? (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
}

/** Ticking elapsed time for running calls / thinking, or a fixed duration once finished. */
export function LiveElapsed({ startedAt, durationMs }: { startedAt?: number; durationMs?: number }) {
	const { t } = useI18n();
	const ms = useElapsedMs(startedAt, durationMs);
	if (ms === undefined) return null;
	return (
		<span className="tool-duration" data-tip={t("chat.tool.durationTip")}>
			<Icon name="clock" size={11} /> {formatDuration(ms)}
		</span>
	);
}

function CopyControl({ markdown, plain }: { markdown: string; plain: string }) {
	const { t } = useI18n();
	const [copied, setCopied] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const groupRef = useRef<HTMLDivElement>(null);
	const timerRef = useRef(0);

	useEffect(() => {
		if (!menuOpen) return;
		const onDown = (event: MouseEvent) => {
			if (groupRef.current && !groupRef.current.contains(event.target as Node)) setMenuOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setMenuOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [menuOpen]);
	useEffect(() => () => window.clearTimeout(timerRef.current), []);

	const copy = async (text: string) => {
		const ok = await copyText(text);
		if (!ok) return;
		setCopied(true);
		window.clearTimeout(timerRef.current);
		timerRef.current = window.setTimeout(() => setCopied(false), 1500);
	};

	return (
		<div className="msg-copy-group" ref={groupRef}>
			<button
				type="button"
				className={`msg-action msg-copy-main ${copied ? "copied" : ""}`}
				title={copied ? t("chat.common.copied") : t("chat.copy.copyMarkdown")}
				aria-label={t("chat.common.copy")}
				onClick={() => void copy(markdown)}
			>
				<Icon name={copied ? "check" : "copy"} size={13} />
			</button>
			<button
				type="button"
				className="msg-action msg-copy-caret"
				title={t("chat.copy.moreOptions")}
				aria-label={t("chat.copy.moreOptions")}
				aria-expanded={menuOpen}
				onClick={() => setMenuOpen((o) => !o)}
			>
				<Icon name="chevron-down" size={10} />
			</button>
			{menuOpen && (
				<div className="msg-copy-menu" role="menu">
					<button
						type="button"
						className="dropdown-item"
						role="menuitem"
						onClick={() => {
							setMenuOpen(false);
							void copy(markdown);
						}}
					>
						<span className="di-main">
							<Icon name="code" size={12} /> {t("chat.copy.copyMarkdown")}
						</span>
					</button>
					<button
						type="button"
						className="dropdown-item"
						role="menuitem"
						onClick={() => {
							setMenuOpen(false);
							void copy(plain);
						}}
					>
						<span className="di-main">
							<Icon name="file-text" size={12} /> {t("chat.copy.copyPlainText")}
						</span>
					</button>
				</div>
			)}
		</div>
	);
}

/** Full-width card used by the "normal" conversation mode. */
export function BlockCard({
	icon,
	label,
	meta,
	preview,
	extra,
	tone,
	body,
	children,
	bodyClassName,
	defaultOpen,
	title,
}: {
	icon: string;
	label: string;
	meta?: string;
	/** Content preview shown on the single header line while the card is collapsed. */
	preview?: ReactNode;
	/** Small trailing chips in the header (e.g. call duration badge). */
	extra?: ReactNode;
	tone?: "err" | "warn" | "thinking";
	body?: string;
	/** Structured detail body (takes precedence over `body`). */
	children?: ReactNode;
	bodyClassName?: string;
	defaultOpen?: boolean;
	title?: string;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState(Boolean(defaultOpen) || tone === "err");
	useEffect(() => {
		if (tone === "err" || tone === "warn") setOpen(true);
	}, [tone]);
	return (
		<div className={`block-card${tone === "thinking" ? " thinking" : ""}${tone === "err" || tone === "warn" ? ` ${tone}` : ""}${open ? " open" : ""}`}>
			<button
				type="button"
				className="block-head"
				title={title ?? (open ? t("chat.common.collapse") : t("chat.common.expand"))}
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
			>
				<Icon optical name={icon} size={12} />
				<span className="block-label">{label}</span>
				{meta && <span className="block-meta">{meta}</span>}
				{preview ? (
					<>
						{preview}
						{extra}
					</>
				) : (
					<>
						{extra}
						<span className="spacer" />
					</>
				)}
				<Icon name="chevron-down" size={12} className={`block-chevron${open ? " open" : ""}`} />
			</button>
			{open && (
				<div className={`block-body${tone === "thinking" ? " thinking" : ""}${bodyClassName ? ` ${bodyClassName}` : ""}`}>
					{children ?? body}
				</div>
			)}
		</div>
	);
}

const THINKING_COLLAPSED_LINES = 8;
const THINKING_COLLAPSED_CHARS = 520;

/** Structured thinking detail: stats row (chars / lines / duration / copy) + clamped, expandable prose. */
function ThinkingDetail({ text, durationMs }: { text: string; durationMs?: number }) {
	const { t } = useI18n();
	const [copied, setCopied] = useState(false);
	const [expanded, setExpanded] = useState(() => {
		const lines = text.split(/\r?\n/).length;
		return lines <= THINKING_COLLAPSED_LINES && text.length <= THINKING_COLLAPSED_CHARS;
	});
	const timerRef = useRef(0);
	useEffect(() => () => window.clearTimeout(timerRef.current), []);
	const chars = text.length;
	const lines = text.split(/\r?\n/).length;
	const long = lines > THINKING_COLLAPSED_LINES || chars > THINKING_COLLAPSED_CHARS;
	const copy = async () => {
		if (!(await copyText(text))) return;
		setCopied(true);
		window.clearTimeout(timerRef.current);
		timerRef.current = window.setTimeout(() => setCopied(false), 1400);
	};
	return (
		<div className="thinking-detail">
			<div className="thinking-detail-meta">
				<span>{t("chat.unit.chars", { count: chars })}</span>
				<span>{t("chat.unit.lines", { count: lines })}</span>
				{durationMs !== undefined && (
					<span className="tool-duration" data-tip={t("chat.thinking.durationTip")}>
						<Icon name="clock" size={11} /> {formatDuration(durationMs)}
					</span>
				)}
				<span className="spacer" />
				{long && expanded && (
					<button type="button" className="thinking-toggle-btn" onClick={() => setExpanded(false)}>
						{t("chat.common.collapse")}
					</button>
				)}
				<button
					type="button"
					className={`tool-copy-btn${copied ? " copied" : ""}`}
					data-tip={copied ? t("chat.common.copied") : t("chat.thinking.copyThinking")}
					aria-label={copied ? t("chat.common.copied") : t("chat.thinking.copyThinking")}
					onClick={() => void copy()}
				>
					<Icon name={copied ? "check" : "copy"} size={11} /> {copied ? t("chat.common.copied") : t("chat.common.copy")}
				</button>
			</div>
			<div className="thinking-detail-body">
				<div
					className={`thinking-detail-text thinking-md-wrap${long && !expanded ? " clamped" : ""}`}
					tabIndex={long && expanded ? 0 : undefined}
					aria-label={t("chat.thinking.contentAria")}
				>
					<ThinkingMarkdown text={text} />
				</div>
				{long && !expanded && (
					<button type="button" className="thinking-expand-btn" aria-expanded={false} onClick={() => setExpanded(true)}>
						<Icon name="chevron-down" size={12} /> {t("chat.thinking.expandFull", { meta: `${t("chat.unit.lines", { count: lines })} · ${t("chat.unit.chars", { count: chars })}` })}
					</button>
				)}
			</div>
		</div>
	);
}

/** Highlighted code snippet used by tool argument views (bash command / written file content). */
function ToolCodeBlock({ code, language }: { code: string; language: string | null }) {
	const highlighted = useMemo(() => highlightSource(code, language), [code, language]);
	return (
		<pre className="tool-detail-pre tool-detail-code">
			<code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
		</pre>
	);
}

interface ToolDetailSectionsProps {
	call: ToolCallBlock;
	result?: ToolResultMessage;
	durationMs?: number;
	/** Tool name shown at the start of the single meta row (capsule detail card). */
	title?: string;
	/** Set false when the enclosing card header already shows the duration. */
	showDuration?: boolean;
	onPreviewFile?: (path: string) => void;
	onOpenAcpTask?: (taskId: string) => void;
}

/**
 * Structured tool detail: status + duration, typed argument view (shell / diff / content / JSON),
 * and — once a result exists — 参数 / 结果 tabs with counts and one copy button for the active tab.
 */
function ToolDetailSections({ call, result, durationMs, title, showDuration = true, onPreviewFile, onOpenAcpTask }: ToolDetailSectionsProps) {
	const { t } = useI18n();
	const [copied, setCopied] = useState<"args" | "result" | null>(null);
	const [tab, setTab] = useState<"args" | "result">(() => (result?.isError ? "result" : "args"));
	const timerRef = useRef(0);
	useEffect(() => () => window.clearTimeout(timerRef.current), []);
	useEffect(() => {
		if (result?.isError && nonZeroExitCodeOfToolResult(call.name, result) === null) setTab("result");
	}, [result?.isError, result, call.name]);
	const argsText = JSON.stringify(call.args ?? {}, null, 2);
	const command = commandOfToolCall(call);
	const editTexts = editTextsOfToolCall(call);
	const writeContent = writeContentOfToolCall(call);
	const codemodeCode = codemodeCodeOfToolCall(call);
	const previewPath = previewableToolPath(call);
	const acpTaskId = acpTaskIdOfToolCall(call, result ? toolOutput(result) : undefined);
	const argChips = toolArgChips(call);
	const argsCopyText = command ?? writeContent ?? codemodeCode ?? argsText;
	const argsBodyKind: "command" | "diff" | "content" | "script" | "json" = command
		? "command"
		: editTexts
			? "diff"
			: writeContent !== null
				? "content"
				: codemodeCode !== null
					? "script"
					: "json";
	const argsMeta =
		argsBodyKind === "command"
			? "shell"
			: argsBodyKind === "diff"
				? "diff"
				: argsBodyKind === "content"
					? t("chat.unit.lines", { count: (writeContent ?? "").split(/\r?\n/).length })
					: argsBodyKind === "script"
						? t("chat.tool.jsLines", { count: (codemodeCode ?? "").split(/\r?\n/).length })
						: "JSON";
	const jsonHtml = useMemo(() => (argsBodyKind === "json" ? highlightSource(argsText, "json").html : ""), [argsBodyKind, argsText]);
	const resultText = result ? toolOutput(result, (k: string) => tDynamic(k)) : "";
	const resultLines = resultText ? resultText.split(/\r?\n/).length : 0;
	const writeLanguage = previewPath ? languageForPath(previewPath) : null;
	const resultLanguage = call.name === "read" && previewPath ? languageForPath(previewPath) : null;
	const copyBlock = async (kind: "args" | "result") => {
		const text = kind === "args" ? argsCopyText : resultText;
		if (!(await copyText(text))) return;
		setCopied(kind);
		window.clearTimeout(timerRef.current);
		timerRef.current = window.setTimeout(() => setCopied((c) => (c === kind ? null : c)), 1400);
	};
	const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const next = tab === "args" ? "result" : "args";
		setTab(next);
		const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
		buttons[next === "args" ? 0 : 1]?.focus();
	};
	const argsBody = (
		<>
			{argsBodyKind === "command" && command ? <ToolCodeBlock code={command} language="bash" /> : null}
			{argsBodyKind === "diff" && editTexts ? <ToolDiffBlock lines={diffLines(editTexts.oldText, editTexts.newText)} /> : null}
			{argsBodyKind === "content" && writeContent !== null ? <ToolCodeBlock code={writeContent} language={writeLanguage} /> : null}
			{argsBodyKind === "script" && codemodeCode !== null ? <ToolCodeBlock code={codemodeCode} language="javascript" /> : null}
			{argsBodyKind === "json" ? (
				<pre className="tool-detail-pre tool-detail-json">
					<code className="hljs" dangerouslySetInnerHTML={{ __html: jsonHtml }} />
				</pre>
			) : null}
			{argChips.length > 0 && (
				<div className="tool-arg-chips">
					{argChips.map((chip) => (
						<span key={chip} className="tool-arg-chip">
							{chip}
						</span>
					))}
				</div>
			)}
		</>
	);
	return (
		<div className="tool-detail">
			<div className="tool-detail-status">
				{title && <span className="tool-detail-title">{title}</span>}
				<span className={`tool-status ${result ? (nonZeroExitCodeOfToolResult(call.name, result) !== null ? "warn" : result.isError ? "err" : "ok") : "run"}`}>
					<Icon name={!result ? "spinner" : nonZeroExitCodeOfToolResult(call.name, result) !== null ? "alert" : result.isError ? "x" : "check"} size={11} className={result ? undefined : "spin"} />
					{!result ? t("chat.tool.calling") : nonZeroExitCodeOfToolResult(call.name, result) !== null ? t("chat.status.exitCode", { code: nonZeroExitCodeOfToolResult(call.name, result)! }) : result.isError ? t("chat.status.execFailed") : t("chat.status.completed")}
				</span>
				{showDuration && durationMs !== undefined && (
					<span className={`tool-duration${result?.isError ? " err" : " ok"}`} data-tip={t("chat.tool.callDurationTip")}>
						<Icon name="clock" size={11} /> {formatDuration(durationMs)}
					</span>
				)}
				<span className="spacer" />
				{((previewPath && onPreviewFile) || (acpTaskId && onOpenAcpTask) || (call.name === "bash" && !result)) && (
					<span className="tool-detail-actions">
						{call.name === "bash" && !result && <BashCloseButton callId={call.callId} running />}
						{previewPath && onPreviewFile && (
							<button
								type="button"
								className="tool-detail-open"
								title={t("chat.tool.previewInSidebar", { path: previewPath })}
								aria-label={t("chat.tool.previewFileAria", { path: previewPath })}
								onClick={() => onPreviewFile(previewPath)}
							>
								<Icon name="file-text" size={11} /> {t("chat.tool.previewFile")}
							</button>
						)}
						{acpTaskId && onOpenAcpTask && (
							<button
								type="button"
								className="tool-detail-open"
								title={t("chat.tool.viewAcpWithId", { id: acpTaskId })}
								aria-label={t("chat.tool.viewAcpWithId", { id: acpTaskId })}
								onClick={() => onOpenAcpTask(acpTaskId)}
							>
								<Icon name="external" size={11} /> {t("chat.tool.viewAcp")}
							</button>
						)}
					</span>
				)}
			</div>
			{result ? (
				<div className="tool-detail-section">
					<div className="tool-detail-tabs" role="tablist" aria-label={t("chat.tool.detailsAria")} onKeyDown={onTabKeyDown}>
						<button
							type="button"
							role="tab"
							aria-selected={tab === "args"}
							tabIndex={tab === "args" ? 0 : -1}
							className={`tool-detail-tab${tab === "args" ? " active" : ""}`}
							onClick={() => setTab("args")}
						>
							<span>{t("chat.tool.argsTab")}</span>
							<span className="tool-detail-tab-meta">{argsMeta}</span>
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={tab === "result"}
							tabIndex={tab === "result" ? 0 : -1}
							className={`tool-detail-tab${tab === "result" ? " active" : ""}${result.isError ? " err" : ""}`}
							onClick={() => setTab("result")}
						>
							<span>{result.isError && nonZeroExitCodeOfToolResult(call.name, result) === null ? t("chat.tool.errorTab") : t("chat.tool.resultTab")}</span>
							<span className="tool-detail-tab-meta">
								{t("chat.unit.lines", { count: resultLines })} · {t("chat.unit.chars", { count: resultText.length })}
							</span>
						</button>
						<span className="spacer" />
						<button
							type="button"
							className={`tool-copy-btn${copied === tab ? " copied" : ""}`}
							data-tip={copied === tab ? t("chat.common.copied") : tab === "args" ? t("chat.tool.copyArgs") : result.isError ? t("chat.tool.copyError") : t("chat.tool.copyResult")}
							aria-label={copied === tab ? t("chat.common.copied") : tab === "args" ? t("chat.tool.copyArgs") : result.isError ? t("chat.tool.copyError") : t("chat.tool.copyResult")}
							onClick={() => void copyBlock(tab)}
						>
							<Icon name={copied === tab ? "check" : "copy"} size={11} /> {copied === tab ? t("chat.common.copied") : t("chat.common.copy")}
						</button>
					</div>
					<div className={`tool-detail-pane${tab === "result" && result.isError ? " err" : ""}`} role="tabpanel">
						{tab === "args" ? (
							argsBody
						) : (
							<ToolResultView
								call={call}
								resultText={resultText}
								isError={result.isError}
								language={resultLanguage}
								onPreviewFile={onPreviewFile}
							/>
						)}
					</div>
				</div>
			) : (
				<div className="tool-detail-section">
					<div className="tool-detail-head">
						<span>{t("chat.tool.argsTab")}</span>
						<span className="tool-detail-meta">{argsMeta}</span>
						<span className="spacer" />
						<button
							type="button"
							className={`tool-copy-btn${copied === "args" ? " copied" : ""}`}
							data-tip={copied === "args" ? t("chat.common.copied") : t("chat.tool.copyArgs")}
							aria-label={copied === "args" ? t("chat.common.copied") : t("chat.tool.copyArgs")}
							onClick={() => void copyBlock("args")}
						>
							<Icon name={copied === "args" ? "check" : "copy"} size={11} /> {copied === "args" ? t("chat.common.copied") : t("chat.common.copy")}
						</button>
					</div>
					{argsBody}
				</div>
			)}
		</div>
	);
}

/** Live execution state of a tool call (overlay on the transcript's tool_call pill/card until its result is persisted). */
export interface LiveToolState {
	readonly status: "preparing" | "running" | "done";
	readonly startedAt?: number;
	readonly durationMs?: number;
	readonly output?: string;
	readonly isError?: boolean;
}

export type LiveToolMap = ReadonlyMap<string, LiveToolState>;

function liveResultOf(call: ToolCallBlock, live: LiveToolState | undefined): ToolResultMessage | undefined {
	if (!live || live.status !== "done") return undefined;
	return {
		role: "tool_result",
		callId: call.callId,
		toolName: call.name,
		content: [{ type: "text", text: live.output ?? "" }],
		isError: Boolean(live.isError),
		timestamp: Date.now(),
	};
}

export interface MessageItemActions {
	/** Re-run this user message as-is. */
	onReask?: () => void;
	/** Re-run with edited text. */
	onEditReask?: (text: string) => void;
	/** Fork a new conversation at this message. */
	onFork?: () => void;
	/** Disable actions (streaming / optimistic entries / folded preview). */
	disabled?: boolean;
	/** Show the copy control for assistant text (default true; intermediate tool steps pass false). */
	canCopy?: boolean;
}

export type MessageDisplay = "normal" | "capsule";

export interface MessageItemProps {
	entry: MessageEntryRef;
	/** "normal": full cards; "capsule": compact inline pills (quiet mode is handled by the caller via folding). */
	display?: MessageDisplay;
	/** Tool results by callId so capsule pills can show ✓/✗ and expand to output. */
	toolResults?: ReadonlyMap<string, ToolResultMessage>;
	/** Tool call durations (ms) by callId. */
	toolDurations?: ReadonlyMap<string, number>;
	/** Live execution overlay for tool calls whose result is not in the transcript yet (running/done status, elapsed, output). */
	liveTools?: LiveToolMap;
	/** Subagent runs keyed by the parent `spawn_subagent` tool callId (from /api/conversations/:id/subagents). */
	subagents?: ReadonlyMap<string, SubagentRun>;
	/** Open the subagent process viewer for a run. */
	onOpenSubagent?: (run: SubagentRun) => void;
	/** Cancel a running subagent. */
	onCancelSubagent?: (run: SubagentRun) => void;
	/** Preview a referenced file in the right sidebar (clicking `@path` chips / edit-box refs). */
	onPreviewFile?: (path: string) => void;
	/** Open a conversation referenced via `@conv:<id>`. */
	onOpenConversation?: (conversationId: string) => void;
	/** Jump from an `acp_start` / `acp_wait` tool detail to the matching ACP conversation viewer. */
	onOpenAcpTask?: (taskId: string) => void;
	/** Upload attachments for "编辑并重问" (returns references to insert into the editor). */
	onUploadFiles?: (files: File[]) => Promise<ComposerRef[]>;
	actions?: MessageItemActions;
	compact?: boolean;
	/** Base URL for lazy transcript entry images, e.g. `/api/conversations/:id/entries` (detail JSON omits base64 data). */
	imageBase?: string;
}

/** Shared stable action objects for read-only / folded transcript entries. */
export const DISABLED_ACTIONS: MessageItemActions = { disabled: true };
export const DISABLED_NOCOPY_ACTIONS: MessageItemActions = { disabled: true, canCopy: false };

/** Synthetic user-role notices injected for background subagents / inter-conversation letters. */
function noticeOf(text: string): { kind: "subagent" | "link"; labelKey: string } | null {
	if (text.startsWith("[后台子代理完成通知]")) return { kind: "subagent", labelKey: "chat.notice.subagentDone" };
	if (text.startsWith("[对话回复 ·")) return { kind: "link", labelKey: "chat.notice.conversationReply" };
	if (text.startsWith("[对话来信")) return { kind: "link", labelKey: "chat.notice.conversationLetter" };
	return null;
}

type ToolCallBlock = Extract<ContentBlock, { type: "tool_call" }>;

function questionItemsOf(call: ToolCallBlock): QuestionItem[] {
	const raw = call.args?.questions;
	if (!Array.isArray(raw)) return [];
	const out: QuestionItem[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item = (raw[i] ?? {}) as Record<string, unknown>;
		const question = String(item.question ?? "").trim();
		if (!question) continue;
		out.push({
			id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${i + 1}`,
			question,
			...(Array.isArray(item.options)
				? {
						options: (item.options as Record<string, unknown>[])
							.map((o) => ({ label: String(o?.label ?? "").trim() }))
							.filter((o) => o.label),
					}
				: {}),
			...(item.multiSelect === true ? { multiSelect: true } : {}),
			...(item.allowCustom === false ? { allowCustom: false } : {}),
		});
	}
	return out;
}

function toolMetaText(call: ToolCallBlock, t: (key: string, params?: Record<string, unknown>) => string): string {
	if (call.name === "question") {
		const questions = questionItemsOf(call);
		const first = questions[0]?.question ?? "";
		if (!first) return "";
		const clipped = first.length > 44 ? `${first.slice(0, 44)}…` : first;
		return questions.length > 1 ? t("chat.tool.questionMetaMore", { preview: clipped, count: questions.length }) : clipped;
	}
	if (call.name === "spawn_subagent") {
		const candidate = (typeof call.args.title === "string" && call.args.title) || (typeof call.args.task === "string" && call.args.task) || "";
		return candidate.length > 52 ? `${candidate.slice(0, 52)}…` : candidate;
	}
	return argsSummary(call.args);
}

/** Q/A summary of a `question` tool call, parsed from the JSON answers returned as the tool result text. */
function QuestionDetail({ call, result }: { call: ToolCallBlock; result?: ToolResultMessage }) {
	const { t } = useI18n();
	const questions = questionItemsOf(call);
	let answers: QuestionAnswers | null = null;
	let rawText = "";
	let cancelled = false;
	if (result) {
		rawText = toolOutput(result);
		try {
			const parsed = JSON.parse(rawText) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) answers = parsed as QuestionAnswers;
		} catch {
			// Cancelled / error results are plain text.
		}
		if (result.isError) cancelled = true;
	}
	return (
		<div className="qa-detail">
			{questions.map((q, index) => {
				const value = answers?.[q.id];
				const list = Array.isArray(value) ? value : value ? [value] : [];
				return (
					<div className="qa-row" key={q.id}>
						<div className="qa-q">
							<span className="qa-label">{t("chat.question.questionNumber", { num: index + 1 })}</span>
							<span>{q.question}</span>
						</div>
						<div className="qa-a">
							{list.length > 0 ? (
								list.map((v, i) => (
									<span className="qa-chip" key={`${v}-${i}`}>
										{v}
									</span>
								))
							) : (
								<span className="qa-none">{!result ? t("chat.question.waitingAnswer") : cancelled ? t("chat.question.skippedCancelled") : t("chat.question.unanswered")}</span>
							)}
						</div>
					</div>
				);
			})}
			{questions.length === 0 && result && <pre className="tool-detail-pre">{rawText}</pre>}
			{!result && questions.length > 0 && (
				<div className="qa-waiting">
					<Icon name="spinner" size={11} className="spin" /> {t("chat.question.answerAboveComposer")}
				</div>
			)}
			{result && cancelled && rawText && questions.length > 0 && !rawText.startsWith("{") && (
				<div className="qa-note">{rawText}</div>
			)}
			{result && <QuestionReanswerControl callId={call.callId} questions={questions} answers={answers} />}
		</div>
	);
}

function toolOutput(result: ToolResultMessage | undefined, translate: (key: MessageKey) => string = t): string {
	if (!result) return "";
	return blocksText(result.content) || translate("chat.tool.noOutput");
}

/**
 * Capsule pill (auto width, fully rounded) for the capsule-minimal mode.
 * Anatomy mirrors the original: tone-colored 12px icon + tool name + 11px status glyph (✓ / ✗ / spinner / dash).
 */
function CapsulePill({
	call,
	result,
	durationMs,
	startedAt,
	running,
	expanded,
	onToggle,
}: {
	call: ToolCallBlock;
	result?: ToolResultMessage;
	durationMs?: number;
	/** Live overlay without a persisted result yet: show elapsed time from this timestamp. */
	startedAt?: number;
	running?: boolean;
	expanded: boolean;
	onToggle: () => void;
}) {
	const { t } = useI18n();
	const { icon, tone } = toolVisual(call.name);
	const ms = useElapsedMs(startedAt, durationMs);
	const nonZeroExit = nonZeroExitCodeOfToolResult(call.name, result);
	const state = result ? (nonZeroExit !== null ? "warn" : result.isError ? "err" : "ok") : running ? "run" : "pending";
	const stateLabel = result ? (nonZeroExit !== null ? t("chat.status.exitCode", { code: nonZeroExit }) : result.isError ? t("chat.status.failed") : t("chat.status.completed")) : running ? t("chat.status.running") : t("chat.tool.noResult");
	const durationText = formatDuration(ms);
	return (
		<button
			type="button"
			className={`capsule toolcall tone-${tone} ${state}${expanded ? " open" : ""}`}
			title={t("chat.tool.capsulePillTitle", { head: `${call.name}${argsSummary(call.args) ? `(${argsSummary(call.args)})` : "()"}`, state: stateLabel, dur: durationText ? t("chat.tool.durSuffix", { duration: durationText }) : "", action: expanded ? t("chat.common.collapse") : t("chat.common.expand") })}
			aria-expanded={expanded}
			onClick={onToggle}
		>
			<span className="capsule-icon">
				<Icon optical name={icon} size={12} />
			</span>
			<span className="capsule-name">{toolDisplayName(call.name)}</span>
			{durationText && <span className="capsule-duration">{durationText}</span>}
			<span className="capsule-status" aria-label={stateLabel}>
				{running ? (
					<Icon optical name="spinner" size={12} className="spin" />
				) : (
					<Icon
						optical
						name={state === "err" ? "x" : state === "warn" ? "alert" : state === "ok" ? "check" : "minus"}
						size={12}
					/>
				)}
			</span>
		</button>
	);
}

/** Thinking capsule: purple cpu icon + “思考” + check (or spinner while the model is still thinking). */
function ThinkingPill({
	length,
	durationMs,
	expanded,
	onToggle,
}: {
	length: number;
	durationMs?: number;
	expanded: boolean;
	onToggle: () => void;
}) {
	const { t } = useI18n();
	return (
		<button
			type="button"
			className={`capsule thinking ok${expanded ? " open" : ""}`}
			title={t("chat.thinking.capsulePillTitle", { count: length, dur: durationMs !== undefined ? t("chat.tool.durSuffix", { duration: formatDuration(durationMs) }) : "", action: expanded ? t("chat.common.collapse") : t("chat.common.expand") })}
			aria-expanded={expanded}
			onClick={onToggle}
		>
			<span className="capsule-icon">
				<Icon optical name="cpu" size={12} />
			</span>
			<span className="capsule-name">{t("chat.thinking.name")}</span>
			{durationMs !== undefined && <span className="capsule-duration">{formatDuration(durationMs)}</span>}
			<span className="capsule-status" aria-label={t("chat.status.completed")}>
				<Icon optical name="check" size={12} />
			</span>
		</button>
	);
}

export interface CapsuleSource {
	readonly id: string;
	readonly message: AssistantMessage;
	/** Optional subset of content blocks (lets several steps share one continuous capsule flow). */
	readonly blocks?: readonly ContentBlock[];
}

export type AssistantFlowBlock =
	| { readonly kind: "text"; readonly key: string; readonly text: string }
	| { readonly kind: "capsules"; readonly key: string; readonly sources: readonly CapsuleSource[] };

/** In-flight capsule pill for a tool call that is not yet persisted in the transcript. */
export interface LiveCapsuleTool {
	readonly callId: string;
	readonly name: string;
	readonly state: "running" | "done" | "err" | "warn";
	readonly startedAt?: number;
	readonly durationMs?: number;
	readonly exitCode?: number;
}

/**
 * Pills of the in-flight step (streaming thinking / tools not yet persisted into an assistant
 * entry). Rendered at the tail of a capsule flow so they sit inline with the persisted pills and
 * keep that position once the step is committed.
 */
export interface AssistantLiveTail {
	readonly thinking?: { readonly startedAt?: number; readonly durationMs?: number };
	readonly tools: readonly LiveCapsuleTool[];
}

const NO_CAPSULE_SOURCES: readonly CapsuleSource[] = [];

interface CapsuleFlowProps {
	sources: readonly CapsuleSource[];
	live?: AssistantLiveTail;
	toolResults?: ReadonlyMap<string, ToolResultMessage>;
	toolDurations?: ReadonlyMap<string, number>;
	liveTools?: LiveToolMap;
	subagents?: ReadonlyMap<string, SubagentRun>;
	onOpenSubagent?: (run: SubagentRun) => void;
	onCancelSubagent?: (run: SubagentRun) => void;
	onPreviewFile?: (path: string) => void;
	onOpenAcpTask?: (taskId: string) => void;
}

/**
 * The wrapping capsule flow: thinking + tool calls of one or more assistant steps rendered in content order
 * as compact pills; a clicked pill expands its detail panel as a full-width item directly below that pill.
 */
export function CapsuleFlow({
	sources,
	live,
	toolResults,
	toolDurations,
	liveTools,
	subagents,
	onOpenSubagent,
	onCancelSubagent,
	onPreviewFile,
	onOpenAcpTask,
}: CapsuleFlowProps) {
	const { t } = useI18n();
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const autoExpandedRef = useRef<Set<string>>(new Set());
	// Failed tool calls open their detail card once automatically (user can still collapse them afterwards).
	useEffect(() => {
		const toOpen: string[] = [];
		for (const source of sources) {
			for (const block of source.blocks ?? source.message.content) {
				if (block.type !== "tool_call") continue;
				const key = `${source.id}:${block.callId}`;
				if (autoExpandedRef.current.has(key)) continue;
				const result = toolResults?.get(block.callId) ?? liveResultOf(block, liveTools?.get(block.callId));
				if (result?.isError) {
					autoExpandedRef.current.add(key);
					toOpen.push(key);
				}
			}
		}
		if (toOpen.length === 0) return;
		setExpanded((prev) => {
			const next = new Set(prev);
			for (const id of toOpen) next.add(id);
			return next;
		});
	}, [sources, toolResults, liveTools]);
	const toggle = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	const items: ReactNode[] = [];
	for (const source of sources) {
		let thinkingIndex = 0;
		for (const block of source.blocks ?? source.message.content) {
			if (block.type === "thinking") {
				const text = block.thinking ?? "";
				if (!text.trim()) continue;
				const key = `${source.id}:thinking:${thinkingIndex++}`;
				const open = expanded.has(key);
				items.push(
					<Fragment key={key}>
						<ThinkingPill length={text.length} durationMs={block.durationMs} expanded={open} onToggle={() => toggle(key)} />
						{open && (
							<div className="capsule-body thinking-card block-card open">
								<button
									type="button"
									className="block-head"
									title={t("chat.thinking.collapseProcess")}
									aria-expanded={true}
									onClick={() => toggle(key)}
								>
									<Icon optical name="feather" size={12} />
									<span className="block-label">{t("chat.thinking.process")}</span>
									<span className="block-meta">
										{t("chat.unit.chars", { count: text.length })} · {t("chat.unit.lines", { count: text.split(/\r?\n/).length })}
									</span>
									{block.durationMs !== undefined && (
										<span className="tool-duration" data-tip={t("chat.thinking.durationTip")}>
											<Icon name="clock" size={11} /> {formatDuration(block.durationMs)}
										</span>
									)}
									<span className="spacer" />
									<Icon name="chevron-down" size={12} className="block-chevron open" />
								</button>
								<div className="block-body detail-body">
									<ThinkingDetail text={text} durationMs={block.durationMs} />
								</div>
							</div>
						)}
					</Fragment>,
				);
			} else if (block.type === "tool_call") {
				const call = block;
				const key = `${source.id}:${call.callId}`;
				const persisted = toolResults?.get(call.callId);
				const live = liveTools?.get(call.callId);
				// While the tool is executing (or just finished, before the transcript refresh) the live overlay
				// enriches the SAME pill that represents its tool_call — no second live pill is rendered.
				const result = persisted ?? liveResultOf(call, live);
				const durationMs = toolDurations?.get(call.callId) ?? live?.durationMs;
				const running = !result && live?.status === "running";
				const startedAt = live?.startedAt;
				const run = call.name === "spawn_subagent" ? subagents?.get(call.callId) : undefined;
				const isOpen = expanded.has(key);
				const pill = run ? (
					(() => {
						const state = run.status === "running" ? "pending" : run.status === "done" ? "ok" : "err";
						return (
							<button
								type="button"
								className={`capsule toolcall tone-agent ${state}${isOpen ? " open" : ""}`}
								title={t("chat.subagent.capsuleTitle", { title: run.title, status: subagentStatusLabel(run.status), action: isOpen ? t("chat.common.collapse") : t("chat.common.expand") })}
								aria-expanded={isOpen}
								onClick={() => toggle(key)}
							>
								<span className="capsule-icon">
									<Icon optical name="layers" size={12} />
								</span>
								<span className="capsule-name">{t("chat.subagent.name")} · {run.title}</span>
								{run.depth > 1 && <span className="capsule-duration">{t("chat.subagent.depth", { depth: run.depth })}</span>}
								<span className="capsule-status" aria-label={subagentStatusLabel(run.status)}>
									<Icon
										optical
										name={subagentStatusIcon(run.status)}
										size={12}
										className={run.status === "running" ? "spin" : undefined}
									/>
								</span>
							</button>
						);
					})()
				) : (
					<CapsulePill
						call={call}
						result={result}
						durationMs={durationMs}
						startedAt={startedAt}
						running={running}
						expanded={isOpen}
						onToggle={() => toggle(key)}
					/>
				);
				let detail: ReactNode = null;
				if (isOpen) {
					if (run) {
						detail = (
							<div className="capsule-body tool-detail-card subagent-body">
								<SubagentCard run={run} onOpen={onOpenSubagent} onCancel={onCancelSubagent} />
							</div>
						);
					} else {
						detail = (
							<div className={`capsule-body tool-detail-card${result?.isError && nonZeroExitCodeOfToolResult(call.name, result) === null ? " err" : ""}`}>
								{call.name === "question" ? (
									<>
										<div className="capsule-body-title">
											{toolDisplayName(call.name)}
											{durationMs !== undefined ? ` · ${formatDuration(durationMs)}` : ""}
										</div>
										<QuestionDetail call={call} result={result} />
									</>
								) : (
									<ToolDetailSections
										title={toolDisplayName(call.name)}
										call={call}
										result={result}
										durationMs={durationMs}
										onPreviewFile={onPreviewFile}
										onOpenAcpTask={onOpenAcpTask}
									/>
								)}
							</div>
						);
					}
				}
				items.push(
					<Fragment key={key}>
						{call.name === "bash" && !result ? (
							// 胶囊与「关闭 bash」属于同一个换行单元：按钮不能自己换到下一行，否则工具结束时整行塌掉会让对话跳一下。
							<span className="capsule-unit">
								{pill}
								<BashCloseButton callId={call.callId} running compact />
							</span>
						) : (
							pill
						)}
						{detail}
					</Fragment>,
				);
			}
		}
	}
	if (hasLiveTailPills(live)) {
		// Same order the persisted step will take: thinking first, then its tool calls in arrival order.
		if (live.thinking) {
			items.push(
				<LiveThinkingCapsule
					key="live:thinking"
					startedAt={live.thinking.startedAt}
					durationMs={live.thinking.durationMs}
				/>,
			);
		}
		for (const tool of live.tools) {
			items.push(
				<LiveToolCapsule
					key={`live:${tool.callId}`}
					name={tool.name}
					state={tool.state}
					startedAt={tool.startedAt}
					durationMs={tool.durationMs}
					callId={tool.callId}
					{...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {})}
				/>,
			);
		}
	}
	if (items.length === 0) return null;
	return <div className="capsule-flow">{items}</div>;
}

/** Whether a live tail carries any visible pill. */
export function hasLiveTailPills(live: AssistantLiveTail | undefined): live is AssistantLiveTail {
	return !!live && (!!live.thinking || live.tools.length > 0);
}

export interface AssistantFlowProps {
	/** Last assistant entry id of the run (the DOM anchor). */
	entryId: string;
	blocks: readonly AssistantFlowBlock[];
	/** Live pills of the in-flight step, appended to the flow tail (no separate row/new line). */
	live?: AssistantLiveTail;
	/** Text of the final assistant message, copied by the copy control. */
	copyMarkdown?: string;
	toolResults?: ReadonlyMap<string, ToolResultMessage>;
	toolDurations?: ReadonlyMap<string, number>;
	liveTools?: LiveToolMap;
	subagents?: ReadonlyMap<string, SubagentRun>;
	onOpenSubagent?: (run: SubagentRun) => void;
	onCancelSubagent?: (run: SubagentRun) => void;
	onPreviewFile?: (path: string) => void;
	onOpenAcpTask?: (taskId: string) => void;
	actions?: MessageItemActions;
}

/**
 * One assistant turn in capsule (极简) mode: prose blocks and capsule flows in content order, with
 * capsules from consecutive tool steps merged into ONE continuous wrapping flow. Only the final
 * assistant message carries hover actions (copy the reply body / fork the conversation).
 */
function AssistantFlowView({
	entryId,
	blocks,
	live,
	copyMarkdown,
	toolResults,
	toolDurations,
	liveTools,
	subagents,
	onOpenSubagent,
	onCancelSubagent,
	onPreviewFile,
	onOpenAcpTask,
	actions,
}: AssistantFlowProps) {
	const { t } = useI18n();
	const disabled = Boolean(actions?.disabled);
	const canFork = Boolean(actions?.onFork) && !disabled;
	const canCopy = actions?.canCopy !== false && Boolean(copyMarkdown?.trim());
	const plainMarkdown = useMemo(() => (canCopy && copyMarkdown ? markdownToPlainText(copyMarkdown) : ""), [canCopy, copyMarkdown]);
	const lastBlock = blocks[blocks.length - 1];
	const liveOnHead = lastBlock?.kind === "capsules" ? live : undefined;
	const liveOnTail = lastBlock?.kind !== "capsules" && hasLiveTailPills(live) ? live : undefined;
	return (
		<div className="msg msg-assistant display-capsule assistant-flow" data-entry-id={entryId}>
			<div className="msg-assistant-body">
				{blocks.map((block, index) =>
					block.kind === "text" ? (
						<MarkdownBody key={block.key} className="text-block md-body" text={block.text} onPreviewFile={onPreviewFile} />
					) : (
						<CapsuleFlow
							key={block.key}
							sources={block.sources}
							live={block === lastBlock ? liveOnHead : undefined}
							toolResults={toolResults}
							toolDurations={toolDurations}
							liveTools={liveTools}
							subagents={subagents}
							onOpenSubagent={onOpenSubagent}
							onCancelSubagent={onCancelSubagent}
							onPreviewFile={onPreviewFile}
							onOpenAcpTask={onOpenAcpTask}
						/>
					),
				)}
				{liveOnTail && (
					<CapsuleFlow
						key="assistant-flow:live-tail"
						sources={NO_CAPSULE_SOURCES}
						live={liveOnTail}
						toolResults={toolResults}
						toolDurations={toolDurations}
						liveTools={liveTools}
						subagents={subagents}
						onOpenSubagent={onOpenSubagent}
						onCancelSubagent={onCancelSubagent}
						onPreviewFile={onPreviewFile}
						onOpenAcpTask={onOpenAcpTask}
					/>
				)}
			</div>
			{(canFork || canCopy) && (
				<div className="msg-actions">
					{canFork && (
						<button
							type="button"
							className="msg-action"
							title={t("chat.fork.fromReplyTitle")}
							aria-label={t("chat.common.branch")}
							onClick={() => actions?.onFork?.()}
						>
							<Icon name="link" size={13} />
						</button>
					)}
					{canCopy && copyMarkdown && <CopyControl markdown={copyMarkdown} plain={plainMarkdown} />}
				</div>
			)}
		</div>
	);
}

function liveToolsEqualForIds(
	prev: ReadonlyMap<string, LiveToolState> | undefined,
	next: ReadonlyMap<string, LiveToolState> | undefined,
	ids: readonly string[],
): boolean {
	if (prev === next) return true;
	for (const id of ids) {
		const a = prev?.get(id);
		const b = next?.get(id);
		if (a === b) continue;
		if (!a || !b) return false;
		if (
			a.status !== b.status ||
			a.startedAt !== b.startedAt ||
			a.durationMs !== b.durationMs ||
			a.output !== b.output ||
			a.isError !== b.isError
		) {
			return false;
		}
	}
	return true;
}

function flowToolCallIds(blocks: readonly AssistantFlowBlock[]): string[] {
	const ids: string[] = [];
	for (const block of blocks) {
		if (block.kind !== "capsules") continue;
		for (const source of block.sources) {
			for (const item of source.blocks ?? source.message.content) {
				if (item.type === "tool_call") ids.push(item.callId);
			}
		}
	}
	return ids;
}

function flowSubagentCallIds(blocks: readonly AssistantFlowBlock[]): string[] {
	const ids: string[] = [];
	for (const block of blocks) {
		if (block.kind !== "capsules") continue;
		for (const source of block.sources) {
			for (const item of source.blocks ?? source.message.content) {
				if (item.type === "tool_call" && item.name === "spawn_subagent") ids.push(item.callId);
			}
		}
	}
	return ids;
}

function sameSubagentRunsForIds(
	prev: ReadonlyMap<string, SubagentRun> | undefined,
	next: ReadonlyMap<string, SubagentRun> | undefined,
	ids: readonly string[],
): boolean {
	if (prev === next) return true;
	for (const id of ids) {
		const a = prev?.get(id);
		const b = next?.get(id);
		if (a === b) continue;
		if (!a || !b) return false;
		if (JSON.stringify(a) !== JSON.stringify(b)) return false;
	}
	return true;
}

function sameMapValuesForIds<T>(
	prev: ReadonlyMap<string, T> | undefined,
	next: ReadonlyMap<string, T> | undefined,
	ids: readonly string[],
): boolean {
	if (prev === next) return true;
	for (const id of ids) {
		if (prev?.get(id) !== next?.get(id)) return false;
	}
	return true;
}

export const AssistantFlow = memo(function AssistantFlow(props: AssistantFlowProps) {
	return <AssistantFlowView {...props} />;
}, assistantFlowPropsEqual);

function liveTailEqual(prev: AssistantLiveTail | undefined, next: AssistantLiveTail | undefined): boolean {
	if (prev === next) return true;
	if (!prev || !next) return false;
	if (Boolean(prev.thinking) !== Boolean(next.thinking)) return false;
	if (prev.thinking && (prev.thinking.startedAt !== next.thinking?.startedAt || prev.thinking.durationMs !== next.thinking?.durationMs)) {
		return false;
	}
	if (prev.tools.length !== next.tools.length) return false;
	for (let i = 0; i < prev.tools.length; i++) {
		const a = prev.tools[i];
		const b = next.tools[i];
		if (
			a.callId !== b.callId ||
			a.name !== b.name ||
			a.state !== b.state ||
			a.startedAt !== b.startedAt ||
			a.durationMs !== b.durationMs
		) {
			return false;
		}
	}
	return true;
}

function assistantFlowPropsEqual(prev: AssistantFlowProps, next: AssistantFlowProps): boolean {
	if (
		prev.entryId !== next.entryId ||
		prev.blocks !== next.blocks ||
		(prev.live !== next.live && !liveTailEqual(prev.live, next.live)) ||
		prev.copyMarkdown !== next.copyMarkdown ||
		prev.actions !== next.actions ||
		prev.onOpenSubagent !== next.onOpenSubagent ||
		prev.onCancelSubagent !== next.onCancelSubagent ||
		prev.onPreviewFile !== next.onPreviewFile ||
		prev.onOpenAcpTask !== next.onOpenAcpTask
	) {
		return false;
	}
	const callIds = flowToolCallIds(prev.blocks);
	if (!sameMapValuesForIds(prev.toolResults, next.toolResults, callIds)) return false;
	if (!sameMapValuesForIds(prev.toolDurations, next.toolDurations, callIds)) return false;
	if (!sameSubagentRunsForIds(prev.subagents, next.subagents, flowSubagentCallIds(prev.blocks))) return false;
	if (prev.liveTools === next.liveTools) return true;
	return liveToolsEqualForIds(prev.liveTools, next.liveTools, callIds);
}

function AssistantView({
	message,
	toolResults,
	toolDurations,
	liveTools,
	display,
	subagents,
	onOpenSubagent,
	onCancelSubagent,
	onPreviewFile,
	onOpenAcpTask,
}: {
	message: AssistantMessage;
	toolResults?: ReadonlyMap<string, ToolResultMessage>;
	toolDurations?: ReadonlyMap<string, number>;
	liveTools?: LiveToolMap;
	display: MessageDisplay;
	subagents?: ReadonlyMap<string, SubagentRun>;
	onOpenSubagent?: (run: SubagentRun) => void;
	onCancelSubagent?: (run: SubagentRun) => void;
	onPreviewFile?: (path: string) => void;
	onOpenAcpTask?: (taskId: string) => void;
}) {
	const { t } = useI18n();
	const thinking = message.content.filter((b): b is Extract<ContentBlock, { type: "thinking" }> => b.type === "thinking");
	const tools = message.content.filter((b): b is Extract<ContentBlock, { type: "tool_call" }> => b.type === "tool_call");
	const texts = message.content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text");
	const thinkingText = thinking.map((b) => b.thinking).join("\n\n");
	const thinkingDurationMs = thinking.some((b) => b.durationMs !== undefined)
		? thinking.reduce((sum, b) => sum + (b.durationMs ?? 0), 0)
		: undefined;

	const errorBlock = message.errorMessage ? (
		<div className="msg-error">
			<Icon name="x" size={13} />
			<span className="grow">{message.errorMessage}</span>
		</div>
	) : null;

	if (display === "normal") {
		return (
			<>
				{thinkingText && (
					<BlockCard
						icon="feather"
						label={t("chat.thinking.process")}
						meta={`${t("chat.unit.chars", { count: thinkingText.length })} · ${t("chat.unit.lines", { count: thinkingText.split(/\r?\n/).length })}`}
						preview={<BlockPreview text={thinkingText} markdown />}
						extra={
							thinkingDurationMs !== undefined ? (
								<span className="tool-duration" data-tip={t("chat.thinking.durationTip")}>
									<Icon name="clock" size={11} /> {formatDuration(thinkingDurationMs)}
								</span>
							) : undefined
						}
						tone="thinking"
						bodyClassName="detail-body"
						defaultOpen={false}
						title={t("chat.thinking.process")}
					>
						<ThinkingDetail text={thinkingText} durationMs={thinkingDurationMs} />
					</BlockCard>
				)}
				{texts.map((b, i) => (
					<MarkdownBody key={`text-${i}`} className="text-block md-body" text={b.text} onPreviewFile={onPreviewFile} />
				))}
				{tools.map((call) => {
					const persisted = toolResults?.get(call.callId);
					const live = liveTools?.get(call.callId);
					const result = persisted ?? liveResultOf(call, live);
					const durationMs = toolDurations?.get(call.callId) ?? live?.durationMs;
					const running = !result && live?.status === "running";
					const run = call.name === "spawn_subagent" ? subagents?.get(call.callId) : undefined;
					if (run) {
						return <SubagentCard key={call.callId} run={run} onOpen={onOpenSubagent} onCancel={onCancelSubagent} />;
					}
					const stateText = result ? (result.isError ? t("chat.status.failed") : t("chat.status.completed")) : running ? t("chat.status.running") : t("chat.tool.calling");
					const argPreview = toolMetaText(call, (k: string) => tDynamic(k));
					return (
						<BlockCard
							key={call.callId}
							icon={toolVisual(call.name).icon}
							label={toolDisplayName(call.name)}
							meta={stateText}
							preview={argPreview ? <BlockPreview text={argPreview} mono /> : undefined}
							extra={
								durationMs !== undefined ? (
									<span className={`tool-duration${result?.isError ? " err" : " ok"}`} data-tip={t("chat.tool.callDurationTip")}>
										<Icon name="clock" size={11} /> {formatDuration(durationMs)}
									</span>
								) : running && live?.startedAt !== undefined ? (
									<LiveElapsed startedAt={live.startedAt} />
								) : undefined
							}
							tone={result?.isError ? "err" : undefined}
							bodyClassName="detail-body"
							defaultOpen={call.name === "question" && !result}
							title={`${call.name} · ${stateText}`}
						>
							{call.name === "question" ? (
								<QuestionDetail call={call} result={result} />
							) : (
								<ToolDetailSections
									call={call}
									result={result}
									durationMs={durationMs}
									showDuration={false}
									onPreviewFile={onPreviewFile}
									onOpenAcpTask={onOpenAcpTask}
								/>
							)}
						</BlockCard>
					);
				})}
				{errorBlock}
				{message.stopReason === "aborted" && !message.errorMessage && texts.length === 0 && tools.length === 0 && (
					<div className="faint" style={{ fontSize: 12 }}>
						{t("chat.status.aborted")}
					</div>
				)}
			</>
		);
	}

	// capsule-minimal mode: prose first, then the capsule flow (thinking / tool pills in content order,
	// with expanded detail panels inline right below their pill).
	return (
		<>
			{texts.map((b, i) => (
				<MarkdownBody key={`text-${i}`} className="text-block md-body" text={b.text} onPreviewFile={onPreviewFile} />
			))}
			<CapsuleFlow
				sources={[{ id: "message", message }]}
				toolResults={toolResults}
				toolDurations={toolDurations}
				liveTools={liveTools}
				subagents={subagents}
				onOpenSubagent={onOpenSubagent}
				onCancelSubagent={onCancelSubagent}
				onPreviewFile={onPreviewFile}
				onOpenAcpTask={onOpenAcpTask}
			/>
			{errorBlock}
			{message.stopReason === "aborted" && !message.errorMessage && texts.length === 0 && tools.length === 0 && (
				<div className="faint" style={{ fontSize: 12 }}>
					{t("chat.status.aborted")}
				</div>
			)}
		</>
	);
}

/** Standalone tool result block in normal mode (fallback for results whose tool_call is absent). */
function ToolResultCard({ message }: { message: ToolResultMessage }) {
	const { t } = useI18n();
	const output = toolOutput(message, (k: string) => tDynamic(k));
	const lines = output.split(/\r?\n/).length;
	const nonZeroExit = nonZeroExitCodeOfToolResult(message.toolName, message);
	return (
		<BlockCard
			icon={toolVisual(message.toolName).icon}
			label={toolDisplayName(message.toolName)}
			meta={nonZeroExit !== null ? t("chat.status.exitCode", { code: nonZeroExit }) : message.isError ? t("chat.status.execFailed") : t("chat.unit.lines", { count: lines })}
			preview={<BlockPreview text={output} mono />}
			tone={nonZeroExit !== null ? "warn" : message.isError ? "err" : undefined}
			body={output}
			bodyClassName="tool-result-body"
			defaultOpen={false}
			title={nonZeroExit !== null ? t("chat.tool.nonZeroExitTitle", { code: nonZeroExit }) : message.isError ? t("chat.tool.resultFailed") : t("chat.tool.resultExpandTitle")}
		/>
	);
}

/** Standalone tool result pill (capsule mode, when no matching tool_call is visible). */
function ToolResultPill({ message }: { message: ToolResultMessage }) {
	const { t } = useI18n();
	const [open, setOpen] = useState(message.isError);
	const output = toolOutput(message, (k: string) => tDynamic(k));
	const { icon, tone } = toolVisual(message.toolName);
	const nonZeroExit = nonZeroExitCodeOfToolResult(message.toolName, message);
	const state = nonZeroExit !== null ? "warn" : message.isError ? "err" : "ok";
	const statusLabel = nonZeroExit !== null ? t("chat.status.exitCode", { code: nonZeroExit }) : message.isError ? t("chat.status.execFailed") : t("chat.status.completed");
	return (
		<>
			<button
				type="button"
				className={`capsule toolcall tone-${tone} ${state}${open ? " open" : ""}`}
				title={t("chat.tool.resultPillTitle", { name: message.toolName, state: statusLabel, action: open ? t("chat.common.collapse") : t("chat.common.expand") })}
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
			>
				<span className="capsule-icon">
					<Icon optical name={icon} size={12} />
				</span>
				<span className="capsule-name">{message.toolName}</span>
				<span className="capsule-status" aria-label={statusLabel}>
					<Icon optical name={nonZeroExit !== null ? "alert" : message.isError ? "x" : "check"} size={12} />
				</span>
			</button>
			{open && (
				<div className={`capsule-body${message.isError && nonZeroExit === null ? " err" : ""}`}>
					<div className="capsule-body-title">{t("chat.tool.outputSuffix", { name: message.toolName })}</div>
					{output}
				</div>
			)}
		</>
	);
}

function MessageItemView({
	entry,
	display = "capsule",
	toolResults,
	toolDurations,
	liveTools,
	subagents,
	onOpenSubagent,
	onCancelSubagent,
	onPreviewFile,
	onOpenConversation,
	onOpenAcpTask,
	onUploadFiles,
	actions,
	compact,
	imageBase,
}: MessageItemProps) {
	const { t } = useI18n();
	const { message, id } = entry;
	const [editing, setEditing] = useState(false);
	// Keyed on the joined text (primitive), so transcript refreshes that recreate message objects with
	// identical prose don't rerun the plain-text regex over long replies.
	const assistantText =
		message.role === "assistant"
			? message.content
					.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
					.map((b) => b.text)
					.join("\n\n")
			: "";
	const assistantPlain = useMemo(() => markdownToPlainText(assistantText), [assistantText]);

	if (message.role === "user") {
		const text = userText(message);
		const images = userImages(message);
		const notice = noticeOf(text);
		const disabled = Boolean(actions?.disabled);
		const canReask = Boolean(actions?.onReask) && !disabled && !notice;
		const canEdit = Boolean(actions?.onEditReask) && !disabled && !notice;
		const canFork = Boolean(actions?.onFork) && !disabled;

		return (
			<div className={`msg msg-user ${editing ? "msg-editing" : ""}`} data-entry-id={id}>
				{editing ? (
					<UserMessageEditor
						initialText={text}
						onPreviewFile={onPreviewFile}
						onUploadFiles={onUploadFiles}
						onCancel={() => setEditing(false)}
						onSubmit={(next) => {
							setEditing(false);
							actions?.onEditReask?.(next);
						}}
					/>
				) : (
					<>
						{notice && (
							<div className={`msg-notice-badge ${notice.kind}`}>
								<Icon name={notice.kind === "subagent" ? "layers" : "chat"} size={11} /> {t((notice.labelKey) as MessageKey)}
							</div>
						)}
						<div className={`msg-user-body${notice ? " notice" : ""}`}>
							{images.length > 0 && (
								<div className="msg-user-images">
									{images.map((img, index) => {
										const src = img.data
											? `data:${img.mimeType};base64,${img.data}`
											: imageBase
												? `${imageBase}/${encodeURIComponent(id)}/images/${index}`
												: "";
										if (!src) return null;
										return (
											<ImageLightbox
												key={`${id}-image-${index}`}
												src={src}
												alt={t("chat.image.alt", { num: index + 1 })}
												className="msg-user-image"
											/>
										);
									})}
								</div>
							)}
							{text && <MessageText text={text} onPreviewFile={onPreviewFile} onOpenConversation={onOpenConversation} />}
						</div>
					</>
				)}
				{!editing && (canReask || canEdit || canFork) && (
					<div className="msg-actions">
						{canReask && (
							<button type="button" className="msg-action" title={t("chat.msg.reaskTitle")} aria-label={t("chat.msg.reaskAria")} onClick={() => actions?.onReask?.()}>
								<Icon name="refresh" size={13} />
							</button>
						)}
						{canEdit && (
							<button
								type="button"
								className="msg-action"
								title={t("chat.msg.editReask")}
								aria-label={t("chat.msg.editReask")}
								onClick={() => setEditing(true)}
							>
								<Icon name="edit" size={13} />
							</button>
						)}
						{canFork && (
							<button type="button" className="msg-action" title={t("chat.fork.fromMessageTitle")} aria-label={t("chat.common.branch")} onClick={() => actions?.onFork?.()}>
								<Icon name="link" size={13} />
							</button>
						)}
						<CopyControl markdown={text} plain={text} />
					</div>
				)}
			</div>
		);
	}

	if (message.role === "assistant") {
		const copyMarkdown = assistantText;
		const copyPlain = assistantPlain;
		const visible =
			message.content.some((b) => b.type !== "thinking") || Boolean(message.errorMessage) || message.stopReason === "error";
		if (!visible) return null;
		const disabled = Boolean(actions?.disabled);
		const canFork = Boolean(actions?.onFork) && !disabled;
		const canCopy = actions?.canCopy !== false && copyMarkdown.trim().length > 0;
		return (
			<div className={`msg msg-assistant display-${display}${compact ? " compact" : ""}`} data-entry-id={id}>
				<div className="msg-assistant-body">
					<AssistantView
						message={message}
						toolResults={toolResults}
						toolDurations={toolDurations}
						liveTools={liveTools}
						display={display}
						subagents={subagents}
						onOpenSubagent={onOpenSubagent}
						onCancelSubagent={onCancelSubagent}
						onPreviewFile={onPreviewFile}
						onOpenAcpTask={onOpenAcpTask}
					/>
				</div>
				<div className="msg-actions">
					{canFork && (
						<button type="button" className="msg-action" title={t("chat.fork.fromReplyTitle")} aria-label={t("chat.common.branch")} onClick={() => actions?.onFork?.()}>
							<Icon name="link" size={13} />
						</button>
					)}
					{canCopy && <CopyControl markdown={copyMarkdown} plain={copyPlain} />}
					<Slot slot="message.actions" />
				</div>
			</div>
		);
	}

	// tool_result
	if (display === "normal") {
		return (
			<div className="msg msg-tool" data-entry-id={id}>
				<ToolResultCard message={message} />
			</div>
		);
	}
	return (
		<div className="msg msg-tool" data-entry-id={id}>
			<div className="capsule-row">
				<ToolResultPill message={message} />
			</div>
		</div>
	);
}

function entryToolCallIds(entry: MessageEntryRef): string[] {
	const message = entry.message;
	if (message.role === "tool_result") return [message.callId];
	if (message.role !== "assistant") return [];
	const ids: string[] = [];
	for (const block of message.content) {
		if (block.type === "tool_call") ids.push(block.callId);
	}
	return ids;
}

function entrySubagentCallIds(entry: MessageEntryRef): string[] {
	const message = entry.message;
	if (message.role !== "assistant") return [];
	const ids: string[] = [];
	for (const block of message.content) {
		if (block.type === "tool_call" && block.name === "spawn_subagent") ids.push(block.callId);
	}
	return ids;
}

function messageItemPropsEqual(prev: MessageItemProps, next: MessageItemProps): boolean {
	if (
		prev.entry !== next.entry ||
		prev.display !== next.display ||
		prev.compact !== next.compact ||
		prev.imageBase !== next.imageBase ||
		prev.actions !== next.actions ||
		prev.onOpenSubagent !== next.onOpenSubagent ||
		prev.onCancelSubagent !== next.onCancelSubagent ||
		prev.onPreviewFile !== next.onPreviewFile ||
		prev.onOpenAcpTask !== next.onOpenAcpTask ||
		prev.onUploadFiles !== next.onUploadFiles
	) {
		return false;
	}
	const callIds = entryToolCallIds(prev.entry);
	if (!sameMapValuesForIds(prev.toolResults, next.toolResults, callIds)) return false;
	if (!sameMapValuesForIds(prev.toolDurations, next.toolDurations, callIds)) return false;
	if (!sameSubagentRunsForIds(prev.subagents, next.subagents, entrySubagentCallIds(prev.entry))) return false;
	if (prev.liveTools === next.liveTools) return true;
	return liveToolsEqualForIds(prev.liveTools, next.liveTools, callIds);
}

export const MessageItem = memo(MessageItemView, messageItemPropsEqual);

/** Live tool capsule (streaming): running (amber + spinner), done (✓ green) or error (✗ red), with elapsed time. */
export function LiveToolCapsule({
	name,
	state,
	startedAt,
	durationMs,
	exitCode,
	callId,
}: {
	name: string;
	state: "running" | "done" | "err" | "warn";
	startedAt?: number;
	durationMs?: number;
	exitCode?: number;
	callId?: string;
}) {
	const { t } = useI18n();
	const { icon, tone } = toolVisual(name || "terminal");
	const ms = useElapsedMs(startedAt, durationMs);
	return (
		<span
			className={`capsule toolcall tone-${tone} ${state === "running" ? "run" : state}`}
			style={{ cursor: "default" }}
			title={exitCode !== undefined ? t("chat.status.exitCode", { code: exitCode }) : undefined}
		>
			<span className="capsule-icon">
				<Icon optical name={icon} size={12} />
			</span>
			<span className="capsule-name">{toolDisplayName(name) || t("chat.tool.fallbackName")}</span>
			{ms !== undefined && <span className="capsule-duration">{formatDuration(ms)}</span>}
			<span className="capsule-status">
				{state === "running" ? (
					<Icon optical name="spinner" size={12} className="spin" />
				) : (
					<Icon optical name={state === "err" ? "x" : state === "warn" ? "alert" : "check"} size={12} />
				)}
			</span>
			{name === "bash" && state === "running" && callId && (
				<BashCloseButton callId={callId} running compact />
			)}
		</span>
	);
}

/** Live thinking capsule (capsule mode): purple/accent cpu icon pulsing + spinner + elapsed time. */
export function LiveThinkingCapsule({ startedAt, durationMs }: { startedAt?: number; durationMs?: number }) {
	const { t } = useI18n();
	const ms = useElapsedMs(startedAt, durationMs);
	const done = durationMs !== undefined;
	return (
		<span className={`capsule thinking ${done ? "ok" : "run"}`} style={{ cursor: "default" }}>
			<span className="capsule-icon">
				<Icon optical name="cpu" size={12} />
			</span>
			<span className="capsule-name">{t("chat.thinking.name")}</span>
			{ms !== undefined && <span className="capsule-duration">{formatDuration(ms)}</span>}
			<span className="capsule-status">
				<Icon optical name={done ? "check" : "spinner"} size={12} className={done ? undefined : "spin"} />
			</span>
		</span>
	);
}

/**
 * Streaming thinking body of the live card: subscribes to the live thinking buffer itself, so new
 * thinking characters re-render only this text (and never the chat view).
 */
function LiveThinkingBody({ buffer }: { buffer: LiveTextBuffer }) {
	const text = useLiveText(buffer);
	return <LiveThinkingText text={text} />;
}

/**
 * Normal-mode live thinking card. Everything stays collapsed (the newest block is no longer auto-expanded
 * — an expanding/re-collapsing card made the transcript jump for no readable gain); instead the header
 * rolls the streaming thinking text so the newest thought is always visible in place.
 */
export function LiveThinkingCard({
	buffer,
	startedAt,
	durationMs,
}: {
	buffer: LiveTextBuffer;
	startedAt?: number;
	durationMs?: number;
}) {
	const { t } = useI18n();
	return (
		<BlockCard
			icon="feather"
			label={t("chat.live.thinkingInProgress")}
			preview={<LiveBlockPreview buffer={buffer} markdown />}
			extra={<LiveElapsed startedAt={startedAt} durationMs={durationMs} />}
			tone="thinking"
			defaultOpen={false}
			bodyClassName="detail-body"
			title={t("chat.thinking.liveTitle")}
		>
			<LiveThinkingBody buffer={buffer} />
		</BlockCard>
	);
}

/**
 * Streaming answer text of the in-flight step. Subscribes to the live answer buffer on its own so
 * streamed characters re-render one markdown body instead of the whole chat view.
 */
export function LiveAnswerTail({
	buffer,
	onPreviewFile,
}: {
	buffer: LiveTextBuffer;
	onPreviewFile?: (path: string) => void;
}) {
	const text = useLiveText(buffer);
	if (!text) return null;
	return <MarkdownBody className="text-block md-body live-md" text={text} onPreviewFile={onPreviewFile} streaming />;
}

export { argsSummary, copyText, plainTextOfMessage };
export type { ChatMessage };
