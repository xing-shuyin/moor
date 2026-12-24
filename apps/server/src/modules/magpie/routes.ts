import type { Express } from "express";
import { AddMagpieProviderInput, SetMagpieProviderModelInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { MagpieService } from "./service.js";

export function registerMagpieRoutes(app: Express, magpie: MagpieService): void {
	app.get("/api/magpie/status", handle(async () => magpie.getStatus()));

	app.post("/api/magpie/install", handle(async () => magpie.install()));

	app.post("/api/magpie/gateway/start", handle(async () => magpie.startGateway()));

	app.get("/api/magpie/models", handle(async (req) => magpie.listModels(req.query.refresh === "1")));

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
