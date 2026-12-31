import { getActiveLocale, t } from "./i18n";
export function formatBytes(n: number | undefined): string {
	if (n === undefined || Number.isNaN(n)) return "";
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatRelativeTime(ts: number, now: number = Date.now()): string {
	const diff = Math.max(0, now - ts);
	const minute = 60_000;
	const hour = 60 * minute;
	const zh = getActiveLocale().startsWith("zh");
	if (diff < minute) return t("time.justNow");
	if (diff < hour) {
		const mins = Math.floor(diff / minute);
		return t(zh ? "time.minutesAgoCompact" : "time.minutesAgo", { count: mins });
	}
	const d = new Date(ts);
	const today = new Date(now);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	if (d.toDateString() === today.toDateString()) return `${hh}:${mm}`;
	const y = new Date(now);
	y.setDate(y.getDate() - 1);
	if (d.toDateString() === y.toDateString()) {
		if (!zh) return t("display.time.yesterday", { time: `${hh}:${mm}` });
		return t("display.time.yesterday", { time: `${hh}:${mm}` });
	}
	if (d.getFullYear() === today.getFullYear()) return `${d.getMonth() + 1}-${d.getDate()}`;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function formatDateTime(ts: number): string {
	const d = new Date(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Human-friendly duration: 850ms / 1.23s / 12.3s / 1m 5s. */
export function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
	const m = Math.floor(ms / 60_000);
	const s = Math.round((ms % 60_000) / 1000);
	return s >= 60 ? `${m + 1}m 0s` : `${m}m ${s}s`;
}

export function shortModelName(id: string): string {
	const slash = id.indexOf("/");
	return slash >= 0 ? id.slice(slash + 1) : id;
}

export function dirnamePosix(p: string): string {
	const idx = p.lastIndexOf("/");
	return idx < 0 ? "" : p.slice(0, idx);
}

export function basenamePosix(p: string): string {
	const idx = p.lastIndexOf("/");
	return idx < 0 ? p : p.slice(idx + 1);
}

export function joinPosix(dir: string, name: string): string {
	return dir ? `${dir}/${name}` : name;
}

export function shortPath(p: string, max = 34): string {
	if (p.length <= max) return p;
	return `…${p.slice(p.length - max + 1)}`;
}

/**
 * Format a workspace-relative path as a chat reference mention: `@src/App.tsx` for files, `@src/components/`
 * for folders (wrapped in backticks when the path contains whitespace so it stays one token).
 */
export function formatPathReference(path: string, kind: "file" | "dir" = "file"): string {
	const target = kind === "dir" ? `${path.replace(/\/+$/, "")}/` : path;
	return /\s/.test(target) ? `@\`${target}\`` : `@${target}`;
}
