import type {
	AutoCharter,
	AutoCharterV3,
	AutoCharterV3Contract,
	AutoCharterV3PlanMilestone,
	AutoCharterV3Verification,
} from "@app/protocol";

/**
 * Charter v3 normalized view: explicit separation of concerns that used to be conflated in one
 * v1 object. Storage accepts/returns both v1 and v3 (v3 is converted losslessly for validation),
 * and the API exposes `AutoRunDetail.charterV3`.
 */

export type { AutoCharterV3, AutoCharterV3Contract, AutoCharterV3PlanMilestone, AutoCharterV3Verification };

export function toCharterV3(charter: AutoCharter): AutoCharterV3 {
	const askMilestones = charter.milestones.filter((m) => (m.review ?? "auto") === "ask").map((m) => m.id);
	return {
		version: 3,
		contract: {
			goal: charter.goal,
			constraints: [...charter.constraints],
			budget: { ...charter.budget },
			reviewPolicy: { default: askMilestones.length > 0 ? "ask" : "auto", askMilestones },
		},
		plan: {
			milestones: charter.milestones.map((m) => ({
				id: m.id,
				title: m.title,
				brief: m.brief,
				mode: m.mode === "readonly" ? "readonly" : "write",
				writePaths: [...(m.writePaths ?? [])],
				review: m.review === "ask" ? "ask" : "auto",
				checks: [...m.checks],
				acceptance: (m.acceptance ?? []).map((a) => ({ ...a, checks: [...a.checks], requirementRefs: [...a.requirementRefs] })),
			})),
		},
		verification: {
			requirements: (charter.requirements ?? []).map((r) => ({ ...r })),
			checks: charter.checks.map((c) => ({
				...c,
				...(c.checkFiles ? { checkFiles: [...c.checkFiles] } : {}),
				...(c.metric ? { metric: { ...c.metric } } : {}),
				...(c.expect ? { expect: { ...c.expect } } : {}),
			})),
			done: [...charter.done],
			acceptanceFiles: (charter.acceptanceFiles ?? []).map((f) => ({ ...f })),
			verificationInputs: [...(charter.verificationInputs ?? [])],
			productionRoots: [...(charter.productionRoots ?? [])],
		},
		...(charter.pipeline ? { pipeline: charter.pipeline } : {}),
		...(charter.models ? { models: charter.models } : {}),
	};
}

export function fromCharterV3(v3: AutoCharterV3): AutoCharter {
	const milestones = v3.plan.milestones.map((m) => ({
		id: m.id,
		title: m.title,
		brief: m.brief,
		checks: [...m.checks],
		review: m.review,
		...(m.mode === "readonly" ? { mode: "readonly" as const } : {}),
		...(m.writePaths.length > 0 ? { writePaths: [...m.writePaths] } : {}),
		...(m.acceptance.length > 0
			? { acceptance: m.acceptance.map((a) => ({ ...a, checks: [...a.checks], requirementRefs: [...a.requirementRefs] })) }
			: {}),
	}));
	return {
		version: 1,
		goal: v3.contract.goal,
		constraints: [...v3.contract.constraints],
		checks: v3.verification.checks.map((c) => ({ ...c })),
		milestones,
		done: [...v3.verification.done],
		budget: { ...v3.contract.budget },
		...(v3.models ? { models: v3.models } : {}),
		...(v3.pipeline ? { pipeline: v3.pipeline } : {}),
		...(v3.verification.requirements.length > 0 ? { requirements: v3.verification.requirements.map((r) => ({ ...r })) } : {}),
		...(v3.verification.acceptanceFiles.length > 0 ? { acceptanceFiles: v3.verification.acceptanceFiles.map((f) => ({ ...f })) } : {}),
		...(v3.verification.verificationInputs.length > 0 ? { verificationInputs: [...v3.verification.verificationInputs] } : {}),
		...(v3.verification.productionRoots.length > 0 ? { productionRoots: [...v3.verification.productionRoots] } : {}),
	};
}

/** Structural check for a charter v3 object (used by validators and stored-charter readers). */
export function isCharterV3(value: unknown): value is AutoCharterV3 {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const obj = value as Record<string, unknown>;
	if (obj.version !== 3) return false;
	const contract = obj.contract;
	const plan = obj.plan;
	const verification = obj.verification;
	return Boolean(
		contract &&
			typeof contract === "object" &&
			!Array.isArray(contract) &&
			typeof (contract as Record<string, unknown>).goal === "string" &&
			plan &&
			typeof plan === "object" &&
			Array.isArray((plan as Record<string, unknown>).milestones) &&
			verification &&
			typeof verification === "object" &&
			Array.isArray((verification as Record<string, unknown>).checks),
	);
}
