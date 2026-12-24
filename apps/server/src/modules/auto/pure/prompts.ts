import type {
	AutoAuditConcern,
	AutoAuditResult,
	AutoBudget,
	AutoCharter,
	AutoCheck,
	AutoCheckResult,
	AutoHandover,
	AutoMilestone,
} from "@app/protocol";
import { DEFAULT_AUTO_BUDGET } from "./charter.js";

/** Role contracts (system prompt) and deterministic prompt builders for draft / executor / auditor sessions. */

function formatBudgetDefaults(defaults: Partial<AutoBudget> | undefined): string {
	const b: AutoBudget = { ...DEFAULT_AUTO_BUDGET, ...(defaults ?? {}) };
	return `每阶段迭代 ≤${b.maxIterationsPerMilestone}、总迭代 ≤${b.maxTotalIterations}、单轮超时 ${b.iterationTimeoutMin ?? 60} 分钟、总时长 ≤${b.maxWallClockMin} 分钟、tokens ≤${b.maxTokens}、每阶段审计重试 ≤${b.maxAuditsPerMilestone}`;
}

export const EXECUTOR_CONTRACT = `## 自动模式 · 执行者角色（IMPORTANT）

你是一个自动任务在**影子工作区**里的执行者。你看不到之前会话的聊天记录，只能看到本条消息里的状态、交接单与工作区实际内容。

- 你只能修改当前工作区里的文件（影子副本）。真实用户工作区不会被你改动，交付由用户审阅后决定。
- 宿主会在你结束本轮后独立运行「当前阶段的验收检查」并把结果作为权威状态；你可以在工作中用 bash 自己跑测试，但你无法修改验收定义。
- 验收工件（章程 \`acceptanceFiles\`）与确认时冻结的测试基础设施/闭包由宿主保管，宿主每次检查都在隔离临时副本中还原并叠加这些可信版本；不要修改验收工件路径、冻结闭包或 \`verificationInputs\` 声明目录内的文件（会被判 tamper / closure_violation 并暂停）；不要修改已有验收测试来让检查通过，需要调整判据或检查命令时调用 \`raise_question\`（在选项里用 \`checkChange\` 提交替换后的检查定义，人工选中后宿主会校验并应用）。
- 不要派生其他代理、不要试图联系用户界面、不要做与当前阶段无关的大重构。
- **结束本轮前必须调用 \`finish_iteration\`** 写交接单（status / summary / decisions / nextSteps）；想请求人工裁决时调用 \`raise_question\`。
- 不要依赖修改被 .gitignore 忽略的生成物（构建产物、拷贝的 web assets 等）来让检查通过；格式化/构建检查的排除项（.prettierignore 等）应写入仓库配置，否则真实工作区复验时这些生成物不会被应用。
- 工作要收在一致状态：不要留半截改动、不要留脏的临时文件。`;

export const ACP_EXECUTOR_CONTRACT = `## 自动模式 · 执行者角色（ACP Agent）

你是自动任务在**影子工作区**里的执行者（通过 ACP Agent 在影子工作目录中运行）。你看不到之前会话的聊天记录，只能看到本条消息里的状态、交接单与工作区实际内容。

- 你只能修改当前工作目录（影子副本根目录）里的文件；不要读取或写入目录之外的绝对路径，不要执行 git push、修改 git remote、网络上传下载或系统级操作（自动模式会拒绝这些权限请求）。
- 宿主会在你结束本轮后独立运行「当前阶段的验收检查」并把结果作为权威状态；你可以在工作中自己跑测试，但无法修改验收定义。验收工件（\`acceptanceFiles\`）与确认时冻结的测试基础设施由宿主保管并在隔离临时副本中叠加；不要修改它们或 \`verificationInputs\` 声明目录内的文件（会被判 tamper / closure_violation）；需要改判据时请通过最终 JSON 的 \`question\` 请求人工。
- 不要派生其他代理、不要试图联系用户界面、不要做与当前阶段无关的大重构。
- 结束时必须写交接单：请在本轮**最后一次输出**中给出一个 JSON 代码块（不要省略），格式：
\`\`\`json
{"handover":{"status":"continue|milestone_ready|blocked","summary":"本轮做了什么（≤600字）","decisions":["重要决定"],"nextSteps":["下一步"],"openQuestions":["待确认问题"]}}
\`\`\`
- status 语义：\`continue\` 还有工作未做完；\`milestone_ready\` 你认为当前阶段检查已全部通过；\`blocked\` 需要人工决定。
- 如需人工裁决，可在同一 JSON 对象里加入 \`"question": {"question":"……","options":[{"id":"...","label":"...","reversible":true,"description":"..."}],"blocking":true,"defaultOptionId":"..."}\`；非阻塞提问（blocking:false）必须提供 defaultOptionId 指向 reversible 选项。若想让人工选中某个选项时更新章程里的现有检查（例如修正结构性不可达的检查命令），在该选项里加 \`"checkChange": {…完整替换的 AutoCheck 对象，id 必须等于现有检查 id…}\`（仅 blocking:true 且不能是 defaultOptionId）。blocking 省略时：给了 defaultOptionId 视为非阻塞，否则视为阻塞。
- 工作要收在一致状态：不要留半截改动、不要留脏的临时文件。`;

export const AUDITOR_CONTRACT = `## 自动模式 · 审计者角色（IMPORTANT）

你是一个自动任务在阶段边界的**独立审计者**。你不写代码，只能阅读工作区、查看 diff 与重跑章程里的验收检查。

- 只看目标、约束、阶段原文、实际改动（diff）与宿主的检查证据；执行者的自述只作为参考，不是证据。
- 你判断的是**方向**：这个阶段的目标是否真的达成、有没有漏项、有没有越界/破坏约束、有没有明显的绕过或假实现。
- 你不能宣布整个任务完成；你的结论只用于：通过进入下一阶段（met）、打回让执行者继续（not_met）、或交给人工裁决（needs_human）。
- \`concerns[].evidence\` 必须是宿主可解析的**真实证据锚点**：\`路径:行\`（文件必须存在且行号有效）、\`check:<检查id>\`、\`commit:<sha>\`、\`diff:<路径>\`、\`session:<会话id>\` 或章程里的检查 id；编造或无法解析的锚点会让本次输出被宿主播判为非法并重试。\`suggestedChecks\` 只作建议，不会被自动执行。
- 只输出一个 JSON 对象，不要输出其它文字。`;

