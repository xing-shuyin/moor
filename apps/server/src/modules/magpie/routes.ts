import type { Express } from "express";
import { AddMagpieProviderInput, SetMagpieProviderModelInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { MagpieService } from "./service.js";
import type { MagpieWebHost } from "./web.js";

export function registerMagpieRoutes(app: Express, magpie: MagpieService, web?: MagpieWebHost): void {
	app.get("/api/magpie/status", handle(async () => magpie.getStatus()));

	app.get("/api/magpie/web", handle(async () => {
		if (!web) return { ready: false, path: "", error: "moor 未启用 magpie 网页界面" };
		// Kick a (re)start when it is down; the UI polls this endpoint until `ready` flips.
		if (!web.status().ready) void web.start();
		return web.status();
	}));

	app.post("/api/magpie/install", handle(async () => magpie.install()));

	app.post("/api/magpie/gateway/start", handle(async () => magpie.startGateway()));

	app.get("/api/magpie/models", handle(async (req) => magpie.listModels(req.query.refresh === "1")));

	app.get("/api/magpie/quotas", handle(async (req) => magpie.listQuotas(req.query.refresh === "1")));

	app.get("/api/magpie/providers", handle(async () => magpie.listProviders()));

	app.get("/api/magpie/presets", handle(async () => magpie.listPresets()));

	app.post("/api/magpie/providers", handle(async (req) => {
		const input = AddMagpieProviderInput.parse(req.body);
		if (input.preset) return magpie.addProvider(input.preset, input.key);
		return magpie.addCustomProvider(input);
	}));

	app.get("/api/magpie/providers/:id/models", handle(async (req) => magpie.getProviderModels(param(req, "id"))));

	app.post("/api/magpie/providers/:id/models", handle(async (req) => {
		const input = SetMagpieProviderModelInput.parse(req.body);
		return magpie.setProviderModelExposed(param(req, "id"), input.model, input.exposed);
	}));

	app.delete("/api/magpie/providers/:id", handle(async (req) => magpie.removeProvider(param(req, "id"))));

	app.post("/api/magpie/providers/:id/test", handle(async (req) => magpie.testProvider(param(req, "id"))));

	app.post("/api/magpie/sync", handle(async () => magpie.syncModels()));
}
