import { createHash } from "node:crypto";
import { basename, posix } from "node:path";
import type {
	AttachmentMeta,
	AttachmentOcrInput,
	AttachmentOcrResult,
	ContentBlock,
	MagpieModel,
} from "@app/protocol";
import { HttpError, badRequest, describeError } from "../../infra/errors.js";
import { appDirName, legacyAppDirNames } from "../../identity.js";
import { MagpieTransport } from "../chat/index.js";
import { MAX_UPLOAD_BYTES } from "../files/index.js";
import type { MagpieService } from "../magpie/index.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { isImageMime, isInlineImageMime, mimeOfName, sniffMime } from "./sniff.js";

/** Workspace-relative upload directory shared with the composer upload flow. */
export function uploadDir(): string {
	return `${appDirName()}/uploads`;
}

export { MAX_UPLOAD_BYTES };
/** Max image bytes inlined into a model request (base64 inflates by ~4/3). */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
/** Max images/attachments read from one user message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;

const TRANSCRIBE_TIMEOUT_MS = Number(process.env.APP_VISION_TIMEOUT_MS ?? 90_000);
const VISION_CACHE_MAX = 64;

const VISION_SYSTEM_PROMPT = `你是文本模型的视觉桥。你会收到一张图片，必须把它转写成精确的结构化文字证据，让看不到图片的模型也能准确回答相关问题。

规则：
1. 逐字转写所有可见文本，保留措辞、拼写、标点与换行。这是最重要的部分——阅读者依赖你的转写，而非图片本身。
2. 按阅读顺序描述版式：标题、段落、列表、表格、按钮、面板——说明它们出现的位置。
3. 表格/图表/示意图：读出坐标轴、刻度、图例项、系列名、高亮点及其坐标，以及能辨认的数据值。
4. 点名实体：人物、产品、公司、颜色、风格、物体、动作。
5. 图片局部太模糊/分辨率太低读不清时，对该部分写“（读不清）”——绝不编造或猜测看不见的内容。
6. 只输出转写结果，不加开场白，不评论图片本身。`;

const VISION_USER_PROMPT = "请逐字转写这张图片的内容，并按上述规则输出结构化文字证据。";

const UPLOAD_REF_RE = /@(?:`([^`\n]+)`|([^\s]+))/g;

export interface AttachmentsServiceOptions {
	readonly workspaces: WorkspaceService;
	readonly magpie: MagpieService;
}

export interface UserContentResult {
	readonly blocks: readonly ContentBlock[];
	readonly attachments: readonly AttachmentMeta[];
}

/**
 * Normalize and validate a path under the upload directory.
 * Rejects absolute paths, `..` escapes and anything outside it.
 * References written by earlier releases are mapped to the current directory.
 */
export function normalizeUploadPath(raw: string): string {
	const cleaned = raw.trim().replace(/\\/g, "/");
	if (!cleaned) throw badRequest("path is required");
	if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) throw badRequest("Attachment path must be workspace-relative");
	const normalized = posix.normalize(cleaned).replace(/^\.\//, "");
	const dir = uploadDir();
	if (normalized !== dir && !normalized.startsWith(`${dir}/`)) {
		for (const legacyDir of legacyAppDirNames()) {
			const legacy = `${legacyDir}/uploads`;
			if (normalized === legacy || normalized.startsWith(`${legacy}/`)) {
				return `${dir}${normalized.slice(legacy.length)}`;
			}
		}
		throw badRequest(`Attachment path must be inside ${dir}/`);
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === ".." || segment === ".")) {
		throw badRequest("Attachment path contains invalid segments");
	}
	return normalized;
}

type WorkspaceFs = Awaited<ReturnType<WorkspaceService["getFs"]>>;

