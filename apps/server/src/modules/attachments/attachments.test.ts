import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MagpieModel } from "@app/protocol";
import type { MagpieService } from "../magpie/index.js";
import { openAppDatabase, type AppDatabase } from "../../infra/db/index.js";
import { FilesService, MAX_UPLOAD_BYTES } from "../files/index.js";
import { WorkspaceService } from "../workspaces/index.js";
import {
	AttachmentsService,
	extractUploadRefs,
	normalizeUploadPath,
	sniffMime,
	uploadDir,
} from "./index.js";

const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

const tempDirs: string[] = [];
const servers: Server[] = [];
const tempDbs: AppDatabase[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const db of tempDbs.splice(0)) db.close();
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

function visionModel(id = "vision/model"): MagpieModel {
	return {
		id,
		provider: "fake",
		name: "Vision Model",
		contextWindow: 128000,
		maxTokens: 8192,
		reasoning: false,
		reasoningLevels: [],
		inputModalities: ["text", "image"],
	};
}

function textModel(): MagpieModel {
	return {
		id: "text/model",
		provider: "fake",
		name: "Text Model",
		contextWindow: 128000,
		maxTokens: 8192,
		reasoning: false,
		reasoningLevels: [],
		inputModalities: ["text"],
	};
}

/** Tiny fake magpie gateway: answers `/v1/chat/completions` with a fixed SSE text stream. */
async function startFakeGateway(models: MagpieModel[], reply = "图内文字：你好"): Promise<{ baseUrl: string; calls: () => number }> {
	let calls = 0;
	const server = createServer((req, res) => {
		if (req.method === "POST" && req.url === "/v1/chat/completions") {
			calls += 1;
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const payload = JSON.stringify({ choices: [{ delta: { content: reply } }] });
				res.write(`data: ${payload}\n\n`);
				res.write("data: [DONE]\n\n");
				res.end();
			});
			return;
		}
		res.writeHead(404).end();
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { baseUrl: `http://127.0.0.1:${port}`, calls: () => calls };
}

async function setup(): Promise<{
	workspaceId: string;
	workspaceDir: string;
	workspaces: WorkspaceService;
	dataDir: string;
}> {
	const root = await mkdtemp(join(tmpdir(), "app-attachments-"));
	tempDirs.push(root);
	const dataDir = join(root, "data");
	const workspaceDir = join(root, "work");
	await mkdir(workspaceDir, { recursive: true });
	const { db } = openAppDatabase(dataDir);
	tempDbs.push(db);
	const workspaces = new WorkspaceService({ dataDir, db, defaultWorkspace: workspaceDir });
	await workspaces.init();
	const workspaceId = (await workspaces.list())[0]!.id;
	return { workspaceId, workspaceDir, workspaces, dataDir };
}

describe("attachment path / reference helpers", () => {
	it("normalizes and validates paths under .app/uploads", () => {
		expect(normalizeUploadPath(".app/uploads\\a.png")).toBe(".app/uploads/a.png");
		expect(normalizeUploadPath("./.app/uploads/sub/b.txt")).toBe(".app/uploads/sub/b.txt");
		expect(normalizeUploadPath(uploadDir())).toBe(uploadDir());
		for (const bad of ["", "/etc/passwd", "C:/Windows/win.ini", "src/a.ts", ".app/uploads/../secret.txt", ".app/uploads/../../a"]) {
			expect(() => normalizeUploadPath(bad)).toThrow();
		}
	});

	it("extracts unique upload refs from prose (plain, backtick, trailing punctuation / line suffix)", () => {
		const text =
			"看下 @.app/uploads/a.png，还有 @`.app/uploads/my file.png` 和 @.app/uploads/a.png#L2 。忽略 @src/a.ts";
		expect(extractUploadRefs(text)).toEqual([".app/uploads/a.png", ".app/uploads/my file.png"]);
		expect(extractUploadRefs("no refs here")).toEqual([]);
	});

	it("sniffs image mime by magic bytes before falling back to extension", () => {
		expect(sniffMime(PNG_BYTES, "renamed.bin")).toBe("image/png");
		expect(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "x")).toBe("image/jpeg");
		expect(sniffMime(Buffer.from("hello"), "note.md")).toBe("text/plain");
		expect(sniffMime(Buffer.from("hello"), "blob")).toBe("application/octet-stream");
	});
});

