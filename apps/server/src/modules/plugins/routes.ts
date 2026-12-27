import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Express, NextFunction, Request, Response, Router } from "express";
import express from "express";
import type { PluginManager } from "./manager.js";
import { isSameOrigin, mountPluginHooks } from "./bridges/http.bridge.js";

function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
	if (!isSameOrigin(req)) {
		res.status(403).json({ error: "Cross-origin request rejected" });
		return;
	}
	next();
}

function isSubpath(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function registerPluginRoutes(
	app: Express,
	manager: PluginManager,
	pluginsDir: string = manager.pluginsDir,
): void {
	const router: Router = express.Router();
	// 统一管理接口同源校验（install/enable/disable/reload/delete）
	router.use(requireSameOrigin);

	router.get("/", async (_req, res, next) => {
		try {
			await manager.scan();
			res.json(manager.listInfos());
		} catch (err) {
			next(err);
		}
	});

	router.post("/reload-scan", async (_req, res, next) => {
		try {
			await manager.scan();
			res.json(manager.listInfos());
		} catch (err) {
			next(err);
		}
	});

	router.post("/install", async (req, res, next) => {
		try {
			const body = (req.body ?? {}) as { sourcePath?: unknown };
			if (typeof body.sourcePath !== "string" || body.sourcePath.trim() === "") {
				res.status(400).json({ error: "sourcePath is required" });
				return;
			}
			const sourceDir = path.resolve(body.sourcePath);
			let statOk = false;
			try {
				statOk = existsSync(sourceDir) && statSync(sourceDir).isDirectory();
			} catch {
				statOk = false;
			}
			if (!statOk) {
				res.status(400).json({ error: `Invalid plugin directory: ${sourceDir}` });
				return;
			}
			const pluginsRoot = path.resolve(pluginsDir || manager.pluginsDir);
			if (isSubpath(sourceDir, pluginsRoot)) {
				res.status(400).json({ error: "sourcePath must not be pluginsDir or inside it (self-copy)" });
				return;
			}
			let manifestId = "";
			try {
				const raw = JSON.parse(await readFile(path.join(sourceDir, "manifest.json"), "utf8"));
				if (typeof raw?.id === "string") manifestId = raw.id;
			} catch {
				res.status(400).json({ error: "sourcePath does not contain a valid manifest.json" });
				return;
			}
			const targetDir = path.resolve(pluginsRoot, manifestId);
			if (sourceDir === targetDir || isSubpath(targetDir, sourceDir) || isSubpath(sourceDir, targetDir)) {
				res.status(400).json({ error: "sourcePath overlaps plugin install target directory" });
				return;
			}

			const plugins = await manager.installFromDir(sourceDir);
			res.status(201).json(plugins);
		} catch (err) {
			next(err);
		}
	});

	router.post("/:id/enable", async (req, res, next) => {
		try {
			res.json(await manager.enable(req.params.id));
		} catch (err) {
			next(err);
		}
	});

	router.post("/:id/disable", async (req, res, next) => {
		try {
			res.json(await manager.disable(req.params.id));
		} catch (err) {
			next(err);
		}
	});

	router.post("/:id/reload", async (req, res, next) => {
		try {
			res.json(await manager.reload(req.params.id));
		} catch (err) {
			next(err);
		}
	});

	router.post("/:id/data/clear", async (req, res, next) => {
		try {
			const info = manager.listInfos().find((p) => p.id === req.params.id);
			if (!info) {
				res.status(404).json({ error: "Plugin not found" });
				return;
			}
			if (info.status === "active") {
				res.status(409).json({ error: "Disable the plugin before clearing its data" });
				return;
			}
			await manager.clearPluginData(req.params.id);
			res.json(manager.listInfos());
		} catch (err) {
			next(err);
		}
	});

	router.delete("/:id", async (req, res, next) => {
		try {
			res.json(await manager.remove(req.params.id));
		} catch (err) {
			next(err);
		}
	});

	router.get("/:id/client.mjs", (req, res, next) => {
		if (!isSameOrigin(req)) {
			res.status(403).end();
			return;
		}
		manager.getClientModulePath(req.params.id).then((found) => {
			if (!found || !isSubpath(path.resolve(found.path), path.resolve(manager.pluginsDir))) {
				res.status(404).end();
				return;
			}
			res.setHeader("x-plugin-epoch", String(found.epoch));
			res.type("text/javascript").sendFile(found.path);
		}).catch(next);
	});

	app.use("/api/plugins", router);
	mountPluginHooks(app, manager, manager.hooks);
}
