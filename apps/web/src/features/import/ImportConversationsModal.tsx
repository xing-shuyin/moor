import { useCallback, useEffect, useMemo, useState } from "react";
import type {
	ImportCandidate,
	ImportEngineId,
	ImportRunRecord,
	ImportRunsView,
	ImportScanResult,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { formatRelativeTime } from "../../format";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";

const ENGINE_OPTIONS: readonly { id: ImportEngineId; label: string; blurb: string }[] = [
	{ id: "pi", label: "pi", blurb: "~/.pi/agent/sessions（schema v3）" },
	{ id: "claude", label: "Claude Code", blurb: "~/.claude/projects" },
	{ id: "codex", label: "Codex", blurb: "~/.codex/sessions · archived_sessions" },
	{ id: "agy", label: "Antigravity", blurb: "conversation_summaries.db + brain/*" },
	{ id: "opencode", label: "OpenCode", blurb: "~/.local/share/opencode/opencode.db" },
	{ id: "dsh", label: "DSH", blurb: "~/.dsh/sessions" },
];

const STATUS_LABEL: Record<ImportCandidate["status"], string> = {
	new: "新会话",
	behind: "有更新",
	same: "已是最新",
};

const STATUS_TONE: Record<ImportCandidate["status"], string> = {
	new: "accent",
	behind: "amber",
	same: "",
};

export interface ImportConversationsModalProps {
	workspaces: Workspace[];
	defaultWorkspaceId?: string;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
	onImported: () => Promise<void> | void;
}

/**
 * Import old conversations into app:
 * - "外部引擎" tab: scan a local engine store (pi / claude / codex / agy / opencode / dsh), pick sessions, import;
 * - "导出文本" tab: paste a Markdown / neutral-JSONL export and create a new conversation.
 */
export function ImportConversationsModal({
	workspaces,
	defaultWorkspaceId,
	notify,
	onClose,
	onImported,
}: ImportConversationsModalProps) {
	const activeWorkspaces = useMemo(
		() => (workspaces.some((w) => !w.archivedAt) ? workspaces.filter((w) => !w.archivedAt) : workspaces),
		[workspaces],
	);
	const [tab, setTab] = useState<"engines" | "text">("engines");
	const [engine, setEngine] = useState<ImportEngineId>("pi");
	const [view, setView] = useState<ImportRunsView | null>(null);
	// External engines map each session to its source cwd automatically; pasted text falls back to the active project.
	const workspaceId =
		defaultWorkspaceId && activeWorkspaces.some((w) => w.id === defaultWorkspaceId)
			? defaultWorkspaceId
			: (activeWorkspaces[0]?.id ?? "");

	const [scan, setScan] = useState<ImportScanResult | null>(null);
	const [scanning, setScanning] = useState(false);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [applying, setApplying] = useState(false);
	const [lastRun, setLastRun] = useState<ImportRunRecord | null>(null);
	const [error, setError] = useState<string | null>(null);

	const [text, setText] = useState("");
	const [textTitle, setTextTitle] = useState("");
	const [importingText, setImportingText] = useState(false);

	const refreshView = useCallback(async () => {
		try {
			setView(await api.get<ImportRunsView>("/api/import/runs"));
		} catch (err) {
			setError(errorText(err));
		}
	}, []);

	const scanEngine = useCallback(async (target: ImportEngineId) => {
		setScanning(true);
		setError(null);
		try {
			const result = await api.post<ImportScanResult>("/api/import/scan", { engine: target });
			setScan(result);
			setSelected(new Set(result.candidates.filter((c) => c.status !== "same").map((c) => c.externalId)));
		} catch (err) {
			setScan(null);
			setError(errorText(err));
		} finally {
			setScanning(false);
		}
	}, []);

	useEffect(() => {
		void refreshView();
		void scanEngine("pi");
	}, [refreshView, scanEngine]);

	const switchEngine = (next: ImportEngineId) => {
		if (next === engine) return;
		setEngine(next);
		setScan(null);
		setSelected(new Set());
		setLastRun(null);
		void scanEngine(next);
	};

	const toggleCandidate = (externalId: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(externalId)) next.delete(externalId);
			else next.add(externalId);
			return next;
		});
	};

	const toggleAll = () => {
		const selectable = (scan?.candidates ?? []).filter((c) => c.status !== "same").map((c) => c.externalId);
		setSelected((prev) => (prev.size >= selectable.length ? new Set() : new Set(selectable)));
	};

	const applyImport = async () => {
		if (selected.size === 0 || applying) return;
		setApplying(true);
		setError(null);
		try {
			const run = await api.post<ImportRunRecord>("/api/import/apply", {
				engine,
				externalIds: [...selected],
			});
			setLastRun(run);
			const importedCount = run.applied.length;
			const failedCount = run.failed.length;
			if (importedCount > 0) {
				notify(`已导入 ${importedCount} 个对话${failedCount > 0 ? `，${failedCount} 个失败` : ""}`, failedCount > 0 ? "error" : "ok");
				await onImported();
			} else if (failedCount > 0) {
				notify(`导入失败：${run.failed[0]?.error ?? "未知错误"}`, "error");
			} else {
				notify("所选对话都已是最新", "info");
			}
			await Promise.all([refreshView(), scanEngine(engine)]);
		} catch (err) {
			setError(errorText(err));
		} finally {
			setApplying(false);
		}
	};

	const importText = async () => {
		if (!text.trim() || !workspaceId || importingText) return;
		setImportingText(true);
		setError(null);
		try {
			const result = await api.post<{ id: string; title: string; messages: number }>("/api/import/text", {
				text,
				workspaceId,
				...(textTitle.trim() ? { title: textTitle.trim() } : {}),
			});
			notify(`已导入「${result.title}」（${result.messages} 条消息）`, "ok");
			setText("");
			setTextTitle("");
			await onImported();
			await refreshView();
		} catch (err) {
			setError(errorText(err));
		} finally {
			setImportingText(false);
		}
	};

	const engines = view?.engines ?? ENGINE_OPTIONS.map((option) => ({ engine: option.id, available: false }));
	const availableById = new Map(engines.map((item) => [item.engine, item.available]));
	const runs = view?.runs ?? [];
	const selectableCount = (scan?.candidates ?? []).filter((c) => c.status !== "same").length;

	return (
		<Modal
			title="导入对话"
			meta={scan?.candidates ? `${scan.candidates.length} 个候选` : undefined}
			size="lg"
			onClose={onClose}
			footer={
				tab === "engines" ? (
					<div className="import-foot">
						<span className="import-foot-hint">
							{scanning ? "正在扫描…" : scan?.warning ? `扫描提示：${scan.warning}` : `已选 ${selected.size} / ${selectableCount}`}
						</span>
						<button type="button" className="btn sm" onClick={() => void scanEngine(engine)} disabled={scanning || applying}>
							<Icon name="refresh" size={12} />
							重新扫描
						</button>
						<button
							type="button"
							className="btn sm primary"
							onClick={() => void applyImport()}
							disabled={selected.size === 0 || applying || scanning}
						>
							<Icon name="download" size={12} />
							{applying ? "导入中…" : `导入所选（${selected.size}）`}
						</button>
					</div>
				) : (
					<div className="import-foot">
						<span className="import-foot-hint">支持 Markdown 导出件（首行 `# 标题`）与中性 JSONL</span>
						<button type="button" className="btn sm" onClick={onClose}>
							关闭
						</button>
						<button
							type="button"
							className="btn sm primary"
							onClick={() => void importText()}
							disabled={!text.trim() || !workspaceId || importingText}
						>
							<Icon name="download" size={12} />
							{importingText ? "导入中…" : "导入为对话"}
						</button>
					</div>
				)
			}
		>
			<div className="import-tabs" role="tablist" aria-label="导入方式">
				<button
					type="button"
					role="tab"
					aria-selected={tab === "engines"}
					className={`import-tab${tab === "engines" ? " active" : ""}`}
					onClick={() => setTab("engines")}
				>
					外部引擎
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={tab === "text"}
					className={`import-tab${tab === "text" ? " active" : ""}`}
					onClick={() => setTab("text")}
				>
					导出文本
				</button>
			</div>

			{error && (
				<div className="import-error" role="alert">
					<Icon name="x" size={12} />
					<span>{error}</span>
				</div>
			)}

			{tab === "engines" && (
				<>
					<div className="import-engines" role="listbox" aria-label="来源引擎">
						{ENGINE_OPTIONS.map((option) => {
							const available = availableById.get(option.id) === true;
							const active = option.id === engine;
							return (
								<button
									key={option.id}
									type="button"
									role="option"
									aria-selected={active}
									className={`import-engine${active ? " active" : ""}${available ? "" : " unavailable"}`}
									onClick={() => switchEngine(option.id)}
									title={option.blurb}
								>
									<span className="import-engine-name">{option.label}</span>
									<span className="import-engine-state">{available ? "本机可用" : "未发现存储"}</span>
								</button>
							);
						})}
					</div>

					<div className="import-list-head">
						<span>
							{scan?.available === false
								? "本机没有找到该引擎的会话存储"
								: scan?.candidates.length
									? `共 ${scan.candidates.length} 个会话`
									: scanning
										? "正在扫描…"
										: "没有可导入的会话"}
						</span>
						{selectableCount > 0 && (
							<button type="button" className="btn sm ghost" onClick={toggleAll} disabled={applying}>
								{selected.size >= selectableCount ? "取消全选" : "全选可导入"}
							</button>
						)}
					</div>

					<div className="import-candidates">
						{(scan?.candidates ?? []).map((candidate) => {
							const disabled = candidate.status === "same";
							const checked = !disabled && selected.has(candidate.externalId);
							return (
								<label
									key={candidate.externalId}
									className={`import-row${checked ? " selected" : ""}${disabled ? " disabled" : ""}`}
								>
									<input
										type="checkbox"
										checked={checked}
										disabled={disabled || applying}
										onChange={() => toggleCandidate(candidate.externalId)}
									/>
									<div className="import-row-main">
										<div className="import-row-title-line">
											<span className="import-row-title">{candidate.title || candidate.externalId}</span>
											<span className={`badge ${STATUS_TONE[candidate.status]}`.trim()}>{STATUS_LABEL[candidate.status]}</span>
										</div>
										<div className="import-row-preview">{candidate.preview || "（无预览）"}</div>
										<div className="import-row-meta">
											<span className="import-row-path" title={candidate.cwd}>
												{candidate.cwd}
											</span>
											<span>· 更新于 {formatRelativeTime(candidate.updatedAt)}</span>
											{candidate.messageCount !== undefined && <span>· {candidate.messageCount} 条</span>}
										</div>
									</div>
								</label>
							);
						})}
					</div>

					{lastRun && (
						<div className="import-result">
							<div className="import-result-head">
								<Icon name="check" size={12} />
								<span>
									本次导入：成功 {lastRun.applied.length} · 跳过 {lastRun.skipped.length} · 失败 {lastRun.failed.length}
								</span>
							</div>
							{lastRun.failed.map((item) => (
								<div key={item.externalId} className="import-result-line error">
									{item.externalId}：{item.error}
								</div>
							))}
							{lastRun.skipped.map((item) => (
								<div key={item.externalId} className="import-result-line">
									{item.externalId}：{item.error}
								</div>
							))}
						</div>
					)}

					{runs.length > 0 && (
						<div className="import-history">
							<div className="import-history-head">最近导入记录</div>
							{runs.slice(0, 5).map((run) => (
								<div key={run.id} className="import-history-row">
									<span className="import-history-engine">{run.engine}</span>
									<span>
										成功 {run.applied.length} · 跳过 {run.skipped.length} · 失败 {run.failed.length}
									</span>
									<span className="import-history-time">{formatRelativeTime(run.at)}</span>
								</div>
							))}
						</div>
					)}
				</>
			)}

			{tab === "text" && (
				<div className="import-text">
					<input
						className="input"
						placeholder="对话标题（可选；缺省取首条用户消息）"
						value={textTitle}
						onChange={(event) => setTextTitle(event.target.value)}
						maxLength={200}
					/>
					<textarea
						className="input import-text-area"
						placeholder={"粘贴导出的 Markdown（首行 `# 标题`）或中性 JSONL：\n{\"role\":\"user\",\"text\":\"你好\"}\n{\"role\":\"assistant\",\"text\":\"你好！\"}"}
						value={text}
						onChange={(event) => setText(event.target.value)}
						spellCheck={false}
					/>
				</div>
			)}
		</Modal>
	);
}
