import { useEffect, useState } from "react";
import type { ToolInfo, ToolsView } from "@app/protocol";
import { Icon } from "../Icon";
import { formatNumber, toolAccessLabel, toolTokens } from "./shared";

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
					data-tip={enabled ? "点击停用该工具（模型将看不到它，调用也会被拒绝）" : "点击启用该工具"}
					onClick={() => onToggleTool(tool.name)}
				>
					<Icon name={enabled ? "check" : "minus"} size={13} />
				</button>
				<div className="row-main">
					<div className="row-title-line">
						<span className="row-title mono">{tool.name}</span>
						<span className={`badge ${tool.source === "mcp" ? "blue" : "accent"}`}>
							{tool.source === "mcp" ? `MCP · ${tool.serverName ?? "server"}` : "内置"}
						</span>
						<span className={`badge ${tool.readOnly ? "green" : "amber"}`}>{access}</span>
						{deferred && (
							<span className="badge blue" data-tip="按需加载：默认不发给模型，需要时由 tool_search 激活（本轮有效）">
								按需
							</span>
						)}
						{!enabled && <span className="row-mod off">已停用</span>}
						<span className="row-desc">{tool.description}</span>
					</div>

					{open && (
						<div className="row-expand tool-expand">
							<div className="tool-expand-meta">
								<span>
									名称 <code>{tool.name}</code>
								</span>
								<span>
									命名空间 <code>{tool.namespace}</code>
								</span>
								<span>
									只读 <code>{String(tool.readOnly)}</code>
								</span>
								<span>
									加载方式{" "}
									<code>{deferred ? "按需（需 tool_search 激活，本轮生效）" : "直接可见（每次请求都附带 schema）"}</code>
								</span>
								{tool.capabilities.length > 0 && (
									<span>
										能力{" "}
										{tool.capabilities.map((cap) => (
											<code key={cap}>{cap}</code>
										))}
									</span>
								)}
							</div>
							<div className="tool-expand-label">参数 Schema</div>
							<pre className="tool-schema">{JSON.stringify(tool.parameters, null, 2)}</pre>
							<div className="tool-expand-label">完整描述</div>
							<pre className="row-content">{tool.description}</pre>
							{tool.promptGuideline?.trim() && (
								<>
									<div className="tool-expand-label">调用准则</div>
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
								? "当前按需加载（默认不占上下文，由 tool_search 激活）。点击改为直接可见"
								: "当前直接可见（每次请求都附带 schema）。点击改为按需加载（需要时由 tool_search 激活）"
						}
						data-tip-align="end"
						aria-pressed={deferred}
						onClick={() => onToggleDeferred(tool.name)}
					>
						<Icon name={deferred ? "clock" : "check"} size={11} /> {deferred ? "按需" : "直接"}
					</button>
					<button
						type="button"
						className="icon-btn sm"
						data-tip={open ? "收起详情" : "查看描述与参数 Schema"}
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
					<h2 className="settings-title">工具</h2>
					<span className="settings-tok" data-tip="直接可见的工具每个请求都会附带名称、描述与参数 JSON Schema；按需工具默认不发，模型调用 tool_search 激活后才在后续步骤生效">
						{enabledTools.length}/{tools.length} 个启用 · 直接 ~{formatNumber(visibleTokens)} tok
						{deferredEnabled.length > 0 ? ` · 按需 ${deferredEnabled.length} 个（~${formatNumber(deferredTokens)} tok 不占默认上下文）` : ""}
					</span>
					<span
						className="settings-help"
						data-tip="「直接 / 按需」只改变工具何时进入模型的 tools 列表，对系统内置工具和 MCP 工具都生效：按需工具在模型调用 tool_search 时被搜索并激活（支持按名称/描述关键字检索，内建与 MCP 一起搜）。停用的工具则完全不可见、不可调用。更改自动保存，下一轮对话生效。"
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button
						type="button"
						className="icon-btn sm"
						data-tip={loading ? "正在发现工具…" : "重新发现内置工具与 MCP 工具"}
						data-tip-align="end"
						onClick={onRefresh}
					>
						<Icon name="refresh" size={14} />
					</button>
				</div>
			</header>

			<div className="settings-tabs" role="tablist">
				<button type="button" role="tab" aria-selected={groupTab === "all"} className={`settings-tab${groupTab === "all" ? " active" : ""}`} onClick={() => setGroupTab("all")}>
					全部 ({tools.length + orphanDeferred.length})
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "builtin"} className={`settings-tab${groupTab === "builtin" ? " active" : ""}`} onClick={() => setGroupTab("builtin")}>
					内置工具 ({builtinAll.length})
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "mcp"} className={`settings-tab${groupTab === "mcp" ? " active" : ""}`} onClick={() => setGroupTab("mcp")}>
					MCP 工具 ({mcpAll.length})
				</button>
				<button type="button" role="tab" aria-selected={groupTab === "deferred"} className={`settings-tab${groupTab === "deferred" ? " active" : ""}`} onClick={() => setGroupTab("deferred")}>
					按需加载 ({deferredAll.length + orphanDeferred.length})
				</button>
			</div>

			{error && (
				<div className="settings-banner error">
					<Icon name="x" size={13} /> 读取工具清单失败：{error}
				</div>
			)}

			{loading && tools.length === 0 && <div className="settings-empty">正在发现内置工具与 MCP 工具…</div>}

			{!loading && tools.length === 0 && !error && <div className="settings-empty">没有发现任何工具。</div>}

			{showBuiltin && builtinAll.length > 0 && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">内置工具</span>
						<span className="settings-group-meta">
							{builtinEnabled}/{builtinAll.length} 个启用 · 由引擎工具插件注册，运行在本地或远程 SSH 工作区
						</span>
					</div>
					<div className="settings-rows">
						{visibleBuiltin.length === 0 && <div className="settings-empty">没有匹配「{query.trim()}」的内置工具。</div>}
						{visibleBuiltin.map(renderTool)}
					</div>
				</section>
			)}

			{showMcp && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">MCP 工具</span>
						<span className="settings-group-meta">
							{mcpAll.length > 0
								? `${mcpEnabled}/${mcpAll.length} 个启用 · 来自已启用的 MCP 服务器，注册为 mcp__<服务器>__<工具>`
								: "来自已启用的 MCP 服务器"}
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm" onClick={onOpenMcp}>
							<Icon name="server" size={12} /> 管理 MCP 服务器
						</button>
					</div>

					{mcpErrors.length > 0 && (
						<div className="settings-mcp-errors">
							{mcpErrors.map((err) => (
								<div className="settings-banner error" key={err.serverId}>
									<Icon name="x" size={13} />
									<span>
										MCP 服务器「{err.serverName}」连接失败：{err.error}
									</span>
									<button type="button" className="settings-link-btn" onClick={onOpenMcp}>
										去检查
									</button>
								</div>
							))}
						</div>
					)}

					{mcpAll.length === 0 && mcpErrors.length === 0 && (
						<div className="settings-empty">
							还没有发现 MCP 工具。{mcpErrors.length === 0 ? "前往「MCP 服务器」添加并启用服务器后，它的工具会自动出现在这里。" : ""}
							<div style={{ marginTop: 8 }}>
								<button type="button" className="btn sm" onClick={onOpenMcp}>
									<Icon name="server" size={12} /> 前往 MCP 服务器
								</button>
							</div>
						</div>
					)}

					{mcpAll.length > 0 && (
						<div className="settings-rows">
							{visibleMcp.length === 0 && <div className="settings-empty">没有匹配「{query.trim()}」的 MCP 工具。</div>}
							{visibleMcp.map(renderTool)}
						</div>
					)}
				</section>
			)}

			{showDeferred && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">按需加载的工具</span>
						<span className="settings-group-meta">
							默认不发给模型；模型调用 tool_search 时在「内置工具 + MCP 工具」中一起检索并激活（本轮后续步骤有效）
						</span>
					</div>
					<div className="settings-rows">
						{visibleDeferred.length === 0 && orphanDeferred.length === 0 && (
							<div className="settings-empty">
								{query.trim() ? `没有匹配「${query.trim()}」的按需工具。` : "当前没有按需加载的工具：所有已启用工具都直接可见。"}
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
										<span className="badge">未注册</span>
										<span className="row-desc">已设为按需，但当前工具清单里没有它（MCP 服务器未启用/未连接，或工具已被移除）</span>
									</div>
								</div>
								<div className="row-side">
									<button type="button" className="btn sm defer-btn on" data-tip="从按需列表移除" onClick={() => onToggleDeferred(name)}>
										<Icon name="x" size={11} /> 移除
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
						全部启用（恢复默认，当前已停用 {disabledCount} 个）
					</button>
				) : (
					<span className="settings-note">所有工具均已启用</span>
				)}
				{deferredCustomized && (
					<button type="button" className="settings-link-btn" onClick={onResetDeferred}>
						恢复默认按需工具（{defaultDeferredTools.length} 个）
					</button>
				)}
			</div>
		</div>
	);
}
