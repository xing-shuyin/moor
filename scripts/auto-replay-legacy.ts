/**
 * Read-only replay of stored auto charters against the current validator / consistency compiler /
 * execution plan / preflight classifier.
 *
 * Usage: npx tsx scripts/auto-replay-legacy.ts [path/to/app.db]
 * Never writes to the database or any workspace.
 */
import { DatabaseSync } from "node:sqlite";
import { validateAutoCharter } from "../apps/server/src/modules/auto/pure/layers.js";
import { compileExecutionPlan } from "../apps/server/src/modules/auto/pure/execution-plan.js";
import { classifyPreflight } from "../apps/server/src/modules/auto/pure/preflight.js";
import { lintCharterConsistency } from "../apps/server/src/modules/auto/pure/consistency.js";
import type { AutoCheckResult } from "@app/protocol";

const dbPath = process.argv[2] ?? "data/app.db";
const db = new DatabaseSync(dbPath, { readOnly: true });
const runs = db.prepare("SELECT id, goal, status, charter_json, baseline_json FROM auto_runs ORDER BY created_at ASC").all() as Array<{
	id: string;
	goal: string;
	status: string;
	charter_json: string | null;
	baseline_json: string | null;
}>;

let legacyCount = 0;
let validNow = 0;
let blockedNow = 0;
let preflightBlocked = 0;

for (const run of runs) {
	if (!run.charter_json) {
		console.log(`${run.id}\t${run.status}\tno-charter`);
		continue;
	}
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(run.charter_json) as Record<string, unknown>;
	} catch {
		console.log(`${run.id}\t${run.status}\tinvalid-json`);
		continue;
	}
	const legacy = raw.requirements === undefined && !(raw.milestones as Array<Record<string, unknown>> | undefined)?.some((m) => m.acceptance !== undefined);
	const validation = validateAutoCharter(raw);
	if (!validation.ok) {
		blockedNow++;
		console.log(`${run.id}\t${run.status}\tlegacy=${legacy}\tBLOCKED\t${validation.errors.slice(0, 3).join(" | ").slice(0, 500)}`);
		continue;
	}
	validNow++;
	const charter = validation.charter;
	const legacyNormalized = charter.requirements === undefined && !charter.milestones.some((m) => m.acceptance !== undefined);
	if (legacyNormalized) legacyCount++;
	const consistency = lintCharterConsistency(charter);
	const plan = compileExecutionPlan(charter);
	let baseline: AutoCheckResult[] = [];
	try {
		baseline = run.baseline_json ? (JSON.parse(run.baseline_json) as AutoCheckResult[]) : [];
	} catch {}
	const preflight = classifyPreflight(charter, baseline);
	if (!preflight.ok) preflightBlocked++;
	console.log(
		[
			run.id,
			run.status,
			`legacy=${legacyNormalized}`,
			"OK",
			`plan=${plan.planHash}`,
			`done=${plan.doneChecks.join(",")}`,
			`cleanRoom=${plan.cleanRoomChecks.join(",")}`,
			`review=${plan.reviewRequired}/${plan.finalReviewRequired}`,
			`consistencyWarnings=${consistency.warnings.length}`,
			`preflight=${preflight.ok ? "pass" : "blocked:" + preflight.blocking.map((i) => `${i.checkId}:${i.category}`).join(",")}`,
		].join("\t"),
	);
}

console.log(`\nSUMMARY runs=${runs.length} legacy=${legacyCount} validNow=${validNow} blockedNow=${blockedNow} preflightBlocked=${preflightBlocked}`);
db.close();
