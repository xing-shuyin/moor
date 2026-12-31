import { useState } from "react";
import type { McpServerRecord, McpServerTestResult, McpToolInfo } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../Icon";
import { newMcpServer } from "./shared";
import { useI18n } from "../../i18n";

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
	const { t } = useI18n();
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
		if (!window.confirm(t("settings.mcp.confirmRemove", { name: server.name || t("settings.mcp.unnamed") }))) return;
		onChange(mcpServers.filter((s) => s.id !== server.id));
		if (editingId === server.id) setEditingId(null);
	};

	const testServer = async (server: McpServerRecord) => {
		setTests((prev) => ({ ...prev, [server.id]: { testing: true } }));
		try {
			const result = await api.post<McpServerTestResult>("/api/settings/mcp/test", {
				id: server.id,
				name: server.name.trim() || t("settings.mcp.unnamedMcp"),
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
					<h2 className="settings-title">{t("settings.mcp.title")}</h2>
					<span className="settings-tok">
						{t("settings.mcp.enabledCount", { enabled: enabledCount, total: mcpServers.length })}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.mcp.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button type="button" className="btn sm primary" onClick={addServer}>
						<Icon name="plus" size={12} /> {t("settings.mcp.addServer")}
					</button>
				</div>
			</header>

			<div className="settings-note">
				{t("settings.mcp.noteSupport")}<span className="mono">stdio</span>{t("settings.mcp.noteStdioDesc")}<span className="mono">command</span> +{" "}
				<span className="mono">args</span> + <span className="mono">KEY=VALUE</span>{t("settings.mcp.noteEnvDesc")}{" "}
				<span className="mono">npx -y @modelcontextprotocol/server-filesystem D:\work</span>{t("settings.mcp.noteAndHttp")} <span className="mono">http</span>
				{t("settings.mcp.noteHttpDesc")}
			</div>

			{mcpServers.length === 0 && <div className="settings-empty">{t("settings.mcp.emptyNone")}</div>}

			{mcpServers.length > 0 && visibleServers.length === 0 && (
				<div className="settings-empty">{t("settings.mcp.noMatch", { query: query.trim() })}</div>
			)}

			<div className="settings-rows">
				{visibleServers.map((server) => {
					const editing = editingId === server.id;
					const test = tests[server.id];
					const endpoint =
						server.transport === "http"
							? server.url || t("settings.mcp.noUrl")
							: `${server.command || t("settings.mcp.noCommand")} ${server.args ?? ""}`.trim();
					return (
						<div className={`settings-row mcp-row${server.enabled ? "" : " off"}`} key={server.id} data-mcp-id={server.id}>
							<button
								type="button"
								className={`row-check as-btn${server.enabled ? " on" : " off"}`}
								data-tip={server.enabled ? t("settings.mcp.tipDisable") : t("settings.mcp.tipEnable")}
								onClick={() => updateServer(server.id, { enabled: !server.enabled })}
							>
								<Icon name={server.enabled ? "check" : "minus"} size={13} />
							</button>
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">{server.name || t("settings.mcp.unnamedMcp")}</span>
									<span className="badge accent">{server.transport === "http" ? "HTTP" : "STDIO"}</span>
									{!server.enabled && <span className="row-mod off">{t("settings.mcp.disabledBadge")}</span>}
									<span className="row-desc mono">{endpoint}</span>
								</div>

								{editing && (
									<div className="mcp-form">
										<div className="form-grid">
											<div className="field">
												<label>{t("settings.mcp.labelName")}</label>
												<input
													className="input"
													placeholder={t("settings.mcp.placeholderName")}
													value={server.name}
													onChange={(e) => updateServer(server.id, { name: e.target.value })}
												/>
											</div>
											<div className="field">
												<label>{t("settings.mcp.labelTransport")}</label>
												<select
													className="input"
													value={server.transport}
													onChange={(e) => updateServer(server.id, { transport: e.target.value as "stdio" | "http" })}
												>
													<option value="stdio">{t("settings.mcp.transportStdio")}</option>
													<option value="http">{t("settings.mcp.transportHttp")}</option>
												</select>
											</div>
											{server.transport === "stdio" ? (
												<>
													<div className="field">
														<label>{t("settings.mcp.labelCommand")}</label>
														<input
															className="input mono"
															placeholder="npx / node / uvx / …"
															value={server.command ?? ""}
															onChange={(e) => updateServer(server.id, { command: e.target.value })}
														/>
													</div>
													<div className="field">
														<label>{t("settings.mcp.labelArgs")}</label>
														<input
															className="input mono"
															placeholder="-y @modelcontextprotocol/server-filesystem C:\work"
															value={server.args ?? ""}
															onChange={(e) => updateServer(server.id, { args: e.target.value })}
														/>
													</div>
													<div className="field span-2">
														<label>{t("settings.mcp.labelEnv")}</label>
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
													<label>{t("settings.mcp.labelUrl")}</label>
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
												{t("settings.mcp.testSuccess", { count: test.tools?.length ?? 0 })}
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
														<summary style={{ cursor: "pointer", fontSize: 11.5 }}>{t("settings.mcp.viewToolDesc")}</summary>
														{test.tools.map((toolItem) => (
															<div key={toolItem.name} style={{ marginTop: 4 }}>
																<span className="mono">{toolItem.name}</span>{t("settings.mcp.colon")}{toolItem.description || t("settings.mcp.noDesc")}
															</div>
														))}
													</details>
												)}
											</div>
										) : (
											<>
												<Icon name="x" size={13} />
												<span className="grow pre">{t("settings.mcp.testFailed", { error: test.error })}</span>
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
									data-tip={t("settings.mcp.tipTest")}
									data-tip-align="end"
								>
									{test?.testing ? t("settings.mcp.testing") : t("settings.mcp.test")}
								</button>
								<button
									type="button"
									className={`icon-btn sm${editing ? " active" : ""}`}
									data-tip={editing ? t("settings.mcp.tipDoneEdit") : t("settings.mcp.tipEdit")}
									data-tip-align="end"
									onClick={() => setEditingId(editing ? null : server.id)}
								>
									<Icon name={editing ? "check" : "edit"} size={13} />
								</button>
								<button
									type="button"
									className="icon-btn sm"
									data-tip={t("settings.mcp.tipRemove")}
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
