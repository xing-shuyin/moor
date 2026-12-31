import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { useI18n } from "../i18n";

export function AuthGate({ children }: { children: ReactNode }) {
	const { t } = useI18n();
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
				setError(body?.error?.message || t("shell.auth.wrongPassword"));
				return;
			}
			setToken("");
			window.location.reload();
		} catch {
			setError(t("shell.auth.connectFailed"));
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
				<h1>{t("shell.auth.title")}</h1>
				<p>{t("shell.auth.subtitle")}</p>
				<input
					type="password"
					autoFocus
					placeholder={t("shell.auth.password")}
					value={token}
					onChange={(e) => setToken(e.target.value)}
					disabled={status !== "locked" || submitting}
				/>
				{error && <div className="auth-gate-error">{error}</div>}
				<button type="submit" className="btn primary" disabled={!token || submitting || status !== "locked"}>
					{submitting ? t("shell.auth.verifying") : status === "checking" ? t("shell.auth.checking") : t("shell.auth.login")}
				</button>
			</form>
		</div>
	);
}