/** Read an upload, falling back to an earlier release's directory for old references. */
async function readUpload(fs: WorkspaceFs, path: string): Promise<Buffer> {
	try {
		return await fs.readBinary(path);
	} catch (error) {
		const currentPrefix = `${uploadDir()}/`;
		if (!path.startsWith(currentPrefix)) throw error;
		const suffix = path.slice(currentPrefix.length);
		for (const legacyDir of legacyAppDirNames()) {
			try {
				return await fs.readBinary(`${legacyDir}/uploads/${suffix}`);
			} catch {
				// Try the next legacy directory, then surface the original error.
			}
		}
		throw error;
	}
}

/** Extract unique `@.app/uploads/...` references from a user's plain text. */
export function extractUploadRefs(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	UPLOAD_REF_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = UPLOAD_REF_RE.exec(text))) {
		const index = match.index;
		const prev = index > 0 ? text[index - 1]! : "";
		if (/[A-Za-z0-9_.\-/]/.test(prev)) continue;
		const backtick = match[1] !== undefined;
		let token = backtick ? match[1]! : match[2]!;
		if (!backtick) {
			// Cut at CJK punctuation / line-range suffixes / trailing prose punctuation, mirroring the web's `parseTextRefs`.
			const cjkStop = token.search(/[，。；：！？、]/);
			if (cjkStop >= 0) token = token.slice(0, cjkStop);
			const hash = token.indexOf("#");
			if (hash > 0 && /^L\d+/.test(token.slice(hash + 1))) token = token.slice(0, hash);
			token = token.replace(/[.,;:!?)\]}]+$/u, "");
		}
		if (!token) continue;
		let normalized: string;
		try {
			normalized = normalizeUploadPath(token);
		} catch {
			continue;
		}
		if (normalized === uploadDir()) continue;
		if (!seen.has(normalized)) {
			seen.add(normalized);
			out.push(normalized);
		}
	}
	return out;
}

function visionModels(models: readonly MagpieModel[]): MagpieModel[] {
	return models.filter((model) => model.inputModalities.includes("image"));
}

function cacheKey(data: string, mimeType: string, modelId: string, prompt: string): string {
	return createHash("sha1").update(`${mimeType}|${modelId}|${prompt}|${data}`).digest("hex");
}

export class AttachmentsService {
	private readonly transport: MagpieTransport;
	private readonly visionCache = new Map<string, string>();

	constructor(private readonly options: AttachmentsServiceOptions) {
		this.transport = new MagpieTransport(async () => {
			const ready = await this.options.magpie.ensureReady();
			return { baseUrl: ready.baseUrl, models: ready.models };
		});
	}

	/** Metadata for upload attachments referenced in a text message (best effort: unreadable paths skipped). */
	async metaForText(workspaceId: string, text: string): Promise<AttachmentMeta[]> {
		const refs = extractUploadRefs(text).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
		const out: AttachmentMeta[] = [];
		for (const path of refs) {
			try {
				out.push(await this.meta(workspaceId, path));
			} catch {
				// Missing attachment: `@path` text token is still kept verbatim.
			}
		}
		return out;
	}

	/** Attachment metadata for one uploaded file. */
	async meta(workspaceId: string, rawPath: string): Promise<AttachmentMeta> {
		const path = normalizeUploadPath(rawPath);
		if (path === uploadDir()) throw badRequest("path must point to a file");
		const fs = await this.options.workspaces.getFs(workspaceId);
		let data: Buffer;
		try {
			data = await readUpload(fs, path);
		} catch (error) {
			throw new HttpError(404, `Attachment not readable: ${describeError(error)}`, "attachment_not_found");
		}
		const mimeType = sniffMime(data, path);
		return {
			path,
			name: basename(path),
			size: data.length,
			mimeType,
			kind: isImageMime(mimeType) ? "image" : "file",
		};
	}