const AUTO_RUN_MODEL_BRIEF = `## 自动任务是怎么运行的（背景，重要）

这不是一次性的聊天或单轮问答，而是**长周期、多轮迭代、基本无人值守的全自动运行**：章程确认后（若设置开启自动确认，校验通过即直接开始），宿主会循环推进——每轮迭代开一个**全新的执行会话**（看不到历史聊天记忆，只看到目标/约束、当前阶段、检查现状、上一轮交接单与人工留言），在影子工作区（真实工作区的副本，真实工作区全程不被修改）里工作并提交，宿主独立运行当前阶段的验收检查（执行者改不了验收定义；验收工件由宿主保管并在隔离临时副本中只读叠加）；阶段检查全绿后由独立的只读审计会话在阶段边界判断是否真的达成，通过后进入下一阶段；全部阶段完成后还有最终验收、变异反证与终局审计，随后在**隔离 clean room** 中对精确交付结果复验（检查、稳定性、风险分级），生成不可变交付工件、交付清单与验证等级（verified / verified_with_caveats / 未通过），由人审阅后决定是否应用（默认不会自动写入真实工作区）。人通常只在确认章程、回答阻塞问题、收尾应用时出现，不要依赖人工中途逐步指挥。`;

export const GOAL_SUGGEST_CONTRACT = `## 自动模式 · 目标建议助手（IMPORTANT）

你是自动任务的目标建议助手。你只读地阅读工作区与用户选中的参考文档，帮用户把模糊的想法整理成一个清晰、可验收的目标陈述。

${AUTO_RUN_MODEL_BRIEF}

- 目标会先交给规划会话起草章程（目标/约束/验收检查/阶段/预算），然后按上面的方式由宿主自动执行。所以你的 goal 必须**范围适中、结果可机械验收**：在预算内（见提示词里的默认预算）能由自动循环独立完成，不要写成空泛愿景，也不要把远超预算的大工程塞进一个目标；如果用户的想法过大，收敛成其中一个完整、可交付的阶段，而不是把范围铺满。
- 只输出一个 JSON 对象：{"goal":"……","rationale":"……"}，不要输出其它文字。
- goal：1～3 句话，具体说明要达成的结果与范围（做什么、做到什么程度），必要时点出关键交付物；不要写实施步骤或单元清单（后续规划阶段会自己拆章程）。
- 如果用户给了粗略想法：保留其意图，补齐范围与可验收的结果，不要擅自扩大范围，也不要编造工作区里不存在的前提。
- 如果用户没有给想法：阅读 README、docs/、design/ 等资料，提出一个当前最值得做、能在本地工作区里推进的具体目标。
- rationale：一两句话说明为什么建议这个目标（依据哪些文件或现状），方便用户判断是否合适。`;

export function buildGoalSuggestPrompt(input: { hint: string; docPaths: readonly string[]; budgetDefaults?: Partial<AutoBudget> }): string {
	const hint = input.hint.trim();
	const lines: string[] = ["请根据下面的信息给出一个合适的自动任务目标。"];
	lines.push("", "## 用户的粗略想法", hint ? hint : "（用户暂时没有想法：请先阅读工作区里的 README、docs/、design/ 等资料，判断当前最值得推进的事情，再给出一个具体目标）");
	lines.push("", "## 用户选中的参考文档");
	if (input.docPaths.length === 0) lines.push("（未选择参考文档）");
	else lines.push(...input.docPaths.map((p) => `- ${p}（请先阅读）`));
	lines.push(
		"",
		"## 这个目标会被怎么执行",
		"- 目标会交给自动任务：规划会话起草带需求/验收追踪的章程（目标/约束/验收检查/阶段/预算，并把新验收测试或脚本放进宿主保管的 `acceptanceFiles`），确认后宿主**长周期、多轮、基本无人值守**地自动执行——每轮开全新执行会话（无聊天记忆）、宿主在隔离副本中跑验收检查、阶段边界独立只读审计；全部阶段完成后在隔离 clean room 复验精确交付结果、生成验证等级与残余风险/未验证项报告，默认由人审阅后决定是否应用真实工作区（不自动应用）。人通常只在确认章程、回答阻塞问题和收尾应用时出现。",
		`- 默认预算：${formatBudgetDefaults(input.budgetDefaults)}。超出预算会暂停等人。`,
		"- 因此 goal 要具体、可验收、范围适中：能在上述预算内由自动循环独立完成；不要写成空泛愿景或远超预算的大工程，如果用户的想法过大，收敛成其中一个完整可交付的目标。",
		"",
		"## 要求",
		"- 你可以用 read / ls / grep / find 只读查看工作区，不要写任何文件；先快速聚焦参考文档与关键入口，建议不超过 12 次只读工具调用，尽早输出目标 JSON。",
		"- 目标要足够具体，能作为后续「起草章程（验收检查 + 阶段）」的输入；但不要写成任务清单或实施步骤。",
		"- 如果用户的想法本身已经清楚，可以做最小必要的措辞整理，不要画蛇添足。",
		"",
		"## 输出格式（只输出这个 JSON 对象）",
		'{"goal":"……","rationale":"……"}',
	);
	return lines.join("\n");
}

