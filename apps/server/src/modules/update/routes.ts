import type { Express } from "express";
import { badRequest } from "../../infra/errors.js";
import { handle } from "../../http/handle.js";
import type { UpdateService } from "./service.js";

/** 安装版自更新：状态查询、手动检查、后台安装（安装完成后自动重启服务）。 */
export function registerUpdateRoutes(app: Express, deps: { update?: UpdateService }): void {
	const { update } = deps;

	app.get("/api/system/update", handle(async () => {
		if (!update) return null;
		return update.getStatus();
	}));

	app.post("/api/system/update/check", handle(async (_req, res) => {
		if (!update) throw badRequest("当前服务不支持更新检查");
		const status = await update.check();
		res.status(200).json(status);
	}));

	app.post("/api/system/update/install", handle(async (_req, res) => {
		if (!update) throw badRequest("当前服务不支持自动更新");
		const status = update.startInstall();
		res.status(202).json(status);
	}));
}
