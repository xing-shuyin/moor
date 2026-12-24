import type { Express } from "express";
import { ImportApplyInput, ImportNeutralInput, ImportScanInput } from "@app/protocol";
import { handle } from "../../http/handle.js";
import type { ImportService } from "./service.js";

export function registerImportRoutes(app: Express, service: ImportService): void {
	app.get("/api/import/runs", handle(async () => service.listRuns()));
	app.post("/api/import/scan", handle(async (req) => service.scan(ImportScanInput.parse(req.body ?? {}))));
	app.post("/api/import/apply", handle(async (req) => service.apply(ImportApplyInput.parse(req.body ?? {}))));
	app.post("/api/import/text", handle(async (req) => service.importText(ImportNeutralInput.parse(req.body ?? {}))));
}
