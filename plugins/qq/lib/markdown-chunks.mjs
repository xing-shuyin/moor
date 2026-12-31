/**
 * QQ 文本消息分块：按 Unicode 字符切分，避免切断 emoji（UTF-16 代理对）；
 * 优先在段落/换行边界折行，长无换行块硬切。
 */
export const QQ_TEXT_CHUNK_SIZE = 3800;
export const QQ_MAX_TEXT_CHUNKS = 6;

export function safeSliceIndex(text, limit) {
	const str = String(text ?? "");
	const n = Math.max(1, Math.min(limit, str.length));
	return n < str.length && /[\uDC00-\uDFFF]/.test(str[n]) ? n - 1 : n;
}

export function chunkMarkdownText(text, options = {}) {
	const omittedSuffix = typeof options.omittedSuffix === "string" && options.omittedSuffix ? options.omittedSuffix : "…（后续内容已省略，请在 Moor 中查看完整回复）";
	const maxChars = Math.max(50, Number(options.maxChars) || QQ_TEXT_CHUNK_SIZE);
	const maxChunks = Math.max(1, Number(options.maxChunks) || QQ_MAX_TEXT_CHUNKS);
	const clean = String(text ?? "").replace(/\r\n/g, "\n").trim();
	if (!clean) return [];
	const chunks = [];
	let rest = clean;
	while (rest && chunks.length < maxChunks) {
		if (rest.length <= maxChars) {
			chunks.push(rest);
			rest = "";
			break;
		}
		let cut = safeSliceIndex(rest, maxChars);
		const para = rest.lastIndexOf("\n\n", cut);
		const line = rest.lastIndexOf("\n", cut);
		const soft = para >= Math.floor(maxChars * 0.4) ? para + 2 : line >= Math.floor(maxChars * 0.4) ? line + 1 : 0;
		if (soft > 0) cut = soft;
		chunks.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) {
		const prefix = chunks.pop() ?? "";
		const combined = `${prefix}\n\n${rest}`.trim();
		chunks.push(`${combined.slice(0, safeSliceIndex(combined, Math.max(50, maxChars - omittedSuffix.length))).trimEnd()}${omittedSuffix}`);
	}
	return chunks.filter(Boolean);
}