	/** List all uploaded attachments in the upload directory and earlier releases' directories (best effort). */
	async list(workspaceId: string): Promise<AttachmentMeta[]> {
		const fs = await this.options.workspaces.getFs(workspaceId);
		const dirs = [uploadDir(), ...legacyAppDirNames().map((dir) => `${dir}/uploads`)];
		const out: AttachmentMeta[] = [];
		const seen = new Set<string>();
		for (const dir of dirs) {
			let entries: Awaited<ReturnType<typeof fs.list>>;
			try {
				entries = await fs.list(dir);
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (entry.kind !== "file") continue;
				try {
					const meta = await this.meta(workspaceId, entry.path);
					if (seen.has(meta.path)) continue;
					seen.add(meta.path);
					out.push(meta);
				} catch {
					// Unreadable/oversized entries are skipped; list stays useful.
				}
			}
		}
		out.sort((a, b) => b.name.localeCompare(a.name));
		return out;
	}

	/** Raw bytes + MIME for inline preview (`<img src>`). */
	async raw(workspaceId: string, rawPath: string): Promise<{ data: Buffer; mimeType: string; name: string }> {
		const path = normalizeUploadPath(rawPath);
		if (path === uploadDir()) throw badRequest("path must point to a file");
		const fs = await this.options.workspaces.getFs(workspaceId);
		let data: Buffer;
		try {
			data = await readUpload(fs, path);
		} catch (error) {
			throw new HttpError(404, `Attachment not readable: ${describeError(error)}`, "attachment_not_found");
		}
		return { data, mimeType: sniffMime(data, path), name: basename(path) };
	}

	/** OCR / vision transcription for one uploaded image (host-side model call; never enters engine). */
	async ocr(workspaceId: string, input: AttachmentOcrInput, signal?: AbortSignal): Promise<AttachmentOcrResult> {
		const path = normalizeUploadPath(input.path);
		if (path === uploadDir()) throw badRequest("path must point to an image");
		const fs = await this.options.workspaces.getFs(workspaceId);
		let data: Buffer;
		try {
			data = await readUpload(fs, path);
		} catch (error) {
			throw new HttpError(404, `Attachment not readable: ${describeError(error)}`, "attachment_not_found");
		}
		const mimeType = sniffMime(data, path);
		if (!isInlineImageMime(mimeType)) throw badRequest(`Not a supported image attachment (${mimeType})`);
		if (data.length > MAX_INLINE_IMAGE_BYTES) {
			throw badRequest(`Image is too large for transcription (${data.length} bytes > ${MAX_INLINE_IMAGE_BYTES})`);
		}
		const result = await this.transcribe({
			data: data.toString("base64"),
			mimeType,
			...(input.model ? { modelId: input.model } : {}),
			...(input.prompt ? { extraPrompt: input.prompt } : {}),
			...(signal ? { signal } : {}),
		});
		return { path, text: result.text, model: result.model.id, mimeType, size: data.length, ...(result.cached ? { cached: true } : {}) };
	}

	/**
	 * Convert the user's text + `@.app/uploads/...` references into engine content blocks:
	 * images are inlined for vision models, or transcribed via the vision bridge for text-only models;
	 * other files become structured hints the agent can read with its tools.
	 * Returns null when the message references no uploads (caller keeps plain string input).
	 */
	async buildUserContent(workspaceId: string, text: string, model: MagpieModel | null): Promise<UserContentResult | null> {
		const refs = extractUploadRefs(text).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
		if (refs.length === 0) return null;
		const fs = await this.options.workspaces.getFs(workspaceId);
		const blocks: ContentBlock[] = [];
		const attachments: AttachmentMeta[] = [];
		for (const path of refs) {
			let data: Buffer;
			try {
				data = await readUpload(fs, path);
			} catch (error) {
				blocks.push({
					type: "text",
					text: `<attachment path="${path}" error="unreadable: ${describeError(error)}"/>`,
				});
				continue;
			}
			const mimeType = sniffMime(data, path);
			const meta: AttachmentMeta = {
				path,
				name: basename(path),
				size: data.length,
				mimeType,
				kind: isImageMime(mimeType) ? "image" : "file",
			};
			attachments.push(meta);
			if (isInlineImageMime(mimeType)) {
				if (data.length > MAX_INLINE_IMAGE_BYTES) {
					blocks.push({ type: "text", text: `<image path="${path}" size="${data.length}" skipped="larger than ${MAX_INLINE_IMAGE_BYTES} bytes"/>` });
					continue;
				}
				if (model?.inputModalities.includes("image")) {
					blocks.push({ type: "image", data: data.toString("base64"), mimeType });
					continue;
				}
				try {
					const transcribed = await this.transcribe({ data: data.toString("base64"), mimeType });
					blocks.push({
						type: "text",
						text: `<vision-bridge path="${path}" model="${transcribed.model.id}">\n${transcribed.text}\n</vision-bridge>`,
					});
				} catch (error) {
					blocks.push({
						type: "text",
						text: `<image path="${path}" model="${model?.id ?? "unknown"}" note="current model cannot see images and vision transcription failed: ${describeError(error)}"/>`,
					});
				}
				continue;
			}
			blocks.push({ type: "text", text: `<file path="${path}" name="${meta.name}" size="${meta.size}" type="${mimeType}"/>` });
		}
		if (attachments.length === 0 && blocks.length === 0) return null;
		return { blocks: [{ type: "text", text }, ...blocks], attachments };
	}

