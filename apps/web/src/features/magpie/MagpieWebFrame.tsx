import { useEffect, useState } from "react";
import type { MagpieWebStatus } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

/**
 * magpie 自带的网页界面。它由 moor 服务拉起（子进程，只监听回环地址），并通过 moor 自己的
 * `/magpie/` 反向代理由浏览器访问——所以外部（含 frp 隧道）只需要 moor 的端口，magpie 进程
 * 和它的登录 key 都不会暴露出去。
 */
export function MagpieWebFrame() {
	const { t } = useI18n();
	const [status, setStatus] = useState<MagpieWebStatus | null>(null);
	const [reload, setReload] = useState(0);

	useEffect(() => {
		let alive = true;
		let timer: number | undefined;
		const poll = () => {
			void api
				.get<MagpieWebStatus>("/api/magpie/web")
				.then((next) => {
					if (!alive) return;
					setStatus(next);
					if (!next.ready) timer = window.setTimeout(poll, 2000);
				})
				.catch((error) => {
					if (!alive) return;
					setStatus({ ready: false, path: "", error: errorText(error) });
					timer = window.setTimeout(poll, 4000);
				});
		};
		poll();
		return () => {
			alive = false;
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [reload]);

	if (!status) return <div className="chat-loading">{t("magpie.web.connecting")}</div>;

	if (!status.ready) {
		return (
			<div className="magpie-web-state">
				{status.error ? <Icon name="x" size={13} /> : <Icon name="spinner" size={13} className="spin" />}
				<span className="grow">{status.error ? t("magpie.web.notReady", { detail: status.error }) : t("magpie.web.starting")}</span>
				<button type="button" className="btn sm" onClick={() => setReload((n) => n + 1)}>
					{t("common.retry")}
				</button>
			</div>
		);
	}

	return (
		<div className="magpie-web-wrap">
			<div className="magpie-web-bar">
				<span className="hint">{t("magpie.web.barHint", { path: status.path })}</span>
				<button type="button" className="btn sm" onClick={() => setReload((n) => n + 1)}>
					{t("magpie.web.reload")}
				</button>
			</div>
			<iframe key={reload} className="magpie-web-frame" src={status.path} title={t("magpie.web.title")} />
		</div>
	);
}
