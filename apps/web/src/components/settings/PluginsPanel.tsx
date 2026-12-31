import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginInfo, PluginPermission } from "@app/protocol";
import { api } from "../../api";
import { clientPluginLoader } from "../../plugins/singleton";
import { socket } from "../../ws";

const STATUS_LABEL: Record<PluginInfo["status"], string> = {
	disabled: "已停用",
	loading: "加载中",
	active: "运行中",
	error: "错误",
};

const PERMISSION_LABEL: Record<PluginPermission, string> = {
	tools: "工具注册：允许插件注册模型可调用的工具",
	prompt: "提示词注入：允许插件向系统提示词追加内容",
	http: "HTTP 请求与动态路由：允许插件声明 hooks/参数路由与中间件",
	events: "事件订阅：允许插件订阅宿主事件",
	storage: "持久化存储：允许插件读写自己的 KV 数据",
	"ui:slots": "界面插槽：允许插件在指定 UI 插槽渲染内容",
	"ui:commands": "斜杠命令与命令总线：允许插件注册命令及跨插件调用",
	"ui:notify": "消息通知：允许插件发送界面通知、注入样式与浮层",
	pipeline: "全流程管线：模型请求/响应、上下文、工具前后、回合、投递、压缩、WS 广播热插拔拦截",
	features: "系统功能插件化：包装/替换内置工具、热启停内置工具与引擎插件组",
	services: "跨插件服务总线：提供/调用/装饰其他插件的服务（插件叠插件）",
	"fs:plugins": "插件源码热改：直接改写其他插件文件并自动热重载/回滚",
	"ui:pipeline": "前端交互管线：拦截发送消息与 WS 入站事件",
	sessions: "会话驱动：以编程方式创建、发送、插队、取消并等待 Agent 会话",
	models: "模型直调：不经会话直接调用模型网关（含结构化 JSON 输出与流式）",
	jobs: "持久任务：Cron/间隔/延迟后台任务、超时、重试、并发去重与崩溃恢复",
	secrets: "密钥凭证：AES-256-GCM 加密存储与凭证代理请求（不明文外传 Token）",
	blobs: "大文件 Blob：内容寻址二进制存储与读取",
	data: "文档数据库：SQLite 文档集合、条件查询、分页与版本迁移",
	policy: "策略审批审计：工具调用放行/拒绝/审批拦截、预算策略与脱敏审计日志",
	telemetry: "观测健康：自定义指标、性能统计与插件健康检查",
};

interface RuntimeIntrospect {
	points: Record<string, number>;
	services: string[];
	capabilities?: Array<{ capability: string; version: string; ownerPluginId: string; priority: number }>;
	middlewareCount: number;
	jobs?: Array<{ pluginId: string; name: string; enabled: boolean; lastStatus: string | null }>;
	telemetry?: Record<string, {
		reloads: number;
		health: Array<{ name: string; ok: boolean }>;
		runtime: Record<string, { calls: number; errors: number; totalMs: number; maxMs: number; lastError?: string }>;
	}>;
}

