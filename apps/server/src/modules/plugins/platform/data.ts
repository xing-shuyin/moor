import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../infra/db/database.js";
import type { DataQuery } from "@app/plugin-sdk";

/**
 * SQLite 文档集合 + 条件查询 + 迁移（权限 `data`）：
 * 复用宿主 SQLite（WAL、事务），按 `plugin_id` 强隔离，无需插件自建数据库连接。
 */
export class DocumentDataService {
	constructor(private readonly db: AppDatabase) {}

	put(pluginId: string, collection: string, doc: Record<string, unknown> & { id?: string }): Record<string, unknown> & { id: string } {
		this.validateCollection(collection);
		if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Document must be a plain object");
		const id = doc.id ? String(doc.id) : `doc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
		if (id.length > 200) throw new Error("Document id too long");
		const now = Date.now();
		const value = { ...doc, id };
		this.db.prepare(
			`INSERT INTO omni_docs(plugin_id, collection, id, data_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(plugin_id, collection, id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at`,
		).run(pluginId, collection, id, JSON.stringify(value), now, now);
		return value;
	}

	get<T = Record<string, unknown>>(pluginId: string, collection: string, id: string): T | undefined {
		this.validateCollection(collection);
		const row = this.db.prepare("SELECT data_json FROM omni_docs WHERE plugin_id=? AND collection=? AND id=?").get(pluginId, collection, id) as { data_json?: string } | undefined;
		return row?.data_json ? (JSON.parse(row.data_json) as T) : undefined;
	}

	delete(pluginId: string, collection: string, id: string): boolean {
		this.validateCollection(collection);
		const res = this.db.prepare("DELETE FROM omni_docs WHERE plugin_id=? AND collection=? AND id=?").run(pluginId, collection, id);
		return Number(res.changes) > 0;
	}

	query<T = Record<string, unknown>>(pluginId: string, collection: string, query: DataQuery = {}): T[] {
		this.validateCollection(collection);
		// 由于查询规模在插件级（通常数百~数万），全量读入内存做条件过滤可支持任意嵌套字段与正则表达式条件，稳定且零 SQL 注入面
		const rows = this.db.prepare("SELECT data_json FROM omni_docs WHERE plugin_id=? AND collection=? ORDER BY updated_at DESC LIMIT 20000").all(pluginId, collection) as Array<{ data_json: string }>;
		let docs = rows.map((r) => JSON.parse(r.data_json) as Record<string, unknown>);
		const clauses = normalizeWhere(query.where);
		if (clauses.length > 0) docs = docs.filter((doc) => clauses.every((c) => matchClause(doc, c.field, c.op, c.value)));
		if (query.orderBy) {
			const field = query.orderBy;
			const dir = query.order === "asc" ? 1 : -1;
			docs.sort((a, b) => {
				const va = a[field] as number | string | undefined;
				const vb = b[field] as number | string | undefined;
				if (va === vb) return 0;
				if (va === undefined || va === null) return 1;
				if (vb === undefined || vb === null) return -1;
				return va > vb ? dir : -dir;
			});
		}
		const offset = Math.max(0, query.offset ?? 0);
		const limit = Math.max(1, Math.min(query.limit ?? 1000, 20000));
		return docs.slice(offset, offset + limit) as T[];
	}

	count(pluginId: string, collection: string, where?: DataQuery["where"]): number {
		return this.query(pluginId, collection, { where, limit: 20000 }).length;
	}

	clear(pluginId: string, collection: string): void {
		this.validateCollection(collection);
		this.db.prepare("DELETE FROM omni_docs WHERE plugin_id=? AND collection=?").run(pluginId, collection);
	}

	export(pluginId: string): Record<string, Array<Record<string, unknown>>> {
		const rows = this.db.prepare("SELECT collection, data_json FROM omni_docs WHERE plugin_id=? ORDER BY collection, created_at").all(pluginId) as Array<{ collection: string; data_json: string }>;
		const out: Record<string, Array<Record<string, unknown>>> = {};
		for (const r of rows) {
			(out[r.collection] ??= []).push(JSON.parse(r.data_json));
		}
		return out;
	}

	import(pluginId: string, data: Record<string, Array<Record<string, unknown>>>): number {
		let n = 0;
		this.db.transaction(() => {
			for (const [coll, docs] of Object.entries(data)) {
				this.validateCollection(coll);
				if (!Array.isArray(docs)) continue;
				for (const doc of docs) { this.put(pluginId, coll, doc); n++; }
			}
		});
		return n;
	}

	async migrate(pluginId: string, toVersion: number, migrate: (fromVersion: number) => Promise<void> | void): Promise<void> {
		if (!Number.isInteger(toVersion) || toVersion < 0 || toVersion > 100000) throw new Error("Invalid schema version");
		const row = this.db.prepare("SELECT version FROM omni_data_meta WHERE plugin_id=?").get(pluginId) as { version?: number } | undefined;
		const from = Number(row?.version ?? 0);
		if (from > toVersion) throw new Error(`Cannot migrate plugin data backwards from ${from} to ${toVersion}`);
		if (from === toVersion) return;
		await migrate(from);
		this.db.prepare("INSERT INTO omni_data_meta(plugin_id, version) VALUES (?, ?) ON CONFLICT(plugin_id) DO UPDATE SET version=excluded.version").run(pluginId, toVersion);
	}

	private validateCollection(name: string): void {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name)) throw new Error(`Invalid collection name: ${name}`);
	}
}

type Clause = { field: string; op: string; value: unknown };

function normalizeWhere(where: DataQuery["where"]): Clause[] {
	if (!where) return [];
	if (Array.isArray(where)) return where.map((w) => ({ field: w.field, op: w.op, value: w.value }));
	const out: Clause[] = [];
	for (const [field, val] of Object.entries(where)) out.push({ field, op: "eq", value: val });
	return out;
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
	return path.split(".").reduce<unknown>((acc, k) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[k] : undefined), obj);
}

function matchClause(doc: Record<string, unknown>, field: string, op: string, value: unknown): boolean {
	const v = getPath(doc, field);
	switch (op) {
		case "eq": return v === value;
		case "ne": return v !== value;
		case "gt": return typeof v === "number" && typeof value === "number" && v > value;
		case "gte": return typeof v === "number" && typeof value === "number" && v >= value;
		case "lt": return typeof v === "number" && typeof value === "number" && v < value;
		case "lte": return typeof v === "number" && typeof value === "number" && v <= value;
		case "in": return Array.isArray(value) && value.includes(v);
		case "contains": return typeof v === "string" && typeof value === "string" ? v.toLowerCase().includes(value.toLowerCase()) : Array.isArray(v) && v.includes(value);
		default: return false;
	}
}
