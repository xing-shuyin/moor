import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AcpAgentCapabilities,
	AcpCapabilitiesResponse,
	AcpMagpieModelMode,
	AcpMagpieSettings,
	MagpiePreset,
	MagpieProvider,
	MagpieProviderModel,
	MagpieStatus,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { shortPath } from "../../format";
import { MagpieWebFrame } from "./MagpieWebFrame";
import { formatQuotaPct, quotaTone, quotaTooltip, useMagpieQuotas, type ProviderQuota } from "./quota";

export interface MagpiePanelProps {
	magpie: MagpieStatus | null;
	onRefresh: () => Promise<void> | void;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	initialTab?: MagpieTab | null;
	initialTabSeq?: number;
	acpMagpie?: AcpMagpieSettings;
	onAcpMagpieChange?: (next: AcpMagpieSettings) => void;
}

export interface MagpieViewProps extends MagpiePanelProps {
	onClose: () => void;
}

type MagpieTab = "web" | "models" | "acp-models" | "providers" | "available" | "status";

/** 额度角标：余额型供应商显示剩余金额，额度型显示各账号主窗口的平均剩余百分比。 */
function QuotaBadge({ quota }: { quota: ProviderQuota | undefined }) {
	if (!quota) return null;
	if (quota.balances.length > 0) {
		return (
			<span className="badge" title={quotaTooltip(quota)}>
				余额 {quota.balances.join(" / ")}
			</span>
		);
	}
	const badge = quota.badge;
	if (!badge) return null;
	const tone = quotaTone(badge.used);
	return (
		<span className={`badge${tone === "ok" ? "" : ` ${tone === "warn" ? "amber" : "red"}`}`} title={quotaTooltip(quota)}>
			平均剩余 {formatQuotaPct(badge.remaining)}
		</span>
	);
}

/**
 * 模型供应商面板：由 magpie 统一管理（状态、供应商增删/测试、可用模型）。
 * 直接嵌在 设置 → 模型供应商 里；`MagpieView` 保留为独立的弹窗包装。
 */
