import type { Express } from "express";
import { TerminalCommandInput } from "@app/protocol";
import { z } from "zod";
import { badRequest, notFound } from "../../infra/errors.js";
import { handle, param } from "../../http/handle.js";
import type { SettingsService } from "../settings/index.js";
import type { WorkspaceService } from "../workspaces/service.js";
import { detectProjectCommands, mergeCommands } from "./commands.js";
import type { ServiceRestartManager } from "./restart.js";

const RunCommandQuery = z.object({
	cwd: z.string().max(500).optional(),
});

export function registerTerminalRoutes(
	app: Express,
	deps: { settings: SettingsService; workspaces: WorkspaceService; restart?: ServiceRestartManager },
): void {
	const { settings, workspaces, restart } = deps;

	app.get("/api/workspaces/:id/terminal-commands", handle(async (req) => {
		const workspace = await workspaces.getRecord(param(req, "id"));
		const query = RunCommandQuery.parse(req.query);
		const fs = await workspaces.getFs(workspace.id);
		const detected = await detectProjectCommands(fs, workspace, query.cwd ?? "");
		const custom = (await settings.get()).terminalCommands;
		const merged = mergeCommands(custom, detected.commands);
		return {
			cwd: detected.cwd,
			packageManager: detected.packageManager,
			custom: merged.custom,
			detected: merged.detected,
		};
	}));

	app.get("/api/system/restart-status", handle(async () => {
		if (!restart) return { phase: "idle", step: "", output: "", error: null, startedAt: null, finishedAt: null, oldPid: process.pid };
		return restart.getStatus();
	}));

	app.post("/api/system/restart", handle(async (_req, res) => {
		if (!restart) throw badRequest("当前服务不支持重启操作");
		const current = restart.getStatus();
		if (current.phase === "building" || current.phase === "restarting") {
			res.status(409).json({ error: { code: "restart_in_progress", message: "服务正在编译或重启中，请稍候" }, status: current });
			return;
		}
		const started = restart.start();
		res.status(202).json(started);
	}));

	app.post("/api/terminal-commands", handle(async (req) => {
		const input = TerminalCommandInput.parse(req.body);
		const current = (await settings.get()).terminalCommands;
		if (current.some((c) => c.name === input.name)) {
			throw badRequest(`命令名称「${input.name}」已存在`);
		}
		const next = await await settings.update({ terminalCommands: [...current, input] });
		return { custom: next.terminalCommands };
	}));

	app.put("/api/terminal-commands/:index", handle(async (req) => {
		const index = Number(param(req, "index"));
		const input = TerminalCommandInput.parse(req.body);
		const current = (await settings.get()).terminalCommands;
		if (!Number.isInteger(index) || index < 0 || index >= current.length) {
			throw notFound("自定义命令");
		}
		if (current.some((c, i) => i !== index && c.name === input.name)) {
			throw badRequest(`命令名称「${input.name}」已存在`);
		}
		const nextList = [...current];
		nextList[index] = input;
		const next = await settings.update({ terminalCommands: nextList });
		return { custom: next.terminalCommands };
	}));

	app.delete("/api/terminal-commands/:index", handle(async (req) => {
		const index = Number(param(req, "index"));
		const current = (await settings.get()).terminalCommands;
		if (!Number.isInteger(index) || index < 0 || index >= current.length) {
			throw notFound("自定义命令");
		}
		const next = await settings.update({ terminalCommands: current.filter((_, i) => i !== index) });
		return { custom: next.terminalCommands };
	}));
}
