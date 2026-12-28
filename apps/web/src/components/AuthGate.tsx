import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

export function AuthGate({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<"checking" | "locked" | "ok">("checking");
	const [token, setToken] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	const checkStatus = useCallback(async () => {
		try {
			const res = await fetch("/api/auth/status");
			if (!res.ok) {
				setStatus("ok");
				return;
			}
			const data = (await res.json()) as { enabled?: boolean; authenticated?: boolean };
			setStatus(data.enabled && !data.authenticated ? "locked" : "ok");
		} catch {
			setStatus("ok");
		}
	}, []);

	useEffect(() => {
		void checkStatus();
		const onUnauthorized = () => setStatus("locked");
		window.addEventListener("moor:unauthorized", onUnauthorized);
		return () => window.removeEventListener("moor:unauthorized", onUnauthorized);
	}, [checkStatus]);

	if (status === "ok") return <>{children}</>;

	const submit = async (event: React.FormEvent) => {
		event.preventDefault();
		if (!token || submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const res = await fetch("/api/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ token }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
				setError(body?.error?.message || "密码不正确");
				return;
			}
			setToken("");
			window.location.reload();
		} catch {
			setError("无法连接到服务器");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div className="auth-gate-page">
			<form className="auth-gate-card" onSubmit={(e) => void submit(e)}>
				<div className="auth-gate-icon">
					<Icon name="lock" size={26} />
				</div>
				<h1>需要访问密码</h1>
				<p>请输入已设置的 密码继续访问</p>
				<input
					type="password"
					autoFocus
					placeholder="密码"
					value={token}
					onChange={(e) => setToken(e.target.value)}
					disabled={status !== "locked" || submitting}
				/>
				{error && <div className="auth-gate-error">{error}</div>}
				<button type="submit" className="btn primary" disabled={!token || submitting || status !== "locked"}>
					{submitting ? "验证中…" : status === "checking" ? "检查中…" : "登录"}
				</button>
			</form>
		</div>
	);
}