export function MagpiePanel({ magpie, onRefresh, notify, initialTab, initialTabSeq, acpMagpie, onAcpMagpieChange }: MagpiePanelProps) {
	const [tab, setTab] = useState<MagpieTab>(initialTab ?? "models");
	const { quotas, error: quotaError } = useMagpieQuotas();
	useEffect(() => {
		if (initialTab) setTab(initialTab);
	}, [initialTab, initialTabSeq]);
	const [providers, setProviders] = useState<MagpieProvider[]>([]);
	const [presets, setPresets] = useState<MagpiePreset[]>([]);
	const [loadingList, setLoadingList] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	const [preset, setPreset] = useState("");
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [addMessage, setAddMessage] = useState<{ ok: boolean; text: string } | null>(null);
	const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
	const [syncing, setSyncing] = useState(false);
	const [starting, setStarting] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [customName, setCustomName] = useState("");
	const [customUrl, setCustomUrl] = useState("");
	const [customKey, setCustomKey] = useState("");
	const [customModels, setCustomModels] = useState("");
	const [customMessage, setCustomMessage] = useState<{ ok: boolean; text: string } | null>(null);
	const [addingCustom, setAddingCustom] = useState(false);
	const [selectedProviderId, setSelectedProviderId] = useState("");
	const [providerModels, setProviderModels] = useState<MagpieProviderModel[]>([]);
	const [providerModelsLoading, setProviderModelsLoading] = useState(false);
	const [providerModelsError, setProviderModelsError] = useState<string | null>(null);
	const [modelQuery, setModelQuery] = useState("");
	const [newModelId, setNewModelId] = useState("");
	const [modelBusy, setModelBusy] = useState<string | null>(null);
	const modelManagerRef = useRef<HTMLDivElement | null>(null);

	const installed = Boolean(magpie?.installed);
	const gatewayRunning = Boolean(magpie?.gatewayRunning);
	const models = magpie?.models ?? [];

	const loadLists = useCallback(async (): Promise<MagpieProvider[]> => {
		if (!installed) return [];
		setLoadingList(true);
		setListError(null);
		try {
			const [p, pre] = await Promise.all([
				api.get<MagpieProvider[]>("/api/magpie/providers"),
				api.get<MagpiePreset[]>("/api/magpie/presets"),
			]);
			setProviders(p);
			setPresets(pre);
			setPreset((cur) => cur || (pre.find((x) => x.id === "deepseek")?.id ?? pre[0]?.id ?? ""));
			setSelectedProviderId((cur) => (cur && p.some((x) => x.id === cur) ? cur : (p.find((x) => x.enabled)?.id ?? p[0]?.id ?? "")));
			return p;
		} catch (err) {
			setListError(errorText(err));
			return [];
		} finally {
			setLoadingList(false);
		}
	}, [installed]);

	useEffect(() => {
		void loadLists();
	}, [loadLists, magpie?.version, gatewayRunning]);

	const loadProviderModels = useCallback(async (id: string) => {
		if (!id) {
			setProviderModels([]);
			return;
		}
		setProviderModelsLoading(true);
		setProviderModelsError(null);
		try {
			const list = await api.get<MagpieProviderModel[]>(`/api/magpie/providers/${encodeURIComponent(id)}/models`);
			setProviderModels(list);
		} catch (err) {
			setProviderModelsError(errorText(err));
			setProviderModels([]);
		} finally {
			setProviderModelsLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadProviderModels(selectedProviderId);
	}, [loadProviderModels, selectedProviderId, installed, magpie?.version]);

	useEffect(() => {
		setModelQuery("");
		setNewModelId("");
	}, [selectedProviderId]);

	const selectedProvider = useMemo(
		() => providers.find((p) => p.id === selectedProviderId) ?? null,
		[providers, selectedProviderId],
	);

	const exposedCount = useMemo(() => providerModels.filter((m) => m.exposed).length, [providerModels]);

	const filteredProviderModels = useMemo(() => {
		const q = modelQuery.trim().toLowerCase();
		if (!q) return providerModels;
		return providerModels.filter(
			(m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
		);
	}, [providerModels, modelQuery]);

	const presetGroups = useMemo(() => {
		const groups = new Map<string, MagpiePreset[]>();
		for (const p of presets) {
			const g = p.group || "其他";
			if (!groups.has(g)) groups.set(g, []);
			groups.get(g)!.push(p);
		}
		return [...groups.entries()];
	}, [presets]);

	const runInstall = async () => {
		setInstalling(true);
		try {
			const status = await api.post<MagpieStatus>("/api/magpie/install");
			notify(status.installed ? "magpie 安装完成" : "已发起安装", "ok");
			await onRefresh();
		} catch (err) {
			notify(`安装 magpie 失败：${errorText(err)}`, "error");
			await onRefresh();
		} finally {
			setInstalling(false);
		}
	};

	const startGateway = async () => {
		setStarting(true);
		try {
			await api.post("/api/magpie/gateway/start");
			notify("magpie 网关已启动", "ok");
			await onRefresh();
		} catch (err) {
			notify(`启动网关失败：${errorText(err)}`, "error");
		} finally {
			setStarting(false);
		}
	};

	const refreshModels = async () => {
		setBusy("models");
		try {
			await api.get("/api/magpie/models?refresh=1");
			await onRefresh();
			notify("模型列表已刷新", "ok");
		} catch (err) {
			notify(`刷新模型失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	const syncModels = async () => {
		setSyncing(true);
		try {
			const res = await api.post<{ message: string }>("/api/magpie/sync");
			notify(res.message || "模型目录已同步", "ok");
			await onRefresh();
			await loadLists();
		} catch (err) {
			notify(`同步模型目录失败：${errorText(err)}`, "error");
		} finally {
			setSyncing(false);
		}
	};

	const addProvider = async () => {
		if (!preset) {
			setAddMessage({ ok: false, text: "请选择要添加的供应商" });
			return;
		}
		setBusy("add");
		setAddMessage(null);
		try {
			const res = await api.post<{ message: string }>("/api/magpie/providers", { preset, ...(key.trim() ? { key: key.trim() } : {}) });
			setAddMessage({ ok: true, text: res.message || `已添加 ${preset}` });
			setKey("");
			notify(`已添加供应商 ${preset}`, "ok");
			await loadLists();
			await onRefresh();
		} catch (err) {
			setAddMessage({ ok: false, text: errorText(err) });
		} finally {
			setBusy(null);
		}
	};

	const addCustomProvider = async () => {
		const name = customName.trim();
		const url = customUrl.trim();
		const models = customModels
			.split(/[\s,，;；]+/)
			.map((item) => item.trim())
			.filter(Boolean);
		if (!name) {
			setCustomMessage({ ok: false, text: "请输入自定义供应商名称" });
			return;
		}
		if (!/^https?:\/\//i.test(url)) {
			setCustomMessage({ ok: false, text: "接口地址需以 http:// 或 https:// 开头" });
			return;
		}
		setAddingCustom(true);
		setCustomMessage(null);
		try {
			const res = await api.post<{ message: string; providerId?: string | null }>("/api/magpie/providers", {
				name,
				url,
				...(customKey.trim() ? { key: customKey.trim() } : {}),
				...(models.length > 0 ? { models } : {}),
			});
			setCustomMessage({ ok: true, text: res.message || `已添加自定义供应商 ${name}` });
			notify(`已添加自定义供应商 ${name}`, "ok");
			setCustomName("");
			setCustomUrl("");
			setCustomKey("");
			setCustomModels("");
			const nextProviders = await loadLists();
			const addedId = res.providerId ?? nextProviders.find((item) => item.name === name)?.id ?? null;
			if (addedId) setSelectedProviderId(addedId);
			await onRefresh();
		} catch (err) {
			setCustomMessage({ ok: false, text: errorText(err) });
		} finally {
			setAddingCustom(false);
		}
	};

	const toggleModel = async (model: string, exposed: boolean) => {
		if (!selectedProviderId) return;
		setModelBusy(model);
		setProviderModelsError(null);
		try {
			const list = await api.post<MagpieProviderModel[]>(
				`/api/magpie/providers/${encodeURIComponent(selectedProviderId)}/models`,
				{ model, exposed },
			);
			setProviderModels(list);
			notify(`模型 ${model} 已${exposed ? "启用" : "停用"}`, "ok");
			await onRefresh();
			await loadLists();
		} catch (err) {
			setProviderModelsError(errorText(err));
			notify(`更新模型失败：${errorText(err)}`, "error");
		} finally {
			setModelBusy(null);
		}
	};

	const addModelId = async () => {
		if (!selectedProviderId) return;
		const model = newModelId.trim();
		if (!model) {
			setProviderModelsError("请输入模型 ID");
			return;
		}
		if (/\s/.test(model) || /^[+-]/.test(model)) {
			setProviderModelsError("模型 ID 不能包含空白字符，也不能以 + / - 开头");
			return;
		}
		setModelBusy(model);
		setProviderModelsError(null);
		try {
			const list = await api.post<MagpieProviderModel[]>(
				`/api/magpie/providers/${encodeURIComponent(selectedProviderId)}/models`,
				{ model, exposed: true },
			);
			setProviderModels(list);
			setNewModelId("");
			notify(`模型 ${model} 已启用`, "ok");
			await onRefresh();
			await loadLists();
		} catch (err) {
			setProviderModelsError(errorText(err));
		} finally {
			setModelBusy(null);
		}
	};

	const removeProvider = async (p: MagpieProvider) => {
		if (!window.confirm(`从 magpie 中删除供应商「${p.name}」(${p.id})？其密钥也会一并移除。`)) return;
		setBusy(`rm-${p.id}`);
		try {
			await api.del(`/api/magpie/providers/${encodeURIComponent(p.id)}`);
			notify(`已删除供应商 ${p.name}`, "info");
			await loadLists();
			await onRefresh();
		} catch (err) {
			notify(`删除失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	const testProvider = async (p: MagpieProvider) => {
		setBusy(`test-${p.id}`);
		try {
			const res = await api.post<{ ok: boolean; message: string }>(`/api/magpie/providers/${encodeURIComponent(p.id)}/test`);
			setTestResults((prev) => ({ ...prev, [p.id]: res }));
		} catch (err) {
			setTestResults((prev) => ({ ...prev, [p.id]: { ok: false, message: errorText(err) } }));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="settings-panel magpie-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">模型供应商</h2>
				</div>
				<div className="settings-head-actions">
					<button type="button" className="btn sm" onClick={() => void onRefresh()}>
						<Icon name="refresh" size={12} /> 刷新状态
					</button>
				</div>
			</header>
			<div className="magpie-panel-body">
				<div className="magpie-panel-inner">
					{!magpie && <div className="chat-loading">正在检测 magpie…</div>}
					{magpie && (
						<>
							{(magpie.installing || installing) && (
								<div className="notice-info spinner-row">
									<Icon name="spinner" size={14} className="spin" />
									<span>
										正在自动检测并安装 magpie…（<span className="mono">curl -fsSL https://usemagpie.ai/install.sh | sh</span>）
									</span>
								</div>
							)}
							{magpie.error && (
								<div className="error-banner">
									<Icon name="x" size={13} />
									<span className="grow">magpie 错误：{magpie.error}</span>
								</div>
							)}
							{!magpie.installed && !magpie.installing && !installing && (
								<div className="error-banner">
									<Icon name="x" size={13} />
									<span className="grow">未检测到 magpie CLI。App 会自动安装，也可手动重试：curl -fsSL https://usemagpie.ai/install.sh | sh</span>
									<button type="button" className="btn sm primary" onClick={() => void runInstall()}>
										自动安装 magpie
									</button>
								</div>
							)}

							<div className="settings-tabs magpie-main-tabs" role="tablist" aria-label="模型供应商">
								<button
									type="button"
									role="tab"
									aria-selected={tab === "web"}
									className={`settings-tab${tab === "web" ? " active" : ""}`}
									onClick={() => setTab("web")}
								>
									magpie 界面
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "models"}
									className={`settings-tab${tab === "models" ? " active" : ""}`}
									onClick={() => setTab("models")}
								>
									管理全部模型
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "acp-models"}
									className={`settings-tab${tab === "acp-models" ? " active" : ""}`}
									onClick={() => setTab("acp-models")}
								>
									ACP 对话模型
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "providers"}
									className={`settings-tab${tab === "providers" ? " active" : ""}`}
									onClick={() => setTab("providers")}
								>
									供应商{providers.length > 0 ? ` (${providers.length})` : ""}
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "available"}
									className={`settings-tab${tab === "available" ? " active" : ""}`}
									onClick={() => setTab("available")}
								>
									可用模型{models.length > 0 ? ` (${models.length})` : ""}
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={tab === "status"}
									className={`settings-tab${tab === "status" ? " active" : ""}`}
									onClick={() => setTab("status")}
								>
									状态
								</button>
							</div>

							{tab === "web" && <MagpieWebFrame />}
							{tab === "status" && (
								<>
							<div className="panel-card">
								<div className="panel-card-head">
									<Icon name="cpu" size={14} /> magpie 状态
									<span className="hint">CLI 探测 → 自动安装 → 启动网关 → 拉取模型目录</span>
									<span className="spacer" />
									{magpie.installed && !magpie.gatewayRunning && (
										<button type="button" className="btn sm primary" disabled={starting} onClick={() => void startGateway()}>
											<Icon name="play" size={12} /> {starting ? "启动中…" : "启动网关"}
										</button>
									)}
									{magpie.installed && (
										<button type="button" className="btn sm" disabled={busy === "models"} onClick={() => void refreshModels()}>
											<Icon name="refresh" size={12} /> 刷新模型
										</button>
									)}
									<button type="button" className="btn sm" disabled={syncing || !magpie.installed} onClick={() => void syncModels()}>
										<Icon name="rotate-ccw" size={12} /> {syncing ? "同步中…" : "同步模型目录"}
									</button>
								</div>
								<div className="panel-card-body">
									<div className="status-grid">
										<div className="stat">
											<span className="k">CLI</span>
											<span className="v">
												<span className={`status-dot ${magpie.installed ? "ok" : "err"}`} />
												{magpie.installed ? `已安装${magpie.version ? ` · v${magpie.version}` : ""}` : "未安装"}
											</span>
										</div>
										<div className="stat">
											<span className="k">本地网关</span>
											<span className="v" title={magpie.gatewayUrl}>
												<span className={`status-dot ${magpie.gatewayRunning ? "ok" : magpie.installed ? "busy" : "err"}`} />
												{magpie.gatewayRunning ? `运行中 · ${magpie.gatewayUrl.replace(/^https?:\/\//, "")}` : "未运行"}
											</span>
										</div>
										<div className="stat">
											<span className="k">可用模型</span>
											<span className="v">{models.length} 个</span>
										</div>
										<div className="stat">
											<span className="k">可执行文件</span>
											<span className="v mono" title={magpie.binaryPath ?? ""}>
												{magpie.binaryPath ? shortPath(magpie.binaryPath, 30) : "—"}
											</span>
										</div>
									</div>
								</div>
							</div>
								</>
							)}

							{tab === "providers" && (
								<div className="panel-card magpie-providers-card">
									<div className="panel-card-head">
										<Icon name="server" size={14} /> 供应商
										<span className="hint">{providers.length} 个 · 来源 magpie providers</span>
										<span className="spacer" />
										<button type="button" className="btn sm ghost" onClick={() => void loadLists()} disabled={!installed || loadingList}>
											<Icon name="refresh" size={12} />
										</button>
									</div>
									<div className="panel-card-body">
										{!installed && <div className="faint" style={{ fontSize: 12 }}>安装 magpie 后即可管理供应商。</div>}
										{installed && (
											<>
												<div className="field-row">
													<div className="field" style={{ flex: 1.1 }}>
														<label data-anchor="magpie-preset">供应商预设（{presets.length}）</label>
														<select className="input" value={preset} onChange={(e) => setPreset(e.target.value)}>
															{presetGroups.map(([group, list]) => (
																<optgroup key={group} label={group}>
																	{list.map((p) => (
																		<option key={p.id} value={p.id}>
																			{p.name}（{p.id}）
																		</option>
																	))}
																</optgroup>
															))}
														</select>
													</div>
													<div className="field" style={{ flex: 1.2 }}>
														<label data-anchor="magpie-apikey">API Key（通过 stdin 交给 magpie；本地服务可留空）</label>
														<input
															className="input mono"
															type="password"
															autoComplete="off"
															placeholder="sk-…"
															value={key}
															onChange={(e) => setKey(e.target.value)}
															onKeyDown={(e) => {
																if (e.key === "Enter") void addProvider();
															}}
														/>
													</div>
													<button type="button" className="btn primary" disabled={busy === "add"} onClick={() => void addProvider()}>
														<Icon name="plus" size={13} /> {busy === "add" ? "添加中…" : "添加供应商"}
													</button>
												</div>
												{addMessage && (
													<div className={addMessage.ok ? "notice-info pre" : "error-banner pre"} style={{ padding: "7px 10px", fontSize: 12 }}>
														<Icon name={addMessage.ok ? "check" : "x"} size={13} />
														<span className="grow">{addMessage.text}</span>
													</div>
												)}
												<div className="magpie-form-sep" />
												<div className="magpie-form-title">
													<Icon name="plus" size={12} /> 添加自定义供应商
													<span className="hint">magpie provider add &lt;名称&gt; url=… key=… models=…</span>
												</div>
												<div className="field-row">
													<div className="field" style={{ flex: "1 1 150px" }}>
														<label>名称</label>
														<input
															className="input"
															value={customName}
															onChange={(e) => setCustomName(e.target.value)}
															placeholder="例如 My Relay"
															spellCheck={false}
														/>
													</div>
													<div className="field" style={{ flex: "1.5 1 220px" }}>
														<label>接口地址（OpenAI 兼容 BASE URL）</label>
														<input
															className="input mono"
															value={customUrl}
															onChange={(e) => setCustomUrl(e.target.value)}
															placeholder="https://api.example.com/v1"
															spellCheck={false}
														/>
													</div>
												</div>
												<div className="field-row">
													<div className="field" style={{ flex: "1 1 170px" }}>
														<label>API Key（通过参数交给 magpie；本地服务可留空）</label>
														<input
															className="input mono"
															type="password"
															autoComplete="off"
															placeholder="sk-…"
															value={customKey}
															onChange={(e) => setCustomKey(e.target.value)}
															onKeyDown={(e) => {
																if (e.key === "Enter") void addCustomProvider();
															}}
														/>
													</div>
													<div className="field" style={{ flex: "1.5 1 210px" }}>
														<label>模型列表（逗号/换行分隔，留空则自动读取 /models）</label>
														<input
															className="input mono"
															value={customModels}
															onChange={(e) => setCustomModels(e.target.value)}
															placeholder="model-a, model-b"
															spellCheck={false}
															onKeyDown={(e) => {
																if (e.key === "Enter") void addCustomProvider();
															}}
														/>
													</div>
													<button type="button" className="btn primary" disabled={addingCustom} onClick={() => void addCustomProvider()}>
														<Icon name="plus" size={13} /> {addingCustom ? "添加中…" : "添加自定义供应商"}
													</button>
												</div>
												{customMessage && (
													<div className={customMessage.ok ? "notice-info pre" : "error-banner pre"} style={{ padding: "7px 10px", fontSize: 12 }}>
														<Icon name={customMessage.ok ? "check" : "x"} size={13} />
														<span className="grow">{customMessage.text}</span>
													</div>
												)}
												{listError && <div className="error-banner">{listError}</div>}
												{quotaError && <div className="error-banner">额度读取失败：{quotaError}</div>}
											</>
										)}
									</div>
									{installed && (
										<div className="panel-card-body flush magpie-provider-list" style={{ borderTop: "1px solid var(--border-soft)" }}>
											{loadingList && providers.length === 0 && <div className="sidebar-empty">正在读取 magpie providers…</div>}
											{!loadingList && providers.length === 0 && <div className="sidebar-empty">magpie 中还没有供应商，使用上方表单添加一个。</div>}
											{providers.map((p) => {
												const result = testResults[p.id];
												return (
													<div className="provider-row" data-provider-row={p.id} key={p.id}>
														<div className="p-main">
															<div className="p-name">
																<span>{p.name}</span>
																<span className="badge mono">{p.id}</span>
																<span className={`status-dot ${p.enabled ? "ok" : ""}`} title={p.enabled ? "已启用" : "已停用"} />
																<QuotaBadge quota={quotas.get(p.id)} />
															</div>
															<div className="p-meta">
																<span className="mono">{p.host}</span>
																<span>{p.summary}</span>
																{p.usedBy && <span>← {p.usedBy}</span>}
															</div>
															{result && (
																<div className={result.ok ? "muted pre" : "pre"} style={{ fontSize: 11.5, color: result.ok ? "var(--green)" : "var(--red-text)", maxHeight: 90, overflow: "auto" }}>
																	{result.message}
																</div>
															)}
														</div>
														<button
															type="button"
															className="btn sm"
															title="管理该供应商的全部模型（启用/停用）"
															onClick={() => {
																setSelectedProviderId(p.id);
																setTab("models");
															}}
														>
															<Icon name="layers" size={12} /> 模型
														</button>
														<button type="button" className="btn sm" disabled={busy === `test-${p.id}`} onClick={() => void testProvider(p)}>
															{busy === `test-${p.id}` ? "测试中…" : "测试"}
														</button>
														<button type="button" className="btn sm danger" disabled={busy === `rm-${p.id}`} onClick={() => void removeProvider(p)}>
															<Icon name="trash" size={12} />
														</button>
													</div>
												);
											})}
										</div>
									)}
								</div>
							)}

							{tab === "acp-models" && acpMagpie && onAcpMagpieChange && (
								<AcpMagpieModelsTab
									value={acpMagpie}
									onChange={onAcpMagpieChange}
									notify={notify}
								/>
							)}

							{tab === "available" && (
								<div className="panel-card">
									<div className="panel-card-head">
										<Icon name="layers" size={14} /> 可用模型
											<span className="hint">{gatewayRunning ? "来自 magpie 网关 /v1/models" : "网关未运行"}</span>
										</div>
										<div className="panel-card-body flush magpie-available-list">
											{!gatewayRunning && <div className="sidebar-empty">{magpie.installed ? "启动 magpie 网关后这里会列出模型。" : "尚未安装 magpie。"}</div>}
											{gatewayRunning && models.length === 0 && (
												<div className="sidebar-empty">
													没有可用模型 — 请先添加供应商，或在下方「管理全部模型」中启用至少一个模型。
												</div>
											)}
											{models.map((m) => {
												const vision = m.inputModalities.includes("image");
												return (
													<div className="model-row" key={m.id} data-magpie-model={m.id}>
														<div className="m-main">
															<div className="m-name">{m.name}</div>
															<div className="m-id" title={m.id}>{m.id}</div>
														</div>
														<div className="row" style={{ gap: 4, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
															<QuotaBadge quota={quotas.get(m.provider)} />
															<span className="badge">{m.provider}</span>
															{m.reasoning && (
																<span
																	className="badge accent magpie-model-flag"
																	data-tip={`支持思考${m.reasoningLevels.length ? ` · ${m.reasoningLevels.join(" / ")}` : ""}`}
																	aria-label="支持思考"
																>
																	<Icon name="brain" size={11} />
																</span>
															)}
															{vision && (
																<span className="badge blue magpie-model-flag" data-tip="支持识图" aria-label="支持识图">
																	<Icon name="eye" size={11} />
																</span>
															)}
															<span className="badge" title={`上下文 ${m.contextWindow} tokens · 最大输出 ${m.maxTokens}`}>
																{Math.round(m.contextWindow / 1000)}k
															</span>
														</div>
													</div>
												);
											})}
										</div>
									</div>
							)}

{tab === "models" && (
									<div className="panel-card magpie-models-card" ref={modelManagerRef}>
										<div className="panel-card-head">
											<Icon name="cpu" size={14} /> 管理全部模型
											<span className="hint">启用/停用供应商目录中的模型</span>
											<span className="spacer" />
											{installed && (
												<button
													type="button"
													className="btn sm ghost"
													title="刷新当前供应商模型目录"
													disabled={!selectedProviderId || providerModelsLoading}
													onClick={() => void loadProviderModels(selectedProviderId)}
												>
													<Icon name="refresh" size={12} />
												</button>
											)}
										</div>
										<div className="panel-card-body">
											{!installed && <div className="faint" style={{ fontSize: 12 }}>安装 magpie 后即可管理模型目录。</div>}
											{installed && (
												<>
													<div className="field-row">
														<div className="field" style={{ flex: 1 }}>
															<label>供应商（{providers.length}）</label>
															<select
																className="input"
																value={selectedProviderId}
																onChange={(e) => setSelectedProviderId(e.target.value)}
																disabled={providers.length === 0}
															>
																{providers.length === 0 && <option value="">暂无供应商</option>}
																{providers.map((p) => (
																	<option key={p.id} value={p.id}>
																		{p.name}（{p.id}）{p.enabled ? "" : " · 已停用"}
																	</option>
																))}
															</select>
														</div>
													</div>
													{selectedProvider && (
														<div className="muted" style={{ fontSize: 11.5 }}>
															<span className="mono">{selectedProvider.id}</span> · 已启用 {exposedCount} / 共 {providerModels.length} 个模型
															{!selectedProvider.enabled && " · 该供应商在 magpie 中已停用，启用供应商后模型才会出现在网关"}
														</div>
													)}
													{providerModelsError && (
														<div className="error-banner">
															<Icon name="x" size={13} />
															<span className="grow">{providerModelsError}</span>
														</div>
													)}
													<div className="field-row">
														<div className="field" style={{ flex: 1 }}>
															<label>搜索模型</label>
															<input
																className="input"
																value={modelQuery}
																onChange={(e) => setModelQuery(e.target.value)}
																placeholder="按名称或 ID 过滤…"
																spellCheck={false}
															/>
														</div>
													</div>
													<div className="field-row">
														<div className="field" style={{ flex: 1 }}>
															<label data-anchor="magpie-add-model">添加模型 ID（启用未列出的模型，或给自定义供应商增加模型）</label>
															<input
																className="input mono"
																value={newModelId}
																onChange={(e) => setNewModelId(e.target.value)}
																placeholder="例如 deepseek-v4.1-flash-fast"
																spellCheck={false}
																onKeyDown={(e) => {
																	if (e.key === "Enter") void addModelId();
																}}
															/>
														</div>
														<button
															type="button"
															className="btn sm"
															disabled={!selectedProviderId || !newModelId.trim() || modelBusy !== null}
															onClick={() => void addModelId()}
														>
															<Icon name="plus" size={12} /> {modelBusy === newModelId.trim() ? "处理中…" : "添加并启用"}
														</button>
													</div>
												</>
											)}
										</div>
										{installed && (
											<div className="panel-card-body flush" style={{ borderTop: "1px solid var(--border-soft)" }}>
												<div className="provider-model-list">
													{providerModelsLoading && providerModels.length === 0 && (
														<div className="sidebar-empty">正在读取模型目录…</div>
													)}
													{!providerModelsLoading && !selectedProviderId && (
														<div className="sidebar-empty">请先选择或添加一个供应商。</div>
													)}
													{!providerModelsLoading && selectedProviderId && filteredProviderModels.length === 0 && (
														<div className="sidebar-empty">
															{providerModels.length === 0
																? "该供应商暂无模型目录；可在上方手动添加模型 ID。"
																: "没有匹配的模型。"}
														</div>
													)}
													{filteredProviderModels.map((m) => {
														const vision = m.inputModalities.includes("image");
														const busyModel = modelBusy === m.id;
														return (
															<div className={`model-row${m.exposed ? "" : " model-off"}`} key={m.id} data-magpie-model={m.id}>
																<div className="m-main">
																	<div className="m-name">{m.name}</div>
																	<div className="m-id" title={m.id}>{m.id}</div>
																</div>
																<div className="row" style={{ gap: 4, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
																	<QuotaBadge quota={quotas.get(selectedProviderId ?? "")} />
																	{m.reasoning && (
																		<span
																			className="badge accent magpie-model-flag"
																			data-tip={`支持思考${m.reasoningLevels.length ? ` · ${m.reasoningLevels.join(" / ")}` : ""}`}
																			aria-label="支持思考"
																		>
																			<Icon name="brain" size={11} />
																		</span>
																	)}
																	{vision && (
																		<span className="badge blue magpie-model-flag" data-tip="支持识图" aria-label="支持识图">
																			<Icon name="eye" size={11} />
																		</span>
																	)}
																	{m.contextWindow !== undefined && (
																		<span className="badge" title={m.maxTokens !== undefined ? `上下文 ${m.contextWindow} tokens · 最大输出 ${m.maxTokens}` : `上下文 ${m.contextWindow} tokens`}>
																			{Math.round(m.contextWindow / 1000)}k
																		</span>
																	)}
																	<button
																		type="button"
																		className={`switch${m.exposed ? " on" : ""}`}
																		role="switch"
																		aria-checked={m.exposed}
																		aria-label={`${m.exposed ? "停用" : "启用"} ${m.id}`}
																		title={m.exposed ? "已启用（网关可用）" : "未启用（点击暴露给网关）"}
																		disabled={busyModel}
																		onClick={() => void toggleModel(m.id, !m.exposed)}
																	/>
																</div>
															</div>
														);
													})}
												</div>
											</div>
										)}
									</div>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	);
}

/** Standalone modal wrapper (kept for reuse; the app opens model providers inside Settings instead). */
export function MagpieView({ magpie, onRefresh, notify, onClose }: MagpieViewProps) {
	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="layers" size={14} /> 模型供应商
				</span>
			}
			onClose={onClose}
			size="xl"
			flushBody
		>
			<div className="view-body">
				<MagpiePanel magpie={magpie} onRefresh={onRefresh} notify={notify} />
			</div>
		</Modal>
	);
}

interface AcpAgentItem {
	id: string;
	name: string;
}

interface AcpMagpieModelOption {
	id: string;
	name: string;
	provider?: string;
}

function AcpMagpieModelsTab({
	value,
	onChange,
	notify,
}: {
	value: AcpMagpieSettings;
	onChange: (next: AcpMagpieSettings) => void;
	notify: (text: string, kind?: "ok" | "error") => void;
}) {
	const [agents, setAgents] = useState<AcpAgentItem[]>([]);
	const [capabilities, setCapabilities] = useState<Record<string, AcpAgentCapabilities>>({});
	const [magpieModels, setMagpieModels] = useState<AcpMagpieModelOption[]>([]);
	const [loading, setLoading] = useState(true);
	const [filter, setFilter] = useState("");
	const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
	const [modelQueries, setModelQueries] = useState<Record<string, string>>({});

	useEffect(() => {
		let cancelled = false;
		Promise.all([
			api.get<{ agents?: Array<{ id: string; name?: string }> }>("/api/acp/agents").catch(() => ({ agents: [] })),
			api.get<AcpCapabilitiesResponse>("/api/acp/capabilities").catch(() => ({ agents: [] as AcpAgentCapabilities[] })),
			api.get<{ models?: AcpMagpieModelOption[] }>("/api/magpie/models").then((r: unknown) => Array.isArray(r) ? { models: r } : (r as { models?: AcpMagpieModelOption[] })).catch(() => ({ models: [] })),
		]).then(([a, c, m]) => {
			if (cancelled) return;
			setAgents((a.agents ?? []).map((x) => ({ id: x.id, name: x.name || x.id })));
			const capMap: Record<string, AcpAgentCapabilities> = {};
			for (const entry of c.agents ?? []) capMap[entry.agentId] = entry;
			setCapabilities(capMap);
			setMagpieModels(m.models ?? []);
			setLoading(false);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	const filteredAgents = agents.filter((agent) => {
		const q = filter.trim().toLowerCase();
		return !q || agent.id.toLowerCase().includes(q) || agent.name.toLowerCase().includes(q);
	});

	const updateAgent = (agentId: string, next: { mode: AcpMagpieModelMode; models: string[] }) => {
		onChange({ ...value, [agentId]: next });
	};

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
			<section className="panel-card">
				<div className="panel-card-head">
					<Icon name="layers" size={14} /> ACP 对话模型
					<span className="hint">按 Agent 单独配置 ACP 会话模型下拉（自动保存）；默认仅保留各 ACP 原生模型</span>
				</div>
				<div className="panel-card-body">
					<input
						className="input"
						placeholder="筛选 ACP Agent（名称或 ID）…"
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
						style={{ maxWidth: 320 }}
					/>
				</div>
			</section>
			{loading ? (
				<div className="hint">正在加载 Agent 与 Magpie 模型列表…</div>
			) : filteredAgents.length === 0 ? (
				<div className="empty">没有匹配的 ACP Agent</div>
			) : (
				filteredAgents.map((agent) => {
					const cap = capabilities[agent.id];
					const magpieSupported = cap ? cap.magpie.supported : true;
					const storedCfg = value[agent.id] ?? { mode: "native" as AcpMagpieModelMode, models: [] };
					const cfg = magpieSupported ? storedCfg : { ...storedCfg, mode: "native" as AcpMagpieModelMode };
					const mq = (modelQueries[agent.id] ?? "").trim().toLowerCase();
					const candidateModels = magpieModels.filter(
						(m) => !mq || m.id.toLowerCase().includes(mq) || m.name.toLowerCase().includes(mq),
					);
					const customInput = customInputs[agent.id] ?? "";
					const addCustom = () => {
						const id = customInput.trim();
						if (!id) return;
						const merged = Array.from(new Set([...cfg.models, id]));
						updateAgent(agent.id, { ...cfg, models: merged });
						setCustomInputs({ ...customInputs, [agent.id]: "" });
						notify(`已为 ${agent.name} 添加模型 ${id}`, "ok");
					};
					return (
						<section key={agent.id} className="panel-card">
							<div className="panel-card-head">
								<strong>{agent.name}</strong>
								<span className="hint">{agent.id}</span>
								<span className="badge" style={{ marginLeft: "auto", fontSize: 11 }}>
									{magpieSupported
										? cap?.magpie.fallbackResetsSession
											? "支持 Magpie · 未列出模型需重启会话"
											: "支持 Magpie · 支持热切"
										: "仅原生模型"}
								</span>
							</div>
							<div className="panel-card-body" style={{ display: "grid", gap: 10 }}>
								{!magpieSupported && (
									<div className="hint" style={{ fontSize: 12, color: "var(--text-warn, #d69e2e)" }}>
										{cap?.magpie.note ?? "该 Agent 不支持通过 Magpie 切换模型，已固定为原生模型。"}
										{storedCfg.mode !== "native" && "（此前保存的 Magpie 配置已在对话中忽略）"}
									</div>
								)}
								{magpieSupported && cap && cap.magpie.fallbackResetsSession && (
									<div className="hint" style={{ fontSize: 12 }}>
										{cap.magpie.note}
									</div>
								)}
								<div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
									{(
										[
											["native", "保留默认（原生模型）"],
											["override", "全部替换为 Magpie 模型"],
											["append", "选择性添加 Magpie 模型"],
										] as const
									).map(([mode, label]) => (
										<label key={mode} style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
											<input
												type="radio"
												name={`acp-mode-${agent.id}`}
												checked={cfg.mode === mode}
												disabled={!magpieSupported && mode !== "native"}
												onChange={() => updateAgent(agent.id, { ...cfg, mode })}
											/>
											{label}
										</label>
									))}
								</div>
								{cfg.mode === "override" && (
									<div className="hint" style={{ fontSize: 12 }}>
										模型下拉将只显示 Magpie 网关的全部模型（共 {magpieModels.length} 个）
										{cfg.models.length > 0 ? `，以及下方单独指定的 ${cfg.models.length} 个模型` : ""}。
									</div>
								)}
								{cfg.mode !== "native" && (
									<div>
										{cfg.mode === "append" && (
											<div style={{ marginBottom: 8 }}>
												<div className="label" style={{ fontSize: 12 }}>
													选择要添加的 Magpie 模型（已选 {cfg.models.length} 个）
												</div>
												<input
													className="input"
													placeholder="搜索模型名称或 ID…"
													value={modelQueries[agent.id] ?? ""}
													onChange={(e) => setModelQueries({ ...modelQueries, [agent.id]: e.target.value })}
													style={{ marginTop: 4, marginBottom: 6, maxWidth: 360 }}
												/>
												<div style={{ maxHeight: 220, overflow: "auto", border: "1px solid var(--border, #333)", borderRadius: 6, padding: 6 }}>
													{candidateModels.length === 0 ? (
														<div className="hint" style={{ fontSize: 12 }}>没有匹配的 Magpie 模型，可在下方手动输入模型 ID。</div>
													) : (
														candidateModels.map((m) => {
															const checked = cfg.models.includes(m.id);
															return (
																<label
																	key={m.id}
																	style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 4px", cursor: "pointer", fontSize: 13 }}
																>
																	<input
																		type="checkbox"
																		checked={checked}
																		onChange={() => {
																			const models = checked
																				? cfg.models.filter((x) => x !== m.id)
																				: [...cfg.models, m.id];
																			updateAgent(agent.id, { ...cfg, models });
																		}}
																	/>
																	<span>{m.name}</span>
																	<span className="hint" style={{ fontSize: 12 }}>{m.id}</span>
																</label>
															);
														})
													)}
												</div>
											</div>
										)}
										<div className="label" style={{ fontSize: 12 }}>
											{cfg.mode === "override" ? "单独补充的模型 ID" : "已选择的模型 / 单独添加的模型 ID"}
										</div>
										<div style={{ display: "flex", gap: 8, marginTop: 4, marginBottom: 6, maxWidth: 520 }}>
											<input
												className="input"
												placeholder="手动输入模型 ID，例如 provider/model"
												value={customInput}
												onChange={(e) => setCustomInputs({ ...customInputs, [agent.id]: e.target.value })}
												onKeyDown={(e) => {
													if (e.key === "Enter") {
														e.preventDefault();
														addCustom();
													}
												}}
											/>
											<button type="button" className="btn sm" disabled={!customInput.trim()} onClick={addCustom}>
												添加
											</button>
										</div>
										{cfg.models.length > 0 && (
											<div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
												{cfg.models.map((m) => (
													<span key={m} className="badge" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
														{m}
														<button
															type="button"
															className="btn xs ghost"
															style={{ padding: "0 4px" }}
															onClick={() => updateAgent(agent.id, { ...cfg, models: cfg.models.filter((x) => x !== m) })}
														>
															×
														</button>
													</span>
												))}
											</div>
										)}
									</div>
								)}
							</div>
						</section>
					);
				})
			)}
		</div>
	);
}