export function PluginsPanel({ notify }: { notify?: (text: string, kind?: "ok" | "error" | "info") => void }) {
	const [plugins, setPlugins] = useState<PluginInfo[]>([]);
	const [dir, setDir] = useState("");
	const [enableAfterInstall, setEnableAfterInstall] = useState(true);
	const [docModalOpen, setDocModalOpen] = useState(false);
	const [docText, setDocText] = useState("");
	const [docLoading, setDocLoading] = useState(false);
	const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [tab, setTab] = useState<Record<string, "overview" | "code" | "hotpatch">>({});
	const [codeFiles, setCodeFiles] = useState<Record<string, Record<string, string>>>({});
	const [activeFile, setActiveFile] = useState<Record<string, string>>({});
	const [patchCode, setPatchCode] = useState<Record<string, string>>({});
	const [patchPoint, setPatchPoint] = useState<Record<string, string>>({});
	const [introspect, setIntrospect] = useState<RuntimeIntrospect | null>(null);
	const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
	const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearConfirmTimer = useCallback(() => {
		if (confirmTimerRef.current) {
			clearTimeout(confirmTimerRef.current);
			confirmTimerRef.current = null;
		}
	}, []);

	useEffect(() => clearConfirmTimer, [clearConfirmTimer]);

	const refresh = useCallback(async () => {
		try {
			setPlugins(await api.get<PluginInfo[]>("/api/plugins"));
		} catch (err) {
			setNotice({ kind: "error", text: err instanceof Error ? err.message : String(err) });
		}
	}, []);

	const refreshIntrospect = useCallback(async () => {
		try {
			setIntrospect(await api.get<RuntimeIntrospect>("/api/plugins/runtime/introspect"));
		} catch {
			// ignore
		}
	}, []);

	useEffect(() => {
		void refresh();
		void refreshIntrospect();
		return socket.onEvent((ev) => {
			if (ev.channel === "plugin") {
				void refresh();
				void refreshIntrospect();
			}
		});
	}, [refresh, refreshIntrospect]);

	const run = async (key: string, fn: () => Promise<unknown>, okText?: string) => {
		setBusy(key);
		setNotice(null);
		try {
			await fn();
			await clientPluginLoader.reconcileNow();
			await refresh();
			await refreshIntrospect();
			if (okText) {
				setNotice({ kind: "info", text: okText });
				notify?.(okText, "ok");
			}
		} catch (err) {
			const text = err instanceof Error ? err.message : String(err);
			setNotice({ kind: "error", text });
			notify?.(text, "error");
		} finally {
			setBusy(null);
		}
	};

	const loadCode = async (id: string) => {
		await run(`code:${id}`, async () => {
			const res = await api.get<{ files: Record<string, string> }>(`/api/plugins/${encodeURIComponent(id)}/files`);
			setCodeFiles((cur) => ({ ...cur, [id]: res.files }));
			const names = Object.keys(res.files);
			if (names.length > 0 && !activeFile[id]) setActiveFile((cur) => ({ ...cur, [id]: names[0]! }));
		});
	};

	const install = () => {
		const target = dir.trim();
		if (!target || busy) return;
		const isUrl = /^https?:\/\//i.test(target);
		const isArchive = /\.(zip|tar\.gz|tgz|tar)$/i.test(target);
		const doInstall = async (allowPermissionChange = false) => {
			if (isUrl || isArchive) {
				await api.post("/api/plugins/install", { source: target, enable: enableAfterInstall, ...(allowPermissionChange ? { allowPermissionChange: true } : {}) });
			} else {
				await api.post<PluginInfo[]>("/api/plugins/install", { sourcePath: target, ...(allowPermissionChange ? { enable: true, allowPermissionChange: true } : {}) });
				if (enableAfterInstall && !allowPermissionChange) await api.post(`/api/plugins/install`, { source: target, enable: true });
			}
		};
		void run("install", async () => {
			try {
				await doInstall(false);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/permission escalation/i.test(msg) && window.confirm(`${msg}\n\n是否确认授予新增权限并继续安装？`)) {
					await doInstall(true);
				} else {
					throw err;
				}
			}
			setDir("");
		}, `已安装插件：${target}${enableAfterInstall ? "（已启用）" : ""}`);
	};

	const openDoc = async () => {
		setDocModalOpen(true);
		if (docText) return;
		setDocLoading(true);
		try {
			const res = await fetch("/api/plugins/docs/guide", { cache: "no-store" });
			setDocText(await res.text());
		} catch (err) {
			setDocText(`加载失败：${err instanceof Error ? err.message : String(err)}`);
		} finally {
			setDocLoading(false);
		}
	};

	const clearData = (p: PluginInfo) => {
		if (busy !== null || p.enabled || p.status === "active") return;
		if (confirmClearId !== p.id) {
			clearConfirmTimer();
			setConfirmClearId(p.id);
			confirmTimerRef.current = setTimeout(() => {
				setConfirmClearId((cur) => (cur === p.id ? null : cur));
				confirmTimerRef.current = null;
			}, 3000);
			return;
		}
		clearConfirmTimer();
		setConfirmClearId(null);
		void run(`clear:${p.id}`, () => api.post(`/api/plugins/${encodeURIComponent(p.id)}/data/clear`, {}), `已清除插件 ${p.manifest?.name ?? p.id} 的持久化数据`);
	};

	const pipelineEntries = introspect ? Object.entries(introspect.points).sort(([a], [b]) => a.localeCompare(b)) : [];

	return (
		<div className="plugins-panel">
			<div className="panel-desc">
				Omni 插件内核：支持全流程钩子（<code>pipeline</code>）、内置工具/引擎功能热插拔（<code>features</code>）、插件叠插件（<code>dependencies</code> / <code>services</code>）与源码在线热改。
				支持安装在线压缩包或 GitHub 仓库链接（无需本机源码/编译环境）。 <button type="button" className="plugin-link-btn" onClick={() => void openDoc()}>查看完整插件开发手册</button>
			</div>

			{introspect && (
				<div className="plugin-introspect-bar" data-testid="plugin-introspect">
					<strong>运行中管线：</strong>
					{pipelineEntries.length === 0 ? <span className="plugin-hint">暂无钩子</span> : pipelineEntries.map(([pt, n]) => (
						<span key={pt} className="plugin-tag dim" title={`${pt}：${n} 个钩子`}>{pt} ({n})</span>
					))}
					{introspect.services.length > 0 && <span className="plugin-hint">服务：{introspect.services.join(", ")}</span>}
					{introspect.capabilities && introspect.capabilities.length > 0 && <span className="plugin-hint">能力：{introspect.capabilities.map((c) => `${c.capability}@${c.version}`).join(", ")}</span>}
					{introspect.jobs && introspect.jobs.length > 0 && <span className="plugin-hint">任务：{introspect.jobs.length} 个（{introspect.jobs.filter((j) => j.enabled).length} 启用）</span>}
					<a className="plugin-link-btn" href="/api/plugins/runtime/diagnostics" download style={{ marginLeft: 8 }}>导出诊断包</a>
				</div>
			)}

			<PendingApprovalsCard notify={notify} />

			<div className="plugin-install-row">
				<input
					className="text-input"
					placeholder="在线包/GitHub 链接、.zip/.tar.gz 路径，或本地插件目录绝对路径"
					value={dir}
					disabled={busy !== null}
					onChange={(e) => setDir(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing) install();
					}}
				/>
				<button className="btn primary" disabled={!dir.trim() || busy !== null} onClick={install}>
					{busy === "install" ? "安装中…" : "安装插件"}
				</button>
				<button
					className="btn"
					disabled={busy !== null}
					title="重新扫描本地插件目录并恢复已启用插件"
					onClick={() => void run("reload-scan", () => api.post<PluginInfo[]>("/api/plugins/reload-scan", {}), "已重新扫描插件目录")}
				>
					{busy === "reload-scan" ? "扫描中…" : "重新扫描"}
				</button>
			</div>
			<div className="plugin-hint" style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
					<input type="checkbox" checked={enableAfterInstall} onChange={(e) => setEnableAfterInstall(e.target.checked)} />
					安装后立即启用（在线包/GitHub 链接推荐开启）
				</label>
				<span>支持：<code>https://github.com/owner/repo</code>、<code>.zip</code> / <code>.tar.gz</code> 链接或本地压缩包</span>
			</div>
			{notice && <div className={`banner settings-banner ${notice.kind === "error" ? "error" : ""}`}>{notice.text}</div>}

			{docModalOpen && (
				<div className="plugin-doc-modal-backdrop" role="dialog" aria-modal="true" aria-label="插件开发手册" onClick={() => setDocModalOpen(false)}>
					<div className="plugin-doc-modal" onClick={(e) => e.stopPropagation()}>
						<div className="plugin-doc-head">
							<strong>插件开发手册（内嵌完整参考）</strong>
							<button className="btn small" onClick={() => setDocModalOpen(false)}>关闭</button>
						</div>
						<pre className="plugin-doc-body">{docLoading ? "加载中…" : docText}</pre>
					</div>
				</div>
			)}

			{plugins.length === 0 ? (
				<div className="empty-hint">尚未安装插件</div>
			) : (
				<div className="plugin-list">
					{plugins.map((p) => {
						const contributes = p.manifest?.contributes;
						const tools = contributes?.tools ?? [];
						const commands = contributes?.commands ?? [];
						const slots = contributes?.slots ?? [];
						const isExpanded = Boolean(expanded[p.id]);
						const activeTab = tab[p.id] ?? "overview";
						const files = codeFiles[p.id] ?? {};
						const fileNames = Object.keys(files);
						const currentFile = activeFile[p.id] && files[activeFile[p.id]] !== undefined ? activeFile[p.id] : fileNames[0];
						const canClear = p.enabled === false && p.status !== "active" && busy === null;
						return (
							<div key={p.id} className={`plugin-card ${p.status}`}>
								<div className="plugin-card-head">
									<div className="plugin-title">
										<strong>{p.manifest?.name ?? p.id}</strong>
										<span className="plugin-id">{p.id}</span>
										{p.manifest?.version && <span className="plugin-version">v{p.manifest.version}</span>}
										{p.cascadeDisabled && <span className="plugin-tag">级联停用</span>}
									</div>
									<span className={`plugin-status ${p.status}`}>{STATUS_LABEL[p.status]}</span>
								</div>
								{p.manifest?.description && <div className="plugin-desc">{p.manifest.description}</div>}
								{p.manifest && p.manifest.permissions.length > 0 && (
									<div className="plugin-perms">
										{p.manifest.permissions.map((perm) => (
											<span key={perm} className="plugin-perm" title={PERMISSION_LABEL[perm] ?? perm}>{perm}</span>
										))}
									</div>
								)}
								{p.error && <div className="plugin-error">{p.error}</div>}
								<div className="plugin-actions">
									{p.enabled ? (
										<>
											<button className="btn small" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/disable`), "已停用插件")}>停用</button>
											<button className="btn small" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/reload`), "已重载插件")}>重载</button>
										</>
									) : (
										<button className="btn small primary" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/enable`), "已启用插件")}>启用</button>
									)}
									<button className="btn small" disabled={busy !== null} onClick={() => {
										const next = !isExpanded;
										setExpanded((cur) => ({ ...cur, [p.id]: next }));
										if (next) void loadCode(p.id);
									}}>{isExpanded ? "收起" : "管理与源码"}</button>
									<button className="btn small danger" disabled={busy !== null} onClick={() => void run(p.id, () => api.del(`/api/plugins/${p.id}`), "已删除插件代码")}>删除</button>
									{!p.enabled && (
										<button className={`btn small ${confirmClearId === p.id ? "danger confirm" : ""}`} disabled={!canClear} onClick={() => clearData(p)}>
											{confirmClearId === p.id ? "确认清除？" : "清除数据"}
										</button>
									)}
								</div>
								{isExpanded && (
									<div className="plugin-details">
										<div className="plugin-tab-bar" role="tablist">
											{(["overview", "code", "hotpatch"] as const).map((t) => (
												<button key={t} role="tab" aria-selected={activeTab === t} className={`btn small ${activeTab === t ? "primary" : ""}`} onClick={() => setTab((cur) => ({ ...cur, [p.id]: t }))}>
													{t === "overview" ? "概览" : t === "code" ? "源码热改" : "在线热补丁"}
												</button>
											))}
										</div>

										{activeTab === "overview" && (
											<>
												<div className="plugin-detail-meta">
													<span>Epoch：{p.epoch}</span>
													<span>服务端：{p.hasServer ? "有" : "无"}</span>
													<span>客户端：{p.hasClient ? "有" : "无"}</span>
												</div>
												{(p.manifest?.dependencies && Object.keys(p.manifest.dependencies).length > 0) && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">强依赖（自动排序与级联启停）</div>
														<div className="plugin-tools">{Object.entries(p.manifest.dependencies).map(([k, v]) => `${k} (${v})`).join("、")}</div>
													</div>
												)}
												{p.dependents && p.dependents.length > 0 && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">下游依赖本插件</div>
														<div className="plugin-tools">{p.dependents.join("、")}（停用本插件会级联停用它们）</div>
													</div>
												)}
												<div className="plugin-detail-section">
													<div className="plugin-detail-title">工具 / 命令 / 插槽 / 钩子</div>
													<div className="plugin-detail-desc">
														工具 {tools.length}、命令 {commands.length}、插槽 {slots.length}、钩子声明 {(contributes?.hooks ?? []).length}
														{(contributes?.hooks ?? []).length > 0 && `：${(contributes?.hooks ?? []).join(", ")}`}
													</div>
													<div className="plugin-registered-tools">{p.tools.map((t) => <code key={t} className="plugin-registered-tool">{t}</code>)}</div>
												</div>
												{p.trust && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">信任与运行时状态</div>
														<div className="plugin-detail-desc">
															签名/哈希校验：{p.trust.level === "verified" ? `已验证（${p.trust.signer}）` : p.trust.level === "unsigned" ? "未签名包" : "校验未通过"}
															{introspect?.telemetry?.[p.id] && ` · 重载 ${introspect.telemetry[p.id]!.reloads} 次 · 调用 ${Object.values(introspect.telemetry[p.id]!.runtime).reduce((s, b) => s + b.calls, 0)} 次 · 错误 ${Object.values(introspect.telemetry[p.id]!.runtime).reduce((s, b) => s + b.errors, 0)} 次`}
														</div>
													</div>
												)}
												{introspect?.telemetry?.[p.id] && Object.keys(introspect.telemetry[p.id]!.runtime).length > 0 && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">运行指标（耗时 / 调用 / 错误）</div>
														<div className="plugin-detail-desc">
															{Object.entries(introspect.telemetry[p.id]!.runtime).map(([name, b]) => (
																<div key={name}><code>{name}</code>：{b.calls} 次，均耗时 {b.calls ? (b.totalMs / b.calls).toFixed(1) : 0}ms，最大 {b.maxMs.toFixed(0)}ms，错误 {b.errors}{b.lastError ? `（最近错误：${b.lastError}）` : ""}</div>
															))}
														</div>
													</div>
												)}
												{p.error && <div className="plugin-error full">{p.error}</div>}
											</>
										)}

										{activeTab === "code" && (
											<div className="plugin-code-editor">
												<div className="plugin-code-filebar">
													{fileNames.map((fn) => (
														<button key={fn} className={`btn small ${currentFile === fn ? "primary" : ""}`} onClick={() => setActiveFile((cur) => ({ ...cur, [p.id]: fn }))}>{fn}</button>
													))}
													<button className="btn small" onClick={() => void loadCode(p.id)}>刷新</button>
												</div>
												{currentFile ? (
													<>
														<textarea
															className="text-input plugin-code-textarea"
															aria-label={`编辑 ${currentFile}`}
															rows={16}
															spellCheck={false}
															value={files[currentFile] ?? ""}
															onChange={(e) => setCodeFiles((cur) => ({ ...cur, [p.id]: { ...(cur[p.id] ?? {}), [currentFile]: e.target.value } }))}
														/>
														<div className="plugin-actions">
															<button
																className="btn small primary"
																disabled={busy !== null}
																onClick={() => void run(`save:${p.id}:${currentFile}`, () => api.put(`/api/plugins/${encodeURIComponent(p.id)}/files`, { files: { [currentFile]: files[currentFile] ?? "" } }), `已热更新 ${currentFile}（失败自动回滚）`)}
															>
																保存并热重载
															</button>
															<button className="btn small" onClick={() => void loadCode(p.id)}>还原编辑</button>
														</div>
													</>
												) : <div className="plugin-detail-empty">无可编辑文本文件（仅支持 server.mjs / client.mjs / manifest.json 等文本文件）</div>}
											</div>
										)}

										{activeTab === "hotpatch" && (
											<div className="plugin-code-editor">
												<div className="plugin-hint">不修改磁盘文件，直接给本插件注入内存管线钩子（立即生效；停用插件或清除补丁即撤销）。</div>
												<input
													className="text-input"
													placeholder="管线点位，例如 model:request / tool:after_exec / prompt:compose"
													value={patchPoint[p.id] ?? "model:request"}
													onChange={(e) => setPatchPoint((cur) => ({ ...cur, [p.id]: e.target.value }))}
												/>
												<textarea
													className="text-input plugin-code-textarea"
													aria-label="热补丁代码"
													rows={6}
													spellCheck={false}
													placeholder="// 可用变量：value, next, ctx&#10;return value;"
													value={patchCode[p.id] ?? "// 可用变量：value, next, ctx\nreturn value;"}
													onChange={(e) => setPatchCode((cur) => ({ ...cur, [p.id]: e.target.value }))}
												/>
												<div className="plugin-actions">
													<button
														className="btn small primary"
														disabled={busy !== null}
														onClick={() => void run(`hp:${p.id}`, () => api.post(`/api/plugins/${encodeURIComponent(p.id)}/hot-patch`, { patches: [{ point: (patchPoint[p.id] || "model:request").trim(), code: patchCode[p.id] ?? "return value;" }] }), "在线热补丁已挂载并立即生效")}
													>挂载热补丁</button>
													<button className="btn small" disabled={busy !== null} onClick={() => void run(`hp-clear:${p.id}`, () => api.del(`/api/plugins/${encodeURIComponent(p.id)}/hot-patch`), "已清除在线热补丁")}>清除热补丁</button>
												</div>
											</div>
										)}
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}

function PendingApprovalsCard({ notify }: { notify?: (text: string, kind?: "ok" | "error" | "info") => void }) {
	const [items, setItems] = useState<Array<{ id: string; pluginId: string; title: string; detail?: string }>>([]);
	const load = useCallback(async () => {
		try { setItems(await api.get(`/api/plugins/approvals/pending`)); } catch { /* ignore */ }
	}, []);
	useEffect(() => {
		void load();
		return socket.onEvent((ev) => {
			if (ev.channel === "plugin" && (ev as { type?: string }).type === "approval") void load();
		});
	}, [load]);
	if (items.length === 0) return null;
	const decide = async (id: string, approved: boolean) => {
		try {
			await api.post(`/api/plugins/approvals/${encodeURIComponent(id)}/resolve`, { approved });
			await load();
			notify?.(approved ? "已批准策略审批" : "已拒绝策略审批", "ok");
		} catch (err) {
			notify?.(err instanceof Error ? err.message : String(err), "error");
		}
	};
	return (
		<div className="plugin-introspect-bar" data-testid="pending-policy-approvals" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
			<strong>策略审批待处理（{items.length}）：</strong>
			{items.map((a) => (
				<div key={a.id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<span><code>{a.pluginId}</code>：{a.title}{a.detail ? ` — ${a.detail.slice(0, 120)}` : ""}</span>
					<button type="button" className="btn small primary" onClick={() => void decide(a.id, true)}>批准</button>
					<button type="button" className="btn small danger" onClick={() => void decide(a.id, false)}>拒绝</button>
				</div>
			))}
		</div>
	);
}
