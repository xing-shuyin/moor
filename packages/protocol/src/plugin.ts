import { z } from "zod";

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const PLUGIN_TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/;
export const PLUGIN_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export const PLUGIN_PERMISSIONS = [
	"tools",
	"prompt",
	"http",
	"events",
	"storage",
	"ui:slots",
	"ui:commands",
	"ui:notify",
	/** 全流程管线钩子：模型/提示词/上下文/工具/回合/压缩/WS/HTTP 中间件 */
	"pipeline",
	/** 系统内置功能热插拔：包装/覆盖内置工具、修改禁用集、Profile 热补丁 */
	"features",
	/** 跨插件命名服务总线（插件叠插件） */
	"services",
	/** 读写其他插件源码或在线热补丁（write_code / hot_patch） */
	"fs:plugins",
	/** 前端全流程拦截器（提交前/渲染前） */
	"ui:pipeline",
	/** 正式会话驱动 API（host.sessions） */
	"sessions",
	/** 正式模型直接调用 API（host.models） */
	"models",
	/** 持久后台任务与定时调度（host.jobs） */
	"jobs",
	/** 加密密钥与凭证代理（host.secrets） */
	"secrets",
	/** 内容寻址 Blob / 大文件存储（host.blobs） */
	"blobs",
	/** SQLite 文档集合、条件查询与迁移（host.data） */
	"data",
	/** 策略、审批与审计中心（host.policy） */
	"policy",
	/** 指标、追踪、健康与诊断（host.telemetry） */
	"telemetry",
	/** 允许语言包插件向宿主界面贡献/覆盖文案（contributes.locales[].host=true） */
	"i18n",
] as const;
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

/** 前端开放插槽（包含全部原有 6 个内置点位 + 应用内全部 Slot + 通用扩展点位）。 */
export const SUPPORTED_PLUGIN_SLOTS = [
	"topbar.primary",
	"topbar.menu",
	"bottombar",
	"composer.actions",
	"rightpanel.tabs",
	"file.preview.toolbar",
	"message.actions",
	"leftpanel.sections",
	"contextmenu.file",
	"contextmenu.message",
	"chat.empty",
	"sidebar.header",
	"sidebar.footer",
	"modal.overlay",
	"global.overlay",
	"settings.panel",
] as const;
export type PluginSlotName = (typeof SUPPORTED_PLUGIN_SLOTS)[number];


export const LocaleContributionSchema = z.object({
	locale: z.string().min(2).max(35).regex(/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/, "Invalid BCP-47 locale"),
	label: z.string().min(1).max(60),
	dir: z.enum(["ltr", "rtl"]).optional(),
	priority: z.number().int().min(-1000).max(1000).optional(),
	host: z.boolean().optional(),
});
export type LocaleContribution = z.infer<typeof LocaleContributionSchema>;

export const LOCALE_MESSAGE_REF_PREFIX = "$t:";

