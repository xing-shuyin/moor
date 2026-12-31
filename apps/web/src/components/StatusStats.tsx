import { Icon, type IconName } from "./Icon";
import { formatCompactTokens, type SessionStats } from "../features/chat/session-stats";
import { formatDuration } from "../format";
import { useI18n } from "../i18n";

/** Compact output speed: 24.3/s, 128/s (hit `--` when unavailable). */
function compactReplySpeed(speed: number | null): string {
	if (speed === null || !Number.isFinite(speed)) return "--";
	const value = speed >= 100 ? Math.round(speed) : Math.round(speed * 10) / 10;
	return `${value}/s`;
}

function fullReplySpeed(speed: number): string {
	return `${speed >= 100 ? Math.round(speed) : speed.toFixed(1)} tok/s`;
}

function Metric({ icon, value, tip }: { icon: IconName; value: string; tip: string }) {
	return (
		<span className="item status-stat" data-tip={tip} data-tip-align="end" aria-label={tip}>
			<Icon name={icon} size={11} className="stat-ico" />
			<span className="stat-v">{value}</span>
		</span>
	);
}

/**
 * Right-aligned bottom-bar metrics shown as icon + data only (labels live in the hover tooltip):
 * context usage (gauge), first-token latency (timer), output speed (zap) and cache hit rate (database).
 */
export function StatusStats({ stats }: { stats: SessionStats }) {
	const { t, formatNumber } = useI18n();
	const contextPercent =
		stats.contextTokens !== null && stats.contextWindow ? Math.round((stats.contextTokens / stats.contextWindow) * 100) : null;
	const contextValue =
		stats.contextTokens === null ? "--" : contextPercent !== null ? `${contextPercent}%` : formatCompactTokens(stats.contextTokens);
	const responseValue = stats.responseMs === null ? "--" : formatDuration(stats.responseMs) || "--";
	const replyValue = compactReplySpeed(stats.replyTokensPerSec);
	const cacheValue = stats.cacheHitRate === null ? "--" : `${Math.round(stats.cacheHitRate * 100)}%`;

	const contextTip =
		stats.contextTokens === null
			? t("shell.status.contextEmpty")
			: t("shell.status.contextTip", {
					tokens: formatNumber(stats.contextTokens),
					window: stats.contextWindow ? t("shell.status.contextWindowPart", { window: formatNumber(stats.contextWindow) }) : "",
					percent: contextPercent !== null ? t("shell.status.contextPercentPart", { percent: contextPercent }) : "",
				});
	const responseTip = stats.responseMs === null ? t("shell.status.responseEmpty") : t("shell.status.responseTip", { duration: formatDuration(stats.responseMs) });
	const replyTip =
		stats.replyTokensPerSec === null
			? t("shell.status.speedEmpty")
			: t("shell.status.speedTip", { speed: fullReplySpeed(stats.replyTokensPerSec) });
	const cacheTip =
		stats.cacheHitRate === null
			? t("shell.status.cacheEmpty")
			: t("shell.status.cacheTip", {
					percent: Math.round(stats.cacheHitRate * 100),
					cacheRead: formatNumber(stats.cacheReadTokens),
					prompt: formatNumber(stats.promptTokens),
				});

	return (
		<span className="status-stats" role="group" aria-label={t("shell.status.sessionStats")}>
			<Metric icon="gauge" value={contextValue} tip={contextTip} />
			<Metric icon="timer" value={responseValue} tip={responseTip} />
			<Metric icon="zap" value={replyValue} tip={replyTip} />
			<Metric icon="database" value={cacheValue} tip={cacheTip} />
		</span>
	);
}
