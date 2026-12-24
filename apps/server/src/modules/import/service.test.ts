import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAppDatabase, type AppDatabase } from "../../infra/db/index.js";
import { ConversationsService } from "../conversations/index.js";
import { WorkspaceService } from "../workspaces/index.js";
import { ImportService } from "./service.js";

const tempDirs: string[] = [];
const tempDbs: AppDatabase[] = [];
const previousPiDir = process.env.PI_CODING_AGENT_SESSION_DIR;

afterEach(async () => {
	if (previousPiDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
	else process.env.PI_CODING_AGENT_SESSION_DIR = previousPiDir;
	for (const db of tempDbs.splice(0)) db.close();
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

function piLine(value: unknown): string {
	return JSON.stringify(value);
}

async function setupFixture(): Promise<{
	dataDir: string;
	workspaceDir: string;
	piDir: string;
	sessionFile: string;
	workspaces: WorkspaceService;
	conversations: ConversationsService;
	imports: ImportService;
	db: ReturnType<typeof openAppDatabase>["db"];
}> {
	const root = await mkdtemp(join(tmpdir(), "app-import-svc-"));
	tempDirs.push(root);
	const dataDir = join(root, "data");
	// Workspace lives outside the OS temp dir: pi scan skips scratch sessions opened in temp paths.
	// Use the gitignored repo-local `.tmp/` scratch root (see docs/dev-conventions.md), never the repo root itself.
	const scratchRoot = resolve(import.meta.dirname, "../../../../..", ".tmp");
	await mkdir(scratchRoot, { recursive: true });
	const workspaceRoot = await mkdtemp(join(scratchRoot, "app-import-svc-"));
	tempDirs.push(workspaceRoot);
	const workspaceDir = join(workspaceRoot, "work");
	const piDir = join(root, "pi-sessions");
	await mkdir(workspaceDir, { recursive: true });
	process.env.PI_CODING_AGENT_SESSION_DIR = piDir;
	const sessionFile = join(piDir, "proj", "2026-12-01_sess-1.jsonl");
	await mkdir(join(sessionFile, ".."), { recursive: true });
	await writeFile(
		sessionFile,
		[
			piLine({ type: "session", version: 3, id: "sess-1", cwd: workspaceDir, timestamp: "2026-12-01T10:00:00.000Z" }),
			piLine({ type: "message", timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello" }] } }),
			piLine({ type: "message", timestamp: "2026-12-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } }),
		].join("\n") + "\n",
		"utf8",
	);
	await utimes(sessionFile, new Date(Date.now() - 5000), new Date(Date.now() - 5000));

	const { db } = openAppDatabase(dataDir);
	tempDbs.push(db);
	const workspaces = new WorkspaceService({ dataDir, db, defaultWorkspace: workspaceDir });
	await workspaces.init();
	const conversations = new ConversationsService(db, workspaces);
	const imports = new ImportService({ dataDir, db, conversations, workspaces });
	return { dataDir, workspaceDir, piDir, sessionFile, workspaces, conversations, imports, db };
}

describe("ImportService", () => {
	it("scans, imports a pi session into a app conversation, dedupes, and refreshes in place", async () => {
		const { workspaces, conversations, imports, piDir } = await setupFixture();
		try {
			const engines = imports.engineInfos();
			expect(engines).toHaveLength(6);
			expect(engines.find((item) => item.engine === "pi")?.available).toBe(true);

			const scanned = await imports.scan({ engine: "pi" });
			expect(scanned.candidates).toHaveLength(1);
			const candidate = scanned.candidates[0]!;
			expect(candidate).toMatchObject({ externalId: "sess-1", title: "hello", status: "new" });

			const run = await imports.apply({ engine: "pi", externalIds: ["sess-1"] });
			expect(run.applied).toHaveLength(1);
			expect(run.failed).toEqual([]);
			const applied = run.applied[0]!;
			expect(applied.status).toBe("new");
			expect(applied.messages).toBe(2);

			const wsList = await workspaces.list();
			expect(applied.workspaceId).toBe(wsList[0]!.id);

			const detail = await conversations.get(applied.id);
			expect(detail.importedFrom).toMatchObject({ engine: "pi", externalId: "sess-1" });
			expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
			expect(detail.entries).toHaveLength(2);

			// The SQLite-backed transcript replays the same active messages (resume/compact ready).
			const transcript = await conversations.transcripts.open(applied.id);
			expect(transcript.getActiveMessages()).toHaveLength(2);
			transcript.release();

			// Second scan marks it up to date; re-import skips instead of duplicating.
			const rescanned = await imports.scan({ engine: "pi" });
			expect(rescanned.candidates[0]).toMatchObject({ status: "same", importedId: applied.id });
			const secondRun = await imports.apply({ engine: "pi", externalIds: ["sess-1"] });
			expect(secondRun.applied).toEqual([]);
			expect(secondRun.skipped).toHaveLength(1);

			// Append a message to the engine side with a newer mtime: candidate becomes "behind" and refreshes in place.
			const sessionFile = join(piDir, "proj", "2026-12-01_sess-1.jsonl");
			const extra = piLine({
				type: "message",
				timestamp: "2026-12-01T10:00:03.000Z",
				message: { role: "user", content: [{ type: "text", text: "follow up" }] },
			});
			await writeFile(sessionFile, `${await readFile(sessionFile, "utf8")}${extra}\n`, "utf8");
			const future = new Date(Date.now() + 60_000);
			await utimes(sessionFile, future, future);

			const behind = await imports.scan({ engine: "pi" });
			expect(behind.candidates[0]).toMatchObject({ status: "behind", importedId: applied.id });
			const refreshed = await imports.apply({ engine: "pi", externalIds: ["sess-1"] });
			expect(refreshed.applied[0]).toMatchObject({ id: applied.id, status: "behind", messages: 3 });
			expect((await conversations.get(applied.id)).messages).toHaveLength(3);
			expect(await conversations.listMeta()).toHaveLength(1);

			const view = await imports.listRuns();
			expect(view.runs.length).toBeGreaterThanOrEqual(3);
			expect(view.runs[0]?.applied[0]?.id).toBe(applied.id);
		} finally {
			workspaces.close();
		}
	});

	it("imports pasted neutral JSONL text and rejects unreadable text", async () => {
		const { workspaces, conversations, imports } = await setupFixture();
		try {
			const workspaceId = (await workspaces.list())[0]!.id;
			const text = [
				JSON.stringify({ role: "user", text: "first", timestamp: 1000 }),
				"{broken",
				JSON.stringify({ role: "assistant", text: "reply", timestamp: 2000 }),
			].join("\n");
			const result = await imports.importText({ text, workspaceId, title: "Pasted" });
			expect(result).toMatchObject({ title: "Pasted", workspaceId, messages: 2 });
			const detail = await conversations.get(result.id);
			expect(detail.importedFrom?.engine).toBe("neutral");
			expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

			await expect(imports.importText({ text: "not a transcript", workspaceId })).rejects.toThrow(/no readable messages/);
		} finally {
			workspaces.close();
		}
	});
});
