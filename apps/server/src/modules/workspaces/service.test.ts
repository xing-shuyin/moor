import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openAppDatabase } from "../../infra/db/index.js";
import { WorkspaceService } from "./service.js";

describe("WorkspaceService archive", () => {
	it("archive sets archivedAt; unarchive clears it; rename stays independent", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-ws-test-"));
		const { db } = openAppDatabase(dir);
		const service = new WorkspaceService({ dataDir: dir, db, defaultWorkspace: join(dir, "default") });
		await service.init();
		const [ws] = await service.list();
		expect(ws).toBeTruthy();

		const archived = await service.update(ws!.id, { archived: true });
		expect(archived.archivedAt).toBeTypeOf("number");
		expect((await service.list())[0]?.archivedAt).toBe(archived.archivedAt);

		const renamed = await service.update(ws!.id, { name: "新名字" });
		expect(renamed.name).toBe("新名字");
		expect(renamed.archivedAt).toBe(archived.archivedAt);

		const restored = await service.update(ws!.id, { archived: false });
		expect(restored.archivedAt).toBeUndefined();
	});
});

describe("WorkspaceService legacy SSH connection migration", () => {
	it("migrates only legacy records once and never copies remembered:false workspaces", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-ws-migrate-test-"));
		const legacy = {
			id: "ws_legacy",
			name: "legacy",
			kind: "ssh",
			path: "/srv/app",
			createdAt: 1,
			ssh: { host: "legacy.example.com", port: 22, username: "dev", authType: "password", hasSecret: true },
		};
		const forgotten = {
			id: "ws_forget",
			name: "forget",
			kind: "ssh",
			path: "/srv/other",
			createdAt: 2,
			ssh: { host: "forget.example.com", port: 22, username: "dev", authType: "password", hasSecret: true, remembered: false },
		};
		await writeFile(join(dir, "workspaces.json"), JSON.stringify([legacy, forgotten]), "utf8");
		await writeFile(join(dir, "secrets.json"), JSON.stringify({ ws_legacy: { password: "pw1" }, ws_forget: { password: "pw2" } }), "utf8");

		const { db } = openAppDatabase(dir);
		const service = new WorkspaceService({ dataDir: dir, db, defaultWorkspace: join(dir, "default") });
		await service.init();
		const connections = await service.listConnections();
		expect(connections.map((c) => c.host)).toEqual(["legacy.example.com"]);

		const connRows = db.prepare("SELECT id FROM ssh_connections").all() as Array<{ id: string }>;
		expect(connRows).toHaveLength(1);
		const secretRows = db.prepare("SELECT key, value FROM app_secrets").all() as Array<{ key: string; value: string }>;
		const secrets = Object.fromEntries(secretRows.map((r) => [r.key.replace(/^workspace:/, ""), JSON.parse(r.value) as { password?: string }]));
		expect(secrets[connRows[0]!.id]?.password).toBe("pw1");
		expect(Object.keys(secrets).sort()).toEqual(["ws_forget", "ws_legacy", connRows[0]!.id].sort());

		const workspaceRows = db.prepare("SELECT ssh_json FROM workspaces ORDER BY created_at ASC").all() as Array<{ ssh_json: string }>;
		const saved = workspaceRows.map((r) => JSON.parse(r.ssh_json) as { remembered?: boolean });
		expect(saved.map((ws) => ws.remembered)).toEqual([true, false]);

		// Deleting the saved connection must not resurrect it on the next startup.
		await service.removeConnection(connRows[0]!.id);
		db.close();
		const reopened = openAppDatabase(dir).db;
		const restarted = new WorkspaceService({ dataDir: dir, db: reopened, defaultWorkspace: join(dir, "default") });
		await restarted.init();
		expect(await restarted.listConnections()).toEqual([]);
	});
});

describe("WorkspaceService browseLocalDirectories", () => {
	it("defaults to home and resolves normal parents", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-ws-browse-test-"));
		const child = join(dir, "child");
		await mkdir(child);
		const { db } = openAppDatabase(dir);
		const service = new WorkspaceService({ dataDir: dir, db, defaultWorkspace: dir });
		expect((await service.browseLocalDirectories({})).path).toBe(resolve(homedir()));
		const listing = await service.browseLocalDirectories({ path: child });
		expect(listing.path).toBe(child);
		expect(listing.parent).toBe(dir);
		expect(listing.roots.length).toBeGreaterThan(0);
		db.close();
	});

	it("lets Windows drive roots navigate up to the virtual drives view", async () => {
		if (process.platform !== "win32") return;
		const dir = await mkdtemp(join(tmpdir(), "app-ws-drives-test-"));
		const { db } = openAppDatabase(dir);
		const service = new WorkspaceService({ dataDir: dir, db, defaultWorkspace: dir });
		const driveRoot = `${resolve(dir).slice(0, 1)}:\\`;
		const listing = await service.browseLocalDirectories({ path: driveRoot });
		expect(listing.path).toBe(driveRoot);
		expect(listing.parent).toBe("");
		expect(dirname(listing.path)).toBe(driveRoot);

		const drives = await service.browseLocalDirectories({ path: listing.parent! });
		expect(drives.path).toBe("");
		expect(drives.parent).toBeNull();
		expect(drives.directories.some((entry) => entry.path === driveRoot)).toBe(true);
		db.close();
	});
});