	/** Call the vision-capable model through the magpie gateway transport (cached by image+model+prompt). */
	async transcribe(input: {
		data: string;
		mimeType: string;
		modelId?: string;
		extraPrompt?: string;
		signal?: AbortSignal;
	}): Promise<{ text: string; model: MagpieModel; cached: boolean }> {
		const ready = await this.options.magpie.ensureReady();
		const candidates = visionModels(ready.models);
		let model: MagpieModel | undefined;
		if (input.modelId) {
			model = candidates.find((item) => item.id === input.modelId);
			if (!model) {
				const exists = ready.models.find((item) => item.id === input.modelId);
				throw badRequest(
					exists
						? `Model "${input.modelId}" does not support image input`
						: `Model "${input.modelId}" is not available in magpie`,
				);
			}
		} else {
			model = candidates[0];
		}
		if (!model) {
			throw new HttpError(400, "No vision-capable model available in magpie; add one (e.g. qwen-vl / GLM-4V / Gemini).", "no_vision_model");
		}
		const systemPrompt = input.extraPrompt?.trim()
			? `${VISION_SYSTEM_PROMPT}\n\n补充要求：${input.extraPrompt.trim()}`
			: VISION_SYSTEM_PROMPT;
		const key = cacheKey(input.data, input.mimeType, model.id, systemPrompt);
		const cached = this.visionCache.get(key);
		if (cached !== undefined) return { text: cached, model, cached: true };

		const timeout = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
		const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
		let text = "";
		let errorMessage = "";
		for await (const chunk of this.transport.stream({
			model: { provider: model.provider, id: model.id },
			systemPrompt,
			messages: [
				{
					role: "user",
					timestamp: Date.now(),
					content: [
						{ type: "image", data: input.data, mimeType: input.mimeType },
						{ type: "text", text: VISION_USER_PROMPT },
					],
				},
			],
			tools: [],
			thinkingLevel: "off",
			signal,
		})) {
			if (chunk.type === "done") {
				if (chunk.message.stopReason === "error" || chunk.message.stopReason === "aborted") {
					errorMessage = chunk.message.errorMessage || `vision model stopped (${chunk.message.stopReason})`;
				} else {
					text = chunk.message.content
						.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
						.map((block) => block.text)
						.join("\n")
						.trim();
				}
			}
		}
		if (errorMessage) throw new HttpError(502, errorMessage, "vision_failed");
		if (!text) throw new HttpError(502, "Vision model returned an empty transcription", "vision_empty");
		this.visionCache.set(key, text);
		if (this.visionCache.size > VISION_CACHE_MAX) {
			const oldest = this.visionCache.keys().next().value;
			if (oldest !== undefined) this.visionCache.delete(oldest);
		}
		return { text, model, cached: false };
	}
}

export { mimeOfName };
