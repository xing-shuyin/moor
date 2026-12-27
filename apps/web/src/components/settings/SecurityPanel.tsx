import { useState } from "react";
import { api } from "../../api";
import type { SettingsView } from "@app/protocol";
import { Icon } from "../Icon";

export interface SecurityPanelProps {
	accessTokenSet: boolean;
	onUpdated: (next: SettingsView) => void;
}

export function SecurityPanel({ accessTokenSet, onUpdated }: SecurityPanelProps) {
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState("");
	const [confirm, setConfirm] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const openForm = () => {
		setEditing(true);
		setMessage(null);
		setError(null);
	};

	const closeForm = () => {
		setEditing(false);
		setValue("");
		setConfirm("");
		setShowPassword(false);
		setError(null);
	};

	const save = async (nextToken: string | null) => {
		setBusy(true);
		setError(null);
		setMessage(null);
		try {
			const updated = await api.patch<SettingsView>("/api/settings", { accessToken: nextToken });
			onUpdated(updated);
			closeForm();
			setMessage(
				nextToken
					? "密码已保存，下次打开或刷新页面时需要输入密码。"
					: accessTokenSet
						? "已关闭访问密码保护。"
						: "访问密码已开启。",
			);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const canSubmit = Boolean(value && value === confirm && !busy);
	const mismatch = Boolean(value && confirm && value !== confirm);
	const showForm = !accessTokenSet || editing;

	return (
		<div className="settings-panel security-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">安全与密码</h2>
					<span className={`badge ${accessTokenSet ? "green" : ""}`}>
						{accessTokenSet ? "已开启保护" : "未开启"}
					</span>
					<span
						className="settings-help"
						data-tip="开启后，打开或刷新页面都需要输入密码（无需账号）。登录状态会保留 30 天。"
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">访问保护</span>
					<span className="settings-group-meta">开启后访问页面需输入密码</span>
				</div>
				<div className="settings-rows">
					<div className="settings-row">
						<div className="row-main">
							<div className="row-title-line">
								<span className="row-title">访问密码</span>
								<span className={`badge ${accessTokenSet ? "green" : ""}`}>
									{accessTokenSet ? "已开启" : "未开启"}
								</span>
							</div>
							<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
								{accessTokenSet
									? "已设置访问密码。打开或刷新页面需先输入密码；修改后已登录页面在下次刷新时也需要重新验证。"
									: "未设置访问密码，任何人都能直接打开此服务并调用接口。建议在外网或共享环境中开启。"}
							</div>
						</div>
						<div className="row-side">
							{accessTokenSet ? (
								<div style={{ display: "flex", gap: 6 }}>
									{!editing && (
										<button type="button" className="btn sm" disabled={busy} onClick={openForm}>
											修改密码
										</button>
									)}
									<button
										type="button"
										className="btn sm"
										disabled={busy}
										onClick={() => void save(null)}
									>
										关闭保护
									</button>
								</div>
							) : (
								<span className="row-desc" style={{ fontSize: 11.5 }}>
									填写下方密码即可开启
								</span>
							)}
						</div>
					</div>

					{showForm && (
						<div className="security-form-row">
							<div className="security-form">
								<div className="security-form-field">
									<label className="security-form-label" htmlFor="security-token-input">
										{accessTokenSet ? "新 密码" : "密码"}
									</label>
									<div className="security-input-wrap">
										<Icon name="lock" size={14} />
										<input
											id="security-token-input"
											type={showPassword ? "text" : "password"}
											className="security-input"
											value={value}
											maxLength={128}
											autoFocus={accessTokenSet}
											autoComplete="new-password"
											placeholder="输入访问密码，最长 128 字符"
											onChange={(e) => setValue(e.target.value)}
										/>
										<button
											type="button"
											className="security-eye-btn"
											tabIndex={-1}
											data-tip={showPassword ? "隐藏密码" : "显示密码"}
											onClick={() => setShowPassword((v) => !v)}
										>
											<Icon name={showPassword ? "eye-off" : "eye"} size={14} />
										</button>
									</div>
								</div>

								<div className="security-form-field">
									<label className="security-form-label" htmlFor="security-confirm-input">
										确认密码
									</label>
									<div className={`security-input-wrap${mismatch ? " is-invalid" : ""}`}>
										<Icon name="shield" size={14} />
										<input
											id="security-confirm-input"
											type={showPassword ? "text" : "password"}
											className="security-input"
											value={confirm}
											maxLength={128}
											autoComplete="new-password"
											placeholder="再次输入确认"
											onChange={(e) => setConfirm(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && canSubmit) void save(value);
												if (e.key === "Escape" && accessTokenSet) closeForm();
											}}
										/>
										{value && confirm && !mismatch && (
											<span className="security-input-ok">
												<Icon name="check" size={14} />
											</span>
										)}
									</div>
									{mismatch ? (
										<span className="security-field-err">两次输入不一致</span>
									) : (
										<span className="security-field-hint">按 Enter 快速保存</span>
									)}
								</div>

								<div className="security-form-actions">
									<button
										type="button"
										className="btn primary"
										disabled={!canSubmit}
										onClick={() => void save(value)}
									>
										{busy ? "保存中…" : accessTokenSet ? "保存新密码" : "开启访问保护"}
									</button>
									{accessTokenSet && (
										<button type="button" className="btn" disabled={busy} onClick={closeForm}>
											取消
										</button>
									)}
								</div>

								{error && <div className="security-form-msg is-error">{error}</div>}
							</div>
						</div>
					)}

					{!showForm && message && <div className="security-banner-ok">{message}</div>}
				</div>
			</section>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">调用方式</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.6, padding: "2px 2px 10px" }}>
					浏览器登录成功后会保存 30 天免登录 Cookie；通过脚本或第三方工具调用接口时，可在请求头中携带
					<code className="mono">Authorization: Bearer &lt;你的 Token&gt;</code>。
				</div>
			</section>
		</div>
	);
}
