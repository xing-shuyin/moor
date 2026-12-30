import express, { type Express } from "express";
import { CopyPathInput, FsPathInput, MkdirInput, RenamePathInput, WriteFileInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { FilesService } from "./service.js";

function queryPath(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	throw badRequest("path must be a string");
}

export function registerFileRoutes(app: Express, files: FilesService): void {
	app.get("/api/workspaces/:wid/files", handle(async (req) => files.list(param(req, "wid"), queryPath(req.query.path))));

	app.get("/api/workspaces/:wid/file", handle(async (req) => files.read(param(req, "wid"), queryPath(req.query.path))));

	app.get("/api/workspaces/:wid/file/stat", handle(async (req) => files.statFile(param(req, "wid"), queryPath(req.query.path))));

	app.post("/api/workspaces/:wid/file/open-local", handle(async (req) => files.openLocal(param(req, "wid"), queryPath(req.query.path))));

	app.get("/api/workspaces/:wid/file/download", handle(async (req, res) => {
		const { data, name } = await files.download(param(req, "wid"), queryPath(req.query.path));
		res.setHeader("Content-Type", "application/octet-stream");
		res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
		res.setHeader("Content-Length", String(data.length));
		res.send(data);
	}));

	app.put("/api/workspaces/:wid/file", handle(async (req) => {
		const input = WriteFileInput.parse(req.body);
		return files.write(param(req, "wid"), input.path, input.content);
	}));

	app.post(
		"/api/workspaces/:wid/files/upload",
		express.raw({ type: () => true, limit: "50mb" }),
		handle(async (req) => {
			const path = queryPath(req.query.path);
			const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
			return files.upload(param(req, "wid"), path, body);
		}),
	);

	app.post("/api/workspaces/:wid/files/mkdir", handle(async (req) => {
		const input = MkdirInput.parse(req.body);
		return files.mkdir(param(req, "wid"), input.path);
	}));

	app.post("/api/workspaces/:wid/files/rename", handle(async (req) => {
		const input = RenamePathInput.parse(req.body);
		return files.rename(param(req, "wid"), input.from, input.to);
	}));

	app.post("/api/workspaces/:wid/files/copy", handle(async (req) => {
		const input = CopyPathInput.parse(req.body);
		return files.copy(param(req, "wid"), input.from, input.to);
	}));

	app.delete("/api/workspaces/:wid/files", handle(async (req) => files.remove(param(req, "wid"), queryPath(req.query.path))));

	// ---------- file manager (absolute paths on the workspace host) ----------

	app.get("/api/workspaces/:wid/fs/list", handle(async (req) =>
		files.listHost(param(req, "wid"), req.query.path === undefined ? undefined : queryPath(req.query.path)),
	));

	app.get("/api/workspaces/:wid/fs/file", handle(async (req) => files.readHost(param(req, "wid"), queryPath(req.query.path))));

	app.put("/api/workspaces/:wid/fs/file", handle(async (req) => {
		const input = WriteFileInput.parse(req.body);
		return files.writeHost(param(req, "wid"), input.path, input.content);
	}));

	app.get("/api/workspaces/:wid/fs/download", handle(async (req, res) => {
		const { data, name } = await files.downloadHost(param(req, "wid"), queryPath(req.query.path));
		res.setHeader("Content-Type", "application/octet-stream");
		res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
		res.setHeader("Content-Length", String(data.length));
		res.send(data);
	}));

	app.post(
		"/api/workspaces/:wid/fs/upload",
		express.raw({ type: () => true, limit: "50mb" }),
		handle(async (req) => {
			const path = queryPath(req.query.path);
			const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
			return files.uploadHost(param(req, "wid"), path, body);
		}),
	);

	app.post("/api/workspaces/:wid/fs/mkdir", handle(async (req) => {
		const input = MkdirInput.parse(req.body);
		return files.mkdirHost(param(req, "wid"), input.path);
	}));

	app.post("/api/workspaces/:wid/fs/rename", handle(async (req) => {
		const input = RenamePathInput.parse(req.body);
		return files.renameHost(param(req, "wid"), input.from, input.to);
	}));

	app.post("/api/workspaces/:wid/fs/copy", handle(async (req) => {
		const input = CopyPathInput.parse(req.body);
		return files.copyHost(param(req, "wid"), input.from, input.to);
	}));

	app.post("/api/workspaces/:wid/fs/compress", handle(async (req) => {
		const input = FsPathInput.parse(req.body);
		return files.compressHost(param(req, "wid"), input.path);
	}));

	app.get("/api/workspaces/:wid/fs/archive", handle(async (req, res) => {
		const archive = await files.downloadArchiveHost(param(req, "wid"), queryPath(req.query.path));
		res.setHeader("Content-Type", "application/gzip");
		res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(archive.name)}`);
		res.setHeader("Content-Length", String(archive.size));
		try {
			await new Promise<void>((ok, fail) => {
				archive.stream.on("error", fail);
				res.on("close", ok);
				res.on("finish", ok);
				archive.stream.pipe(res);
			});
		} catch {
			res.destroy();
		} finally {
			await archive.cleanup();
		}
	}));

	app.post("/api/workspaces/:wid/fs/reveal", handle(async (req) => {
		const input = FsPathInput.parse(req.body);
		return files.revealHost(param(req, "wid"), input.path);
	}));

	app.delete("/api/workspaces/:wid/fs/entry", handle(async (req) =>
		files.removeHost(param(req, "wid"), queryPath(req.query.path)),
	));

	app.get("/api/workspaces/:wid/fs/search", handle(async (req) => {
		const q = typeof req.query.q === "string" ? req.query.q : "";
		const hidden = req.query.hidden === "1" || req.query.hidden === "true";
		const path = req.query.path === undefined ? "" : queryPath(req.query.path);
		return files.searchHost(param(req, "wid"), path, q, hidden);
	}));
}