// Schema 单一真源：只写 Zod schema，TS 类型一律 z.infer 推导。
export const PluginManifestSchema = z.object({
	id: z.string().regex(PLUGIN_ID_PATTERN),
	name: z.string().min(1).max(80),
	version: z.string().regex(PLUGIN_VERSION_PATTERN),
	description: z.string().max(500).optional(),
	engines: z.object({ moor: z.string().min(1).optional() }).optional(),
	permissions: z.array(z.enum(PLUGIN_PERMISSIONS)),
	/**
	 * 显式声明允许加载的敏感 Node 内建模块（如 `node:fs`、`node:child_process`）。
	 * 未声明时静态导入守卫会在激活前拒绝 `server.mjs` 顶层/动态 import 这些模块。
	 * 注意：这是供应链与误用治理边界，不是进程级安全沙箱。
	 */
	nodeModules: z.array(z.string().min(1).max(60)).max(40).optional(),
	/** 发布通道：稳定版 / 测试版 */
	channel: z.enum(["stable", "beta"]).optional(),
	/** Ed25519 清单签名（发布者公钥 hex/base64 + 对规范化 manifest 的签名） */
	signature: z
		.object({
			algorithm: z.literal("ed25519"),
			publicKey: z.string().min(16).max(200),
			value: z.string().min(16).max(300),
		})
		.optional(),
	/** 强依赖：依赖的插件必须先启用；强依赖被停用时本插件级联停用 */
	dependencies: z.record(z.string(), z.string()).optional(),
	/** 可选依赖：若对方已启用则排在其后加载，但对方缺席时不阻止启用 */
	optionalDependencies: z.record(z.string(), z.string()).optional(),
	/** 加载顺序提示：排在目标插件之前 / 之后（同 priority 钩子也遵循该相对顺序） */
	loadBefore: z.array(z.string()).optional(),
	loadAfter: z.array(z.string()).optional(),
	contributes: z
		.object({
			tools: z
				.array(
					z.object({
						name: z.string().regex(PLUGIN_TOOL_NAME_PATTERN),
						description: z.string().min(1),
						readOnly: z.boolean().optional(),
						exposure: z.enum(["direct", "deferred"]).optional(),
					}),
				)
				.optional(),
			commands: z
				.array(
					z.object({
						name: z.string().regex(PLUGIN_TOOL_NAME_PATTERN),
						description: z.string().min(1),
					}),
				)
				.optional(),
			slots: z
				.array(
					z.object({
						slot: z.enum(SUPPORTED_PLUGIN_SLOTS),
						align: z.enum(["start", "center", "end"]).optional(),
						title: z.string().optional(),
						icon: z.string().optional(),
					}),
				)
				.optional(),
			/** 本地化与语言包贡献 */
			locales: z.array(LocaleContributionSchema).max(32).optional(),
			/** 自省声明：计划挂载的全流程钩子点位名 */
			hooks: z.array(z.string().max(80)).optional(),
			/** 自省声明：计划注册的动态 HTTP 子路由 */
			routes: z.array(z.string().max(120)).optional(),
			/** 自省声明：向跨插件服务总线提供的服务名 */
			services: z.array(z.string().max(80)).optional(),
			/** 允许通过 host.tools.registerDynamic 注册未在 contributes.tools 预声明的动态工具 */
			dynamicTools: z.boolean().optional(),
			/** 声明提供 / 需要的能力契约（如 "vector-store"） */
			capabilities: z
				.object({
					provides: z.array(z.string().max(80)).optional(),
					requires: z.array(z.string().max(80)).optional(),
				})
				.optional(),
		})
		.optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PLUGIN_STATUSES = ["disabled", "loading", "active", "error"] as const;
export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

export const PluginInfoSchema = z.object({
	id: z.string(),
	manifest: PluginManifestSchema.nullable(),
	enabled: z.boolean(),
	status: z.enum(PLUGIN_STATUSES),
	epoch: z.number().int().nonnegative(),
	hasServer: z.boolean(),
	hasClient: z.boolean(),
	error: z.string().optional(),
	tools: z.array(z.string()),
	/** 反向依赖（谁依赖了我）与因级联停用的标记 */
	dependents: z.array(z.string()).optional(),
	cascadeDisabled: z.boolean().optional(),
	/** 运行时热补丁 / 钩子计数（自省） */
	runtimeHooks: z.number().int().nonnegative().optional(),
	/** 供应链信任状态（文件哈希校验 / Ed25519 签名） */
	/** 已安装语言包信息（含宿主文案完整度与冲突统计） */
	localePacks: z
		.array(
			z.object({
				locale: z.string(),
				label: z.string(),
				dir: z.enum(["ltr", "rtl"]),
				host: z.boolean(),
				priority: z.number(),
				hostCoverage: z.number().optional(),
				conflicts: z.number().optional(),
			}),
		)
		.optional(),
	trust: z
		.object({
			level: z.enum(["verified", "unsigned", "unverified"]),
			signer: z.string().optional(),
			sha256: z.string().optional(),
			permissionsExpanded: z.array(z.string()).optional(),
		})
		.optional(),
});
export type PluginInfo = z.infer<typeof PluginInfoSchema>;
