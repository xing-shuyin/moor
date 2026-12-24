import { useState } from "react";
import type { McpServerRecord, McpServerTestResult, McpToolInfo } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../Icon";
import { newMcpServer } from "./shared";

interface McpTestState {
	testing?: boolean;
	ok?: boolean;
	tools?: McpToolInfo[];
	error?: string;
}

export interface McpPanelProps {
	mcpServers: McpServerRecord[];
	onChange: (next: McpServerRecord[]) => void;
	query: string;
}

/** Settings → MCP 服务器: add / edit / enable / delete stdio & Streamable HTTP servers, test connections. */
export function McpPanel({ mcpServers, onChange, query }: McpPanelProps) {
	const [editingId, setEditingId] = useState<string | null>(null);
	const [tests, setTests] = useState<Record<string, McpTestState>>({});

	const q = query.trim().toLowerCase();
	const visibleServers = q
		? mcpServers.filter((server) =>
				[server.name, server.command ?? "", server.args ?? "", server.url ?? "", server.transport].some((text) =>
					text.toLowerCase().includes(q),
				),
			)
		: mcpServers;
	const enabledCount = mcpServers.filter((s) => s.enabled).length;

	const updateServer = (id: string, patch: Partial<McpServerRecord>) => {
		onChange(mcpServers.map((s) => (s.id === id ? { ...s, ...patch } : s)));
	};

	const addServer = () => {
		const draft = newMcpServer();
		onChange([...mcpServers, draft]);
		setEditingId(draft.id);
	};

	const removeServer = (server: McpServerRecord) => {
		if (!window.confirm(`移除 MCP 服务器「${server.name || "未命名"}」？`)) return;
		onChange(mcpServers.filter((s) => s.id !== server.id));
		if (editingId === server.id) setEditingId(null);
	};

	const testServer = async (server: McpServerRecord) => {
		setTests((prev) => ({ ...prev, [server.id]: { testing: true } }));
		try {
			const result = await api.post<McpServerTestResult>("/api/settings/mcp/test", {
				id: server.id,
				name: server.name.trim() || "未命名 MCP",
				enabled: true,
				transport: server.transport,
				...(server.command ? { command: server.command } : {}),
				...(server.args ? { args: server.args } : {}),
				...(server.env ? { env: server.env } : {}),
				...(server.url ? { url: server.url } : {}),
			});
			setTests((prev) => ({ ...prev, [server.id]: { ok: result.ok, tools: result.tools, error: result.error } }));
		} catch (err) {
			setTests((prev) => ({ ...prev, [server.id]: { ok: false, tools: [], error: errorText(err) } }));
		}
	};

	return (
		<div className="settings-panel mcp-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">MCP 服务器</h2>
					<span className="settings-tok">
						{enabledCount}/{mcpServers.length} 个启用
					</span>
					<span
						className="settings-help"
						data-tip="启用的服务器会通过 JSON-RPC 2.0 自动发现工具，并以 mcp__<服务器>__<工具> 注册进每轮对话；可在「工具」中单独停用某个 MCP 工具。"
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button type="button" className="btn sm primary" onClick={addServer}>
						<Icon name="plus" size={12} /> 添加 MCP 服务器
					</button>
				</div>
			</header>

			<div className="settings-note">
				支持 <span className="mono">stdio</span>（本机或远程工作区所在主机上运行命令：<span className="mono">command</span> +{" "}
				<span className="mono">args</span> + <span className="mono">KEY=VALUE</span> 环境变量，例如{" "}
				<span className="mono">npx -y @modelcontextprotocol/server-filesystem D:\work</span>）与 <span className="mono">http</span>
				（MCP Streamable HTTP 端点 URL）。修改自动保存，保存后自动重新连接并注册工具。
			</div>

			{mcpServers.length === 0 && <div className="settings-empty">还没有配置 MCP 服务器。点击「添加 MCP 服务器」开始配置。</div>}

			{mcpServers.length > 0 && visibleServers.length === 0 && (
				<div className="settings-empty">没有匹配「{query.trim()}」的 MCP 服务器。</div>
			)}

			<div className="settings-rows">
				{visibleServers.map((server) => {
					const editing = editingId === server.id;
					const test = tests[server.id];
					const endpoint =
						server.transport === "http"
							? server.url || "（未填写 URL）"
							: `${server.command || "（未填写命令）"} ${server.args ?? ""}`.trim();
					return (
						<div className={`settings-row mcp-row${server.enabled ? "" : " off"}`} key={server.id} data-mcp-id={server.id}>
							<button
								type="button"
								className={`row-check as-btn${server.enabled ? " on" : " off"}`}
								data-tip={server.enabled ? "点击停用该 MCP 服务器" : "点击启用该 MCP 服务器"}
								onClick={() => updateServer(server.id, { enabled: !server.enabled })}
							>
								<Icon name={server.enabled ? "check" : "minus"} size={13} />
							</button>
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">{server.name || "未命名 MCP"}</span>
									<span className="badge accent">{server.transport === "http" ? "HTTP" : "STDIO"}</span>
									{!server.enabled && <span className="row-mod off">已停用</span>}
									<span className="row-desc mono">{endpoint}</span>
								</div>

								{editing && (
									<div className="mcp-form">
										<div className="form-grid">
											<div className="field">
												<label>名称（用于工具名前缀 mcp__&lt;名称&gt;__&lt;工具&gt;）</label>
												<input
													className="input"
													placeholder="例如 filesystem"
													value={server.name}
													onChange={(e) => updateServer(server.id, { name: e.target.value })}
												/>
											</div>
											<div className="field">
												<label>传输方式</label>
												<select
													className="input"
													value={server.transport}
													onChange={(e) => updateServer(server.id, { transport: e.target.value as "stdio" | "http" })}
												>
													<option value="stdio">stdio（本地进程）</option>
													<option value="http">http（Streamable HTTP）</option>
												</select>
											</div>
											{server.transport === "stdio" ? (
												<>
													<div className="field">
														<label>命令 Command</label>
														<input
															className="input mono"
															placeholder="npx / node / uvx / …"
															value={server.command ?? ""}
															onChange={(e) => updateServer(server.id, { command: e.target.value })}
														/>
													</div>
													<div className="field">
														<label>参数 Args（一行，支持引号）</label>
														<input
															className="input mono"
															placeholder="-y @modelcontextprotocol/server-filesystem C:\work"
															value={server.args ?? ""}
															onChange={(e) => updateServer(server.id, { args: e.target.value })}
														/>
													</div>
													<div className="field span-2">
														<label>环境变量 Env（每行 KEY=VALUE，可选）</label>
														<textarea
															className="input mono"
															style={{ minHeight: 56 }}
															placeholder="API_KEY=..."
															value={server.env ?? ""}
															onChange={(e) => updateServer(server.id, { env: e.target.value })}
														/>
													</div>
												</>
											) : (
												<div className="field span-2">
													<label>URL（例如 http://127.0.0.1:3000/mcp）</label>
													<input
														className="input mono"
														placeholder="https://…/mcp"
														value={server.url ?? ""}
														onChange={(e) => updateServer(server.id, { url: e.target.value })}
													/>
												</div>
											)}
										</div>
									</div>
								)}

								{test && !test.testing && (
									<div className={test.ok ? "notice-info mcp-test-result" : "error-banner mcp-test-result"}>
										{test.ok ? (
											<div className="pre" style={{ flex: 1, minWidth: 0 }}>
												连接成功，发现 {test.tools?.length ?? 0} 个工具
												{(test.tools?.length ?? 0) > 0 && (
													<div className="row wrap" style={{ gap: 4, marginTop: 5 }}>
														{test.tools!.map((t) => (
															<span className="badge" key={t.name} title={t.description}>
																{t.name}
															</span>
														))}
													</div>
												)}
												{test.tools && test.tools.length > 0 && (
													<details style={{ marginTop: 4 }}>
														<summary style={{ cursor: "pointer", fontSize: 11.5 }}>查看工具说明</summary>
														{test.tools.map((t) => (
															<div key={t.name} style={{ marginTop: 4 }}>
																<span className="mono">{t.name}</span>：{t.description || "（无描述）"}
															</div>
														))}
													</details>
												)}
											</div>
										) : (
											<>
												<Icon name="x" size={13} />
												<span className="grow pre">连接失败：{test.error}</span>
											</>
										)}
									</div>
								)}
							</div>
							<div className="row-side">
								<button
									type="button"
									className="btn sm"
									disabled={test?.testing}
									onClick={() => void testServer(server)}
									data-tip="尝试连接并列出该服务器提供的工具（使用当前表单内容）"
									data-tip-align="end"
								>
									{test?.testing ? "测试中…" : "测试"}
								</button>
								<button
									type="button"
									className={`icon-btn sm${editing ? " active" : ""}`}
									data-tip={editing ? "完成编辑" : "编辑配置"}
									data-tip-align="end"
									onClick={() => setEditingId(editing ? null : server.id)}
								>
									<Icon name={editing ? "check" : "edit"} size={13} />
								</button>
								<button
									type="button"
									className="icon-btn sm"
									data-tip="移除该 MCP 服务器"
									data-tip-align="end"
									onClick={() => removeServer(server)}
								>
									<Icon name="trash" size={13} />
								</button>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
