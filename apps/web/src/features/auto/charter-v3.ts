/** Client-side v1 ↔ v3 charter view conversion for the charter editor (server validates both formats). */

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function toCharterV3View(charter: Json): Json {
	const milestones = Array.isArray(charter.milestones) ? (charter.milestones as Json[]) : [];
	const askMilestones = milestones.filter((m) => (m.review ?? "auto") === "ask").map((m) => String(m.id ?? ""));
	return {
		version: 3,
		contract: {
			goal: charter.goal ?? "",
			constraints: Array.isArray(charter.constraints) ? charter.constraints : [],
			budget: isRecord(charter.budget) ? charter.budget : {},
			reviewPolicy: { default: askMilestones.length > 0 ? "ask" : "auto", askMilestones },
		},
		plan: {
			milestones: milestones.map((m) => ({
				id: m.id ?? "",
				title: m.title ?? "",
				brief: m.brief ?? "",
				mode: m.mode === "readonly" ? "readonly" : "write",
				writePaths: Array.isArray(m.writePaths) ? m.writePaths : [],
				review: m.review === "ask" ? "ask" : "auto",
				checks: Array.isArray(m.checks) ? m.checks : [],
				acceptance: Array.isArray(m.acceptance) ? m.acceptance : [],
			})),
		},
		verification: {
			requirements: Array.isArray(charter.requirements) ? charter.requirements : [],
			checks: Array.isArray(charter.checks) ? charter.checks : [],
			done: Array.isArray(charter.done) ? charter.done : [],
			acceptanceFiles: Array.isArray(charter.acceptanceFiles) ? charter.acceptanceFiles : [],
			verificationInputs: Array.isArray(charter.verificationInputs) ? charter.verificationInputs : [],
			productionRoots: Array.isArray(charter.productionRoots) ? charter.productionRoots : [],
		},
		...(charter.pipeline ? { pipeline: charter.pipeline } : {}),
		...(charter.models ? { models: charter.models } : {}),
	};
}

export function fromCharterV3View(v3: Json): Json {
	const contract = isRecord(v3.contract) ? v3.contract : {};
	const plan = isRecord(v3.plan) ? v3.plan : {};
	const verification = isRecord(v3.verification) ? v3.verification : {};
	const milestones = Array.isArray(plan.milestones) ? (plan.milestones as Json[]) : [];
	return {
		version: 1,
		goal: contract.goal ?? "",
		constraints: Array.isArray(contract.constraints) ? contract.constraints : [],
		budget: isRecord(contract.budget) ? contract.budget : undefined,
		checks: Array.isArray(verification.checks) ? verification.checks : [],
		milestones: milestones.map((m) => ({
			id: m.id ?? "",
			title: m.title ?? "",
			brief: m.brief ?? "",
			checks: Array.isArray(m.checks) ? m.checks : [],
			review: m.review === "ask" ? "ask" : "auto",
			...(m.mode === "readonly" ? { mode: "readonly" } : {}),
			...(Array.isArray(m.writePaths) && m.writePaths.length > 0 ? { writePaths: m.writePaths } : {}),
			...(Array.isArray(m.acceptance) && m.acceptance.length > 0 ? { acceptance: m.acceptance } : {}),
		})),
		done: Array.isArray(verification.done) ? verification.done : [],
		...(Array.isArray(verification.requirements) && verification.requirements.length > 0 ? { requirements: verification.requirements } : {}),
		...(Array.isArray(verification.acceptanceFiles) && verification.acceptanceFiles.length > 0 ? { acceptanceFiles: verification.acceptanceFiles } : {}),
		...(Array.isArray(verification.verificationInputs) && verification.verificationInputs.length > 0 ? { verificationInputs: verification.verificationInputs } : {}),
		...(Array.isArray(verification.productionRoots) && verification.productionRoots.length > 0 ? { productionRoots: verification.productionRoots } : {}),
		...(v3.pipeline ? { pipeline: v3.pipeline } : {}),
		...(v3.models ? { models: v3.models } : {}),
	};
}
