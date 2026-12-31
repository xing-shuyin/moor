import { useEffect, useState } from "react";
import type { ToolInfo, ToolsView } from "@app/protocol";
import { Icon } from "../Icon";
import { formatNumber, toolAccessLabel, toolTokens } from "./shared";
import { useI18n } from "../../i18n";

export type ToolGroupTab = "all" | "builtin" | "mcp" | "deferred";

export interface ToolsPanelProps {
	toolsView: ToolsView | null;
	loading: boolean;
	error: string | null;
	disabledTools: string[];
	onToggleTool: (name: string) => void;
	onEnableAll: () => void;
	/** Tools loaded on demand via tool_search (builtin + MCP names). */
	deferredTools: string[];
	defaultDeferredTools: string[];
	onToggleDeferred: (name: string) => void;
	onResetDeferred: () => void;
	onRefresh: () => void;
	query: string;
	initialGroupTab?: ToolGroupTab | null;
	initialGroupTabSeq?: number;
	onOpenMcp: () => void;
}

/**
 * Settings → 工具管理: enable/disable built-in and MCP tools, inspect descriptions and JSON schemas, and choose
 * which tools are loaded directly vs. on demand (hidden from the model until `tool_search` activates them;
 * works for both built-in and MCP tools).
 */
export function ToolsPanel(props: ToolsPanelProps) {
	const { t } = useI18n();
	const {
		toolsView,
		loading,
		error,
		disabledTools,
		onToggleTool,
		onEnableAll,
		deferredTools,
		defaultDeferredTools,
		onToggleDeferred,
		onResetDeferred,
		onRefresh,
		query,
		onOpenMcp,
		initialGroupTab,
		initialGroupTabSeq,
	} = props;
	const [groupTab, setGroupTab] = useState<ToolGroupTab>(initialGroupTab ?? "all");
	useEffect(() => {
		if (initialGroupTab) setGroupTab(initialGroupTab);
	}, [initialGroupTab, initialGroupTabSeq]);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});

	const tools = toolsView?.tools ?? [];
	const mcpErrors = toolsView?.mcpErrors ?? [];
	const q = query.trim().toLowerCase();

	const deferredSet = new Set(deferredTools);
	const isDeferred = (tool: ToolInfo) => deferredSet.has(tool.name);
	const isEnabled = (tool: ToolInfo) => !disabledTools.includes(tool.name);
	const enabledTools = tools.filter(isEnabled);
	const directEnabled = enabledTools.filter((t) => !isDeferred(t));
	const deferredEnabled = enabledTools.filter(isDeferred);
	const visibleTokens = directEnabled.reduce((sum, tool) => sum + toolTokens(tool), 0);
	const deferredTokens = deferredEnabled.reduce((sum, tool) => sum + toolTokens(tool), 0);

	const builtinAll = tools.filter((t) => t.source === "builtin");
	const mcpAll = tools.filter((t) => t.source === "mcp");
	const deferredAll = tools.filter(isDeferred);
	const orphanDeferred = deferredTools.filter((name) => !tools.some((t) => t.name === name));
	const builtinEnabled = builtinAll.filter(isEnabled).length;
	const mcpEnabled = mcpAll.filter(isEnabled).length;

	const matches = (tool: ToolInfo) =>
		!q ||
		[tool.name, tool.description, tool.serverName ?? "", tool.namespace, ...tool.capabilities].some((text) =>
			text.toLowerCase().includes(q),
		);

	const visibleBuiltin = builtinAll.filter(matches);
	const visibleMcp = mcpAll.filter(matches);
	const visibleDeferred = deferredAll.filter(matches);

	const showBuiltin = groupTab === "all" || groupTab === "builtin";
	const showMcp = groupTab === "all" || groupTab === "mcp";
	const showDeferred = groupTab === "deferred";

	const renderTool = (tool: ToolInfo) => {
		const enabled = isEnabled(tool);
		const deferred = isDeferred(tool);
		const open = Boolean(expanded[tool.name]);
		const access = toolAccessLabel(tool);
		const toggle = () => setExpanded((prev) => ({ ...prev, [tool.name]: !prev[tool.name] }));
		return (
			<div className={`settings-row tool-row${enabled ? "" : " off"}${deferred ? " is-deferred" : ""}`} key={tool.name} data-tool-name={tool.name}>
				<button
					type="button"
					className={`row-check as-btn${enabled ? " on" : " off"}`}
					data-tip={enabled ? t("settings.tools.tipDisable") : t("settings.tools.tipEnable")}
					onClick={() => onToggleTool(tool.name)}
				>
					<Icon name={enabled ? "check" : "minus"} size={13} />
				</button>
				<div className="row-main">
					<div className="row-title-line">
						<span className="row-title mono">{tool.name}</span>
						<span className={`badge ${tool.source === "mcp" ? "blue" : "accent"}`}>
							{tool.source === "mcp" ? `MCP · ${tool.serverName ?? "server"}` : t("settings.tools.builtinBadge")}
						</span>
						<span className={`badge ${tool.readOnly ? "green" : "amber"}`}>{access}</span>
						{deferred && (
							<span className="badge blue" data-tip={t("settings.tools.deferredTip")}>
								{t("settings.tools.deferredBadge")}
							</span>
						)}
						{!enabled && <span className="row-mod off">{t("settings.tools.disabled")}</span>}
						<span className="row-desc">{tool.description}</span>
					</div>

					{open && (
						<div className="row-expand tool-expand">
							<div className="tool-expand-meta">
								<span>
									{t("settings.tools.metaName")} <code>{tool.name}</code>
								</span>
								<span>
									{t("settings.tools.metaNamespace")} <code>{tool.namespace}</code>
								</span>
								<span>
									{t("settings.tools.metaReadOnly")} <code>{String(tool.readOnly)}</code>
								</span>
								<span>
									{t("settings.tools.metaLoadMode")}{" "}
									<code>{deferred ? t("settings.tools.loadModeDeferred") : t("settings.tools.loadModeDirect")}</code>
								</span>
								{tool.capabilities.length > 0 && (
									<span>
										{t("settings.tools.metaCapabilities")}{" "}
										{tool.capabilities.map((cap) => (
											<code key={cap}>{cap}</code>
										))}
									</span>
								)}
							</div>
							<div className="tool-expand-label">{t("settings.tools.schemaLabel")}</div>
							<pre className="tool-schema">{JSON.stringify(tool.parameters, null, 2)}</pre>
							<div className="tool-expand-label">{t("settings.tools.fullDesc")}</div>
							<pre className="row-content">{tool.description}</pre>
							{tool.promptGuideline?.trim() && (
								<>
									<div className="tool-expand-label">{t("settings.tools.guidelineLabel")}</div>
									<pre className="row-content">{tool.promptGuideline}</pre>
								</>
							)}
						</div>
					)}
				</div>
				<div className="row-side">
					<span className="row-count">{enabled ? `${formatNumber(toolTokens(tool))} tok` : "—"}</span>
					<button
						type="button"
						className={`btn sm defer-btn${deferred ? " on" : ""}`}
						data-tip={
							deferred
								? t("settings.tools.tipDeferOn")
								: t("settings.tools.tipDeferOff")
						}
						data-tip-align="end"
						aria-pressed={deferred}
						onClick={() => onToggleDeferred(tool.name)}
					>
						<Icon name={deferred ? "clock" : "check"} size={11} /> {deferred ? t("settings.tools.deferredBadge") : t("settings.tools.directBadge")}
					</button>
					<button
						type="button"
						className="icon-btn sm"
						data-tip={open ? t("settings.tools.tipCollapse") : t("settings.tools.tipExpand")}
						data-tip-align="end"
						onClick={toggle}
					>
						<Icon name={open ? "eye-off" : "eye"} size={13} />
					</button>
				</div>
			</div>
		);
	};

	const disabledCount = tools.filter((t) => !isEnabled(t)).length;
	const deferredCustomized =
		[...deferredTools].sort().join("|") !== [...defaultDeferredTools].sort().join("|");

	return (
		<div className="settings-panel tools-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.tools.title")}</h2>
					<span className="settings-tok" data-tip={t("settings.tools.headerTip")}>
						{t("settings.tools.headerSummary", { enabled: enabledTools.length, total: tools.length, tokens: formatNumber(visibleTokens) })}
						{deferredEnabled.length > 0 ? t("settings.tools.headerSummaryDeferred", { count: deferredEnabled.length, tokens: formatNumber(deferredTokens) }) : ""}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.tools.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button
						type="button"
						className="icon-btn sm"
						data-tip={loading ? t("settings.tools.tipDiscovering") : t("settings.tools.tipRefresh")}
						data-tip-align="end"
						onClick={onRefresh}
					>
						<Icon name="refresh" size={14} />
					</button>
				</div>
			</header>

			<div className="settings-tabs" role="tablist">
				<button type="button" role="tab" aria-selected={groupTab === "all"} className={`settings-tab${groupTab === "all" ? " active" : ""}`} onClick={() => setGroupTab("all")}>
					{t("settings.tools.tabAll", { count: tools.length + orphanDeferred.length })}
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "builtin"} className={`settings-tab${groupTab === "builtin" ? " active" : ""}`} onClick={() => setGroupTab("builtin")}>
					{t("settings.tools.tabBuiltin", { count: builtinAll.length })}
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "mcp"} className={`settings-tab${groupTab === "mcp" ? " active" : ""}`} onClick={() => setGroupTab("mcp")}>
					{t("settings.tools.tabMcp", { count: mcpAll.length })}
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "deferred"} className={`settings-tab${groupTab === "deferred" ? " active" : ""}`} onClick={() => setGroupTab("deferred")}>
					{t("settings.tools.tabDeferred", { count: deferredAll.length + orphanDeferred.length })}
				</button>
			</div>

			{error && (
				<div className="settings-banner error">
					<Icon name="x" size={13} /> {t("settings.tools.loadError", { error })}
				</div>
			)}

			{loading && tools.length === 0 && <div className="settings-empty">{t("settings.tools.loading")}</div>}

			{!loading && tools.length === 0 && !error && <div className="settings-empty">{t("settings.tools.emptyAll")}</div>}

			{showBuiltin && builtinAll.length > 0 && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.tools.builtinGroup")}</span>
						<span className="settings-group-meta">
							{t("settings.tools.builtinGroupMeta", { enabled: builtinEnabled, total: builtinAll.length })}
						</span>
					</div>
					<div className="settings-rows">
						{visibleBuiltin.length === 0 && <div className="settings-empty">{t("settings.tools.noMatchBuiltin", { query: query.trim() })}</div>}
						{visibleBuiltin.map(renderTool)}
					</div>
				</section>
			)}

			{showMcp && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.tools.mcpGroupTitle")}</span>
						<span className="settings-group-meta">
							{mcpAll.length > 0
								? t("settings.tools.mcpGroupMetaActive", { enabled: mcpEnabled, total: mcpAll.length })
								: t("settings.tools.mcpGroupMetaEmpty")}
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm" onClick={onOpenMcp}>
							<Icon name="server" size={12} /> {t("settings.tools.manageMcpServers")}
						</button>
					</div>

					{mcpErrors.length > 0 && (
						<div className="settings-mcp-errors">
							{mcpErrors.map((err) => (
								<div className="settings-banner error" key={err.serverId}>
									<Icon name="x" size={13} />
									<span>
										{t("settings.tools.mcpConnectError", { server: err.serverName, error: err.error })}
									</span>
									<button type="button" className="settings-link-btn" onClick={onOpenMcp}>
										{t("settings.tools.goCheck")}
										</button>
								</div>
							))}
						</div>
					)}

					{mcpAll.length === 0 && mcpErrors.length === 0 && (
						<div className="settings-empty">
							{t("settings.tools.mcpEmpty")}{mcpErrors.length === 0 ? t("settings.tools.mcpEmptyHint") : ""}
							<div style={{ marginTop: 8 }}>
								<button type="button" className="btn sm" onClick={onOpenMcp}>
									<Icon name="server" size={12} /> {t("settings.tools.goMcpServers")}
								</button>
							</div>
						</div>
					)}

					{mcpAll.length > 0 && (
						<div className="settings-rows">
							{visibleMcp.length === 0 && <div className="settings-empty">{t("settings.tools.noMatchMcp", { query: query.trim() })}</div>}
							{visibleMcp.map(renderTool)}
						</div>
					)}
				</section>
			)}

			{showDeferred && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.tools.deferredGroup")}</span>
						<span className="settings-group-meta">
							{t("settings.tools.deferredGroupMeta")}
						</span>
					</div>
					<div className="settings-rows">
						{visibleDeferred.length === 0 && orphanDeferred.length === 0 && (
							<div className="settings-empty">
								{query.trim() ? t("settings.tools.noMatchDeferred", { query: query.trim() }) : t("settings.tools.emptyDeferred")}
							</div>
						)}
						{visibleDeferred.map(renderTool)}
						{orphanDeferred.map((name) => (
							<div className="settings-row tool-row off is-deferred" key={name} data-tool-name={name}>
								<span className="row-check off" aria-hidden="true">
									<Icon name="minus" size={13} />
								</span>
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title mono">{name}</span>
										<span className="badge">{t("settings.tools.unregistered")}</span>
										<span className="row-desc">{t("settings.tools.orphanDesc")}</span>
									</div>
								</div>
								<div className="row-side">
									<button type="button" className="btn sm defer-btn on" data-tip={t("settings.tools.tipRemoveDeferred")} onClick={() => onToggleDeferred(name)}>
										<Icon name="x" size={11} /> {t("settings.tools.remove")}
									</button>
								</div>
							</div>
						))}
					</div>
				</section>
			)}

			<div className="settings-reset-row" style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
				{disabledCount > 0 ? (
					<button type="button" className="settings-link-btn" onClick={onEnableAll}>
						{t("settings.tools.enableAll", { count: disabledCount })}
					</button>
				) : (
					<span className="settings-note">{t("settings.tools.allEnabled")}</span>
				)}
				{deferredCustomized && (
					<button type="button" className="settings-link-btn" onClick={onResetDeferred}>
						{t("settings.tools.resetDeferred", { count: defaultDeferredTools.length })}
					</button>
				)}
			</div>
		</div>
	);
}
