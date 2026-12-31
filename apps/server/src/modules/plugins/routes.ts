import path from "node:path";
import type { Express, NextFunction, Request, Response, Router } from "express";
import express from "express";
import type { PluginManager } from "./manager.js";
import { isSameOrigin, mountPluginHooks } from "./bridges/http.bridge.js";
import { mountPluginMiddleware } from "./bridges/middleware.bridge.js";
import { resolveInstallSource, validateExtractedPlugin } from "./archive-install.js";
import { readPluginDevelopmentGuide } from "./plugin-docs.js";

function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
	if (!isSameOrigin(req)) {
		res.status(403).json({ error: "Cross-origin request rejected" });
		return;
	}
	next();
}

export function registerPluginRoutes(
	app: Express,
	manager: PluginManager,
	pluginsDir: string = manager.pluginsDir,
): void {
	const router: Router = express.Router();
	router.use(requireSameOrigin);

	router.get("/", async (req, res, next) => {
		try {
			await manager.scan();
			const localeQuery = typeof req.query.locale === "string" && req.query.locale.trim() ? req.query.locale.trim() : undefined;
			const infos = manager.listInfos();
			if (localeQuery) {
				const localized = await manager.locales.localizePluginInfos(infos, localeQuery, () => localeQuery);
				res.json(localized);
				return;
			}
			res.json(infos);
		} catch (err) {
			next(err);
		}
	});

	/** 可用界面语言列表（内置中英 + 已启用语言包插件贡献的语言）及语言包诊断。 */
	router.get("/locales", async (_req, res, next) => {
		try {
			await manager.scan();
			const result = await manager.locales.listAvailableLocales([
				{ locale: "zh-CN", label: "简体中文" },
				{ locale: "en", label: "English" },
			]);
			res.json(result);
		} catch (err) {
			next(err);
		}
	});

	/** 内置宿主键清单与参考英文/中文模板（供语言包作者与 AI 制作语言包使用；公开只读）。 */
	router.get("/locales/builtin-keys", async (_req, res) => {
		const { BUILTIN_CATALOGS } = await import("@app/i18n");
		res.json({
			locales: ["zh-CN", "en"],
			keys: Object.keys(BUILTIN_CATALOGS["zh-CN"]),
			zhCN: BUILTIN_CATALOGS["zh-CN"],
			en: BUILTIN_CATALOGS.en,
		});
	});

	/** 宿主语言包：返回合并后的宿主界面词条（仅含具备 i18n 权限且声明 host:true 的语言包）。 */
	router.get("/locales/:locale/host", async (req, res, next) => {
		try {
			const locale = String(req.params.locale ?? "");
			const out = await manager.locales.getHostLocaleCatalog(locale);
			res.json(out);
		} catch (err) {
			next(err);
		}
	});

	/** 指定插件在某个 locale 下的自身语言包词条（供 ClientHost.i18n.t 加载）。 */
	router.get("/:id/locales/:locale", async (req, res, next) => {
		try {
			const id = String(req.params.id);
			if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id)) {
				res.status(400).json({ error: { code: "bad_request", message: "Invalid plugin id" } });
				return;
			}
			const messages = await manager.locales.getPluginOwnCatalog(id, String(req.params.locale));
			res.json({ locale: req.params.locale, messages });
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

	/**
	 * 统一安装入口：body 支持 `{ sourcePath?: string, url?: string, source?: string, enable?: boolean }`。
	 * `source` 可以是本地目录、本地 .zip/.tar.gz/.tgz、http(s) 压缩包链接、GitHub 仓库/tree 链接。
	 * 不传 `enable` 时默认安装后启用（方便在线一键安装）；显式传 `enable:false` 则保持 opt-in 待启用。
	 */
	router.post("/install", async (req, res, next) => {
		const body = (req.body ?? {}) as { sourcePath?: unknown; url?: unknown; source?: unknown; enable?: unknown; allowPermissionChange?: unknown };
		const allowPermissionChange = body.allowPermissionChange === true;
		const rawSource = [body.source, body.url, body.sourcePath].find((v): v is string => typeof v === "string" && v.trim().length > 0);
		if (!rawSource) {
			res.status(400).json({ error: "sourcePath, url or source is required" });
			return;
		}
		// 本地 sourcePath 未显式要求自动启用时保持历史契约（仅复制、201 裸数组、默认不启用，返回 400 表示非法路径）；
		// URL / source / 压缩包 / 显式 enable:true 走在线安装通道（默认启用）。
		const isLegacyLocalPath = typeof body.sourcePath === "string" && !body.url && !body.source && body.enable === undefined;
		// 历史本地目录契约（仅传 sourcePath 且不传 enable）：严格校验目录边界并交给 manager.installFromDir（其内部做 schema 校验）
		if (isLegacyLocalPath && !rawSource.startsWith("http")) {
			const sourceDir = path.resolve(rawSource);
			const { existsSync, statSync } = await import("node:fs");
			const pluginsRoot = path.resolve(pluginsDir || manager.pluginsDir);
			if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
				res.status(400).json({ error: `Invalid plugin directory: ${sourceDir}` });
				return;
			}
			if (isSubpath(sourceDir, pluginsRoot)) {
				res.status(400).json({ error: "sourcePath must not be pluginsDir or inside it (self-copy)" });
				return;
			}
			try {
				const raw = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(sourceDir, "manifest.json"), "utf8")) as { id?: string };
				if (typeof raw?.id !== "string") {
					res.status(400).json({ error: "sourcePath does not contain a valid manifest.json" });
					return;
				}
				const targetDir = path.resolve(pluginsRoot, raw.id);
				if (sourceDir === targetDir || isSubpath(targetDir, sourceDir) || isSubpath(sourceDir, targetDir)) {
					res.status(400).json({ error: "sourcePath overlaps plugin install target directory" });
					return;
				}
				res.status(201).json(await manager.installFromDir(sourceDir, { allowPermissionChange }));
			} catch (err) {
				res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
			}
			return;
		}

		let cleanup: (() => Promise<void>) | null = null;
		try {
			const resolved = await resolveInstallSource(rawSource);
			cleanup = resolved.cleanup;
			const meta = await validateExtractedPlugin(resolved.sourceDir).catch(() => {
				throw Object.assign(new Error("sourcePath does not contain a valid manifest.json"), { status: 400 });
			});
			if (isLegacyLocalPath && !(await import("node:fs")).existsSync(resolved.sourceDir)) {
				throw Object.assign(new Error("Invalid plugin directory"), { status: 400 });
			}
			const pluginsRoot = path.resolve(pluginsDir || manager.pluginsDir);
			const resolvedSource = path.resolve(resolved.sourceDir);
			const relToRoot = path.relative(pluginsRoot, resolvedSource);
			if (relToRoot === "" || (!relToRoot.startsWith("..") && !path.isAbsolute(relToRoot))) {
				throw Object.assign(new Error("sourcePath must not be pluginsDir or inside it (self-copy)"), { status: 400 });
			}
			const targetDir = path.resolve(pluginsRoot, meta.id);
			if (resolvedSource === targetDir) {
				if (isLegacyLocalPath) {
					throw Object.assign(new Error("sourcePath overlaps plugin install target directory"), { status: 400 });
				}
				const finalInfos = body.enable !== false ? await manager.enable(meta.id) : manager.listInfos();
				res.status(200).json(finalInfos);
				return;
			}
			if (isLegacyLocalPath) {
				const result = await manager.installFromDir(resolved.sourceDir);
				res.status(201).json(result);
				return;
			}

			const existing = manager.listInfos().find((p) => p.id === meta.id);
			if (existing?.enabled) await manager.disable(meta.id);
			const plugins = await manager.installFromDir(resolved.sourceDir, { allowPermissionChange });
			const shouldEnable = body.enable !== false;
			const finalInfos = shouldEnable ? await manager.enable(meta.id) : plugins;
			const info = finalInfos.find((p) => p.id === meta.id);
			if (shouldEnable && info && info.status === "error") {
				res.status(422).json({ error: `Plugin installed but failed to activate: ${info.error}`, plugins: finalInfos });
				return;
			}
			res.status(existing ? 200 : 201).json(finalInfos);
		} catch (err) {
			const status = (err as { status?: number })?.status;
			const diff = (err as { diff?: string[] })?.diff;
			if (status === 409) {
				res.status(409).json({ code: "PERMISSION_ESCALATION", error: { code: "PERMISSION_ESCALATION", message: err instanceof Error ? err.message : String(err) }, diff });
				return;
			}
			if (status === 400 || isLegacyLocalPath) {
				res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
				return;
			}
			next(err);
		} finally {
			if (cleanup) await cleanup().catch(() => {});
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

	/** 在线热改源码文件并热重载（失败自动回滚）。 */
	router.put("/:id/files", async (req, res, next) => {
		try {
			const body = (req.body ?? {}) as { files?: unknown };
			if (!body.files || typeof body.files !== "object") {
				res.status(400).json({ error: "files object is required" });
				return;
			}
			res.json(await manager.writePluginFiles(req.params.id, body.files as Record<string, string>));
		} catch (err) {
			next(err);
		}
	});

	/** 读取插件目录内源码（用于编辑器 / 插件自省） */
	router.get("/:id/files", async (req, res, next) => {
		try {
			const { listPluginFiles } = await import("./studio-files.js");
			res.json(await listPluginFiles(path.join(manager.pluginsDir, req.params.id)));
		} catch (err) {
			next(err);
		}
	});

	/** 在线热补丁（不落盘立即生效的管线钩子） */
	router.post("/:id/hot-patch", async (req, res, next) => {
		try {
			const body = (req.body ?? {}) as { patches?: unknown };
			if (!Array.isArray(body.patches)) {
				res.status(400).json({ error: "patches array is required" });
				return;
			}
			res.json(await manager.applyHotPatch(req.params.id, body.patches));
		} catch (err) {
			next(err);
		}
	});

	router.delete("/:id/hot-patch", async (req, res, next) => {
		try {
			await manager.clearHotPatches(req.params.id);
			res.json(manager.listInfos());
		} catch (err) {
			next(err);
		}
	});

	/** 获取完整插件开发手册（内嵌于安装版 SEA 二进制，任何环境均可读取） */
	router.get("/docs/guide", (_req, res) => {
		res.type("text/markdown; charset=utf-8").send(readPluginDevelopmentGuide());
	});

	router.get("/runtime/introspect", async (_req, res) => {
		const points: Record<string, number> = {};
		for (const p of manager.pipeline.points()) points[p] = manager.pipeline.count(p);
		const telemetry = await manager.telemetry.globalSnapshot();
		res.json({
			points,
			services: manager.services.list(),
			capabilities: manager.capabilities.list(),
			middlewareCount: manager.middleware.count(),
			jobs: manager.jobs.overviewAll(),
			telemetry: telemetry.plugins,
		});
	});

	/** 运行健康与诊断包导出（脱敏指标、服务、任务与审计摘要，供一键排错）。 */
	router.get("/runtime/health", async (_req, res, next) => {
		try {
			const infos = manager.listInfos();
			const health = infos.filter((i) => i.enabled).map((i) => ({ id: i.id, status: i.status, ...(i.error ? { error: i.error } : {}) }));
			res.json({ ok: health.every((h) => h.status === "active" || h.status === "disabled"), plugins: health, pendingApprovals: manager.policy.listPendingApprovals() });
		} catch (err) { next(err); }
	});

	router.get("/runtime/diagnostics", async (_req, res, next) => {
		try {
			const introspect = { points: manager.pipeline.points(), services: manager.services.list(), capabilities: manager.capabilities.list(), jobs: manager.jobs.overviewAll() };
			const telemetry = await manager.telemetry.globalSnapshot();
			const audit = manager.policy.queryGlobalAudit(200).map((a) => ({ ...a, data: manager.policy.redact(JSON.stringify(a.data ?? null)) }));
			res.setHeader("content-disposition", `attachment; filename="moor-plugin-diagnostics-${Date.now()}.json"`);
			res.json({ exportedAt: new Date().toISOString(), version: 2, plugins: manager.listInfos(), introspect, telemetry, recentAudit: audit });
		} catch (err) { next(err); }
	});

	// 策略审批：前端审批面板 / 自动化客户端拉取待审批项并允许/拒绝
	router.get("/approvals/pending", (_req, res) => {
		res.json(manager.policy.listPendingApprovals());
	});
	router.post("/approvals/:approvalId/resolve", (req, res) => {
		const body = (req.body ?? {}) as { approved?: unknown; reason?: unknown };
		const ok = manager.policy.resolveApproval(req.params.approvalId, Boolean(body.approved), typeof body.reason === "string" ? body.reason : undefined);
		res.status(ok ? 200 : 404).json({ ok });
	});
	router.get("/audit", (req, res) => {
		const pluginId = typeof req.query.pluginId === "string" ? req.query.pluginId : undefined;
		const limit = Number(req.query.limit ?? 200) || 200;
		res.json(pluginId ? manager.policy.queryAudit(pluginId, limit) : manager.policy.queryGlobalAudit(limit));
	});

	// 后台任务概览与管理（供任务管理面板 / 观测插件读取）
	router.get("/jobs/all", (_req, res) => {
		res.json(manager.jobs.overviewAll());
	});
	router.get("/:id/jobs", async (req, res, next) => {
		try { res.json(await manager.jobs.list(req.params.id)); } catch (err) { next(err); }
	});
	router.get("/:id/jobs/:jobName/history", async (req, res, next) => {
		try { res.json(await manager.jobs.history(req.params.id, req.params.jobName, 50)); } catch (err) { next(err); }
	});
	router.post("/:id/jobs/:jobName/:action", async (req, res, next) => {
		try {
			const { id, jobName, action } = req.params;
			if (action === "trigger") return res.json(await manager.jobs.trigger(id, jobName));
			if (action === "pause") { await manager.jobs.pause(id, jobName); return res.json({ ok: true }); }
			if (action === "resume") { await manager.jobs.resume(id, jobName); return res.json({ ok: true }); }
			if (action === "cancel") return res.json({ ok: await manager.jobs.cancel(id, jobName) });
			res.status(400).json({ error: `Unknown job action: ${action}` });
		} catch (err) { next(err); }
	});
	router.get("/:id/health", async (req, res) => {
		res.json({ health: await manager.telemetry.runHealth(req.params.id), runtime: manager.telemetry.snapshotFor(req.params.id) });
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
			const rootDir = path.resolve(manager.pluginsDir);
			const absPath = found ? path.resolve(found.path) : "";
			if (!found || !isSubpath(absPath, rootDir)) {
				res.status(404).end();
				return;
			}
			// Pass a relative path with root: without root, send@1.x checks every directory segment
			// of an absolute path for leading dots, so ~/.moor/plugins (or a dot-dir data dir)
			// gets rejected as a dotfile and client.mjs fails to load in the browser.
			res.setHeader("x-plugin-epoch", String(found.epoch));
			res.type("text/javascript").sendFile(path.relative(rootDir, absPath), { root: rootDir, dotfiles: "deny" });
		}).catch(next);
	});

	// 动态分发器挂在 /api/plugins 管理路由之前，确保插件中间件可拦截所有插件与主 API 请求；
	// 安全：管理路由的跨源校验在其自身 router 内强制执行，插件中间件无法绕过。
	if (manager.middleware) mountPluginMiddleware(app, manager);
	app.use("/api/plugins", router);
	mountPluginHooks(app, manager, manager.hooks);
}

function isSubpath(child: string, parent: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
