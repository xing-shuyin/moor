import { t } from "./i18n";

/** Copy text to the clipboard, falling back to a temporary textarea when the async Clipboard API is unavailable. */
export async function copyTextDetailed(text: string): Promise<{ ok: boolean; error?: string }> {
	let primaryError = "";
	try {
		await navigator.clipboard.writeText(text);
		return { ok: true };
	} catch (error) {
		primaryError = error instanceof Error ? error.message || error.name : String(error);
	}
	const ta = document.createElement("textarea");
	ta.value = text;
	ta.style.position = "fixed";
	ta.style.opacity = "0";
	document.body.appendChild(ta);
	ta.select();
	let ok = false;
	let fallbackError = "";
	try {
		ok = document.execCommand("copy");
		if (!ok) fallbackError = t("files.clipboard.execCommandFalse");
	} catch (error) {
		fallbackError = error instanceof Error ? error.message || error.name : String(error);
	}
	document.body.removeChild(ta);
	if (ok) return { ok: true };
	const reasons = [
		primaryError ? t("files.clipboard.primaryReason", { error: primaryError }) : "",
		fallbackError ? t("files.clipboard.fallbackReason", { error: fallbackError }) : "",
	].filter(Boolean).join(t("files.common.listSeparator"));
	return { ok: false, error: reasons || t("files.clipboard.deniedWrite") };
}

export async function copyText(text: string): Promise<boolean> {
	return (await copyTextDetailed(text)).ok;
}
