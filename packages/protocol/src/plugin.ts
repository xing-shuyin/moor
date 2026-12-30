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
] as const;
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export const SUPPORTED_PLUGIN_SLOTS = [
	"topbar.primary",
	"topbar.menu",
	"bottombar",
	"composer.actions",
	"rightpanel.tabs",
	"file.preview.toolbar",
] as const;
export type PluginSlotName = (typeof SUPPORTED_PLUGIN_SLOTS)[number];

// Schema 单一真源：只写 Zod schema，TS 类型一律 z.infer 推导。
export const PluginManifestSchema = z.object({
	id: z.string().regex(PLUGIN_ID_PATTERN),
	name: z.string().min(1).max(80),
	version: z.string().regex(PLUGIN_VERSION_PATTERN),
	description: z.string().max(500).optional(),
	engines: z.object({ moor: z.string().min(1).optional() }).optional(),
	permissions: z.array(z.enum(PLUGIN_PERMISSIONS)),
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
});
export type PluginInfo = z.infer<typeof PluginInfoSchema>;