describe("AttachmentsService", () => {
	it("lists, describes and serves raw uploads", async () => {
		const { workspaceId, workspaceDir, workspaces } = await setup();
		try {
			await mkdir(join(workspaceDir, uploadDir()), { recursive: true });
			await writeFile(join(workspaceDir, uploadDir(), "pic.png"), PNG_BYTES);
			await writeFile(join(workspaceDir, uploadDir(), "note.txt"), "hello file", "utf8");
			const magpie = { ensureReady: async () => ({ baseUrl: "http://127.0.0.1:1", models: [] }) } as unknown as MagpieService;
			const service = new AttachmentsService({ workspaces, magpie });

			const list = await service.list(workspaceId);
			expect(list.map((item) => [item.name, item.mimeType, item.kind])).toEqual([
				["pic.png", "image/png", "image"],
				["note.txt", "text/plain", "file"],
			]);
			const meta = await service.meta(workspaceId, ".app/uploads/pic.png");
			expect(meta).toMatchObject({ name: "pic.png", mimeType: "image/png", kind: "image", size: PNG_BYTES.length });
			const raw = await service.raw(workspaceId, ".app/uploads/pic.png");
			expect(raw.mimeType).toBe("image/png");
			expect(raw.data.equals(PNG_BYTES)).toBe(true);
			await expect(service.meta(workspaceId, ".app/uploads/missing.png")).rejects.toMatchObject({ status: 404 });
			await expect(service.meta(workspaceId, "../outside.png")).rejects.toMatchObject({ status: 400 });
		} finally {
			workspaces.close();
		}
	});

	it("builds model content blocks: inlines images for vision models and adds file hints", async () => {
		const { workspaceId, workspaceDir, workspaces } = await setup();
		try {
			await mkdir(join(workspaceDir, uploadDir()), { recursive: true });
			await writeFile(join(workspaceDir, uploadDir(), "pic.png"), PNG_BYTES);
			await writeFile(join(workspaceDir, uploadDir(), "note.txt"), "hello file", "utf8");
			const magpie = { ensureReady: async () => ({ baseUrl: "http://127.0.0.1:1", models: [] }) } as unknown as MagpieService;
			const service = new AttachmentsService({ workspaces, magpie });
			const text = "看下 @.app/uploads/pic.png 和 @.app/uploads/note.txt";

			expect(await service.buildUserContent(workspaceId, "plain text only", visionModel())).toBeNull();
			const result = await service.buildUserContent(workspaceId, text, visionModel());
			expect(result).not.toBeNull();
			expect(result!.attachments.map((item) => item.name)).toEqual(["pic.png", "note.txt"]);
			expect(result!.blocks[0]).toEqual({ type: "text", text });
			expect(result!.blocks[1]).toEqual({ type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
			expect(result!.blocks[2]).toMatchObject({ type: "text" });
			expect((result!.blocks[2] as { text: string }).text).toContain('<file path=".app/uploads/note.txt"');
			expect((result!.blocks[2] as { text: string }).text).toContain('size="10"');
		} finally {
			workspaces.close();
		}
	});

	it("transcribes images through the vision bridge for text-only models and caches the result", async () => {
		const { workspaceId, workspaceDir, workspaces } = await setup();
		try {
			await mkdir(join(workspaceDir, uploadDir()), { recursive: true });
			await writeFile(join(workspaceDir, uploadDir(), "pic.png"), PNG_BYTES);
			const gateway = await startFakeGateway([textModel(), visionModel()]);
			const magpie = {
				ensureReady: async () => ({ baseUrl: gateway.baseUrl, models: [textModel(), visionModel()] }),
			} as unknown as MagpieService;
			const service = new AttachmentsService({ workspaces, magpie });

			const ocr = await service.ocr(workspaceId, { path: ".app/uploads/pic.png" });
			expect(ocr).toMatchObject({ path: ".app/uploads/pic.png", text: "图内文字：你好", model: "vision/model", mimeType: "image/png" });
			const ocrCached = await service.ocr(workspaceId, { path: ".app/uploads/pic.png" });
			expect(ocrCached.cached).toBe(true);
			expect(gateway.calls()).toBe(1);

			// Text-only main model: the image is replaced by a <vision-bridge> text block (cached, no extra gateway call).
			const result = await service.buildUserContent(workspaceId, "看图 @.app/uploads/pic.png", textModel());
			expect(result).not.toBeNull();
			expect(result!.blocks.some((block) => block.type === "image")).toBe(false);
			const bridge = result!.blocks.find((block) => block.type === "text" && block.text.includes("<vision-bridge")) as
				| { text: string }
				| undefined;
			expect(bridge?.text).toContain('<vision-bridge path=".app/uploads/pic.png" model="vision/model">');
			expect(bridge?.text).toContain("图内文字：你好");
			expect(gateway.calls()).toBe(1);

			// Requesting a model that does not support images is rejected.
			await expect(service.ocr(workspaceId, { path: ".app/uploads/pic.png", model: "text/model" })).rejects.toThrow(/does not support image/);
		} finally {
			workspaces.close();
		}
	});

	it("reports no_vision_model when no vision-capable model exists", async () => {
		const { workspaceId, workspaceDir, workspaces } = await setup();
		try {
			await mkdir(join(workspaceDir, uploadDir()), { recursive: true });
			await writeFile(join(workspaceDir, uploadDir(), "pic.png"), PNG_BYTES);
			const magpie = { ensureReady: async () => ({ baseUrl: "http://127.0.0.1:1", models: [textModel()] }) } as unknown as MagpieService;
			const service = new AttachmentsService({ workspaces, magpie });
			await expect(service.ocr(workspaceId, { path: ".app/uploads/pic.png" })).rejects.toMatchObject({ code: "no_vision_model" });
			const result = await service.buildUserContent(workspaceId, "@.app/uploads/pic.png 是什么", textModel());
			const note = result!.blocks.find((block) => block.type === "text" && block.text.includes("vision transcription failed")) as
				| { text: string }
				| undefined;
			expect(note).toBeDefined();
		} finally {
			workspaces.close();
		}
	});

	it("rejects oversized uploads through the shared upload chain", async () => {
		const { workspaceId, workspaces } = await setup();
		try {
			const files = new FilesService(workspaces);
			await expect(
				files.upload(workspaceId, `${uploadDir()}/big.bin`, Buffer.alloc(MAX_UPLOAD_BYTES + 1)),
			).rejects.toMatchObject({ status: 413, code: "upload_too_large" });
			await expect(files.upload(workspaceId, `${uploadDir()}/ok.txt`, Buffer.from("ok"))).resolves.toEqual({ ok: true, size: 2 });
		} finally {
			workspaces.close();
		}
	});
});
