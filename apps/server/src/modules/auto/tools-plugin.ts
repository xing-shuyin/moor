import { textResult, type PluginDef } from "@app/engine";
import type { AutoHandover, AutoQuestionOption, AutoRole } from "@app/protocol";
import { normalizeHandover } from "./pure/charter.js";

/** Auto-mode-only tools (finish_iteration / raise_question / run_checks). Never registered outside auto sessions. */

export interface AutoQuestionDraft {
	question: string;
	options: AutoQuestionOption[];
	defaultOptionId?: string;
	blocking: boolean;
}

export interface AutoToolHandlers {
	finish?: (handover: AutoHandover) => string | Promise<string>;
	ask?: (draft: AutoQuestionDraft) => string | Promise<string>;
	runChecks?: () => string | Promise<string>;
	/** Draft role: validate + capture a complete charter submitted through the `submit_charter` tool. */
	submitCharter?: (charter: Record<string, unknown>) => string | Promise<string>;
}

export function parseQuestionDraft(raw: Record<string, unknown>): { ok: true; draft: AutoQuestionDraft } | { ok: false; error: string } {
	const question = typeof raw.question === "string" ? raw.question.trim() : "";
	if (!question) return { ok: false, error: "question must be a non-empty string" };
	if (question.length > 2000) return { ok: false, error: "question is too long (max 2000 chars)" };
	if (!Array.isArray(raw.options) || raw.options.length === 0) return { ok: false, error: "options must contain at least one option" };
	const options: AutoQuestionOption[] = [];
	const seen = new Set<string>();
	for (const item of raw.options) {
		if (typeof item !== "object" || item === null) return { ok: false, error: "each option must be an object {id,label,reversible,description?}" };
		const obj = item as Record<string, unknown>;
		const id = typeof obj.id === "string" ? obj.id.trim() : "";
		const label = typeof obj.label === "string" ? obj.label.trim() : "";
		if (!id || !label) return { ok: false, error: "each option needs non-empty id and label" };
		if (seen.has(id)) return { ok: false, error: `duplicate option id "${id}"` };
		seen.add(id);
		if (obj.reversible !== undefined && typeof obj.reversible !== "boolean") return { ok: false, error: "option.reversible must be boolean" };
		let checkChange: AutoQuestionOption["checkChange"];
		if (obj.checkChange !== undefined && obj.checkChange !== null) {
			if (typeof obj.checkChange !== "object" || Array.isArray(obj.checkChange)) {
				return { ok: false, error: `option "${id}": checkChange must be an object with at least {id, desc}` };
			}
			const change = obj.checkChange as Record<string, unknown>;
			if (typeof change.id !== "string" || !change.id.trim() || typeof change.desc !== "string" || !change.desc.trim()) {
				return { ok: false, error: `option "${id}": checkChange requires non-empty id and desc` };
			}
			checkChange = obj.checkChange as AutoQuestionOption["checkChange"];
		}
		options.push({
			id,
			label,
			reversible: obj.reversible === true,
			...(typeof obj.description === "string" && obj.description.trim() ? { description: obj.description.trim().slice(0, 600) } : {}),
			...(checkChange ? { checkChange } : {}),
		});
		if (options.length > 6) return { ok: false, error: "at most 6 options are allowed" };
	}
	const rawDefault = typeof raw.defaultOptionId === "string" && raw.defaultOptionId.trim() ? raw.defaultOptionId.trim() : undefined;
	// Omitting `blocking` is non-blocking when a defaultOptionId is given (continue with the reversible default),
	// and blocking otherwise. Explicit `blocking` always wins.
	const blocking = typeof raw.blocking === "boolean" ? raw.blocking : rawDefault === undefined;
	const defaultOptionId = rawDefault;
	if (defaultOptionId !== undefined) {
		const target = options.find((o) => o.id === defaultOptionId);
		if (!target) return { ok: false, error: `defaultOptionId "${defaultOptionId}" does not match any option id` };
		if (!target.reversible) {
			return { ok: false, error: `defaultOptionId "${defaultOptionId}" must reference an option with reversible: true (defaults must be reversible)` };
		}
		if (target.checkChange) {
			return { ok: false, error: `defaultOptionId "${defaultOptionId}" cannot reference an option with checkChange (charter changes require explicit human approval)` };
		}
	}
	if (!blocking && defaultOptionId === undefined) {
		return { ok: false, error: "a non-blocking question requires defaultOptionId pointing at a reversible option" };
	}
	if (!blocking && options.some((o) => o.checkChange)) {
		return { ok: false, error: "checkChange options require blocking: true (charter changes require explicit human approval)" };
	}
	return { ok: true, draft: { question, options, blocking, ...(defaultOptionId ? { defaultOptionId } : {}) } };
}