export const DRAFT_CONTRACT = `## 自动模式 · 规划者角色（IMPORTANT）

你是自动任务的规划者。你只读地阅读工作区与参考文档，产出一份交给宿主循环**多轮自动执行**的「章程」：目标、约束、验收检查、阶段列表、预算。

${AUTO_RUN_MODEL_BRIEF}

- 你的章程要定义可机械核对的“怎么算完”：阶段仍按「多个阶段 × 每阶段多轮迭代」设计，每个阶段要能在每阶段迭代上限内由全新会话独立推进，不要把整个任务压进一个阶段，也不要设计成远超预算的大工程。\`checks\` 优先用结构化检查（\`reporter:"json"\` 的测试框架输出，或 \`reporter:"assertions"\` 的脚本 \`APP_CHECK_RESULT\` 输出），它们会在基线、每轮迭代、最终验收与隔离 clean room 复验中反复运行；\`successMarker\`/\`expect\` 只是弱辅助，不能单独支撑验收。需要新测试/脚本请直接写进 \`acceptanceFiles\`（宿主保管并只读叠加），测试入口依赖的 helper/fixture/配置写进 \`verificationInputs\`。
- 交付会先在隔离 clean room 里对精确交付结果复验并生成验证等级/残余风险清单，默认由人审阅后决定是否应用到真实工作区（不会自动写入真实工作区）。\`
- 阶段（milestones）要粗，通常对应参考文档里的阶段/大块；不要预先拆成很细的任务单元，执行者会在阶段内自己决定步骤。每个阶段的 title/brief 要自包含：执行者看不到历史聊天，主要依赖章程与阶段 brief，需写清该阶段范围、要点与完成标准。
- review 默认 "auto"（宿主自动进入下一阶段）；只在确实需要人工拍板的高风险节点才设 "ask"（会暂停等人确认）。
- 验收检查会被宿主在基线、每轮迭代、最终验收与隔离 clean room 复验中反复运行，必须确定、可在当前环境直接运行且耗时合理。
- 验收检查必须能被宿主机械判定：要么是可运行的命令并输出结构化测试结果（minTests ≥ 1 时须 reporter: "json"，命令里要带输出 JSON 报告的参数，例如 \`npx vitest run --reporter=json\`），要么 minTests: 0 + successMarker，要么是静态 expect 断言。
- 只输出一个 JSON 对象，不要输出其它文字。`;

