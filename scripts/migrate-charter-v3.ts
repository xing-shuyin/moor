/**
 * Migrate stored auto charters from v1 JSON to the v3 split format (contract / plan / verification).
 *
 * Usage:
 *   npx tsx scripts/migrate-charter-v3.ts [path/to/app.db] [--apply]
 *
 * Default is a read-only dry run. `--apply` rewrites auto_runs.charter_json for charters that pass the
 * current validator; charters blocked by the consistency compiler are left untouched and reported.
 * The server reads both v1 and v3 charters, so migration is optional and idempotent.
 */
import { DatabaseSync } from "node:sqlite";
import { validateAutoCharter } from "../apps/server/src/modules/auto/pure/layers.js";
import { toCharterV3 } from "../apps/server/src/modules/auto/pure/charter-v3.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dbPath = args.find((a) => !a.startsWith("--")) ?? "data/app.db";
const db = new DatabaseSync(dbPath, { readOnly: !apply });
const runs = db.prepare("SELECT id, charter_json FROM auto_runs ORDER BY created_at ASC").all() as Array<{ id: string; charter_json: string | null }>;

let migrated = 0;
let alreadyV3 = 0;
let skippedInvalid = 0;
let noCharter = 0;
const update = apply ? db.prepare("UPDATE auto_runs SET charter_json = ? WHERE id = ?") : null;

for (const run of runs) {
	if (!run.charter_json) {
		noCharter++;
		console.log(`${run.id}\tno-charter`);
		continue;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(run.charter_json);
	} catch {
		skippedInvalid++;
		console.log(`${run.id}\tskip-invalid-json`);
		continue;
	}
	if (raw && typeof raw === "object" && (raw as { version?: unknown }).version === 3) {
		alreadyV3++;
		console.log(`${run.id}\talready-v3`);
		continue;
	}
	const validation = validateAutoCharter(raw);
	if (!validation.ok) {
		skippedInvalid++;
		console.log(`${run.id}\tskip-blocked\t${validation.errors.slice(0, 2).join(" | ").slice(0, 300)}`);
		continue;
	}
	const v3 = toCharterV3(validation.charter);
	if (update) update.run(JSON.stringify(v3), run.id);
	migrated++;
	console.log(`${run.id}\t${apply ? "migrated" : "would-migrate"}\tchecks=${v3.verification.checks.length} milestones=${v3.plan.milestones.length}`);
}

console.log(`\nSUMMARY mode=${apply ? "apply" : "dry-run"} total=${runs.length} migrated=${migrated} alreadyV3=${alreadyV3} skippedInvalid=${skippedInvalid} noCharter=${noCharter}`);
db.close();
