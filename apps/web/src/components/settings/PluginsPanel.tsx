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
	http: "HTTP 请求：允许插件声明或代理网络请求",
	events: "事件订阅：允许插件订阅宿主事件",
	storage: "持久化存储：允许插件读写自己的 KV 数据",
	"ui:slots": "界面插槽：允许插件在指定 UI 插槽渲染内容",
	"ui:commands": "斜杠命令：允许插件注册斜杠命令",
	"ui:notify": "消息通知：允许插件发送界面通知",
};

export function PluginsPanel({ notify }: { notify?: (text: string, kind?: "ok" | "error" | "info") => void }) {
	const [plugins, setPlugins] = useState<PluginInfo[]>([]);
	const [dir, setDir] = useState("");
	const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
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

	useEffect(() => {
		void refresh();
		return socket.onEvent((ev) => {
			if (ev.channel === "plugin") void refresh();
		});
	}, [refresh]);

	const run = async (key: string, fn: () => Promise<unknown>, okText?: string) => {
		setBusy(key);
		setNotice(null);
		try {
			await fn();
			await clientPluginLoader.reconcileNow();
			await refresh();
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

	const install = () => {
		const target = dir.trim();
		if (!target || busy) return;
		void run(
			"install",
			async () => {
				await api.post("/api/plugins/install", { sourcePath: target });
				setDir("");
			},
			`已安装插件：${target}`,
		);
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
		void run(
			`clear:${p.id}`,
			() => api.post(`/api/plugins/${encodeURIComponent(p.id)}/data/clear`, {}),
			`已清除插件 ${p.manifest?.name ?? p.id} 的持久化数据`,
		);
	};

	return (
		<div className="plugins-panel">
			<div className="panel-desc">
				本地插件通过 <code>manifest.json</code> 声明工具、权限与前端 Slot/Command（入口文件为 <code>server.mjs</code> / <code>client.mjs</code>）。启用后热加载，停用后热卸载并清理工具与 epoch 资源。
			</div>

			<div className="plugin-install-row">
				<input
					className="text-input"
					placeholder="本地插件目录绝对路径（含 manifest.json）"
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
					onClick={() =>
						void run(
							"reload-scan",
							() => api.post<PluginInfo[]>("/api/plugins/reload-scan", {}),
							"已重新扫描插件目录",
						)
					}
				>
					{busy === "reload-scan" ? "扫描中…" : "重新扫描"}
				</button>
			</div>
			<div className="plugin-hint">插件代码目录：<code>data/plugins/&lt;id&gt;/</code>（持久化数据位于 <code>data/plugin-data/&lt;id&gt;/</code>，删除代码不会清除数据）。</div>
			{busy === "install" && <div className="plugin-hint">正在安装插件，请稍候…</div>}
			{notice && (
				<div className={`banner settings-banner ${notice.kind === "error" ? "error" : ""}`}>
					{notice.text}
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
						const registeredTools = p.tools ?? [];
						const isExpanded = Boolean(expanded[p.id]);
						const canClear = p.enabled === false && p.status !== "active" && busy === null;
						return (
							<div key={p.id} className={`plugin-card ${p.status}`}>
								<div className="plugin-card-head">
									<div className="plugin-title">
										<strong>{p.manifest?.name ?? p.id}</strong>
										<span className="plugin-id">{p.id}</span>
										{p.manifest?.version && <span className="plugin-version">v{p.manifest.version}</span>}
									</div>
									<span className={`plugin-status ${p.status}`}>{STATUS_LABEL[p.status]}</span>
								</div>
								{p.manifest?.description && <div className="plugin-desc">{p.manifest.description}</div>}
								{p.manifest && p.manifest.permissions.length > 0 && (
									<div className="plugin-perms">
										{p.manifest.permissions.map((perm) => (
											<span key={perm} className="plugin-perm" title={PERMISSION_LABEL[perm] ?? perm}>
												{perm}
											</span>
										))}
									</div>
								)}
								{p.tools && p.tools.length > 0 && !isExpanded && (
									<div className="plugin-tools">工具：{p.tools.join("、")}</div>
								)}
								{p.error && <div className="plugin-error">{p.error}</div>}
								<div className="plugin-actions">
									{p.enabled ? (
										<>
											<button
												className="btn small"
												disabled={busy !== null}
												onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/disable`), "已停用插件")}
											>
												停用
											</button>
											<button
												className="btn small"
												disabled={busy !== null}
												onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/reload`), "已重载插件")}
											>
												重载
											</button>
										</>
									) : (
										<button
											className="btn small primary"
											disabled={busy !== null}
											onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/enable`), "已启用插件")}
										>
											启用
										</button>
									)}
									<button
										className="btn small danger"
										disabled={busy !== null}
										onClick={() => void run(p.id, () => api.del(`/api/plugins/${p.id}`), "已删除插件代码")}
									>
										删除代码
									</button>
									{!p.enabled && (
										<button
											className={`btn small ${confirmClearId === p.id ? "danger confirm" : ""}`}
											disabled={!canClear}
											title={p.status === "active" ? "请先停用插件再清除数据" : "清除该插件持久化存储的 KV 数据"}
											onClick={() => clearData(p)}
										>
											{confirmClearId === p.id ? "确认清除？" : "清除数据"}
										</button>
									)}
									<button
										className="btn small plugin-detail-toggle"
										aria-expanded={isExpanded}
										onClick={() => setExpanded((cur) => ({ ...cur, [p.id]: !cur[p.id] }))}
									>
										{isExpanded ? "收起详情" : "详情"}
									</button>
								</div>
								{!p.enabled && p.status === "active" && (
									<div className="plugin-hint">请先停用插件再清除数据</div>
								)}
								{isExpanded && (
									<div className="plugin-details">
										<div className="plugin-detail-meta">
											<span>ID：<code>{p.id}</code></span>
											<span>版本：{p.manifest?.version ?? "未知"}</span>
											<span>Epoch：{p.epoch}</span>
											<span>服务端：{p.hasServer ? "有" : "无"}</span>
											<span>客户端：{p.hasClient ? "有" : "无"}</span>
										</div>
										{p.manifest && p.manifest.permissions.length > 0 && (
											<div className="plugin-detail-section">
												<div className="plugin-detail-title">权限</div>
												<div className="plugin-perms">
													{p.manifest.permissions.map((perm) => (
														<span
															key={perm}
															className="plugin-perm"
															title={PERMISSION_LABEL[perm] ?? perm}
														>
															{perm}
															<small className="plugin-perm-desc"> · {PERMISSION_LABEL[perm]?.split("：")[0]}</small>
														</span>
													))}
												</div>
											</div>
										)}
										<div className="plugin-detail-section">
											<div className="plugin-detail-title">声明的工具（{tools.length}）</div>
											{tools.length > 0 ? (
												<ul className="plugin-detail-list">
													{tools.map((t) => (
														<li key={t.name}>
															<code>{t.name}</code>
															{t.readOnly && <span className="plugin-tag">只读</span>}
															{t.exposure && <span className="plugin-tag dim">{t.exposure}</span>}
															<span className="plugin-detail-desc">{t.description}</span>
														</li>
													))}
												</ul>
											) : (
												<div className="plugin-detail-empty">无</div>
											)}
										</div>
										<div className="plugin-detail-section">
											<div className="plugin-detail-title">斜杠命令（{commands.length}）</div>
											{commands.length > 0 ? (
												<ul className="plugin-detail-list">
													{commands.map((c) => (
														<li key={c.name}>
															<code>/{c.name}</code>
															<span className="plugin-detail-desc">{c.description}</span>
														</li>
													))}
												</ul>
											) : (
												<div className="plugin-detail-empty">无</div>
											)}
										</div>
										<div className="plugin-detail-section">
											<div className="plugin-detail-title">UI 插槽（{slots.length}）</div>
											{slots.length > 0 ? (
												<ul className="plugin-detail-list">
													{slots.map((s, i) => (
														<li key={`${s.slot}:${i}`}>
															<code>{s.slot}</code>
															<span className="plugin-tag">align: {s.align ?? "start"}</span>
															{s.title && <span className="plugin-detail-desc">{s.title}</span>}
														</li>
													))}
												</ul>
											) : (
												<div className="plugin-detail-empty">无</div>
											)}
										</div>
										<div className="plugin-detail-section">
											<div className="plugin-detail-title">已注册工具全名（{registeredTools.length}）</div>
											{registeredTools.length > 0 ? (
												<div className="plugin-registered-tools">
													{registeredTools.map((t) => (
														<code key={t} className="plugin-registered-tool">{t}</code>
													))}
												</div>
											) : (
												<div className="plugin-detail-empty">无</div>
											)}
										</div>
										{p.error && (
											<div className="plugin-detail-section">
												<div className="plugin-detail-title">错误详情</div>
												<div className="plugin-error full">{p.error}</div>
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