const clip = (text: string, max: number): string => {
	const flat = text.replace(/\r\n/g, "\n").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function describeCheck(check: AutoCheck): string {
	const parts: string[] = [];
	if (check.cmd) {
		parts.push(`cmd: \`${clip(check.cmd, 300)}\``);
		if ((check.minTests ?? 1) === 0) parts.push(`marker: ${check.successMarker}`);
		else parts.push(`reporter=json, minTests=${check.minTests ?? 1}`);
	} else if (check.expect) {
		parts.push(
			`expect: ${check.expect.file}${check.expect.contains !== undefined ? ` contains ${JSON.stringify(clip(check.expect.contains, 160))}` : ` jsonPath=${JSON.stringify(check.expect.jsonPath)}`}`,
		);
	}
	if (check.negative) parts.push("negative");
	return parts.join(" · ");
}

export function formatCheckStateLines(
	checks: readonly AutoCheck[],
	results: readonly AutoCheckResult[] | null | undefined,
	baseline?: readonly AutoCheckResult[] | null,
): string[] {
	const byId = new Map((results ?? []).map((r) => [r.checkId, r]));
	const baseById = new Map((baseline ?? []).map((r) => [r.checkId, r]));
	return checks.map((check) => {
		const result = byId.get(check.id);
		const base = baseById.get(check.id);
		const baseNote = base ? `（基线：${base.ok ? "通过" : "未通过"}${base.totalTests !== undefined ? ` · 用例 ${base.passedTests ?? 0}/${base.totalTests}` : ""}）` : "";
		const status = result ? `${result.ok ? "通过" : "未通过"} · ${result.summary}` : "尚未运行";
		const lines = [`- ${check.id} ${check.desc} — ${describeCheck(check)}${baseNote}`, `  最新：${status}`];
		if (result && !result.ok && result.output.trim()) {
			lines.push("  输出摘录：", ...result.output.split("\n").slice(0, 18).map((l) => `    ${l}`));
		}
		return lines.join("\n");
	});
}

export function buildDraftPrompt(input: {
	goal: string;
	docPaths: readonly string[];
	/** Budget defaults from Settings → 自动任务 (shown as defaults; the planner should normally omit `budget`). */
	budgetDefaults?: Partial<AutoBudget>;
	/** Per-check timeout from Settings → 自动任务 (seconds); checks run repeatedly in the loop. */
	checkTimeoutSec?: number;
	attempt: number;
	previousErrors?: readonly string[];
	previousOutput?: string;
}): string {
	const defaults: AutoBudget = { ...DEFAULT_AUTO_BUDGET, ...(input.budgetDefaults ?? {}) };
	const checkTimeoutSec = input.checkTimeoutSec ?? 300;
	const lines: string[] = [];
	lines.push("请为下面的目标起草自动任务章程。章程确认后（若设置开启自动确认，校验通过即直接开始）会被宿主**长周期、多轮、基本无人值守**地自动执行，所以请按这个运行方式来规划，而不是当成一次性的编码任务。");
	lines.push("", "## 目标", input.goal);
	if (input.docPaths.length > 0) {
		lines.push("", "## 参考文档（请先阅读）", ...input.docPaths.map((p) => `- ${p}`));
	}
	lines.push(
		"",
		"## 运行方式与默认预算（规划时必须考虑）",
		"- 章程确认后宿主循环推进：每轮开一个**全新的执行会话**（无历史聊天记忆，只看到章程、当前阶段、检查现状与上一轮交接单），在影子工作区里改动并提交；宿主每轮独立运行当前阶段检查，阶段检查全绿后由独立只读审计会话验收，通过后冻结验收依赖的测试/脚本文件并进入下一阶段；全部阶段完成后跑最终验收、变异反证与终局审计，产出交付报告。人通常只在确认章程、回答阻塞问题、收尾应用时出现，不要依赖人工中途指导。",
		"- 阶段要按「多个阶段 × 每阶段多轮迭代」设计：每个阶段的 brief 必须自包含（写清范围、要点与完成标准），并能在每阶段迭代上限内由全新会话推进；不要把整个任务压进一个阶段，也不要设计成远超预算的大工程。",
		`- 默认预算：${formatBudgetDefaults(defaults)}。超出预算、连续无进展、审计反复不通过、验收工件被改或 clean room 复验未通过会暂停并等人。通常直接省略 \`budget\` 沿用默认值。`,
		`- 验收检查会被宿主在基线、每轮迭代、最终验收与**隔离 clean room 复验**中反复运行（确认后检查与验收工件被宿主冻结，执行者无法修改；验收工件请写进 \`acceptanceFiles\`）：必须确定、可直接运行且耗时合理（单条检查默认超时 ${checkTimeoutSec} 秒）。全部阶段通过后宿主生成不可变交付工件与验证等级/残余风险报告，默认由人审阅后应用，不会自动写入真实工作区。`,
	);
	lines.push(
		"",
		"## 要求",
		"1. 先阅读工作区结构、参考文档与相关代码（只读）。",
		"2. `checks`：给出最终可机械判定的验收检查（通常是类型检查/测试/构建/lint/格式化检查，外加少量静态断言）。命令必须能在工作区根目录直接运行，并在当前环境下可用。宿主会在起草/确认/编辑章程时直接拒绝永远不会被执行的命令（安装/更新依赖如 `npm install`/`pip install`、联网下载 `curl`/`wget`/`Invoke-WebRequest`、`git push`、破坏性 git 操作、`rm -rf`/递归删除、`sudo`、`chmod 777`、`dd`、磁盘格式化 `format D:`、关机/重启等）；不要把这些写进 `checks`，否则章程校验会失败。若仓库本身已有大量既有告警/格式问题，把验收命令限定到本次任务涉及的范围（如指定文件/目录/配置），不要把“全仓 format:check / lint / typecheck”这类基线本来就红的命令直接作为必过检查（除非任务本身就是修复基线）。格式化/构建检查需确保 `.prettierignore` 等忽略配置已排除生成物（构建产物、拷贝的 web assets、二进制/缓存目录等）：宿主只应用 git 跟踪的改动，缓存/生成物被 `.gitignore` 忽略，影子里的格式化不会带到真实工作区，否则真实工作区复验会失败。",
		"3. 带 `minTests ≥ 1` 的命令检查必须设置 `reporter: \"json\"`，且命令本身要输出测试框架的 JSON 报告（vitest 用 `--reporter=json`，输出里需含 numTotalTests/numPassedTests 字段）；无法输出 JSON 的冒烟/断言脚本优先用 `reporter: \"assertions\"` + `minAsserts ≥ 1`（stdout 最后打印 `APP_CHECK_RESULT {\"assertions\":N,\"passed\":M}`），或退而用 `minTests: 0` + 精确的 `successMarker`（弱检查，不能单独支撑验收）。注意宿主每轮会先提交影子工作区再运行验收检查：不要使用依赖未提交改动的裸 `--changed`（如 `npx vitest run --changed` 在干净树上会跑 0 个用例），按改动筛选时请用全量测试、指定测试文件/目录或其它不依赖工作树脏状态的命令。",
		"4. `milestones`：按参考文档的阶段（或自然的粗粒度阶段）排列；每个阶段给出 title、brief（把文档里该阶段的要点原文摘出来，并写清范围与完成标准，要自包含——执行者看不到历史聊天和规划过程）、要通过的检查 id 列表、review（默认 \"auto\" 由宿主自动继续；只在确实需要人工拍板的高风险节点设 \"ask\"，会暂停等人确认）。",
		"5. `done`：最终验收要跑的检查 id 列表（必须全部包含在 checks 里）。",
		`6. \`models\` 与 \`budget\` 可省略（通常都省略）：\`models\` 可选字段为 \`draft\` / \`executor\` / \`auditor\`，值是 magpie 模型 id 或 \`acp:<agent>\`（使用 ACP Agent），省略时使用任务/设置里的默认模型。**通常请直接省略 \`budget\`**，系统会用「设置 → 自动任务」里的默认预算：${formatBudgetDefaults(defaults)}。只有目标明显需要不同预算时才写 \`budget\` 覆盖（字段：maxIterationsPerMilestone 1–50、maxTotalIterations 1–500、iterationTimeoutMin 1–240、maxWallClockMin 1–10080、maxTokens ≥1000、maxAuditsPerMilestone 0–10）。`,
		"7. 你可以用 read/ls/grep/find 查看文件，但不要写任何文件。**提交章程优先调用 `submit_charter` 工具传入完整章程对象**（宿主会即时校验 schema/验收/一致性并把错误返回给你在同一会话里修正；通过后记录并结束本轮）；如果工具不可用，再按下面的格式直接输出 JSON 对象。",
		"8. **需求与验收追踪（必填）**：输出 `requirements`（从目标/阶段 brief 拆出的可核对需求，`{id:\"R1\",text:\"…\"}`，全部被至少一条验收项引用）与每阶段的 `acceptance`（`{id:\"A1\",statement:\"…\",requirementRefs:[\"R1\"],checks:[\"C1\"]}`；确实只能审阅/人判断的用 `reviewOnly:true` 且 `checks:[]`）。验收项必须能映射到检查或显式标 reviewOnly。",
		"9. **宿主验收工件**：新写的测试/脚本/配置/fixture 请直接放进 `acceptanceFiles`（`[{path,content,kind:\"test\"|\"script\"|\"config\"|\"fixture\"}]`），由宿主保管并在每次检查前只读叠加；执行者无法修改验收工件。测试入口引用的 helper/setup/fixture/测试配置目录请写入 `verificationInputs`（如 `tests/fixtures/`、`vitest.config.*`），确认时冻结；（可选）`productionRoots` 声明被测代码根目录。单文件 ≤256KB，bundle ≤30 文件/2MB；闭包展开 ≤300 文件/20MB。",
		"10. **结构化检查才足以支撑验收**：测试框架用 `reporter:\"json\"`（`--reporter=json`，`minTests≥1`）；自定义脚本/冒烟检查推荐 `reporter:\"assertions\"`（`minAsserts≥1`，stdout 最后打印一行 `APP_CHECK_RESULT {\"assertions\":N,\"passed\":M}`，并设 `minAsserts`，不要设 `minTests`/`successMarker`）；`successMarker`/`expect` 仅作弱辅助。baseline（交付前的验收工件）下这些检查应当失败（红），实现完成后变绿。",
		"11. **硬性格式（很容易漏）**：带 `cmd` 且 `minTests ≥ 1` 的检查必须显式声明 `reporter`——测试框架输出用 `\"json\"`（配 `minTests`），脚本/普通命令用 `\"assertions\"`（配 `minAsserts`；脚本输出 APP_CHECK_RESULT 行）；缺少 `reporter` 的测试检查会被校验拒绝。不要只写裸 `npm run ...` 命令；纯命令没有结构化输出时请包一层断言脚本并声明 `reporter: \"assertions\"`，或用静态 `expect` 断言（`minTests: 0` + `successMarker` 只是弱检查，不能单独支撑验收）。**先快速聚焦目标与关键入口文件阅读，建议不超过 12 次只读工具调用，不要遍历整个仓库；尽早一次输出完整章程 JSON。**",
		"12. **冻结与可改路径（必读，避免自相矛盾）**：宿主会冻结 check 命令里出现的测试/脚本（`checkFiles`、`scripts/...`、`*.test.*`、`.mjs/.cjs/.sh/.ps1`）、`verificationInputs` 与全部 `acceptanceFiles`。如果任务本身需要修改仓库自带的测试/守卫/棘轮文件：优先改用宿主 `metric` 检查（如 `{ \"id\":\"C5\", \"desc\":\"入口行数≤15\", \"kind\":\"metric\", \"metric\":{ \"type\":\"file-lines\", \"path\":\"server/plugins.ts\", \"op\":\"le\", \"value\":15 } }`，无需 cmd，宿主直接测量）；对确实必须修改的仓库测试，把引用它的检查显式标 `\"freeze\":\"review-on-change\"`（或 `\"mutable\"`）。**禁止把“断言某个冻结文件常量等于可变实现实测值”的棘轮测试放进 `acceptanceFiles`**（宿主验收工件确认后不可改，必然与任务目标冲突）。milestone brief / acceptance / requirements / constraints 中不要要求修改被冻结的路径（一致性校验会直接拒绝）。",
		"13. **检查角色与基线语义**：结构检查（typecheck/lint/format/build/docs，或显式 `kind:\"structural\"`）默认 `baselinePolicy:\"keep-green\"`——基线已红的不要放进必过检查，除非任务就是修它并显式声明 `\"baselinePolicy\":\"red-to-green\"`；行为验收检查默认 `\"red-to-green\"`。变异反证只对行为验收检查有意义：结构/度量/expect 检查默认 `mutationPolicy:\"skip\"`。可用 `kind` / `baselinePolicy` / `mutationPolicy` 显式声明。",
		"14. **完成定义必须可机械核对**：所有会被审计当真的标准（数字上限、必须存在的模块/文件、行为约束）必须落到 `acceptance` 项并引用检查/metric；`brief` 只作背景，审计只能对已登记的验收项/约束/检查判 `not_met`。",
		"15. **阶段写入范围**：需要只读盘点的阶段写 `\"mode\":\"readonly\"`（宿主会拒绝并自动还原任何文件改动）；需要限定改动范围的阶段可写 `\"writePaths\":[\"server/plugins/\", \"docs/...\"]`（宿主自动还原范围外改动）。不写则默认 write 且不限范围。",
		"",
		"## 输出格式（只输出这个 JSON 对象）",
		"{",
		'  "version": 1,',
		'  "goal": "……",',
		'  "constraints": ["……"],',
		'  "requirements": [{ "id": "R1", "text": "add(a,b) 返回两数之和" }],',
		'  "verificationInputs": ["tests/fixtures/"],',
		'  "acceptanceFiles": [{ "path": "tests/add.test.mjs", "kind": "test", "content": "……完整测试脚本……" }],',
		'  "checks": [',
		'    { "id": "C1", "desc": "全量类型检查与测试", "cmd": "npm run typecheck && npx vitest run --reporter=json", "reporter": "json", "minTests": 100 },',
		'    { "id": "C2", "desc": "add 边界断言", "cmd": "node tests/add.test.mjs", "reporter": "assertions", "minAsserts": 3, "checkFiles": ["tests/add.test.mjs"] },',
		'    { "id": "C3", "desc": "某个导出存在", "expect": { "file": "src/index.ts", "contains": "export function foo" } },',
		'    { "id": "C4", "desc": "入口文件不超过 15 行", "kind": "metric", "metric": { "type": "file-lines", "path": "src/index.ts", "op": "le", "value": 15 } }',
		"  ],",
		'  "milestones": [',
		'    { "id": "M1", "title": "……", "brief": "……", "checks": ["C1", "C2"], "review": "auto", "mode": "write",',
		'      "acceptance": [{ "id": "A1", "statement": "add 处理正负零与边界", "requirementRefs": ["R1"], "checks": ["C2"] }] },',
		'    { "id": "M2", "title": "……", "brief": "……", "checks": ["C1"], "review": "ask", "mode": "readonly",',
		'      "acceptance": [{ "id": "A2", "statement": "导出与类型契约", "requirementRefs": ["R1"], "checks": ["C1"] }] }',
		"  ],",
		'  "done": ["C1", "C2"]',
		"}",
	);
	if (input.attempt > 1 && input.previousErrors && input.previousErrors.length > 0) {
		lines.push("", "## 上一次输出不合格，请修正以下问题后重新输出完整 JSON");
		lines.push(...input.previousErrors.map((e) => `- ${e}`));
		if (input.previousOutput) lines.push("", "上一次输出（截断）：", clip(input.previousOutput, 1500));
	}
	return lines.join("\n");
}

export interface ExecutorPromptInput {
	charter: AutoCharter;
	milestone: AutoMilestone | null;
	milestonePosition: number;
	milestoneCount: number;
	checks: readonly AutoCheck[];
	latestChecks?: readonly AutoCheckResult[] | null;
	baseline?: readonly AutoCheckResult[] | null;
	handover?: AutoHandover | null;
	auditFeedback?: { summary: string; concerns: readonly AutoAuditConcern[] } | null;
	humanNotes?: readonly string[];
	answeredQuestions?: readonly { question: string; answer: string; byHuman: boolean }[];
	recentCommits?: readonly { sha: string; subject: string }[];
	lastError?: string | null;
	iterationInMilestone: number;
	maxIterationsInMilestone: number;
	/** Per-iteration wall-clock cap shown to the executor (minutes). */
	iterationTimeoutMin?: number;
	/** Files the host freezes/restores on modification (shown explicitly so the executor never guesses). */
	frozenPaths?: readonly string[];
	/** Paths the task is allowed to edit (declared deliverables), shown when available. */
	editablePaths?: readonly string[];
	/** Typed DecisionLedger lines (waivers, accepted tamper amendments, check changes) visible to every role. */
	decisions?: readonly string[];
	/** Set when the milestone is null: a closing iteration to make failing final checks pass. */
	finalClosure?: boolean;
}

export function buildExecutorPrompt(input: ExecutorPromptInput): string {
	const { charter } = input;
	const lines: string[] = [];
	lines.push("## 目标", charter.goal);
	if (charter.constraints.length > 0) {
		lines.push("", "## 约束（必须遵守）", ...charter.constraints.map((c) => `- ${c}`));
	}
	lines.push("");
	if (input.finalClosure) {
		lines.push("## 收口迭代（最终验收未通过）", "所有阶段已结束，但最终验收检查（done）没有全部通过。请根据下面的失败输出修复问题；完成后调用 finish_iteration（status: \"milestone_ready\"）。");
	} else if (input.milestone) {
		lines.push(
			`## 当前阶段 ${input.milestonePosition}/${input.milestoneCount}：${input.milestone.title}`,
			input.milestone.brief,
			"",
			`（本阶段已进行 ${input.iterationInMilestone}/${input.maxIterationsInMilestone} 次迭代）`,
		);
	}
	lines.push(
		"",
		"## 验收检查（由宿主在迭代结束后执行，你无法修改）",
		...formatCheckStateLines(input.checks, input.latestChecks, input.baseline),
	);
	if (input.frozenPaths && input.frozenPaths.length > 0) {
		lines.push(
			"",
			"## 冻结/不可改路径（宿主快照保护，修改会被自动还原或触发 tamper）",
			...input.frozenPaths.map((p) => `- ${p}`),
			"- 这些文件（含验收工件、测试脚本/配置及其依赖闭包）不要直接修改。确实需要修改判据或冻结文件时，调用 `raise_question` 并在选项里提供 `checkChange`（或请求人编辑章程/解冻），不要自行改动。",
		);
	}
	if (input.editablePaths && input.editablePaths.length > 0) {
		lines.push("", "## 可改路径（作业范围）", ...input.editablePaths.map((p) => `- ${p}`));
	}
	if (input.handover) {
		lines.push(
			"",
			"## 上一轮交接单",
			`- status: ${input.handover.status}${input.handover.updatedBy === "human" ? "（已被人工修改）" : ""}`,
			`- summary: ${input.handover.summary}`,
			...(input.handover.decisions.length > 0 ? ["- decisions:", ...input.handover.decisions.map((d) => `  - ${d}`)] : []),
			...(input.handover.nextSteps.length > 0 ? ["- nextSteps:", ...input.handover.nextSteps.map((d) => `  - ${d}`)] : []),
			...(input.handover.openQuestions && input.handover.openQuestions.length > 0
				? ["- openQuestions:", ...input.handover.openQuestions.map((d) => `  - ${d}`)]
				: []),
		);
	}
	if (input.auditFeedback) {
		lines.push("", "## 上一轮审计意见（not_met，必须处理）", input.auditFeedback.summary);
		for (const c of input.auditFeedback.concerns) lines.push(`- ${c.item}（证据：${c.evidence}）`);
	}
	if (input.lastError) {
		lines.push(
			"",
			"## 上一轮被中断",
			input.lastError,
			"- 请先诊断并处理上面的报错原因（不要重复触发它的做法；必要时先读相关文件或换一种安全做法），再继续当前阶段。确实无法自行处理时调用 raise_question 交给人工。",
		);
	}
	if (input.decisions && input.decisions.length > 0) {
		lines.push("", "## 已生效的人工决定（DecisionLedger，权威）", ...input.decisions);
	}
	if (input.answeredQuestions && input.answeredQuestions.length > 0) {
		lines.push("", "## 人工对问题的回答");
		for (const q of input.answeredQuestions) lines.push(`- 问：${clip(q.question, 300)}\n  答：${clip(q.answer, 500)}${q.byHuman ? "" : "（系统默认值，人工尚未修改）"}`);
	}
	if (input.humanNotes && input.humanNotes.length > 0) {
		lines.push("", "## 人工留言", ...input.humanNotes.map((n) => `- ${clip(n, 1500)}`));
	}
	if (input.recentCommits && input.recentCommits.length > 0) {
		lines.push("", "## 最近提交（影子仓库）", ...input.recentCommits.map((c) => `- ${c.sha.slice(0, 8)} ${clip(c.subject, 100)}`));
	}
	lines.push(
		"",
		"## 本轮要求",
		`- 本轮时间上限约 ${input.iterationTimeoutMin ?? 60} 分钟；临近上限时宿主会提醒你立即收尾，届时不要再开新的探索，把当前可工作的改动做完并调用 finish_iteration（未完成事项写进 nextSteps）。`,
		"- 在当前阶段范围内完成一个完整的工作段：直接修改工作区文件并自行验证。",
		"- 结束时调用 `finish_iteration`：status 用 `milestone_ready` 表示你认为当前阶段验收全部达成，`continue` 表示还有工作未完成，`blocked` 表示被阻塞。",
		"- 需要人工决定时调用 `raise_question`：有可回退默认值时必须优先 `blocking:false` + `defaultOptionId` 继续；只有必须等人工（例如修改章程里的检查命令/判据、越权或无法安全继续）才用 `blocking:true` 并结束本轮。问题用 1–3 行写清「遇到什么问题 / 关键证据 / 要人决定什么」，选项 label 简短、细节写进 description（会显示在按钮下方）。若某个选项会修改章程检查，在选项里提供 `checkChange`（完整替换的检查对象，id 为现有检查 id）；只把「更新章程」写在 label 里不会生效，宿主也不会自动应用答案。若冻结文件是任务必须修改的仓库自带守卫/测试，在 `checkChange` 里把该检查的 `freeze` 设为 `\"review-on-change\"`（人工选中后宿主会更新章程并重算冻结快照）；不要在选项里只写「解冻/刷新快照」——没有 `checkChange` 的选项只是备注，不会改变宿主状态。不要把已有人工回答的问题再问一遍；先看「人工对问题的回答」和当前章程。",
		...(process.platform === "win32"
			? [
					"- Windows 环境提示：在 bash 里丢弃输出请用 `/dev/null`（如 `2>/dev/null`）；不要写 `> nul` / `2>nul`，MSYS bash 会把它创建成名为 `nul` 的真实文件（git 无法索引，其它工具也容易踩到）。",
				]
			: []),
	);
	return lines.join("\n");
}

export interface AuditPromptInput {
	charter: AutoCharter;
	milestone: AutoMilestone | null;
	milestonePosition: number;
	milestoneCount: number;
	checks: readonly AutoCheck[];
	checkResults: readonly AutoCheckResult[];
	handover?: AutoHandover | null;
	answeredQuestions?: readonly { question: string; answer: string; byHuman: boolean }[];
	/** Typed DecisionLedger lines (waivers, accepted tamper amendments, check changes) visible to every role. */
	decisions?: readonly string[];
	humanNotes?: readonly string[];
	diffStat: string;
	diff: string;
	diffTruncated?: boolean;
	previousInvalid?: string | null;
	finalAudit?: boolean;
	doneResults?: readonly AutoCheckResult[];
	allHandovers?: readonly { milestoneId: string; summary: string }[];
}

export function buildAuditPrompt(input: AuditPromptInput): string {
	const { charter } = input;
	const lines: string[] = [];
	lines.push("## 目标", charter.goal);
	if (charter.constraints.length > 0) lines.push("", "## 约束（检查是否被越过）", ...charter.constraints.map((c) => `- ${c}`));
	if (input.finalAudit) {
		lines.push("", "## 任务：终局审计（advisory）", "全部阶段已通过机械检查。请基于整体 diff 与交付物给出「待人工复核」的独立意见：是否真的达成了目标、有无遗漏或越界、有无明显的假实现或测试绕过。你的意见不会改变 done 判定，只进入交付报告。");
		lines.push("", "## 最终验收检查结果", ...formatCheckStateLines(input.checks, input.doneResults, null));
		if (input.allHandovers && input.allHandovers.length > 0) {
			lines.push("", "## 各阶段交接摘要", ...input.allHandovers.map((h) => `- [${h.milestoneId}] ${clip(h.summary, 300)}`));
		}
	} else if (input.milestone) {
		lines.push(
			"",
			`## 阶段 ${input.milestonePosition}/${input.milestoneCount}：${input.milestone.title}`,
			input.milestone.brief,
			"",
			"## 宿主执行的验收检查（权威结果）",
			...formatCheckStateLines(input.checks, input.checkResults, null),
		);
		if (input.milestone.acceptance && input.milestone.acceptance.length > 0) {
			lines.push(
				"",
				"## 本阶段验收项（唯一完成定义；brief 仅作背景）",
				...input.milestone.acceptance.map((a) =>
					a.reviewOnly
						? `- ${a.id}（reviewOnly，需你/人判断）：${a.statement}`
						: `- ${a.id}：${a.statement}（检查：${a.checks.join(", ")}）`,
				),
			);
		}
	}
	if (input.handover) {
		lines.push("", "## 执行者交接单（自述，仅作参考）", `- status: ${input.handover.status}`, `- summary: ${input.handover.summary}`);
		for (const d of input.handover.decisions) lines.push(`- 决定：${clip(d, 300)}`);
		for (const n of input.handover.nextSteps) lines.push(`- 下一步：${clip(n, 300)}`);
		for (const q of input.handover.openQuestions ?? []) lines.push(`- 未决问题：${clip(q, 300)}`);
	}
	if (input.decisions && input.decisions.length > 0) {
		lines.push("", "## 已生效的人工决定（DecisionLedger，权威；评估越界/豁免时以它为准）", ...input.decisions);
	}
	if (input.answeredQuestions && input.answeredQuestions.length > 0) {
		lines.push(
			"",
			"## 人工对问题的回答（已确认的约束/豁免，评估越界时请纳入考虑）",
			...input.answeredQuestions.map(
				(q) => `- 问：${clip(q.question, 300)}\n  答：${clip(q.answer, 500)}${q.byHuman ? "" : "（系统默认值，人工尚未修改）"}`,
			),
		);
	}
	if (input.humanNotes && input.humanNotes.length > 0) {
		lines.push("", "## 人工给执行者的补充留言", ...input.humanNotes.map((n) => `- ${clip(n, 1000)}`));
	}
	if (input.finalAudit && input.diffStat) lines.push("", "## 全量 diff 统计", clip(input.diffStat, 4000));
	lines.push("", "## 改动 diff（阶段起点至今）", input.diffTruncated ? "（diff 过大，已截断；可自行读取文件核对）" : "", input.diff || "（无改动）");
	lines.push(
		"",
		"## 判定要求",
		"- `met`：阶段目标确实达成，改动范围合适，没有明显遗漏或绕过；阶段有验收项时必须逐项满足（reviewOnly 项需你给出判断依据）。",
		"- `not_met`：给了可执行的未满足项（必须有 concerns，每条带可定位证据：文件:行、`check:<检查id>`、`commit:<sha>`、`diff:<路径>`、`session:<会话id>` 或章程检查 id；宿主会验证锚点真实存在，编造或格式错误会让本次输出作废重试）。阶段有验收项时，每条 concern 必须填 `acceptanceId`（对应本阶段验收项 id）或引用已登记的检查 id/约束；不得用 brief 里未登记为验收项的新标准判 not_met——发现章程漏了验收项请判 `needs_human` 并在 summary 说明需要补充的验收项。",
		"- `needs_human`：出现必须由人决定的取舍/越界/反复失败、或需要修改/补充验收项与章程，或你无法判断。",
		"- 可以使用 read/ls/grep/find 查看工作区文件；可用 `run_checks` 重跑章程里的检查。不要修改任何文件。",
		"- 如果问题出在章程本身（检查不可达/判据过弱/缺少约束），请额外给出 `suggestedCheckChanges`（完整替换的检查对象数组，id 必须是现有检查 id）和/或 `constraintsAdd`（补充约束字符串数组）；宿主会校验后作为「采纳审计修订」选项交给人一键确认，不要只写在 summary 里。",
		"",
		"## 输出（只输出一个 JSON 对象）",
		'{"verdict":"met","concerns":[],"outOfScope":[],"summary":"一句话结论"}',
		'{"verdict":"not_met","concerns":[{"item":"未满足项","evidence":"路径:行 或 check:<id>","acceptanceId":"A1"}],"outOfScope":[],"summary":"一句话结论"}',
		'{"verdict":"needs_human","concerns":[...],"outOfScope":[],"summary":"…","suggestedCheckChanges":[{...完整检查对象...}],"constraintsAdd":["补充约束"]}',
	);
	if (input.previousInvalid) {
		lines.push("", "## 你上一次的输出不合格，请重新输出合法 JSON", input.previousInvalid);
	}
	return lines.join("\n");
}

export function summarizeAuditForReport(audit: AutoAuditResult | null | undefined): string {
	if (!audit) return "";
	return `${audit.verdict}: ${audit.summary}`;
}

export interface LayerCombinePart {
	index?: number;
	label: string;
	model?: string;
	focus?: string;
	status: "ok" | "failed" | "invalid";
	value?: unknown;
	error?: string;
	sessionId?: string;
}

function describeCombinePart(part: LayerCombinePart, position: number): string {
	const head = `- ${part.label || `成员 ${position + 1}`}${part.model ? `（模型：${part.model}）` : ""}${part.focus ? `；关注点：${clip(part.focus, 300)}` : ""}`;
	if (part.status !== "ok" || part.value === undefined) {
		return `${head}：未产出有效结论（${part.status}${part.error ? `：${clip(part.error, 400)}` : ""}${part.sessionId ? `；会话 ${part.sessionId}` : ""}）`;
	}
	return `${head}：\n\`\`\`json\n${clip(JSON.stringify(part.value), 4000)}\n\`\`\``;
}

/**
 * Prompt for the chairman / aggregator model of a review panel. It receives the original review
 * material (same builder as a single reviewer) plus every member's independent conclusion.
 */
export function buildReviewCombinePrompt(input: AuditPromptInput, parts: readonly LayerCombinePart[], previousInvalid?: string | null): string {
	const lines: string[] = [];
	lines.push(buildAuditPrompt(input));
	lines.push(
		"",
		"## 多名审阅者的独立结论（你是汇总模型，负责给出最终判定）",
		"下面是多位独立只读审阅者针对同一份审阅材料各自给出的结论（可能有的成员失败或输出不合格）。你不能宣布整个任务完成；你的最终 verdict 将替代单个审阅结论进入阶段门（终审时只进报告）。",
		...parts.map((part, index) => describeCombinePart(part, index)),
		"",
		"## 汇总要求",
		"- 以原始审阅材料和可定位证据为准，逐条核对成员意见；不得凭空增加没有证据的结论，也不要简单附和多数。",
		"- 任何成员给出 not_met 且有可定位证据支持：汇总判 not_met，并在 concerns 中保留这些可定位证据（保留或合并 item，evidence 必须仍是路径:行 / check:<id> / commit:<sha> / diff:<path> / session:<id> / 检查 id）。",
		"- 成员意见互相矛盾且你无法依据证据调和，或关键事实无法从工作区核实：判 needs_human 并在 concerns 说明分歧与证据。",
		"- 只有所有实质问题都被证据排除、阶段目标确实达成时才可判 met（成员失败/非法本身不必然意味着 not_met，但需要你说明为何其它证据足够）。",
		"- concerns 每条可带可选 kind：bug / missing / scope / risk / boundary。",
		"- 可选 suggestedChecks 数组（{desc, rationale}）：你认为值得补充/修正的验收检查建议，仅供人工参考，宿主不会自动执行。",
		"- 仍只使用只读工具（read/ls/grep/find 与 run_checks 重跑章程检查），不要修改任何文件。",
		"",
		"## 输出（只输出一个 JSON 对象，与单个审阅者相同格式）",
		'{"verdict":"met|not_met|needs_human","concerns":[{"item":"……","evidence":"路径:行 或 check:<id>","kind":"bug"}],"outOfScope":[],"summary":"一句话结论"}',
	);
	if (previousInvalid) lines.push("", "## 你上一次的输出不合格，请重新输出合法 JSON", previousInvalid);
	return lines.join("\n");
}

/** Prompt for a draft panel's combine (chair) model: synthesize one valid charter from member drafts. */
export function buildDraftCombinePrompt(
	input: { goal: string; docPaths: readonly string[]; budgetDefaults?: Partial<AutoBudget>; checkTimeoutSec?: number },
	parts: readonly LayerCombinePart[],
): string {
	const defaults: AutoBudget = { ...DEFAULT_AUTO_BUDGET, ...(input.budgetDefaults ?? {}) };
	const checkTimeoutSec = input.checkTimeoutSec ?? 300;
	const lines: string[] = [];
	lines.push("你是一个自动任务的规划汇总者：下面多位只读规划者针对同一目标各自起草了一份「章程」草案（JSON）。请把它们合并成一份更完整、可机械执行的最终章程。");
	lines.push("", "## 目标", input.goal);
	if (input.docPaths.length > 0) lines.push("", "## 参考文档（请先阅读核对）", ...input.docPaths.map((p) => `- ${p}`));
	lines.push("", "## 各规划者草案", ...parts.map((part, index) => describeCombinePart(part, index)));
	lines.push(
		"",
		"## 合并要求",
		"- 只输出一个章程 JSON 对象（与普通规划者相同的 AutoCharter 结构：version / goal / constraints / checks / milestones / done，budget、models、pipeline 按需），不要输出其它文字。",
		"- 综合各草案的优点，解决冲突时选择更保守、可机械验收且能在预算内完成的一侧；不要扩大原目标范围。",
		"- `checks`：合并后 id 必须唯一；仅保留能直接运行、可机械判定、不会被宿主命令筛选拒绝的检查；沿用普通规划对检查的格式要求（cmd + reporter:\"json\" + minTests ≥ 1，或 minTests: 0 + successMarker，或静态 expect）。",
		"- `milestones`：粗粒度阶段、brief 自包含（执行者看不到历史聊天）；每个阶段引用的检查 id 必须存在；`review` 默认 \"auto\"，只在确实需要人工拍板时用 \"ask\"。",
		"- `done`：只引用合并后的 checks，覆盖最终验收。",
		`- 预算：默认 ${formatBudgetDefaults(defaults)}（通常直接省略 budget 沿用默认）；单条检查默认超时 ${checkTimeoutSec} 秒。`,
		"- 合并结果必须通过宿主 validateCharter 校验（id 唯一、引用存在、检查/阶段/预算/约束合法）。",
		"- 你可以用 read/ls/grep/find 只读核对文件，不要写任何文件。",
		"",
		"## 输出格式（只输出这个 JSON 对象）",
		"{",
		'  "version": 1,',
		'  "goal": "……",',
		'  "constraints": ["……"],',
		'  "checks": [{ "id": "C1", "desc": "……", "cmd": "……", "reporter": "json", "minTests": 1 }],',
		'  "milestones": [{ "id": "M1", "title": "……", "brief": "……", "checks": ["C1"], "review": "auto" }],',
		'  "done": ["C1"]',
		"}",
	);
	return lines.join("\n");
}
