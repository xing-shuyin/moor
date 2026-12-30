import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { openAppDatabase, type AppDatabase } from "../../infra/db/index.js";
import { WorkspaceService } from "../workspaces/index.js";
import { MediaService, mediaMimeOfPath, parseRangeHeader, registerMediaRoutes } from "./index.js";

const tempDirs: string[] = [];
const servers: Server[] = [];
const tempDbs: AppDatabase[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const db of tempDbs.splice(0)) db.close();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const VIDEO_BYTES = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 251));

async function setup(): Promise<{ baseUrl: string; workspaceId: string; workspaceDir: string }> {
	const root = await mkdtemp(join(tmpdir(), "app-media-"));
	tempDirs.push(root);
	const dataDir = join(root, "data");
	const workspaceDir = join(root, "work");
	await mkdir(workspaceDir, { recursive: true });
	const { db } = openAppDatabase(dataDir);
	tempDbs.push(db);
	const workspaces = new WorkspaceService({ dataDir, db, defaultWorkspace: workspaceDir });
	await workspaces.init();
	const workspaceId = (await workspaces.list())[0]!.id;
	const app = express();
	registerMediaRoutes(app, new MediaService(workspaces));
	const server = createServer(app);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { baseUrl: `http://127.0.0.1:${port}`, workspaceId, workspaceDir };
}

describe("media range parsing", () => {
	it("resolves absent / open / closed / suffix ranges", () => {
		expect(parseRangeHeader(undefined, 100)).toBeNull();
		expect(parseRangeHeader("items=0-1", 100)).toBeNull();
		expect(parseRangeHeader("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
		expect(parseRangeHeader("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
		expect(parseRangeHeader("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
	});

	it("reports unsatisfiable ranges", () => {
		expect(parseRangeHeader("bytes=100-120", 100)).toBe("unsatisfiable");
		expect(parseRangeHeader("bytes=50-10", 100)).toBe("unsatisfiable");
		expect(parseRangeHeader("bytes=0-1", 0)).toBe("unsatisfiable");
	});

	it("maps media extensions to inline content types", () => {
		expect(mediaMimeOfPath("clips/demo.mp4")).toBe("video/mp4");
		expect(mediaMimeOfPath("voice/note.MP3")).toBe("audio/mpeg");
		expect(mediaMimeOfPath("shots/a.png")).toBe("image/png");
		expect(mediaMimeOfPath("src/index.ts")).toBe("application/octet-stream");
	});
});

describe("media endpoint", () => {
	it("serves the whole file with 200 and ranged bytes with 206", async () => {
		const { baseUrl, workspaceId, workspaceDir } = await setup();
		await mkdir(join(workspaceDir, "clips"), { recursive: true });
		await writeFile(join(workspaceDir, "clips", "demo.mp4"), VIDEO_BYTES);

		const full = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=clips/demo.mp4`);
		expect(full.status).toBe(200);
		expect(full.headers.get("content-type")).toBe("video/mp4");
		expect(full.headers.get("accept-ranges")).toBe("bytes");
		expect(full.headers.get("content-length")).toBe(String(VIDEO_BYTES.length));
		expect(Buffer.from(await full.arrayBuffer()).equals(VIDEO_BYTES)).toBe(true);

		const part = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=clips/demo.mp4`, {
			headers: { Range: "bytes=100-199" },
		});
		expect(part.status).toBe(206);
		expect(part.headers.get("content-range")).toBe(`bytes 100-199/${VIDEO_BYTES.length}`);
		expect(part.headers.get("content-length")).toBe("100");
		expect(Buffer.from(await part.arrayBuffer()).equals(VIDEO_BYTES.subarray(100, 200))).toBe(true);
	});

	it("answers 416 for an out-of-range request, 404 for a missing file and 400 for a directory", async () => {
		const { baseUrl, workspaceId, workspaceDir } = await setup();
		await mkdir(join(workspaceDir, "clips"), { recursive: true });
		await writeFile(join(workspaceDir, "clips", "demo.mp4"), VIDEO_BYTES);

		const bad = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=clips/demo.mp4`, {
			headers: { Range: "bytes=9999-" },
		});
		expect(bad.status).toBe(416);
		expect(bad.headers.get("content-range")).toBe(`bytes */${VIDEO_BYTES.length}`);

		const missing = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=clips/nope.mp4`);
		expect(missing.status).toBe(404);

		const dir = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=clips`);
		expect(dir.status).toBe(400);
	});

	it("rejects paths outside the workspace root", async () => {
		const { baseUrl, workspaceId } = await setup();
		const escaped = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=../../etc/passwd`);
		expect(escaped.status).toBe(400);
		expect((await escaped.json()).error.code).toBe("path_outside_workspace");
	});

	it("supports HEAD without a body", async () => {
		const { baseUrl, workspaceId, workspaceDir } = await setup();
		await writeFile(join(workspaceDir, "note.mp3"), VIDEO_BYTES);
		const res = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/media?path=note.mp3`, { method: "HEAD" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("audio/mpeg");
		expect(res.headers.get("content-length")).toBe(String(VIDEO_BYTES.length));
		expect((await res.arrayBuffer()).byteLength).toBe(0);
	});
});
