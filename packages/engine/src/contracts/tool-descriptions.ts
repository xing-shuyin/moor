/**
 * 内置工具的**描述文案**（唯一一份）。
 *
 * 为什么在契约包：描述会同时进提示词快照与引擎注册面。以前 `app-driver.ts` 另抄了一张 11 条的小表
 * 当"宿主未起时的 fallback"，两张表已经漂移——`tool_search` / `spawn_subagent` / `codemode` /
 * `question` 的兜底文案比真实注册面短，导致同一工具在首轮前后描述不一致。
 * 现在引擎插件与宿主兜底读同一份。
 *
 * 边界：纯字符串，不含 schema / 开关 / 分组（那些在 `tool-catalog.ts`）；也不含插件与 MCP 工具。
 */

export const BUILTIN_TOOL_DESCRIPTIONS = {
	read: "Read UTF-8 text content of a file. If path is a directory, lists its entries.",
	write: "Create or overwrite a UTF-8 file. Blocked if another conversation holds an active claim on the path (override only with force=true and forceReason).",
	edit: "Replace an exact substring in a file. Falls back from exact to ignoring trailing whitespace or indentation offsets (auto-aligning newText indentation). Blocked if the file changed since your last read or is claimed by another conversation. On failure returns the closest matching lines with real line numbers.",
	ls: "List directory entries.",
	grep: "Search file contents by regex or substring.",
	find: "Find files by glob pattern or substring.",
	bash: "Execute a shell command in the workspace. Prefer the dedicated grep/find tools for searching files instead of chaining grep in bash, where a no-match exit code 1 marks the whole result as an error.",
	tool_search: "Search deferred tools by keyword and activate matching tools for subsequent turns.",
	codemode:
		"Execute an async JavaScript script in a QuickJS WASM sandbox with access to `tools.<name>(args)` for batching and filtering tool calls.",
	question:
		"Ask the user one or more structured questions (single choice, multi-select, or free text) and wait for their answers. Use only when genuinely blocked by missing requirements or a decision that belongs to the user.",
	spawn_subagent:
		"Delegate a focused, self-contained subtask to an isolated subagent with its own context. Returns the subagent's final summary, or with background:true returns its id immediately and reports completion later. Supports readOnly research mode, an optional model override, and nested delegation up to the configured depth.",
	cancel_subagent: "Cancel a running subagent by its session id.",
	list_subagents: "List subagents spawned for this conversation (status, title, model, depth, summary).",
	wait_subagent: "Wait for a background subagent to finish and return its final summary (with a timeout).",
	list_models: "List the models available for this conversation and for subagent model overrides.",
	list_conversations:
		"List other conversations you can collaborate with (id, title, workspace, model, status, preview). Same workspace only unless cross-workspace collaboration is enabled in Settings.",
	read_conversation: "Read the most recent messages of another conversation before messaging it.",
	send_to_conversation:
		"Send a message to another conversation's agent. For questions (mode='ask', default) the letter is steered into the target's current step when it is busy (or starts a dedicated turn when it is idle) and the answer comes back as a paired reply in your inbox — pass wait:true only if you truly cannot continue without it (that blocks your turn). For one-way FYI use mode='notify' (no reply expected). Use threadId for follow-ups and dedupeKey to avoid duplicate questions.",
	reply_to_conversation:
		"Explicitly answer a specific incoming question letter (kind=ask) by its letterId. Delivers your reply to the original sender immediately as a paired answer and prevents your current turn's final answer from being sent to that sender twice. Only use on letters addressed to this conversation with kind=ask; never reply to notify letters or confirmations.",
	start_conversation:
		"Create a new visible conversation in a workspace with an initial message. Optionally wait for its first reply.",
	skill:
		"Load the full instructions of a skill by name (or list available skills when called without a name).",
	todo_write:
		"Replace the conversation's task checklist with the given items (pending / in_progress / completed). Use it for multi-step work and keep it current as you go: send the full updated list whenever an item starts or finishes, keep at most one item in_progress, and clear it with an empty list when the work is done or abandoned. The user sees the list above the composer.",
	claim_files:
		"Declare, release or inspect which workspace paths this conversation is modifying, so parallel conversations in the same workspace do not overwrite each other. Call it (action \"claim\", the default) before editing files, with workspace-relative files, directories or globs and an optional one-line note; the result lists conflicting claims from other running conversations and any parallel work in this workspace. Claims accumulate: each claim adds paths (upsert) and keeps existing ones; paths already claimed by another conversation are not added and become pending waits instead. Successful write/edit calls on unclaimed files auto-add them to your claims, while write/edit on a path claimed by another conversation is HARD-BLOCKED before writing (use claim_files to check/claim first, coordinate, or override only with force=true and forceReason); you are notified when the path is released. Claims last while your turn runs (released automatically when the turn ends). action \"release\" drops the given paths (or all), action \"list\" shows current claims, waits and peers.",
	bg_task:
		"Manage background processes in the workspace: start a long-running command (dev server, watcher, build), list tasks, read recent output, or stop a task. Tasks keep running across turns while the server is up.",
	schedule_task:
		"Manage scheduled tasks (cron): list, create, update, delete, or run-now a task that sends a prompt at the scheduled time, either in a new conversation each run or (reuseConversation=true) in the same conversation.",
	fetch: "Fetch a web page or HTTP(S) resource and return it as readable text/markdown (size-limited, with timeout).",
	memory:
		"Read or update persistent memory notes that survive across conversations: scope=workspace (this project) or global. Use it for durable user preferences, project conventions and recurring facts.",
	go_to_definition: "Go to a symbol's definition via LSP (path + line/column or symbol).",
	find_references: "Find all semantic references to a symbol via LSP without same-name noise (path + line/column or symbol).",
	get_diagnostics: "Get TypeScript/LSP compiler diagnostics (type errors, warnings) for one or more file paths.",
	checkpoint: "Inspect or roll back automatic file snapshots taken before edit/write. Use action=rollback with checkpointId to undo a batch of broken edits at once.",
	compact_context:
		"Replace older conversation history you no longer need with a compact summary built directly from your arguments (no extra model call is made). Call it when starting a new top-level task, finishing a phase, or when earlier exploration and large tool outputs are stale. Put current goal, decisions and next steps in handoff (State), facts that must survive in preserve (Pinned), and any extra detail worth keeping in focus (Digest).",
} as const;

export type BuiltinToolName = keyof typeof BUILTIN_TOOL_DESCRIPTIONS;

/** 提示词快照的形状（`{ name, description }`）：注册面尚未就绪时宿主的兜底清单。 */
export const BUILTIN_TOOL_SUMMARY: readonly { readonly name: BuiltinToolName; readonly description: string }[] = (
	Object.keys(BUILTIN_TOOL_DESCRIPTIONS) as BuiltinToolName[]
).map((name) => ({ name, description: BUILTIN_TOOL_DESCRIPTIONS[name] }));
