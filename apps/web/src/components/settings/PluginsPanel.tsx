import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginInfo, PluginPermission } from "@app/protocol";
import { api } from "../../api";
import { clientPluginLoader } from "../../plugins/singleton";
import { t as i18nT, useI18n } from "../../i18n";
import { socket } from "../../ws";

const STATUS_LABEL: Record<PluginInfo["status"], string> = new Proxy({} as Record<PluginInfo["status"], string>, {
	get: (_, key) => i18nT((`plugins.status.${String(key)}`) as MessageKey),
});

const PERMISSION_LABEL: Record<PluginPermission, string> = new Proxy({} as Record<PluginPermission, string>, {
	get: (_, key) => i18nT((`plugins.permission.${String(key)}`) as MessageKey),
});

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
	const { t, locale } = useI18n();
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
				if (/permission escalation/i.test(msg) && window.confirm(t("plugins.confirmPermissionEscalation", { msg }))) {
					await doInstall(true);
				} else {
					throw err;
				}
			}
			setDir("");
		}, t("plugins.notice.installed", { target, suffix: enableAfterInstall ? t("plugins.enabledSuffix") : "" }));
	};

	const openDoc = async () => {
		setDocModalOpen(true);
		if (docText) return;
		setDocLoading(true);
		try {
			const res = await fetch("/api/plugins/docs/guide", { cache: "no-store" });
			setDocText(await res.text());
		} catch (err) {
			setDocText(t("plugins.notice.docLoadFailed", { detail: err instanceof Error ? err.message : String(err) }));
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
		void run(`clear:${p.id}`, () => api.post(`/api/plugins/${encodeURIComponent(p.id)}/data/clear`, {}), t("plugins.notice.dataCleared", { name: p.manifest?.name ?? p.id }));
	};

	const pipelineEntries = introspect ? Object.entries(introspect.points).sort(([a], [b]) => a.localeCompare(b)) : [];

	return (
		<div className="plugins-panel">
			<div className="panel-desc">
				{t("plugins.introBeforePipeline")}<code>pipeline</code>{t("plugins.introBeforeFeatures")}<code>features</code>{t("plugins.introBeforeDeps")}<code>dependencies</code> / <code>services</code>{t("plugins.introBeforeEnd")}
				{" "}{t("plugins.intro2")} <button type="button" className="plugin-link-btn" onClick={() => void openDoc()}>{t("plugins.viewDocs")}</button>
			</div>

			{introspect && (
				<div className="plugin-introspect-bar" data-testid="plugin-introspect">
					<strong>{t("plugins.introspect.runningPipeline")}</strong>
					{pipelineEntries.length === 0 ? <span className="plugin-hint">{t("plugins.introspect.noHooks")}</span> : pipelineEntries.map(([pt, n]) => (
						<span key={pt} className="plugin-tag dim" title={t("plugins.introspect.hookCountTip", { point: pt, count: n })}>{pt} ({n})</span>
					))}
					{introspect.services.length > 0 && <span className="plugin-hint">{t("plugins.introspect.services", { list: introspect.services.join(", ") })}</span>}
					{introspect.capabilities && introspect.capabilities.length > 0 && <span className="plugin-hint">{t("plugins.introspect.capabilities", { list: introspect.capabilities.map((c) => `${c.capability}@${c.version}`).join(", ") })}</span>}
					{introspect.jobs && introspect.jobs.length > 0 && <span className="plugin-hint">{t("plugins.introspect.jobs", { total: introspect.jobs.length, enabled: introspect.jobs.filter((j) => j.enabled).length })}</span>}
					<a className="plugin-link-btn" href="/api/plugins/runtime/diagnostics" download style={{ marginLeft: 8 }}>{t("plugins.introspect.exportDiagnostics")}</a>
				</div>
			)}

			<PendingApprovalsCard notify={notify} />

			<div className="plugin-install-row">
				<input
					className="text-input"
					placeholder={t("plugins.install.placeholder")}
					value={dir}
					disabled={busy !== null}
					onChange={(e) => setDir(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing) install();
					}}
				/>
				<button className="btn primary" disabled={!dir.trim() || busy !== null} onClick={install}>
					{busy === "install" ? t("plugins.install.installing") : t("plugins.install.button")}
				</button>
				<button
					className="btn"
					disabled={busy !== null}
					title={t("plugins.rescan.tip")}
					onClick={() => void run("reload-scan", () => api.post<PluginInfo[]>("/api/plugins/reload-scan", {}), t("plugins.rescan.done"))}
				>
					{busy === "reload-scan" ? t("plugins.rescan.scanning") : t("plugins.rescan.button")}
				</button>
			</div>
			<div className="plugin-hint" style={{ display: "flex", alignItems: "center", gap: 8 }}>
				<label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
					<input type="checkbox" checked={enableAfterInstall} onChange={(e) => setEnableAfterInstall(e.target.checked)} />
					{t("plugins.enableAfterInstall")}
				</label>
				<span>{t("plugins.supportedSourcesLabel")}<code>https://github.com/owner/repo</code>、<code>.zip</code> / <code>.tar.gz</code>{t("plugins.supportedSourcesAfter")}</span>
			</div>
			{notice && <div className={`banner settings-banner ${notice.kind === "error" ? "error" : ""}`}>{notice.text}</div>}

			{docModalOpen && (
				<div className="plugin-doc-modal-backdrop" role="dialog" aria-modal="true" aria-label={t("plugins.docModal.aria")} onClick={() => setDocModalOpen(false)}>
					<div className="plugin-doc-modal" onClick={(e) => e.stopPropagation()}>
						<div className="plugin-doc-head">
							<strong>{t("plugins.docModal.title")}</strong>
							<button className="btn small" onClick={() => setDocModalOpen(false)}>{t("plugins.common.close")}</button>
						</div>
						<pre className="plugin-doc-body">{docLoading ? t("plugins.common.loading") : docText}</pre>
					</div>
				</div>
			)}

			{plugins.length === 0 ? (
				<div className="empty-hint">{t("plugins.empty")}</div>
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
										{p.cascadeDisabled && <span className="plugin-tag">{t("plugins.cascadeDisabled")}</span>}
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
											<button className="btn small" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/disable`), t("plugins.action.disabledNotice"))}>{t("plugins.action.disable")}</button>
											<button className="btn small" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/reload`), t("plugins.action.reloadNotice"))}>{t("plugins.action.reload")}</button>
										</>
									) : (
										<button className="btn small primary" disabled={busy !== null} onClick={() => void run(p.id, () => api.post(`/api/plugins/${p.id}/enable`), t("plugins.action.enabledNotice"))}>{t("plugins.action.enable")}</button>
									)}
									<button className="btn small" disabled={busy !== null} onClick={() => {
										const next = !isExpanded;
										setExpanded((cur) => ({ ...cur, [p.id]: next }));
										if (next) void loadCode(p.id);
									}}>{isExpanded ? t("plugins.action.collapse") : t("plugins.action.manage")}</button>
									<button className="btn small danger" disabled={busy !== null} onClick={() => void run(p.id, () => api.del(`/api/plugins/${p.id}`), t("plugins.action.deleteNotice"))}>{t("plugins.action.delete")}</button>
									{!p.enabled && (
										<button className={`btn small ${confirmClearId === p.id ? "danger confirm" : ""}`} disabled={!canClear} onClick={() => clearData(p)}>
											{confirmClearId === p.id ? t("plugins.action.confirmClear") : t("plugins.action.clearData")}
										</button>
									)}
								</div>
								{isExpanded && (
									<div className="plugin-details">
										<div className="plugin-tab-bar" role="tablist">
											{(["overview", "code", "hotpatch"] as const).map((tabId) => (
												<button key={tabId} role="tab" aria-selected={activeTab === tabId} className={`btn small ${activeTab === tabId ? "primary" : ""}`} onClick={() => setTab((cur) => ({ ...cur, [p.id]: tabId }))}>
													{tabId === "overview" ? t("plugins.tab.overview") : tabId === "code" ? t("plugins.tab.code") : t("plugins.tab.hotpatch")}
												</button>
											))}
										</div>

										{activeTab === "overview" && (
											<>
												<div className="plugin-detail-meta">
													<span>{t("plugins.overview.epoch", { epoch: p.epoch })}</span>
													<span>{t("plugins.overview.serverSide", { value: p.hasServer ? t("plugins.common.yes") : t("plugins.common.no") })}</span>
													<span>{t("plugins.overview.clientSide", { value: p.hasClient ? t("plugins.common.yes") : t("plugins.common.no") })}</span>
												</div>
												{(p.manifest?.dependencies && Object.keys(p.manifest.dependencies).length > 0) && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">{t("plugins.overview.strongDeps")}</div>
														<div className="plugin-tools">{Object.entries(p.manifest.dependencies).map(([k, v]) => `${k} (${v})`).join("、")}</div>
													</div>
												)}
												{p.dependents && p.dependents.length > 0 && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">{t("plugins.overview.dependents")}</div>
														<div className="plugin-tools">{t("plugins.overview.dependentsSuffix", { list: p.dependents.join("、") })}</div>
													</div>
												)}
												<div className="plugin-detail-section">
													<div className="plugin-detail-title">{t("plugins.overview.contributionsTitle")}</div>
													<div className="plugin-detail-desc">
														{t("plugins.overview.contributionsSummary", { tools: tools.length, commands: commands.length, slots: slots.length, hooks: (contributes?.hooks ?? []).length })}
														{(contributes?.hooks ?? []).length > 0 && `：${(contributes?.hooks ?? []).join(", ")}`}
													</div>
													<div className="plugin-registered-tools">{p.tools.map((t) => <code key={t} className="plugin-registered-tool">{t}</code>)}</div>
												</div>
												{p.localePacks && p.localePacks.length > 0 && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">{t("plugins.locale.title")}</div>
														<div className="plugin-detail-desc">
															{p.localePacks.map((pack) => (
																<span key={pack.locale} className="plugin-tag dim" style={{ marginRight: 6 }}>
																	{pack.label} ({pack.locale}){pack.dir === "rtl" ? " · RTL" : ""}
																	{pack.host ? ` · ${t("plugins.locale.hostTag")}` : ""}
																	{typeof pack.hostCoverage === "number" ? ` · ${t("plugins.locale.coverage", { percent: pack.hostCoverage })}` : ""}
																</span>
															))}
														</div>
													</div>
												)}
												{p.trust && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">{t("plugins.overview.trustTitle")}</div>
														<div className="plugin-detail-desc">
															{t("plugins.overview.trustPrefix")}{p.trust.level === "verified" ? t("plugins.trust.verified", { signer: p.trust.signer }) : p.trust.level === "unsigned" ? t("plugins.trust.unsigned") : t("plugins.trust.unverified")}
															{introspect?.telemetry?.[p.id] && t("plugins.overview.runtimeStats", { reloads: introspect.telemetry[p.id]!.reloads, calls: Object.values(introspect.telemetry[p.id]!.runtime).reduce((s, b) => s + b.calls, 0), errors: Object.values(introspect.telemetry[p.id]!.runtime).reduce((s, b) => s + b.errors, 0) })}
														</div>
													</div>
												)}
												{introspect?.telemetry?.[p.id] && Object.keys(introspect.telemetry[p.id]!.runtime).length > 0 && (
													<div className="plugin-detail-section">
														<div className="plugin-detail-title">{t("plugins.overview.metricsTitle")}</div>
														<div className="plugin-detail-desc">
															{Object.entries(introspect.telemetry[p.id]!.runtime).map(([name, b]) => (
																<div key={name}><code>{name}</code>：{t("plugins.overview.metricLine", { count: b.calls, avg: b.calls ? (b.totalMs / b.calls).toFixed(1) : 0, max: b.maxMs.toFixed(0), errors: b.errors })}{b.lastError ? t("plugins.overview.lastError", { error: b.lastError }) : ""}</div>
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
													<button className="btn small" onClick={() => void loadCode(p.id)}>{t("plugins.action.refresh")}</button>
												</div>
												{currentFile ? (
													<>
														<textarea
															className="text-input plugin-code-textarea"
															aria-label={t("plugins.code.editAria", { file: currentFile })}
															rows={16}
															spellCheck={false}
															value={files[currentFile] ?? ""}
															onChange={(e) => setCodeFiles((cur) => ({ ...cur, [p.id]: { ...(cur[p.id] ?? {}), [currentFile]: e.target.value } }))}
														/>
														<div className="plugin-actions">
															<button
																className="btn small primary"
																disabled={busy !== null}
																onClick={() => void run(`save:${p.id}:${currentFile}`, () => api.put(`/api/plugins/${encodeURIComponent(p.id)}/files`, { files: { [currentFile]: files[currentFile] ?? "" } }), t("plugins.code.hotUpdateNotice", { file: currentFile }))}
															>
																{t("plugins.code.saveAndReload")}
															</button>
															<button className="btn small" onClick={() => void loadCode(p.id)}>{t("plugins.code.revertEdit")}</button>
														</div>
													</>
												) : <div className="plugin-detail-empty">{t("plugins.code.empty")}</div>}
											</div>
										)}

										{activeTab === "hotpatch" && (
											<div className="plugin-code-editor">
												<div className="plugin-hint">{t("plugins.hotpatch.hint")}</div>
												<input
													className="text-input"
													placeholder={t("plugins.hotpatch.pointPlaceholder")}
													value={patchPoint[p.id] ?? "model:request"}
													onChange={(e) => setPatchPoint((cur) => ({ ...cur, [p.id]: e.target.value }))}
												/>
												<textarea
													className="text-input plugin-code-textarea"
													aria-label={t("plugins.hotpatch.codeAria")}
													rows={6}
													spellCheck={false}
													placeholder={t("plugins.hotpatch.codePlaceholder")}
													value={patchCode[p.id] ?? "// available: value, next, ctx\nreturn value;"}
													onChange={(e) => setPatchCode((cur) => ({ ...cur, [p.id]: e.target.value }))}
												/>
												<div className="plugin-actions">
													<button
														className="btn small primary"
														disabled={busy !== null}
														onClick={() => void run(`hp:${p.id}`, () => api.post(`/api/plugins/${encodeURIComponent(p.id)}/hot-patch`, { patches: [{ point: (patchPoint[p.id] || "model:request").trim(), code: patchCode[p.id] ?? "return value;" }] }), t("plugins.hotpatch.mountNotice"))}
													>{t("plugins.hotpatch.mount")}</button>
													<button className="btn small" disabled={busy !== null} onClick={() => void run(`hp-clear:${p.id}`, () => api.del(`/api/plugins/${encodeURIComponent(p.id)}/hot-patch`), t("plugins.hotpatch.clearNotice"))}>{t("plugins.hotpatch.clear")}</button>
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
	const { t, locale } = useI18n();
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
			notify?.(approved ? t("plugins.approval.approvedNotice") : t("plugins.approval.rejectedNotice"), "ok");
		} catch (err) {
			notify?.(err instanceof Error ? err.message : String(err), "error");
		}
	};
	return (
		<div className="plugin-introspect-bar" data-testid="pending-policy-approvals" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
			<strong>{t("plugins.approval.heading", { count: items.length })}</strong>
			{items.map((a) => (
				<div key={a.id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
					<span><code>{a.pluginId}</code>：{a.title}{a.detail ? ` — ${a.detail.slice(0, 120)}` : ""}</span>
					<button type="button" className="btn small primary" onClick={() => void decide(a.id, true)}>{t("plugins.approval.approve")}</button>
					<button type="button" className="btn small danger" onClick={() => void decide(a.id, false)}>{t("plugins.approval.reject")}</button>
				</div>
			))}
		</div>
	);
}
