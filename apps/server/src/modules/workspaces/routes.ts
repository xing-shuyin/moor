import type { Express } from "express";
import {
	CreateWorkspaceInput,
	LocalBrowseInput,
	LocalMkdirInput,
	OpenDirectoryInput,
	OpenSubfolderInput,
	SaveSshConnectionInput,
	SshBrowseInput,
	SshConfigInput,
	UpdateWorkspaceInput,
} from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { WorkspaceService } from "./service.js";

export function registerWorkspaceRoutes(app: Express, workspaces: WorkspaceService): void {
	app.get("/api/workspaces", handle(async () => workspaces.list()));

	app.post("/api/workspaces", handle(async (req) => workspaces.create(CreateWorkspaceInput.parse(req.body))));

	app.patch("/api/workspaces/:id", handle(async (req) => {
		const input = UpdateWorkspaceInput.parse(req.body);
		return workspaces.update(param(req, "id"), input);
	}));

	app.post("/api/workspaces/:id/open-subfolder", handle(async (req) => {
		const input = OpenSubfolderInput.parse(req.body);
		return workspaces.openSubfolder(param(req, "id"), input.path);
	}));

	app.post("/api/workspaces/:id/open-directory", handle(async (req) => {
		const input = OpenDirectoryInput.parse(req.body);
		return workspaces.openDirectory(param(req, "id"), input.path);
	}));

	app.delete("/api/workspaces/:id", handle(async (req) => {
		await workspaces.remove(param(req, "id"));
		return { ok: true };
	}));

	app.post("/api/workspaces/test-ssh", handle(async (req) => {
		const input = SshConfigInput.parse(req.body);
		return workspaces.testConnection(input);
	}));

	// Saved remote connections: directory-less connection configs (host/port/username/auth).
	app.get("/api/workspaces/ssh/connections", handle(async () => workspaces.listConnections()));

	app.post("/api/workspaces/ssh/connections", handle(async (req) => {
		const input = SaveSshConnectionInput.parse(req.body);
		return workspaces.saveConnection(input);
	}));

	app.delete("/api/workspaces/ssh/connections/:id", handle(async (req) => {
		await workspaces.removeConnection(param(req, "id"));
		return { ok: true };
	}));

	app.post("/api/workspaces/ssh/browse", handle(async (req) => {
		const input = SshBrowseInput.parse(req.body);
		return workspaces.browseRemoteDirectories(input);
	}));

	app.post("/api/workspaces/local/browse", handle(async (req) => {
		const input = LocalBrowseInput.parse(req.body);
		return workspaces.browseLocalDirectories(input);
	}));

	app.get("/api/workspaces/local/ssh-keys", handle(async () => workspaces.listSshPrivateKeys()));

	app.post("/api/workspaces/local/mkdir", handle(async (req) => {
		const input = LocalMkdirInput.parse(req.body);
		return workspaces.createLocalDirectory(input);
	}));
}