export function createAutoToolsPlugin(role: AutoRole, handlers: AutoToolHandlers): PluginDef {
	return {
		id: "auto-tools",
		description: "Auto-mode-only tools (finish_iteration / raise_question / run_checks)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");

			if (role === "draft" && handlers.submitCharter) {
				ctx.effect(
					tools.register({
						name: "submit_charter",
						capabilities: [],
						namespace: "auto",
						defaultExposure: "model-only",
						description:
							"Submit the complete AutoCharter JSON object to the host. The host validates it immediately (schema + acceptance + consistency compiler: frozen-path conflicts, ratchet exams, check policies) and returns concrete errors you can fix in the same session; when accepted, the charter is recorded and you should end your turn.",
						promptGuideline:
							"Prefer calling submit_charter with the complete charter object instead of printing a large JSON blob as text; if validation fails, fix the listed errors and call submit_charter again. Only fall back to outputting the final JSON object as text if the tool is unavailable.",
						parameters: {
							type: "object",
							properties: {
								charter: {
									type: "object",
									additionalProperties: true,
									description:
										"Complete AutoCharter JSON object: version/goal/constraints/checks/milestones/done plus optional requirements/acceptanceFiles/verificationInputs/productionRoots/budget/models.",
								},
							},
							required: ["charter"],
							additionalProperties: false,
						},
						async execute(args) {
							const raw = (args as Record<string, unknown>).charter;
							if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
								return textResult("submit_charter rejected: charter must be a JSON object", true);
							}
							const ack = await handlers.submitCharter!(raw as Record<string, unknown>);
							return textResult(ack, false, { accepted: /记录|accepted|recorded/i.test(ack) && !/失败|rejected/i.test(ack) });
						},
					}),
				);
			}

			if (role === "executor" && handlers.finish) {
				ctx.effect(
					tools.register({
						name: "finish_iteration",
						capabilities: [],
						namespace: "auto",
						defaultExposure: "model-only",
						description:
							"Record the end-of-iteration handover (status, summary, decisions, next steps). Call this before ending every iteration: the host commits your work, runs the authoritative checkpoint checks and builds the next iteration's prompt from this handover.",
						promptGuideline:
							"Call `finish_iteration` once before ending your turn. status=`milestone_ready` means you believe the current milestone's checks all pass; `continue` means work remains; `blocked` means you need a human decision. Keep summary concrete (what changed, which files), list important decisions and next steps.",
						parameters: {
							type: "object",
							properties: {
								status: { type: "string", enum: ["continue", "milestone_ready", "blocked"] },
								summary: { type: "string", description: "What this iteration did (max 600 chars)." },
								decisions: { type: "array", items: { type: "string" }, description: "Important choices and why (max 8)." },
								nextSteps: { type: "array", items: { type: "string" }, description: "What the next iteration should do first (max 8)." },
								openQuestions: { type: "array", items: { type: "string" } },
							},
							required: ["status", "summary"],
							additionalProperties: false,
						},
						async execute(args) {
							const handover = normalizeHandover(args, "executor");
							if (!handover) {
								return textResult(
									"finish_iteration rejected: status must be continue|milestone_ready|blocked and summary must be a non-empty string.",
									true,
								);
							}
							const ack = await handlers.finish!(handover);
							return textResult(ack, false, { handover });
						},
					}),
				);
			}

			if (role === "executor" && handlers.ask) {
				ctx.effect(
					tools.register({
						name: "raise_question",
						capabilities: [],
						namespace: "auto",
						defaultExposure: "model-only",
						description:
							"Ask the human a decision question. Write `question` for a human (1-3 short lines): (1) 遇到什么问题/为什么卡住（1-2 句）；(2) 关键证据（1-3 条事实，不要贴大段日志或完整路径堆砌）；(3) 需要人决定什么。Option labels ≤ 18 字，细节和后果写进 description（界面会显示在按钮下方）。With blocking=false you MUST provide defaultOptionId pointing at an option with reversible=true: the run records the question and continues with that default; omitting blocking means non-blocking when defaultOptionId is given, blocking otherwise. If an option should change an existing charter check (e.g. a structurally unreachable check command), set option.checkChange to the complete replacement check object with the SAME id — the host validates it and applies it to the charter when the human selects that option. checkChange options require blocking:true and cannot be the defaultOptionId. Defaults must be reversible (no public API changes, no deleting tests, no dependency changes, nothing outside the constraints).",
						promptGuideline:
							"Prefer continuing on a reversible default (blocking:false + defaultOptionId) over pausing. Use blocking:true only when you genuinely cannot proceed safely or when you need a charter check change (provide checkChange on the option; do not only write 'update charter' in the label/description). First check 人工对问题的回答 and the current charter; never re-ask an already answered question. Keep the question short and put option trade-offs in option descriptions.",
						parameters: {
							type: "object",
							properties: {
								question: { type: "string" },
								options: {
									type: "array",
									items: {
										type: "object",
										properties: {
											id: { type: "string" },
											label: { type: "string" },
											description: { type: "string" },
											reversible: { type: "boolean" },
											checkChange: {
												type: "object",
												properties: {
													id: { type: "string" },
													desc: { type: "string" },
													kind: { type: "string", enum: ["acceptance", "regression", "structural", "metric"] },
													baselinePolicy: { type: "string", enum: ["red-to-green", "keep-green", "informational"] },
													mutationPolicy: { type: "string", enum: ["required", "optional", "skip"] },
													freeze: { type: "string", enum: ["immutable", "review-on-change", "mutable"] },
													cmd: { type: "string" },
													reporter: { type: "string", enum: ["json", "assertions"] },
													minTests: { type: "number" },
													minAsserts: { type: "number" },
													successMarker: { type: "string" },
													timeoutMs: { type: "number" },
													negative: { type: "boolean" },
													checkFiles: { type: "array", items: { type: "string" } },
													metric: {
														type: "object",
														properties: {
															type: { type: "string", enum: ["file-lines", "glob-lines"] },
															path: { type: "string" },
															op: { type: "string", enum: ["le", "lt", "ge", "gt", "eq"] },
															value: { type: "number" },
														},
														required: ["type", "path", "op", "value"],
														additionalProperties: false,
													},
													expect: {
														type: "object",
														properties: {
															file: { type: "string" },
															contains: { type: "string" },
															notContains: { type: "string" },
															jsonPath: { type: "array", items: { type: "string" } },
														},
														required: ["file"],
														additionalProperties: false,
													},
												},
												required: ["id", "desc"],
												additionalProperties: false,
											},
										},
										required: ["id", "label", "reversible"],
										additionalProperties: false,
									},
								},
								defaultOptionId: { type: "string" },
								blocking: { type: "boolean", description: "Omit to default to non-blocking when defaultOptionId is given, blocking otherwise." },
							},
							required: ["question", "options"],
							additionalProperties: false,
						},
						async execute(args) {
							const parsed = parseQuestionDraft(args);
							if (!parsed.ok) return textResult(`raise_question rejected: ${parsed.error}`, true);
							const ack = await handlers.ask!(parsed.draft);
							return textResult(ack, false, { question: parsed.draft });
						},
					}),
				);
			}

			if ((role === "executor" || role === "auditor") && handlers.runChecks) {
				ctx.effect(
					tools.register({
						name: "run_checks",
						capabilities: [],
						namespace: "auto",
						defaultExposure: "model-only",
						description:
							"Run the charter's acceptance checks through the host check runner (same runner and rules the host uses) and return their structured results. Read-only with respect to the workspace; only checks defined in the charter can be run.",
						promptGuideline: "Use `run_checks` to see the authoritative pass/fail state of the current milestone's checks without running them yourself.",
						parameters: { type: "object", properties: {}, additionalProperties: false },
						async execute() {
							const text = await handlers.runChecks!();
							return textResult(text);
						},
					}),
				);
			}
		},
	};
}
