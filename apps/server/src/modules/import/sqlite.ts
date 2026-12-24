import type { DatabaseSync } from "node:sqlite";
import { pathKind } from "./jsonl.js";

/**
 * Open an external engine's SQLite store read-only.
 *
 * 1. `node:sqlite` may be unavailable in some runtimes: dynamic import + null fallback so
 *    "engine not scannable" degrades to unavailable instead of crashing the server.
 * 2. The engine process may hold a WAL write lock: unreadable means "no candidates"; never write the other DB.
 */
async function openReadonly(file: string): Promise<DatabaseSync | null> {
	if (pathKind(file) !== "file") return null;
	try {
		const module = await import("node:sqlite");
		return new module.DatabaseSync(file, { readOnly: true });
	} catch {
		return null;
	}
}

export type SqlRow = Record<string, unknown>;

export async function queryReadonly(
	file: string,
	sql: string,
	params: readonly (string | number)[] = [],
): Promise<SqlRow[] | null> {
	const db = await openReadonly(file);
	if (!db) return null;
	try {
		const statement = db.prepare(sql);
		const rows = statement.all(...params) as SqlRow[];
		return Array.isArray(rows) ? rows : [];
	} catch {
		return null;
	} finally {
		try {
			db.close();
		} catch {}
	}
}

export function sqlString(row: SqlRow, key: string): string {
	const value = row[key];
	return typeof value === "string" ? value : "";
}

export function sqlNumber(row: SqlRow, key: string): number {
	const value = row[key];
	return typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0;
}
